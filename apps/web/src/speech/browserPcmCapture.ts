import {
  type ConversationCapture,
  createOnsetGate,
  type EnergyFrame,
  type Utterance,
  type UtteranceCut,
  type UtteranceListener,
  type UtteranceStart,
} from "@t3tools/client-runtime/voice-conversation";
import {
  type openSpeechStream,
  type SpeechStreamEndpointing,
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceRecorder,
  type VoiceStreamingSession,
  type VoiceInputErrorCode,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import * as Schema from "effect/Schema";
import { type MicrophoneProcessing, requestMicrophone } from "./requestMicrophone";
import type { ListenCommand, ListenMessage } from "./pcmWorklet";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { msg } from "gt-react";
import { m } from "../i18n/messages";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

// An unanswered prompt rejects at once on abort; a stream granted later is stopped.
function awaitMicrophone(
  microphoneId: string,
  signal: AbortSignal,
  processing?: MicrophoneProcessing,
): Promise<MediaStream> {
  return new Promise<MediaStream>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    const permission = requestMicrophone(microphoneId, signal, processing);
    signal.addEventListener("abort", onAbort, { once: true });
    void permission.then(
      (media) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) media.getTracks().forEach((track) => track.stop());
        else resolve(media);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

type PreparedBrowserTranscription = PreparedVoiceTranscription & {
  readonly streaming?: VoiceStreamingSession & { readonly feed: (pcm: Float32Array) => void };
};

export function createBrowserPcmCapture(
  input: {
    readonly getMicrophoneId: () => string | Promise<string>;
    readonly onLevel: (level: number) => void;
    readonly onDurationLimit: () => void;
    readonly onError: (message: string, code?: VoiceInputErrorCode) => void;
  },
  prepare: (
    options: VoiceTranscriptionOptions,
    canStream: () => boolean,
  ) => Promise<PreparedBrowserTranscription>,
) {
  let stream: MediaStream | undefined;
  let recordingUri: string | null = null;
  let chunks: Float32Array<ArrayBuffer>[] = [];
  let audioContext: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let durationTimer: ReturnType<typeof setTimeout> | undefined;
  let signal: AbortSignal | undefined;
  let stopAcceptingAudio: (() => void) | undefined;
  let feed: ((pcm: Float32Array) => void) | undefined;
  let stopped:
    | { readonly resolve: () => void; readonly reject: (error: Error) => void }
    | undefined;

  const cleanupCapture = () => {
    if (durationTimer) clearTimeout(durationTimer);
    durationTimer = undefined;
    worklet?.disconnect();
    worklet?.port.close();
    worklet = undefined;
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    void audioContext?.close();
    audioContext = undefined;
    stopped?.resolve();
    stopped = undefined;
    chunks = [];
    stopAcceptingAudio?.();
    stopAcceptingAudio = undefined;
    feed = undefined;
    input.onLevel(0);
  };

  const recorder: VoiceRecorder = {
    get uri() {
      return recordingUri;
    },
    prepareToRecordAsync: async () => {
      const captureSignal = signal;
      if (!captureSignal) throw new Error(m(msg("Voice transcription is not prepared.")));
      captureSignal.throwIfAborted();
      if (recordingUri) URL.revokeObjectURL(recordingUri);
      recordingUri = null;
      chunks = [];
      const microphoneId = await input.getMicrophoneId();
      captureSignal.throwIfAborted();
      const captured = await awaitMicrophone(microphoneId, captureSignal);
      if (captureSignal.aborted) {
        captured.getTracks().forEach((track) => track.stop());
        captureSignal.throwIfAborted();
      }
      stream = captured;
      try {
        const context = new AudioContext();
        audioContext = context;
        await context.audioWorklet.addModule(workletUrl);
        captureSignal.throwIfAborted();
        const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
        worklet = node;
        node.port.onmessage = ({
          data,
        }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped" | "limit">) => {
          if (captureSignal.aborted) return;
          if (data === "stopped") {
            stopped?.resolve();
            return;
          }
          if (data === "limit") {
            input.onDurationLimit();
            return;
          }
          if (typeof data === "number") {
            input.onLevel(data);
            return;
          }
          if (feed) feed(data);
          else chunks.push(data);
        };
        node.onprocessorerror = () => {
          stopped?.reject(new Error(m(msg("Microphone processing failed."))));
          input.onError(m(msg("Microphone processing failed.")), "microphone-failed");
        };
        for (const track of captured.getTracks())
          track.addEventListener(
            "ended",
            () => input.onError(m(msg("The microphone disconnected.")), "microphone-disconnected"),
            {
              once: true,
            },
          );
        context.createMediaStreamSource(captured).connect(node);
        // The processor emits silence, keeping the graph active without microphone playback.
        node.connect(context.destination);
        await context.resume();
        captureSignal.throwIfAborted();
      } catch (error) {
        cleanupCapture();
        throw error;
      }
    },
    record: ({ forDuration }) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet?.port.postMessage("start");
      durationTimer = setTimeout(input.onDurationLimit, forDuration * 1_000);
    },
    stop: async () => {
      if (!worklet) return;
      if (signal?.aborted) {
        cleanupCapture();
        return;
      }
      const pending = new Promise<void>((resolve, reject) => {
        stopped = { resolve, reject };
      });
      const timeout = setTimeout(
        () => stopped?.reject(new Error(m(msg("Microphone capture did not stop.")))),
        5_000,
      );
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet.port.postMessage("stop");
      try {
        await pending;
        if (!feed && chunks.length) {
          const blob = new Blob(chunks, { type: "application/octet-stream" });
          recordingUri = URL.createObjectURL(blob);
        }
      } finally {
        clearTimeout(timeout);
        cleanupCapture();
      }
    },
  };

  return {
    recorder,
    cancelRecording: cleanupCapture,
    deleteRecording: (uri: string) => {
      URL.revokeObjectURL(uri);
      if (recordingUri === uri) recordingUri = null;
    },
    transcriber: {
      prepare: async (options: VoiceTranscriptionOptions): Promise<PreparedVoiceTranscription> => {
        signal = options.signal;
        let acceptingAudio = true;
        stopAcceptingAudio = () => {
          acceptingAudio = false;
        };
        const canStream = () => acceptingAudio && !options.signal.aborted;
        let streaming: VoiceStreamingSession | undefined;
        let destination: PreparedBrowserTranscription | undefined;
        const pending = prepare(options, canStream)
          .then((prepared) => {
            options.signal.throwIfAborted();
            destination = prepared;
            if (canStream() && prepared.streaming) {
              streaming = prepared.streaming;
              feed = prepared.streaming.feed;
              for (const chunk of chunks) feed(chunk);
              chunks = [];
            }
            return prepared;
          })
          .catch((cause: unknown) => {
            const error = new VoiceTranscriptionError({
              code: "preparation-failed",
              message: isVoiceTranscriptionError(cause)
                ? cause.message
                : m(msg("Could not prepare voice transcription.")),
              cause,
            });
            if (canStream()) input.onError(error.message);
            throw error;
          });
        void pending.catch(() => {});
        return {
          get locale() {
            return destination?.locale ?? "auto";
          },
          get streaming() {
            return streaming;
          },
          async transcribe(uri, transcriptionOptions) {
            const prepared = await pending;
            return prepared.transcribe(uri, transcriptionOptions);
          },
        };
      },
    },
  };
}

const LISTEN_RATE = 16_000;
const PROCESSING: MicrophoneProcessing = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};
const ENERGY_FRAMES = 64; // ~1.3 s of ticks: covers the worklet's PCM pre-roll
const CLOCK_WINDOW_MS = 2_000;

