import {
  type ConversationCapture,
  createFallbackEndpoint,
  createOnsetGate,
  type EnergyFrame,
  type FallbackEndpoint,
  type Utterance,
  type UtteranceCut,
  type UtteranceListener,
  type UtteranceStart,
} from "@t3tools/client-runtime/voice-conversation";
import {
  type openSpeechStream,
  type SpeechStreamEndpointing,
  VoiceBusyError,
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceRecorder,
  type VoiceStreamingSession,
  type VoiceInputErrorCode,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import * as Schema from "effect/Schema";
import { requestMicrophone } from "./requestMicrophone";
import type { ListenCommand, ListenMessage } from "./pcmWorklet";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { msg } from "gt-react";
import { m } from "../i18n/messages";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

interface VoiceLock {
  readonly release: () => void;
}

// The origin's one voice lock, taken before any microphone without waiting: null without Web
// Locks, and a grant that lands after `signal` aborted is never kept.
async function takeVoiceLock(signal: AbortSignal): Promise<VoiceLock | null> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks === undefined) return null;
  const granted = Promise.withResolvers<VoiceLock | null>();
  locks
    .request("t3code:voice", { ifAvailable: true }, (lock) => {
      if (lock === null) return granted.resolve(null);
      const held = Promise.withResolvers<void>();
      granted.resolve({ release: () => held.resolve() });
      return held.promise;
    })
    .catch(granted.reject);
  const lock = await granted.promise;
  if (lock === null) throw new VoiceBusyError();
  if (signal.aborted) {
    lock.release();
    signal.throwIfAborted();
  }
  return lock;
}

