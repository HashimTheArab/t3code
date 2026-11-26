import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  PCM_SAMPLE_RATE,
  type PcmSource,
  type SpeechVoice,
} from "@t3tools/client-runtime/voice-conversation";
import { getEnvironmentVoiceFile } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId, EnvironmentSpeechVoice } from "@t3tools/contracts";
import { PHONON_VOICE, type SpeechVoiceFile } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { m } from "../i18n/messages";
import { takeLock } from "./browserPcmCapture";
import { type PhononEngine, type PhononWorkerPort, startPhononEngine } from "./phononEngine";
import type { PhononFiles } from "./phononWorker";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

export const PHONON_BYTES = PHONON_VOICE.files.reduce((sum, file) => sum + file.size, 0);
const PHONON_MIN_REALTIME = 1.5;
const LOAD_MS = 30_000;
const PROBE_MS = 15_000; // the measurement, through its last frame
const STALL_MS = 10_000; // between frames of any segment
// Never played: the first synthesis on a loaded engine, timed to decide whether it keeps up.
const PROBE = "This short sentence measures how fast this device makes speech.";

export const PHONON_SLOW_KEY = "t3code:voice-phonon-slow:v1";
export const PhononSlowVerdict = Schema.NullOr(Schema.Struct({ realtime: Schema.Finite }));
const readSlowVerdict = () => readLocalStorageValue(PHONON_SLOW_KEY, null, PhononSlowVerdict);
/** Retry: the next conversation or Test voice measures again. */
export const clearPhononSlowVerdict = () =>
  writeLocalStorageValue(PHONON_SLOW_KEY, null, null, PhononSlowVerdict);

// A function returning v128.const 0: baseline SIMD, which Safari has without Relaxed SIMD.
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 22, 1, 20, 0, 253, 12, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 11,
]);
// One Relaxed SIMD instruction, from phonon-tts's simd.js (MIT OR Apache-2.0, Gradium).
const RELAXED_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 61, 1, 59, 0, 253, 12, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 253, 133, 2, 11,
]);
const validates = (module: Uint8Array) => {
  try {
    return typeof WebAssembly !== "undefined" && WebAssembly.validate(module);
  } catch {
    return false;
  }
};

/** Whether this page can run Phonon: a secure context with workers, SIMD, Cache Storage and Web Locks. */
export function phononRunnable(): boolean {
  return (
    globalThis.isSecureContext === true &&
    typeof Worker !== "undefined" &&
    typeof caches !== "undefined" &&
    typeof navigator !== "undefined" &&
    navigator.locks !== undefined &&
    validates(SIMD_PROBE)
  );
}

const isEnglish = (language: string) =>
  language.replace(/_/g, "-").toLowerCase().split("-")[0] === "en";

/** Whether Phonon speaks this sound: the Automatic voice in English. */
export const phononSpeaks = (voice: SpeechVoice) => voice.id === null && isEnglish(voice.language);

/** Whether an environment serves the exact release this client verifies. */
export const servesPhononRelease = (voice: EnvironmentSpeechVoice) =>
  voice.id === PHONON_VOICE.id &&
  voice.files.length === PHONON_VOICE.files.length &&
  PHONON_VOICE.files.every((file) => voice.files.some(({ sha256 }) => sha256 === file.sha256));

/** Phonon cannot speak here; `reason` is shown, and is null when nothing needs explaining. */
export class PhononUnavailable extends Schema.TaggedError<PhononUnavailable>()(
  "PhononUnavailable",
  { reason: Schema.NullOr(Schema.String) },
) {
  override get message(): string {
    return this.reason ?? "Phonon is not on this device";
  }
}

export const phononNotEnglishReason = () =>
  m(msg("Phonon speaks English only, so replies use a device voice."));
const slowReason = (realtime: number) =>
  m(
    msg("Phonon is too slow on this device ({factor}× real time), so replies use a device voice.", {
      factor: realtime.toFixed(1),
    }),
  );

const isPhononUnavailable = Schema.is(PhononUnavailable);

/** The notice for a failure that sent speech to the device voice, or null for none. */
export const phononFallbackReason = (error: unknown) =>
  isPhononUnavailable(error)
    ? error.reason
    : m(msg("Phonon stopped, so replies use a device voice."));