/** R10a's energy endpoint over the same ticks, used where no server endpointer runs. */
export interface FallbackEndpoint {
  push(
    frame: EnergyFrame,
  ):
    | { readonly kind: "speech" }
    | { readonly kind: "end"; readonly endSample: number; readonly voicedMs: number }
    | null;
}

type ConversationStream = ReturnType<typeof openSpeechStream>;

/** Where one utterance is transcribed, resolved when it is admitted. */
export interface ConversationDestination {
  readonly locale: string;
  /** Hands-free only: an endpointing `/ws/voice` stream on a fresh ticket. */
  readonly openStream?: (input: {
    readonly signal: AbortSignal;
    readonly canSend: () => boolean;
    readonly onError: (error: Error) => void;
    readonly endpointing: Omit<SpeechStreamEndpointing, "cloud">;
  }) => Promise<ConversationStream>;
  readonly transcribe: (
    pcm: Float32Array<ArrayBuffer>,
    signal: AbortSignal,
    canSend: () => boolean,
  ) => Promise<string>;
}

type Tick = Extract<ListenMessage, { t: "tick" }>;

interface OpenCapture {
  readonly abort: AbortController;
  readonly listener: Parameters<ConversationCapture["open"]>[0];
  readonly onset: ReturnType<typeof createOnsetGate>;
  media?: MediaStream;
  context?: AudioContext;
  node?: AudioWorkletNode;
  origin: number; // graph seconds of capture sample 0
  latency: number; // seconds from the microphone to the graph
  offset: number; // controller-clock seconds minus graph seconds, windowed minimum
  windowMin: number;
  previousMin: number;
  windowStart: number;
  fedGen: number;
}