// An unanswered prompt rejects at once on abort; a stream granted later is stopped.
function awaitMicrophone(
  microphoneId: string,
  signal: AbortSignal,
  processing?: MediaTrackConstraints,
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
  let voiceLock: VoiceLock | null = null; // held from the microphone request until cleanup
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
    voiceLock?.release();
    voiceLock = null;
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
      voiceLock?.release();
      voiceLock = await takeVoiceLock(captureSignal);
      let captured: MediaStream;
      try {
        const microphoneId = await input.getMicrophoneId();
        captureSignal.throwIfAborted();
        captured = await awaitMicrophone(microphoneId, captureSignal);
      } catch (error) {
        cleanupCapture(); // a microphone that never opened keeps no lock
        throw error;
      }
      if (captureSignal.aborted) {
        captured.getTracks().forEach((track) => track.stop());
        cleanupCapture();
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
// Stated explicitly: browser defaults differ, and so would the onset gate's levels.
const PROCESSING = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
} satisfies MediaTrackConstraints;
const ENERGY_FRAMES = 64; // ~1.3 s of ticks: covers the worklet's PCM pre-roll
const CLOCK_WINDOW_MS = 2_000;
const UPLOAD_BUSY_RETRY_MS = 250;
const UPLOAD_BUSY_RETRIES = 8;

type ConversationStream = ReturnType<typeof openSpeechStream>;

/** Where one utterance is transcribed, resolved when it is admitted. */
export interface ConversationDestination {
  readonly locale: string;
  /** Hands-free only: an endpointing `/ws/voice` stream on a fresh ticket. */
  readonly openStream?: (
    input: Pick<Parameters<typeof openSpeechStream>[0], "signal" | "canSend" | "onError"> & {
      readonly endpointing: Omit<SpeechStreamEndpointing, "cloud">;
    },
  ) => Promise<ConversationStream>;
  /** `pcm`: 16 kHz float samples as bytes. */
  readonly transcribe: (
    pcm: Uint8Array,
    signal: AbortSignal,
    canSend: () => boolean,
  ) => Promise<string>;
  /** A host from before the server's slot wait: it refuses a busy slot at once, so busy is retried. */
  readonly refusesBusyAtOnce?: boolean;
}

type Tick = Extract<ListenMessage, { t: "tick" }>;

/** One open microphone and audio graph, with the clock that maps its samples to controller time. */
class OpenCapture {
  readonly abort = new AbortController();
  readonly onset = createOnsetGate(LISTEN_RATE);
  lock: VoiceLock | null = null;
  media?: MediaStream;
  context?: AudioContext;
  node?: AudioWorkletNode;
  origin = 0; // graph seconds of capture sample 0
  latency = 0; // seconds from the microphone to the graph
  private offset = 0; // controller-clock seconds minus graph seconds: the minimum of `mins`
  private mins = [Infinity, Infinity]; // per CLOCK_WINDOW_MS window: previous, current
  private windowStart = -Infinity;
  clocked = false; // the graph reported its origin, so samples map to controller time
  floor = 0; // audio before this sample was captured while gated or before a cut
  floorAt: number | null = null; // a floor marked before the clock existed, in controller ms

  constructor(
    readonly listener: Parameters<ConversationCapture["open"]>[0],
    readonly onDeviceChange: () => void, // this capture's own registration
  ) {}

  // A late delivery only raises `now - currentTime`, so the windowed minimum tracks capture time.
  observe(at: number) {
    if (at - this.windowStart > CLOCK_WINDOW_MS) {
      this.mins = [this.mins[1]!, Infinity];
      this.windowStart = at;
    }
    this.mins[1] = Math.min(this.mins[1]!, at / 1000 - this.context!.currentTime);
    this.offset = Math.min(...this.mins);
  }
  atOf(sample: number) {
    return (this.origin + sample / LISTEN_RATE + this.offset - this.latency) * 1000;
  }
  sampleOf(at: number) {
    return Math.round((at / 1000 - this.offset + this.latency - this.origin) * LISTEN_RATE);
  }
}

interface ActiveUtterance extends Utterance {
  readonly id: number;
  readonly owner: OpenCapture | null;
  pcm(sample: number, pcm: Float32Array<ArrayBuffer>): void;
  ended(through: number): void;
  tick(tick: Tick, live: boolean): void;
}

const cancelled = () =>
  new VoiceTranscriptionError({
    code: "cancelled",
    message: m(msg("Voice transcription was cancelled.")),
  });

/** Listening runs the onset gate and sends nothing; only an admitted utterance's audio leaves. */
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
  /** Seeded with the onset gate's floor in dBFS when the utterance opens. */
  readonly fallbackEndpoint?: (fromSample: number, floorDb: number) => FallbackEndpoint;
  /** The controller's monotonic clock in milliseconds; ticks and onsets are stamped on it. */
  readonly now?: () => number;
  readonly onLevel?: (rms: number) => void; // each frame's raw RMS, gated or not
}) {
  const now = input.now ?? (() => performance.now());
  const fallbackEndpoint =
    input.fallbackEndpoint ??
    ((from: number, floorDb: number) => createFallbackEndpoint(LISTEN_RATE, from, floorDb));
  let session: OpenCapture | null = null;
  let gateOpen = false;
  let gen = 0;
  let nextId = 0;
  let active: ActiveUtterance | null = null; // the controller admits one utterance at a time
  const energy: Tick[] = []; // ticks the onset gate saw since the last gen change: the pre-roll's

  const post = (command: ListenCommand) =>
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    session?.node?.port.postMessage(command);
  const bump = () => {
    gen++;
    energy.length = 0;
    session?.onset.reset();
  };

  function receive(open: OpenCapture, message: ListenMessage) {
    open.observe(now());
    switch (message.t) {
      case "origin":
        open.origin = message.frame / open.context!.sampleRate;
        open.clocked = true;
        if (open.floorAt !== null) open.floor = open.sampleOf(open.floorAt);
        return;
      case "pcm":
        if (active?.id === message.id)
          active.pcm(message.sample, message.pcm as Float32Array<ArrayBuffer>);
        return;
      case "ended":
        if (active?.id === message.id) active.ended(message.through);
        return;
      case "tick": {
        open.listener.frame(open.atOf(message.sample + message.samples));
        input.onLevel?.(message.rms);
        // A latent microphone delivers audio heard before the last unmute or cut after it.
        const live = message.live && message.gen === gen && message.sample >= open.floor;
        if (live) {
          if (energy.push(message) > ENERGY_FRAMES) energy.shift();
          const onset = open.onset.push(message);
          if (onset) open.listener.onset(onset);
        }
        active?.tick(message, live);
      }
    }
  }

  function teardown(open: OpenCapture) {
    open.lock?.release(); // also a lock assigned after an earlier teardown aborted its open
    if (open.abort.signal.aborted) return;
    open.abort.abort();
    if (active?.owner === open) active.cancel();
    navigator.mediaDevices.removeEventListener("devicechange", open.onDeviceChange);
    if (open.node) {
      open.node.port.onmessage = null;
      open.node.disconnect();
    }
    open.media?.getTracks().forEach((track) => track.stop());
    void open.context?.close().catch(() => undefined);
  }

  // Frames are due once the microphone is granted; the controller's deadline bounds this.
  async function startGraph(open: OpenCapture) {
    const signal = open.abort.signal;
    const media = open.media!;
    // Chromium reports input latency; Safari and Firefox do not.
    const settings: MediaTrackSettings & { latency?: number } =
      media.getAudioTracks()[0]?.getSettings() ?? {};
    open.latency = settings.latency ?? 0;
    const context = new AudioContext();
    open.context = context;
    await context.audioWorklet.addModule(workletUrl);
    signal.throwIfAborted();
    const node = new AudioWorkletNode(context, "t3-pcm-listen", { channelCount: 1 });
    open.node = node;
    node.port.onmessage = ({ data }: MessageEvent<ListenMessage>) => receive(open, data);
    post({ t: "gate", open: gateOpen, gen });
    context.createMediaStreamSource(media).connect(node);
    // The processor emits silence, keeping the graph active without microphone playback.
    node.connect(context.destination);
    await context.resume();
    signal.throwIfAborted();
    navigator.mediaDevices.addEventListener("devicechange", open.onDeviceChange);
  }

  // Samples reach the graph `latency` after capture, so those just after now were heard before it.
  const markFloor = () => {
    if (!session) return;
    if (session.clocked) session.floor = session.sampleOf(now());
    else session.floorAt = now();
  };

  const capture: ConversationCapture = {
    async open(listener, { gated }) {
      if (session) teardown(session);
      const open = new OpenCapture(listener, () => input.onDeviceChange());
      session = open;
      gateOpen = !gated;
      bump();
      const signal = open.abort.signal;
      try {
        // Taken after the gate is recorded: a setGate while it waits still decides the graph.
        open.lock = await takeVoiceLock(signal);
        const microphoneId = await input.getMicrophoneId();
        signal.throwIfAborted();
        open.media = await awaitMicrophone(microphoneId, signal, PROCESSING);
      } catch (error) {
        teardown(open);
        if (session === open) session = null;
        throw error;
      }
      void startGraph(open).catch(() => teardown(open));
    },
    async close() {
      const open = session;
      session = null;
      if (open) teardown(open);
    },
    setGate(open) {
      if (open && !gateOpen) markFloor();
      gateOpen = open;
      bump();
      post({ t: "gate", open, gen });
    },
    cut() {
      markFloor();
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
    const from = handsFree
      ? Math.max(start.preRollStart, owner?.floor ?? 0)
      : (owner?.sampleOf(start.at) ?? 0);
    const abort = new AbortController();
    const delivered = Promise.withResolvers<number>();
    void delivered.promise.catch(() => undefined);
    let done = false;
    let base: number | null = null; // the first delivered sample; server positions count from it
    let chunks: Array<{ readonly sample: number; pcm: Float32Array<ArrayBuffer> }> = [];
    let limit = from + (start.maxMs * LISTEN_RATE) / 1000; // nothing at or past it is kept
    let sealed: number | null = null;
    let destination: Promise<ConversationDestination> | null = null;
    let socket: ConversationStream | null = null;
    let isReady = false; // the stream accepted endpointing; audio may leave
    let fallback = false;
    let uploading = false;
    const endpointer = handsFree && owner ? fallbackEndpoint(from, owner.onset.floor) : null;
    let heardSpeech = false;
    let energyEnd: { readonly endSample: number; readonly voicedMs: number } | null = null;
    let fedThrough = from;
    let spoken = 0; // voiced samples from the onset: pre-roll noise is no evidence of talk-over
    let refused: Promise<void> | null = null; // a socket closed for batch; its slot frees on close
    let heardThrough = from; // the end of the last tick, the clock busy retries wait on
    let wake: (PromiseWithResolvers<void> & { readonly at: number }) | null = null;

    const canSend = () => !done && input.hasAudioConsent();
    const send = (command: ListenCommand) => {
      if (session === owner) post(command);
    };
    const clip = (end: number) => {
      limit = Math.min(limit, end);
      chunks = chunks.flatMap((chunk) =>
        chunk.sample >= limit
          ? []
          : [{ sample: chunk.sample, pcm: chunk.pcm.subarray(0, limit - chunk.sample) }],
      );
    };
    const feed = () => {
      if (!socket || !isReady) return;
      for (const chunk of chunks) socket.feed(chunk.pcm);
      chunks = [];
    };
    const finished = () => {
      done = true;
      unsubscribe();
      if (active === utterance) active = null;
    };
    const cancel = () => {
      if (done) return;
      finished();
      abort.abort();
      socket?.cancel();
      chunks = [];
      send({ t: "cancel", id });
      delivered.reject(cancelled());
      wake?.reject(cancelled());
    };
    const fail = () => {
      if (done) return;
      cancel();
      listener.failed();
    };
    const unsubscribe = input.onConsentChange(() => input.hasAudioConsent() || fail());

    // Ends a batch recording at the fallback's end.
    const fallbackEnd = () =>
      energyEnd &&
      listener.endpoint({
        endSample: energyEnd.endSample,
        voicedMs: energyEnd.voicedMs,
        source: "fallback",
      });
    // Records locally from here on; a refused socket's speech slot frees once it has closed.
    const toBatch = (refusedBy: ConversationStream | null) => {
      if (refusedBy) refused = refusedBy.closed;
      socket = null;
      fallback = true;
      if (heardSpeech) listener.speechStart("fallback");
      fallbackEnd();
    };
    const pushEnergy = (frame: EnergyFrame) => {
      if (!endpointer || frame.sample < fedThrough) return;
      fedThrough = frame.sample + frame.samples;
      const before = endpointer.voicedMs;
      const event = endpointer.push(frame);
      if (
        endpointer.voicedMs > before &&
        start.kind === "onset" &&
        frame.sample >= start.onsetSample
      ) {
        spoken += frame.samples;
        listener.voiced(Math.round((spoken * 1000) / LISTEN_RATE));
      }
      if (event?.kind === "resume") energyEnd = null;
      else if (event?.kind === "speech") {
        if (fallback) listener.speechStart("fallback");
        heardSpeech = true;
      } else if (event?.kind === "end") {
        energyEnd = event;
        if (fallback) fallbackEnd();
      }
    };
    // Voiced evidence from before admission, so a late fallback still sees the whole phrase.
    for (const frame of energy) pushEnergy(frame);

    const seal = (cut: UtteranceCut) => {
      if (sealed !== null || done) return;
      sealed = "sample" in cut ? cut.sample : (owner?.sampleOf(cut.at) ?? 0);
      clip(sealed);
      // Queued audio past the cut never leaves; the finish's end bounds what already left.
      socket?.trim(sealed - (base ?? from));
      send({ t: "end", id, through: sealed });
    };

    // Retries on capture time, which runs in hidden tabs too; a server that waited is not retried.
    const upload = async (target: ConversationDestination, pcm: Uint8Array) => {
      for (let retry = 0; ; retry++) {
        uploading = true;
        try {
          return await target.transcribe(pcm, abort.signal, canSend);
        } catch (error) {
          const busy = isVoiceTranscriptionError(error) && error.code === "busy";
          if (!busy || !target.refusesBusyAtOnce || retry >= UPLOAD_BUSY_RETRIES) throw error;
          uploading = false; // the refused audio never reached the transcriber, so a mute withdraws it
          wake = Object.assign(Promise.withResolvers<void>(), {
            at: heardThrough + (UPLOAD_BUSY_RETRY_MS * LISTEN_RATE) / 1000,
          });
          await wake.promise;
          wake = null;
          if (!canSend()) throw cancelled();
        }
      }
    };

    const utterance: ActiveUtterance = {
      id,
      owner,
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
        heardThrough = tick.sample + tick.samples;
        if (wake && heardThrough >= wake.at) wake.resolve();
        if (sealed === null && heardThrough >= limit) {
          listener.capped({ endSample: limit });
          return;
        }
        if (live) pushEnergy(tick);
      },
      async stream() {
        if (done) throw cancelled();
        destination ??= input.destination(handsFree ? "hands-free" : "held", abort.signal);
        const resolved = await destination;
        if (done) throw cancelled();
        // Holds record locally and upload once.
        if (!handsFree || !resolved.openStream) {
          toBatch(null);
          return "ok";
        }
        const ready = Promise.withResolvers<"ok" | "busy">();
        const attempt = await resolved.openStream({
          signal: abort.signal,
          canSend,
          onError(error) {
            if (isReady) return fail();
            const code = isVoiceTranscriptionError(error) ? error.code : null;
            if (code === "busy") return ready.resolve("busy");
            // An environment that cannot endpoint this stream: no audio has left, so batch it.
            if (code !== "unavailable") return ready.reject(error);
            toBatch(socket);
            ready.resolve("ok");
          },
          endpointing: {
            onReady() {
              isReady = true;
              feed();
              ready.resolve("ok");
            },
            onSpeechStart: () => listener.speechStart("server"),
            onEndpoint: ({ endSample, voicedMs }) =>
              listener.endpoint({
                endSample: (base ?? from) + endSample,
                voicedMs,
                source: "server",
              }),
            onNoSpeech: () => listener.noSpeech(),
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
      async end() {
        try {
          const through = Math.min(sealed!, await delivered.promise);
          const target = destination && (await destination);
          if (done || !target) throw cancelled();
          let text = "";
          if (socket) {
            if (base === null) socket.cancel();
            else text = await socket.finishThrough(through - base);
          } else if (base !== null && through > base) {
            const pcm = new Float32Array(through - base);
            for (const chunk of chunks)
              if (chunk.sample < through)
                pcm.set(chunk.pcm.subarray(0, through - chunk.sample), chunk.sample - base);
            chunks = [];
            await refused;
            if (!canSend()) throw cancelled();
            text = await upload(target, new Uint8Array(pcm.buffer));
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
    active = utterance;
    send({ t: "begin", id, from });
    return utterance;
  }

  return { capture, utterances: { open } };
}
