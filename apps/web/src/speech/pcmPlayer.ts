import { PCM_SAMPLE_RATE, type PcmPlayer } from "@t3tools/client-runtime/voice-conversation";

import { notificationAudioContext } from "../threadNotifications";

// Room for the main thread to start a node on time: before the first chunk and after an underrun.
const LEAD_SECONDS = 0.03;

interface Part {
  readonly buffer: AudioBuffer;
  offset: number; // seconds of the buffer already played
  node: AudioBufferSourceNode | null; // while scheduled
  at: number; // when the node plays from `offset`
}

function toBuffer(audio: AudioContext, pcm: Int16Array) {
  const buffer = audio.createBuffer(1, pcm.length, PCM_SAMPLE_RATE);
  const samples = buffer.getChannelData(0);
  for (let index = 0; index < pcm.length; index++) samples[index] = pcm[index]! / 0x8000;
  return buffer;
}

/**
 * Returns the page's player for rendered speech. It plays on the context the start gesture primed,
 * the default output inside Chromium's echo reference, so speech can be talked over.
 */
export function createPcmPlayer(
  context: () => AudioContext | undefined = notificationAudioContext,
): PcmPlayer {
  let current:
    | (Pick<PcmPlayer, "pause" | "resume" | "playedMs"> & { stop(reason: unknown): void })
    | null = null;
  let lastMs = 0;

  return {
    play(open, { signal, onStart }) {
      current?.stop(new Error("Another segment started"));
      lastMs = 0;
      const audio = context();
      if (audio?.state !== "running") {
        return Promise.reject(new Error("Rendered speech needs the audio output primed at start"));
      }
      return new Promise<void>((resolve, reject) => {
        let parts: Part[] = []; // not yet played out, in order
        let iterator: AsyncIterator<Int16Array> | null = null;
        const source = new AbortController(); // also cut by a replacing segment
        let played = 0; // seconds played by parts that left `parts` or were paused
        let nextAt = -Infinity; // where the scheduled audio ends
        let paused = false;
        let ended = false; // the source has no more chunks
        let settled = false;
        let started = false;

        const playing = (part: Part, now: number) =>
          part.node === null
            ? 0
            : Math.min(Math.max(now - part.at, 0), part.buffer.duration - part.offset);
        const playedMs = () => {
          const now = audio.currentTime;
          return (played + parts.reduce((sum, part) => sum + playing(part, now), 0)) * 1000;
        };

        // Stops every scheduled node, keeping what each played.
        const halt = () => {
          const now = audio.currentTime;
          for (const part of parts) {
            if (part.node === null) continue;
            const heard = playing(part, now);
            played += heard;
            part.offset += heard;
            part.node.onended = null;
            part.node.stop();
            part.node = null;
          }
          parts = parts.filter((part) => part.offset < part.buffer.duration);
        };

        const finish = (error?: unknown) => {
          if (settled) return;
          halt();
          settled = true;
          signal.removeEventListener("abort", abort);
          lastMs = played * 1000;
          if (current === segment) current = null;
          if (error === undefined) return resolve();
          source.abort(error);
          if (!ended) close().catch(() => undefined); // the play rejects with `error` either way
          reject(error);
        };
        const abort = () => finish(signal.reason);
        const close = async () => iterator?.return?.(); // turns a throwing return() into a rejection

        const schedule = (part: Part) => {
          const now = audio.currentTime;
          // After an underrun the next chunk waits for the lead instead of starting late.
          const at = nextAt < now ? now + LEAD_SECONDS : nextAt;
          const node = audio.createBufferSource();
          node.buffer = part.buffer;
          node.connect(audio.destination);
          node.onended = () => {
            played += part.buffer.duration - part.offset;
            parts.splice(parts.indexOf(part), 1);
            if (ended && parts.length === 0) finish();
          };
          node.start(at, part.offset);
          part.node = node;
          part.at = at;
          nextAt = at + part.buffer.duration - part.offset;
          if (started) return;
          started = true;
          onStart?.((at - now + (audio.outputLatency || 0)) * 1000);
        };

        const segment = {
          stop: finish,
          pause() {
            if (paused) return;
            paused = true;
            halt();
          },
          resume() {
            if (!paused) return;
            paused = false;
            nextAt = -Infinity;
            try {
              for (const part of parts) schedule(part);
            } catch (error) {
              return finish(error);
            }
            if (ended && parts.length === 0) finish();
          },
          playedMs,
        };
        current = segment;
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) return abort();

        void (async () => {
          try {
            iterator = open(source.signal)[Symbol.asyncIterator]();
            for (;;) {
              const next = await iterator.next();
              if (settled) return;
              if (next.done) break;
              if (next.value.length === 0) continue;
              const part: Part = {
                buffer: toBuffer(audio, next.value),
                offset: 0,
                node: null,
                at: 0,
              };
              parts.push(part);
              if (!paused) schedule(part);
            }
            ended = true;
            if (parts.length === 0) finish();
          } catch (error) {
            finish(error);
          }
        })();
      });
    },
    pause: () => current?.pause(),
    resume: () => current?.resume(),
    playedMs: () => current?.playedMs() ?? lastMs,
  };
}
