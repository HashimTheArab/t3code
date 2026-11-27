import { ElevenLabsErrorReason, ElevenLabsStreamEvent } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PcmSource } from "./speech.ts";

export const ElevenLabsSpeechReason = Schema.Literals([
  ...ElevenLabsErrorReason.literals,
  "unplayable", // this page cannot decode what arrived
  "off", // this device stopped using ElevenLabs
]);
export type ElevenLabsSpeechReason = typeof ElevenLabsSpeechReason.Type;

export class ElevenLabsSpeechError extends Schema.TaggedError<ElevenLabsSpeechError>()(
  "ElevenLabsSpeechError",
  { reason: ElevenLabsSpeechReason },
) {
  override get message() {
    return `ElevenLabs speech stopped: ${this.reason}.`;
  }
}

/**
 * Decodes one socket's mp3 stream to 24 kHz PCM16, calling back asynchronously; `flush` ends a
 * segment but keeps the stream. The factory throws when this page cannot decode mp3.
 */
export interface Mp3Decoder {
  decode(bytes: Uint8Array): void;
  flush(): Promise<void>;
  close(): void;
}

// Past the server's own 15 s deadlines, so a live link reports the server's reason first, and
// below the queue's pre-audio watchdog, so a segment that never sounded falls back with a reason.
const PROGRESS_MS = 20_000;
// Once audio arrives, below the queue's 5 s playback watchdog floor, so a stall falls back with a
// reason before that watchdog cuts it as a cancellation.
const FLOWING_MS = 4_000;
// Inside the server's 15 s idle close, so a reused socket is never closed under a new segment.
const REUSE_MS = 10_000;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(ElevenLabsStreamEvent));

interface Link {
  readonly socket: WebSocket;
  readonly decoder: Mp3Decoder;
  open: boolean;
  lastSent: number;
}

interface Pending {
  readonly text: string;
  readonly cut: AbortController; // aborted, with the error, by any failure
  readonly chunks: Int16Array[];
  sounding: boolean; // audio arrived
  received: boolean; // segment-end arrived; the decoder is flushing
  ended: boolean;
  wake: (() => void) | null;
}

/**
 * Speaks through the environment's ElevenLabs relay, one socket per run of segments. Any playback
 * that does not end on its own, `close()` and every failure close the socket; `close()` during a
 * segment fails it as `off`.
 */