interface ActiveUtterance {
  pcm(sample: number, pcm: Float32Array<ArrayBuffer>): void;
  ended(through: number): void;
  tick(tick: Tick, live: boolean): void;
  cancel(): void;
}

const cancelled = () =>
  new VoiceTranscriptionError({
    code: "cancelled",
    message: m(msg("Voice transcription was cancelled.")),
  });

/**
 * Conversation capture: listening runs the onset gate over worklet ticks and sends nothing; each
 * admitted utterance takes its audio from the pre-roll to its end, and only then reaches a
 * transcriber.
 */
export function createBrowserConversationCapture(input: {
  readonly getMicrophoneId: () => string | Promise<string>;
  readonly hasAudioConsent: () => boolean; // the grant bound when the conversation started
  /** Fires on any change that may revoke the grant, so a quiet utterance still stops at once. */
  readonly onConsentChange: (listener: () => void) => () => void;
  readonly onDeviceChange: () => void;
  readonly destination: (
    mode: "hands-free" | "held",
    signal: AbortSignal,
  ) => Promise<ConversationDestination>;
  readonly fallbackEndpoint: (fromSample: number) => FallbackEndpoint;
  /** The controller's monotonic clock in milliseconds; ticks and onsets are stamped on it. */
  readonly now?: () => number;
}): {
  readonly capture: ConversationCapture;
  readonly utterances: {
    open(start: UtteranceStart, listener: UtteranceListener): Utterance;
  };
} {
  const now = input.now ?? (() => performance.now());
  let session: OpenCapture | null = null;
  let gateOpen = false;
  let gen = 0;
  let nextId = 0;
  const active = new Map<number, ActiveUtterance>();
  // Ticks the onset gate saw since the last gen change: the energy of the PCM pre-roll.
  const energy = Array.from({ length: ENERGY_FRAMES }, () => ({ sample: 0, samples: 0, rms: 0 }));
  let energyCount = 0;

  const post = (command: ListenCommand) =>
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    session?.node?.port.postMessage(command);
  const bump = () => {
    gen++;
    energyCount = 0;
  };

  function observe(open: OpenCapture) {
    const at = now();
    const offset = at / 1000 - open.context!.currentTime;
    if (at - open.windowStart > CLOCK_WINDOW_MS) {
      open.previousMin = open.windowMin;
      open.windowMin = Infinity;
      open.windowStart = at;
    }
    open.windowMin = Math.min(open.windowMin, offset);
    open.offset = Math.min(open.previousMin, open.windowMin);
  }
  const atOf = (open: OpenCapture, sample: number) =>
    (open.origin + sample / LISTEN_RATE + open.offset - open.latency) * 1000;
  const sampleOf = (open: OpenCapture | null, at: number) =>
    open ? Math.round((at / 1000 - open.offset + open.latency - open.origin) * LISTEN_RATE) : 0;

  function receive(open: OpenCapture, message: ListenMessage) {
    observe(open);
    switch (message.t) {
      case "origin":
        open.origin = message.frame / open.context!.sampleRate;
        return;
      case "pcm":
        return active
          .get(message.id)
          ?.pcm(message.sample, message.pcm as Float32Array<ArrayBuffer>);
      case "ended":
        return active.get(message.id)?.ended(message.through);
      case "tick": {
        open.listener.frame(atOf(open, message.sample + message.samples));
        const live = message.live && message.gen === gen;
        const current = active.size ? [...active.values()] : [];
        if (live) {
          if (open.fedGen !== gen) {
            open.fedGen = gen;
            open.onset.reset();
          }
          const slot = energy[energyCount++ % ENERGY_FRAMES]!;
          slot.sample = message.sample;
          slot.samples = message.samples;
          slot.rms = message.rms;
          const onset = open.onset.push(message);
          if (onset) open.listener.onset({ ...onset, at: atOf(open, onset.onsetSample) });
        }
        for (const utterance of current) utterance.tick(message, live);
      }
    }
  }

  function teardown(open: OpenCapture) {
    open.abort.abort();
    for (const utterance of active.values()) utterance.cancel();
    navigator.mediaDevices.removeEventListener("devicechange", input.onDeviceChange);
    if (open.node) {
      open.node.port.onmessage = null;
      open.node.disconnect();
    }
    open.media?.getTracks().forEach((track) => track.stop());
    void open.context?.close().catch(() => undefined);
  }

  const capture: ConversationCapture = {
    async open(listener, { gated }) {
      if (session) teardown(session);
      const open: OpenCapture = {
        abort: new AbortController(),
        listener,
        onset: createOnsetGate(LISTEN_RATE),
        origin: 0,
        latency: 0,
        offset: 0,
        windowMin: Infinity,
        previousMin: Infinity,
        windowStart: -Infinity,
        fedGen: -1,
      };
      session = open;
      gateOpen = !gated;
      bump();
      const signal = open.abort.signal;
      try {
        const microphoneId = await input.getMicrophoneId();
        signal.throwIfAborted();
        open.media = await awaitMicrophone(microphoneId, signal, PROCESSING);
        // Chromium reports input latency; Safari and Firefox do not.
        const settings: MediaTrackSettings & { latency?: number } =
          open.media.getAudioTracks()[0]?.getSettings() ?? {};
        open.latency = settings.latency ?? 0;
        const context = new AudioContext();
        open.context = context;
        await context.audioWorklet.addModule(workletUrl);
        signal.throwIfAborted();
        const node = new AudioWorkletNode(context, "t3-pcm-capture", {
          channelCount: 1,
          processorOptions: { listen: true },
        });
        open.node = node;
        node.port.onmessage = ({ data }: MessageEvent<ListenMessage>) => receive(open, data);
        post({ t: "gate", open: gateOpen, gen });
        context.createMediaStreamSource(open.media).connect(node);
        // The processor emits silence, keeping the graph active without microphone playback.
        node.connect(context.destination);
        await context.resume();
        signal.throwIfAborted();
        navigator.mediaDevices.addEventListener("devicechange", input.onDeviceChange);
      } catch (error) {
        teardown(open);
        if (session === open) session = null;
        throw error;
      }
    },
    async close() {
      const open = session;
      session = null;
      if (open) teardown(open);
    },
    setGate(open) {
      gateOpen = open;
      bump();
      post({ t: "gate", open, gen });
    },
    cut() {
      bump();
      post({ t: "cut", gen });
    },
    rearm() {
      session?.onset.rearm();
    },
  };

  function open(start: UtteranceStart, listener: UtteranceListener): Utterance {
    const owner = session;
    const id = ++nextId;
    const handsFree = start.kind === "onset";
    const from = handsFree ? start.preRollStart : sampleOf(owner, start.at);
    const abort = new AbortController();
    const delivered = Promise.withResolvers<number>();
    void delivered.promise.catch(() => undefined);
    let done = false;
    let base: number | null = null; // the first delivered sample; server positions count from it
    let chunks: Array<{ readonly sample: number; pcm: Float32Array<ArrayBuffer> }> = [];
    let limit = from + (start.maxMs * LISTEN_RATE) / 1000; // nothing at or past it is kept
    let capped = false;
    let sealed: number | null = null;
    let destination: Promise<ConversationDestination> | null = null;
    let resolved: ConversationDestination | null = null;
    let socket: ConversationStream | null = null;
    let accepted = false;
    let batch = !handsFree; // records locally and uploads once
    let endpointed = false;
    let fallback = false;
    let uploading = false;
    const shadow = handsFree ? input.fallbackEndpoint(from) : null;
    let shadowSpeech = false;
    let shadowEnd: { readonly endSample: number; readonly voicedMs: number } | null = null;
    let replayed = from;

    const canSend = () => !done && input.hasAudioConsent();
    const send = (command: ListenCommand) => {
      if (session === owner) post(command);
    };
    const trim = () => {
      chunks = chunks.flatMap((chunk) =>
        chunk.sample >= limit
          ? []
          : [{ sample: chunk.sample, pcm: chunk.pcm.subarray(0, limit - chunk.sample) }],
      );
    };
    const feed = () => {
      if (!socket || !accepted || endpointed || batch) return;
      for (const chunk of chunks) socket.feed(chunk.pcm);
      chunks = [];
    };
    const finished = () => {
      done = true;
      unsubscribe();
      active.delete(id);
    };
    const cancel = () => {
      if (done) return;
      finished();
      abort.abort();
      socket?.cancel();
      chunks = [];
      send({ t: "end", id, through: -1 });
      delivered.reject(cancelled());
    };
    const fail = () => {
      if (done) return;
      cancel();
      listener.failed();
    };
    const checkConsent = () => {
      if (!done && !input.hasAudioConsent()) fail();
    };
    const unsubscribe = input.onConsentChange(checkConsent);

    // Ends a stream that lost its endpointer, or a batch recording, at the fallback's end.
    const fallbackEnd = () => {
      if (!shadowEnd || sealed !== null || done) return;
      limit = Math.min(limit, shadowEnd.endSample);
      trim();
      listener.endpoint(shadowEnd);
    };
    const enterFallback = () => {
      if (fallback) return;
      fallback = true;
      if (shadowSpeech) listener.speechStart();
      fallbackEnd();
    };
    const shadowPush = (frame: EnergyFrame) => {
      if (!shadow || frame.sample < replayed) return;
      replayed = frame.sample + frame.samples;
      const event = shadow.push(frame);
      if (event?.kind === "speech" && !shadowSpeech) {
        shadowSpeech = true;
        if (fallback) listener.speechStart();
      } else if (event?.kind === "end" && !shadowEnd) {
        shadowEnd = event;
        if (fallback) fallbackEnd();
      }
    };
    // Voiced evidence from before admission, so a late fallback still sees the whole phrase.
    for (let i = Math.max(0, energyCount - ENERGY_FRAMES); i < energyCount; i++) {
      const frame = energy[i % ENERGY_FRAMES]!;
      if (frame.sample + frame.samples > from) shadowPush(frame);
    }

    active.set(id, {
      pcm(sample, pcm) {
        if (done) return;
        base ??= sample;
        if (sample >= limit) return;
        chunks.push({ sample, pcm: pcm.subarray(0, limit - sample) });
        feed();
      },
      ended(through) {
        delivered.resolve(through);
      },
      tick(tick, live) {
        if (done) return;
        if (!input.hasAudioConsent()) return fail();
        if (sealed === null && !capped && tick.sample + tick.samples >= limit) {
          capped = true;
          listener.capped({ endSample: limit });
          return;
        }
        if (live) shadowPush(tick);
      },
      cancel,
    });
    send({ t: "begin", id, from });

    const seal = (cut: UtteranceCut) => {
      if (sealed !== null || done) return;
      sealed = "sample" in cut ? cut.sample : sampleOf(owner, cut.at);
      limit = Math.min(limit, sealed);
      trim();
      // Queued audio past the cut never leaves; what already left the environment discards.
      if (socket && accepted && !endpointed && base !== null) socket.trim(sealed - base);
      send({ t: "end", id, through: sealed });
    };

    return {
      async stream() {
        if (done) throw cancelled();
        destination ??= input.destination(handsFree ? "hands-free" : "held", abort.signal);
        resolved = await destination;
        if (done) throw cancelled();
        if (batch || !resolved.openStream) {
          batch = true;
          if (handsFree) enterFallback();
          return "ok";
        }
        socket?.cancel();
        socket = null;
        const ready = Promise.withResolvers<"ok" | "busy">();
        let isReady = false;
        const attempt = await resolved.openStream({
          signal: abort.signal,
          canSend,
          onError(error) {
            if (isReady) return fail();
            const code = isVoiceTranscriptionError(error) ? error.code : null;
            if (code === "busy") return ready.resolve("busy");
            // An environment that cannot endpoint this stream: no audio has left, so batch it.
            if (code === "unavailable") {
              socket = null;
              batch = true;
              enterFallback();
              return ready.resolve("ok");
            }
            ready.reject(error);
          },
          endpointing: {
            onReady(enabled) {
              isReady = true;
              // Without Silero no audio is sent: the fallback ends a local recording instead.
              if (!enabled) {
                socket?.cancel();
                socket = null;
                batch = true;
                enterFallback();
              } else {
                accepted = true;
                feed();
              }
              ready.resolve("ok");
            },
            onSpeechStart: () => listener.speechStart(),
            onEndpoint({ endSample, voicedMs }) {
              endpointed = true;
              chunks = [];
              listener.endpoint({ endSample: (base ?? from) + endSample, voicedMs });
            },
            onNoSpeech: () => listener.noSpeech(),
            onEndpointingLost: enterFallback,
          },
        });
        if (done) {
          attempt.cancel();
          throw cancelled();
        }
        socket = attempt;
        return ready.promise;
      },
      seal,
      async end(cut) {
        seal(cut);
        try {
          const through = Math.min(sealed!, await delivered.promise);
          const target = resolved;
          if (done || !target) throw cancelled();
          let text = "";
          if (socket && !batch) {
            feed();
            if (base === null) socket.cancel();
            else text = await socket.finish();
          } else if (base !== null && through > base) {
            const pcm = new Float32Array(through - base);
            for (const chunk of chunks)
              if (chunk.sample < through)
                pcm.set(chunk.pcm.subarray(0, through - chunk.sample), chunk.sample - base);
            chunks = [];
            if (!canSend()) throw cancelled();
            uploading = true;
            text = await target.transcribe(pcm, abort.signal, canSend);
          }
          // The grant may have changed while the transcriber worked with no tick in between.
          if (!canSend()) throw cancelled();
          return { text, endSample: through, language: target.locale };
        } finally {
          finished();
        }
      },
      mute() {
        if (done) return true;
        if (uploading || socket?.dispatched()) return false;
        cancel();
        return true;
      },
      cancel,
    };
  }

  return { capture, utterances: { open } };
}
