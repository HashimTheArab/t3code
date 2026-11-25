// @effect-diagnostics globalTimers:off - imperative WebSocket callbacks own and clear their response deadline.
import { msg } from "gt-i18n";
import { translatableError, translatableMessage } from "../errors/translatable.ts";
import { VoiceTranscriptionError } from "./transcription.ts";
import {
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  SPEECH_SAMPLE_RATE,
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  SPEECH_STREAM_MAX_QUEUED_BYTES,
  SpeechStreamEvent,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechStreamEvent));
// Conversation audio waits in the socket window; a larger chunk adds directly to endpoint latency.
const ENDPOINTING_CHUNK_BYTES = (SPEECH_SAMPLE_RATE * 4) / 10;

/** Conversation mode: the environment finds the end of the utterance and transcribes it once. */
export interface SpeechStreamEndpointing {
  /** Runs before buffered audio is sent. */
  readonly onReady: () => void;
  readonly onSpeechStart: (startSample: number) => void;
  /** Unsent audio is already dropped; the final transcript resolves `finish()`. */
  readonly onEndpoint: (endpoint: {
    readonly endSample: number;
    readonly voicedMs: number;
  }) => void;
  readonly onNoSpeech: () => void;
  readonly onEndpointingLost: () => void;
  /**
   * Sends the utterance to this vendor, only when `finish()` is called; until then a cancel
   * uploads nothing. `canSend` must then require the cloud grant. A server that does not confirm
   * cloud mode, or refuses the stream before `ready` other than as busy, fails it with code
   * `unavailable` before any audio is sent.
   */
  readonly cloud?: { readonly provider: CloudSpeechProvider; readonly model?: CloudSpeechModelId };
}