export function createElevenLabsSource(deps: {
  readonly voiceId: string;
  /** The relay's ticketed socket URL. */
  mint(signal: AbortSignal): Promise<string>;
  decoder(output: { pcm(samples: Int16Array): void; error(): void }): Mp3Decoder;
  /** Read as a new socket opens, before any command; a reused socket sends in the caller's tick. */
  allowed(): boolean;
  timer(ms: number, run: () => void): () => void;
  now(): number;
  readonly createSocket?: (url: string) => WebSocket;
}): PcmSource & { close(): void } {
  let link: Link | null = null;
  let pending: Pending | null = null;
  let unwatch = () => {};
  let detach = () => {};

  const wake = (segment: Pending) => {
    const run = segment.wake;
    segment.wake = null;
    run?.();
  };
  const drop = () => {
    unwatch();
    unwatch = () => {};
    const closing = link;
    link = null;
    closing?.socket.close();
    closing?.decoder.close();
  };
  const stop = (error: unknown) => {
    const segment = pending;
    drop();
    if (segment === null || segment.ended || segment.cut.signal.aborted) return;
    segment.cut.abort(error);
    wake(segment);
  };
  const fail = (reason: ElevenLabsSpeechReason) => stop(new ElevenLabsSpeechError({ reason }));
  const progress = () => {
    if (pending === null || pending.received) return;
    unwatch();
    unwatch = deps.timer(pending.sounding ? FLOWING_MS : PROGRESS_MS, () =>
      fail(link?.open ? "stalled" : "network"),
    );
  };
  const send = (to: Link, segment: Pending) => {
    to.socket.send(JSON.stringify({ type: "segment", text: segment.text }));
    to.lastSent = deps.now();
  };

  function connect(url: string, segment: Pending) {
    let opened: Link | undefined; // set before the decoder can call back
    let decoder: Mp3Decoder;
    try {
      decoder = deps.decoder({
        pcm(samples) {
          if (link !== opened || pending === null) return;
          pending.chunks.push(samples);
          wake(pending);
        },
        error: () => {
          if (link === opened) fail("unplayable");
        },
      });
    } catch {
      return fail("unplayable");
    }
    const socket = (deps.createSocket ?? ((target) => new WebSocket(target)))(url);
    socket.binaryType = "arraybuffer";
    const current: Link = { socket, decoder, open: false, lastSent: 0 };
    opened = current;
    link = current;
    socket.addEventListener("open", () => {
      if (link !== current) return;
      current.open = true;
      progress();
      if (!deps.allowed()) return fail("off");
      socket.send(JSON.stringify({ type: "start", voiceId: deps.voiceId }));
      if (pending === segment) send(current, segment);
    });
    socket.addEventListener("message", ({ data }: MessageEvent) => {
      if (link !== current) return;
      if (data instanceof ArrayBuffer) {
        if (pending !== null) pending.sounding = true;
        progress();
        return decoder.decode(new Uint8Array(data));
      }
      const event = Option.getOrUndefined(decodeEvent(data));
      if (event === undefined) return fail("network");
      if (event.type === "error") return fail(event.reason);
      progress();
      const ending = pending;
      if (event.type !== "segment-end" || ending === null) return;
      ending.received = true;
      unwatch();
      decoder.flush().then(
        () => {
          ending.ended = !ending.cut.signal.aborted;
          wake(ending);
        },
        () => {
          if (link === current) fail("unplayable");
        },
      );
    });
    // A close between segments, or while a segment-end flushes, only ends the socket: the decoder
    // drains what arrived, and the next segment opens another.
    const lost = () => {
      if (link !== current) return;
      if (pending !== null && !pending.received) return fail("network");
      current.open = false;
      if (pending === null) drop();
    };
    socket.addEventListener("close", lost);
    socket.addEventListener("error", lost);
  }

  return {
    async *stream(text, { signal }) {
      detach();
      signal.throwIfAborted();
      const segment: Pending = {
        text,
        cut: new AbortController(),
        chunks: [],
        sounding: false,
        received: false,
        ended: false,
        wake: null,
      };
      pending = segment;
      // The socket lives as long as the playback: an abort after segment-end, while buffered
      // audio still plays, closes it too.
      const abort = () => (pending === segment ? stop(signal.reason) : drop());
      signal.addEventListener("abort", abort, { once: true });
      detach = () => signal.removeEventListener("abort", abort);
      const failed = () => segment.cut.signal.reason as unknown;
      let samples = 0;
      try {
        progress();
        // Reused only after a playback that ended on its own, as any other closes the socket.
        const reuse = link?.open === true && deps.now() - link.lastSent < REUSE_MS;
        if (segment.cut.signal.aborted) throw failed();
        if (reuse) send(link!, segment);
        else {
          drop();
          progress();
          const minted = deps.mint(segment.cut.signal);
          const url = await new Promise<string>((resolve, reject) => {
            segment.cut.signal.addEventListener("abort", () => reject(failed()), { once: true });
            minted.then(resolve, () => reject(new ElevenLabsSpeechError({ reason: "network" })));
          }).catch((error: unknown) => {
            // An interruption already stopped this segment; `pending` may be the reply after it.
            if (pending === segment) stop(error);
            throw failed();
          });
          connect(url, segment);
        }
        for (;;) {
          if (segment.cut.signal.aborted) throw failed();
          if (segment.chunks.length > 0) {
            const chunk = segment.chunks.shift()!;
            samples += chunk.length;
            yield chunk;
            continue;
          }
          if (segment.ended) break;
          await new Promise<void>((resolve) => {
            segment.wake = resolve;
          });
        }
        if (samples === 0) {
          drop();
          throw new ElevenLabsSpeechError({ reason: "unplayable" });
        }
      } finally {
        if (pending === segment) {
          pending = null;
          unwatch();
        }
      }
    },
    close() {
      if (pending !== null) fail("off");
      else drop();
    },
  };
}
