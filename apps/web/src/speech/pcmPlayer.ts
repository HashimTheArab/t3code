import { PCM_SAMPLE_RATE, type PcmPlayer } from "@t3tools/client-runtime/voice-conversation";

import { notificationAudioContext } from "../threadNotifications";

// Room for the main thread to start a node on time: before the first chunk and after an underrun.
const LEAD_SECONDS = 0.03;
const DUCKED_GAIN = 0.25; // about -12 dB: the reply stays audible under the user's voice
// Exponential approach time constants: short enough to duck at once, long enough not to click.
const DUCK_SECONDS = 0.015;
const RESTORE_SECONDS = 0.06;

interface Part {
  readonly duration: number; // seconds
  readonly node: AudioBufferSourceNode;
  readonly at: number; // when the node starts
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
 * `onFirstAudio` runs as each segment's audio starts.
 */
export function createPcmPlayer(
  context: () => AudioContext | undefined = notificationAudioContext,
  onFirstAudio?: () => void,
): PcmPlayer {
  // The segment playing, or the last one; stopping a settled segment does nothing.
  let segment: (Pick<PcmPlayer, "playedMs" | "heard"> & { stop(reason: unknown): void }) | null =
    null;
  let ducked = false;
  let volume: { readonly audio: AudioContext; readonly gain: GainNode } | null = null;

  // Every node plays through one gain per context, so a duck reaches what plays next too.
  const output = (audio: AudioContext) => {
    if (volume?.audio !== audio) {
      const gain = audio.createGain();
      gain.gain.value = ducked ? DUCKED_GAIN : 1;
      gain.connect(audio.destination);
      volume = { audio, gain };
    }
    return volume.gain;
  };

  return {
    play(open, { signal, onStart }) {
      segment?.stop(new Error("Another segment started"));
      segment = null;
      const audio = context();
      if (audio?.state !== "running") {
        return Promise.reject(new Error("Rendered speech needs the audio output primed at start"));
      }
      return new Promise<void>((resolve, reject) => {
        let parts: Part[] = []; // not yet played out, in order
        let iterator: AsyncIterator<Int16Array> | null = null;
        const source = new AbortController(); // also cut by a replacing segment
        let played = 0; // seconds played by parts that left `parts`
        let length = 0; // seconds scheduled
        let nextAt = -Infinity; // where the scheduled audio ends
        let ended = false; // the source has no more chunks
        let settled = false;
        let started = false;

        const playing = (part: Part, now: number) =>
          Math.min(Math.max(now - part.at, 0), part.duration);
        const playedMs = () => {
          const now = audio.currentTime;
          return (played + parts.reduce((sum, part) => sum + playing(part, now), 0)) * 1000;
        };
        // Audio still in the output pipeline has played but not yet been heard.
        const heard = () => {
          if (!ended || length === 0) return undefined;
          const heardMs = playedMs() - (audio.outputLatency || 0) * 1000;
          return Math.min(1, Math.max(0, heardMs / (length * 1000)));
        };

        // Stops every scheduled node, keeping what each played.
        const halt = () => {
          const now = audio.currentTime;
          for (const part of parts) {
            played += playing(part, now);
            part.node.onended = null;
            part.node.stop();
          }
          parts = [];
        };

        const finish = (error?: unknown) => {
          if (settled) return;
          halt();
          settled = true;
          signal.removeEventListener("abort", abort);
          if (error === undefined) return resolve();
          source.abort(error);
          if (!ended) close().catch(() => undefined); // the play rejects with `error` either way
          reject(error);
        };
        const abort = () => finish(signal.reason);
        const close = async () => iterator?.return?.(); // turns a throwing return() into a rejection

        const schedule = (buffer: AudioBuffer) => {
          const now = audio.currentTime;
          // After an underrun the next chunk waits for the lead instead of starting late.
          const at = nextAt < now ? now + LEAD_SECONDS : nextAt;
          const node = audio.createBufferSource();
          node.buffer = buffer;
          node.connect(output(audio));
          const part: Part = { duration: buffer.duration, node, at };
          node.onended = () => {
            played += part.duration;
            parts.splice(parts.indexOf(part), 1);
            if (ended && parts.length === 0) finish();
          };
          node.start(at);
          parts.push(part);
          nextAt = at + buffer.duration;
          length += buffer.duration;
          if (started) return;
          started = true;
          onFirstAudio?.();
          onStart?.((at - now + (audio.outputLatency || 0)) * 1000);
        };

        segment = { stop: finish, playedMs, heard };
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
              schedule(toBuffer(audio, next.value));
            }
            ended = true;
            if (parts.length === 0) finish();
          } catch (error) {
            finish(error);
          }
        })();
      });
    },
    duck(on) {
      ducked = on;
      if (!volume) return;
      volume.gain.gain.setTargetAtTime(
        on ? DUCKED_GAIN : 1,
        volume.audio.currentTime,
        on ? DUCK_SECONDS : RESTORE_SECONDS,
      );
    },
    playedMs: () => segment?.playedMs() ?? 0,
    heard: () => segment?.heard(),
  };
}