/** Audio stays bounded while the environment acknowledges a small send window. */
export function openSpeechStream(input: {
  readonly url: string;
  readonly options: SpeechTranscriptionOptions;
  readonly signal: AbortSignal;
  readonly canSend: () => boolean;
  readonly onText: (text: SpeechStreamText) => void;
  readonly onError: (error: Error) => void;
  readonly endpointing?: SpeechStreamEndpointing;
  readonly createSocket?: (url: string) => WebSocket;
}) {
  const endpointing = input.endpointing;
  const cloud = endpointing?.cloud;
  const chunkBytes = endpointing ? ENDPOINTING_CHUNK_BYTES : SPEECH_STREAM_MAX_CHUNK_BYTES;
  input.signal.throwIfAborted();
  const socket = (input.createSocket ?? ((url) => new WebSocket(url)))(input.url);
  let resolveFinal!: (text: string) => void;
  let rejectFinal!: (error: Error) => void;
  const final = new Promise<string>((resolve, reject) => {
    resolveFinal = resolve;
    rejectFinal = reject;
  });
  // A capture failure can precede stop(), when nobody is awaiting the final result yet.
  void final.catch(() => undefined);
  const socketClosed = Promise.withResolvers<void>();
  let queue: Uint8Array<ArrayBuffer>[] = [];
  let queuedBytes = 0;
  let sentBytes = 0;
  const inFlight: number[] = [];
  let inFlightBytes = 0;
  let finishing = false;
  let finishEnd: number | undefined;
  let finishSent = false;
  let endpointed = false;
  let closed = false;
  let isReady = false;
  let revision = -1;
  let timer: ReturnType<typeof setTimeout>;
  const cleanup = () => {
    clearTimeout(timer);
    input.signal.removeEventListener("abort", abort);
    queue = [];
    queuedBytes = 0;
  };
  const fail = (error: Error, notify = true) => {
    if (closed) return;
    closed = true;
    cleanup();
    rejectFinal(error);
    socket.close();
    if (notify) input.onError(error);
  };
  const armTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => fail(translatableError(msg("Live transcription stopped responding."))),
      // Outlasts the environment's two-minute vendor timeout so its error arrives first.
      cloud ? 130_000 : 120_000,
    );
  };
  const abort = () => fail(translatableError(msg("Voice transcription was cancelled.")), false);
  const revoked = () => fail(translatableError(msg("Voice consent was revoked.")));
  // Consent is checked before each send, so a cancel between acknowledgements sends nothing more.
  const pump = () => {
    if (!isReady || closed || finishSent || (endpointed && !cloud)) return;
    while (inFlight.length < 2 && queue.length) {
      if (!input.canSend()) return revoked();
      const chunk = queue.shift()!;
      inFlight.push(chunk.byteLength);
      inFlightBytes += chunk.byteLength;
      queuedBytes -= chunk.byteLength;
      sentBytes += chunk.byteLength;
      socket.send(chunk);
      armTimeout();
    }
    if (finishing && !queue.length && !inFlight.length) {
      if (!input.canSend()) return revoked();
      finishSent = true;
      socket.send(
        JSON.stringify({
          type: "finish",
          ...(finishEnd === undefined ? {} : { endSample: finishEnd }),
        }),
      );
      armTimeout();
    }
  };
  socket.addEventListener("open", () => {
    if (!input.canSend()) return revoked();
    if (!closed)
      socket.send(
        JSON.stringify({
          type: "start",
          options: input.options,
          ...(endpointing ? { endpointing: true } : {}),
          ...(cloud ? { cloud } : {}),
        }),
      );
  });
  socket.addEventListener("message", (event) => {
    if (closed) return;
    if (!input.canSend()) return revoked();
    try {
      const message = decodeEvent(event.data);
      switch (message.type) {
        case "ready":
          if (isReady) throw translatableError(msg("Unexpected speech stream response."));
          // An older server ignores `start.cloud` and would transcribe locally at the endpoint.
          if (cloud && message.cloud !== true)
            return fail(
              new VoiceTranscriptionError({
                code: "unavailable",
                ...translatableMessage(msg("This environment cannot stream cloud transcription.")),
              }),
            );
          // An older server omits the field and would transcribe as dictation; false lacks Silero.
          if (endpointing && message.endpointing !== true)
            return fail(
              new VoiceTranscriptionError({
                code: "unavailable",
                ...translatableMessage(msg("This environment cannot transcribe conversations.")),
              }),
            );
          isReady = true;
          clearTimeout(timer);
          endpointing?.onReady();
          pump();
          break;
        case "update":
          if (!inFlight.length || message.revision < revision)
            throw translatableError(msg("Unexpected speech stream response."));
          revision = message.revision;
          inFlightBytes -= inFlight.shift()!;
          clearTimeout(timer);
          // Conversation mode has no previews, even from an older server that ignored the request.
          if (message.text && !endpointing) input.onText(message.text);
          pump();
          if (inFlight.length || endpointed) armTimeout();
          break;
        case "speech-start":
          if (!endpointing) throw translatableError(msg("Unexpected speech stream response."));
          endpointing.onSpeechStart(message.startSample);
          break;
        case "endpoint":
          if (!endpointing || endpointed)
            throw translatableError(msg("Unexpected speech stream response."));
          endpointed = true;
          queue = [];
          queuedBytes = 0;
          armTimeout();
          endpointing.onEndpoint({ endSample: message.endSample, voicedMs: message.voicedMs });
          break;
        case "no-speech":
          if (!endpointing) throw translatableError(msg("Unexpected speech stream response."));
          endpointing.onNoSpeech();
          break;
        case "endpointing-lost":
          if (!endpointing) throw translatableError(msg("Unexpected speech stream response."));
          endpointing.onEndpointingLost();
          break;
        case "finished":
          if (!finishSent && (cloud || !endpointed))
            throw translatableError(msg("Unexpected speech stream response."));
          closed = true;
          cleanup();
          resolveFinal(message.text);
          socket.close();
          break;
        case "error":
          // An older server runs `start.cloud` as local dictation, which it may not support.
          if (cloud && !isReady && message.code !== "busy")
            return fail(
              new VoiceTranscriptionError({
                code: "unavailable",
                ...translatableMessage(msg("This environment cannot stream cloud transcription.")),
              }),
            );
          fail(
            message.code === "busy"
              ? new VoiceTranscriptionError({
                  code: "busy",
                  ...translatableMessage(
                    msg(
                      "Live transcription is busy with another recording. Try again in a moment.",
                    ),
                  ),
                })
              : new Error(message.message),
          );
      }
    } catch (error) {
      fail(
        error instanceof Error ? error : translatableError(msg("Invalid speech stream response.")),
      );
    }
  });
  socket.addEventListener("close", () => {
    socketClosed.resolve();
    fail(translatableError(msg("The voice connection closed. Please record again.")));
  });
  socket.addEventListener("error", () =>
    fail(translatableError(msg("Could not connect to live transcription."))),
  );
  const finish = () => {
    finishing = true;
    try {
      pump();
    } catch {
      fail(translatableError(msg("Could not finish live transcription.")));
    }
    return final;
  };
  input.signal.addEventListener("abort", abort, { once: true });
  armTimeout();
  if (input.signal.aborted) abort();
  return {
    feed: (pcm: Float32Array) => {
      if (closed || finishing || endpointed) return;
      const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      if (queuedBytes + inFlightBytes + bytes.byteLength > SPEECH_STREAM_MAX_QUEUED_BYTES) {
        fail(translatableError(msg("Voice recordings are limited to five minutes.")));
        return;
      }
      let offset = 0;
      while (offset < bytes.length) {
        const tail = queue.at(-1);
        const available = tail ? chunkBytes - tail.byteLength : 0;
        if (tail && available > 0) {
          const appended = Math.min(available, bytes.length - offset);
          const merged = new Uint8Array(tail.byteLength + appended);
          merged.set(tail);
          merged.set(bytes.subarray(offset, offset + appended), tail.byteLength);
          queue[queue.length - 1] = merged;
          queuedBytes += appended;
          offset += appended;
          continue;
        }
        const chunk = bytes.slice(offset, offset + chunkBytes);
        queue.push(chunk);
        queuedBytes += chunk.byteLength;
        offset += chunk.byteLength;
      }
      try {
        pump();
      } catch {
        fail(translatableError(msg("Could not send microphone audio.")));
      }
    },
    /** Drops queued audio past `through` samples from the stream's start; sent audio stays. */
    trim: (through: number) => {
      if (finishing) return;
      let excess = queuedBytes - Math.max(0, through * 4 - sentBytes);
      while (excess > 0 && queue.length) {
        const tail = queue.at(-1)!;
        const keep = Math.max(0, tail.byteLength - excess);
        excess -= tail.byteLength - keep;
        queuedBytes -= tail.byteLength - keep;
        if (keep) queue[queue.length - 1] = tail.slice(0, keep);
        else queue.pop();
      }
    },
    finish,
    /** Conversation mode: like `finish`, but audio from `endSample` of the stream is not transcribed. */
    finishThrough: (endSample: number) => {
      finishEnd = endSample;
      return finish();
    },
    /** True once the environment holds the whole utterance and transcribes it without another send. */
    dispatched: () => finishSent || (endpointed && !cloud),
    /** Settles once the socket closed; the environment releases its speech slot as it does. */
    closed: socketClosed.promise,
    cancel: abort,
  };
}