const cacheKey = (sha256: string) => `https://t3code-voice.invalid/${sha256}`; // never fetched
const sha256Hex = async (bytes: BufferSource) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function toPcm16(samples: Float32Array) {
  const pcm = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index++) {
    const sample = Math.max(-1, Math.min(1, samples[index]!));
    pcm[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return pcm;
}

export interface PhononJob {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly phase: "environment" | "device";
  readonly copied: number; // bytes on this device, during the device phase
  cancel(): void;
}

export interface PhononDevice {
  readonly stored: number | null; // release files on this device; null until read
  readonly job: PhononJob | null;
}

export interface PhononDeps {
  readonly files: readonly SpeechVoiceFile[]; // the release, in the worker's file order
  readonly worker: () => PhononWorkerPort;
  timer(ms: number, run: () => void): () => void;
  readonly cacheName: string;
  readonly lockName: string; // shared while speaking, exclusive while the copy changes
}

interface LoadedEntry {
  readonly loaded: Promise<PhononEngine>;
  verdict: Promise<void> | null;
}

/** Phonon in this page: the device copy, one engine kept between conversations, and its gate. */
export function createPhononVoice(deps: PhononDeps) {
  const { files } = deps;
  const listeners = new Set<() => void>();
  let device: PhononDevice = { stored: null, job: null };
  let entry: LoadedEntry | null = null;
  let conversationPlaying = false;
  let preview: AbortController | null = null;

  const setDevice = (next: Partial<PhononDevice>) => {
    device = { ...device, ...next };
    for (const listener of listeners) listener();
  };
  const openCache = () => caches.open(deps.cacheName);
  const storedFiles = async () => {
    const cache = await openCache();
    const hits = await Promise.all(files.map((file) => cache.match(cacheKey(file.sha256))));
    return hits.filter(Boolean).length;
  };
  const refresh = async () => {
    const stored = await storedFiles().catch(() => 0);
    setDevice({ stored });
    return stored;
  };
  const exclusive = async () => {
    const lock = await takeLock(
      navigator.locks,
      deps.lockName,
      "exclusive",
      new AbortController().signal,
    );
    if (lock === null) {
      throw new PhononUnavailable({
        reason: m(msg("Phonon is in use in another window or conversation.")),
      });
    }
    return lock;
  };

  async function loadEngine(): Promise<PhononEngine> {
    const cache = await openCache();
    const bytes = await Promise.all(
      files.map(async (file) => {
        const stored = await cache.match(cacheKey(file.sha256));
        if (!stored) throw new PhononUnavailable({ reason: null });
        const data = await stored.arrayBuffer();
        if (data.byteLength === file.size && (await sha256Hex(data)) === file.sha256) return data;
        await cache.delete(cacheKey(file.sha256));
        void refresh();
        throw new PhononUnavailable({
          reason: m(
            msg(
              "The Phonon copy on this device is damaged, so replies use a device voice. Download it again in Settings.",
            ),
          ),
        });
      }),
    );
    try {
      return await startPhononEngine(bytes as unknown as PhononFiles, {
        worker: deps.worker,
        relaxedSimd: validates(RELAXED_SIMD_PROBE),
        timer: deps.timer,
        loadMs: LOAD_MS,
        stallMs: STALL_MS,
      });
    } catch {
      throw new PhononUnavailable({
        reason: m(msg("Phonon did not start, so replies use a device voice.")),
      });
    }
  }

  function engine(): LoadedEntry {
    if (entry !== null) return entry;
    const next: LoadedEntry = { loaded: loadEngine(), verdict: null };
    const forget = () => {
      if (entry === next) entry = null;
    };
    next.loaded.then((loaded) => loaded.dead.then(forget), forget);
    entry = next;
    return next;
  }

  function disposeEngine() {
    const current = entry;
    entry = null;
    void current?.loaded.then(
      (loaded) => loaded.dispose(),
      () => undefined,
    );
  }

  // Every request waits for this; it is measured once per loaded engine.
  function verdict(current: LoadedEntry) {
    current.verdict ??= current.loaded.then(async (loaded) => {
      let timedOut = false;
      const unwatch = deps.timer(PROBE_MS, () => {
        timedOut = true;
        loaded.dispose();
      });
      try {
        const { chunks, stats } = loaded.speak(PROBE, new AbortController().signal);
        for await (const _chunk of chunks);
        const { samples, totalMs } = await stats;
        const realtime = samples / PCM_SAMPLE_RATE / (totalMs / 1000);
        if (realtime >= PHONON_MIN_REALTIME) return;
        writeLocalStorageValue(PHONON_SLOW_KEY, { realtime }, null, PhononSlowVerdict);
        disposeEngine();
        throw new PhononUnavailable({ reason: slowReason(realtime) });
      } catch (error) {
        if (isPhononUnavailable(error)) throw error;
        throw new PhononUnavailable({
          reason: timedOut
            ? m(msg("Phonon did not start, so replies use a device voice."))
            : phononFallbackReason(error),
        });
      } finally {
        unwatch();
      }
    });
    return current.verdict;
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    device: () => device,
    refresh,

    /**
     * Opens Phonon for one conversation or Test voice and starts loading it at once. It holds the
     * shared lock until `signal` aborts, so the copy cannot change under it.
     */
    open(signal: AbortSignal) {
      const ready = (async () => {
        const slow = readSlowVerdict();
        if (slow !== null) throw new PhononUnavailable({ reason: slowReason(slow.realtime) });
        const lock = await takeLock(navigator.locks, deps.lockName, "shared", signal);
        if (lock === null) {
          throw new PhononUnavailable({
            reason: m(
              msg("Phonon is being updated in another window, so replies use a device voice."),
            ),
          });
        }
        signal.addEventListener("abort", () => lock.release(), { once: true });
        if ((await refresh()) < files.length) {
          disposeEngine();
          throw new PhononUnavailable({ reason: null });
        }
        const current = engine();
        await current.loaded; // a load failure shows when the conversation starts
        return current;
      })();
      ready.catch(() => undefined);
      const source: PcmSource = {
        async *stream(segment, { signal: segmentSignal }) {
          const current = await abortable(ready, segmentSignal);
          await abortable(verdict(current), segmentSignal);
          const loaded = await current.loaded;
          for await (const samples of loaded.speak(segment, segmentSignal).chunks) {
            yield toPcm16(samples);
          }
        },
      };
      return {
        source,
        ready,
        /** Measures early, at speech onset, so the first reply does not wait for it. */
        prime() {
          void ready.then(verdict).catch(() => undefined);
        },
      };
    },

    /** Copies the release from `prepared` after `environment` installs it there, if it must. */
    async download(input: {
      readonly prepared: PreparedConnection;
      readonly label: string;
      /** Downloads to the environment; resolves whether the voice ended up installed there. */
      readonly environment: (() => Promise<boolean>) | null;
      readonly cancelEnvironment: () => void;
    }) {
      if (device.job !== null) return;
      const abort = new AbortController();
      let job: PhononJob = {
        environmentId: input.prepared.environmentId,
        label: input.label,
        phase: input.environment ? "environment" : "device",
        copied: 0,
        cancel() {
          if (abort.signal.aborted) return;
          abort.abort();
          if (job.phase === "environment") input.cancelEnvironment();
        },
      };
      const update = (next: Partial<PhononJob>) => {
        job = { ...job, ...next };
        setDevice({ job });
      };
      setDevice({ job });
      try {
        if (input.environment && !(await input.environment())) return;
        if (abort.signal.aborted) return;
        update({ phase: "device" });
        const lock = await exclusive();
        try {
          const cache = await openCache();
          let before = 0;
          for (const file of files) {
            abort.signal.throwIfAborted();
            if (!(await cache.match(cacheKey(file.sha256)))) {
              const bytes = await runEnvironmentSpeech(
                getEnvironmentVoiceFile(input.prepared, file.sha256, file.size, (received) =>
                  update({ copied: before + received }),
                ),
                { signal: abort.signal },
              );
              if (
                bytes === null ||
                bytes.byteLength !== file.size ||
                (await sha256Hex(bytes)) !== file.sha256
              ) {
                throw new Error(
                  m(
                    msg(
                      "{environment} served a Phonon file that does not match this release, so it was not kept.",
                      { environment: input.label },
                    ),
                  ),
                );
              }
              abort.signal.throwIfAborted();
              await cache.put(cacheKey(file.sha256), new Response(bytes));
            }
            before += file.size;
            update({ copied: before });
          }
        } finally {
          lock.release();
        }
      } catch (error) {
        if (!abort.signal.aborted) throw error;
      } finally {
        setDevice({ job: null });
        void refresh();
      }
    },

    /** Deletes this device's copy and its idle engine; refused while anything speaks with it. */
    async remove() {
      const lock = await exclusive();
      try {
        disposeEngine();
        await caches.delete(deps.cacheName);
      } finally {
        lock.release();
        void refresh();
      }
    },

    /** The conversation owns the page's player: a preview stops and none starts until release. */
    claimPlayback() {
      conversationPlaying = true;
      preview?.abort();
      return () => {
        conversationPlaying = false;
      };
    },
    /** A Test voice playback's signal, or null while a conversation plays. */
    startPreview() {
      if (conversationPlaying) return null;
      preview?.abort();
      const controller = new AbortController();
      preview = controller;
      return controller;
    },
  };
}

export type PhononVoice = ReturnType<typeof createPhononVoice>;

export const phonon: PhononVoice = createPhononVoice({
  files: PHONON_VOICE.files,
  worker: () =>
    new Worker(new URL("./phonon.worker.ts", import.meta.url), {
      type: "module",
      name: "phonon",
    }) as unknown as PhononWorkerPort,
  timer: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
  cacheName: "t3code-voice-files-v1",
  lockName: "t3code:voice-phonon",
});

// Read once at load so a conversation can tell, inside its start gesture, whether a copy is here.
if (phononRunnable()) void phonon.refresh();
