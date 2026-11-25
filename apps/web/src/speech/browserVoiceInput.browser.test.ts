import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  type ConversationState,
  createSpokenSendLedger,
  type FallbackEndpoint,
  type FallbackEvent,
  type SpokenSubmit,
  startConversation,
} from "@t3tools/client-runtime/voice-conversation";
import { VoiceInputController } from "@t3tools/client-runtime/voice-input";
import {
  CommandId,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  EnvironmentId,
  type EnvironmentSpeechStatus,
  MessageId,
  type SpeechStreamEvent,
  ThreadId,
} from "@t3tools/contracts";
import { decodeSpeechPcmRequest } from "@t3tools/shared/speech";
import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { resolveAppleSpeechLocale } from "./appleSpeech";
import type { ListenMessage } from "./pcmWorklet";
import { createBrowserConversationCapture, createBrowserPcmCapture } from "./browserPcmCapture";
import {
  type ConversationTranscriber,
  createAppleSpeechVoiceInputPlatform,
  createBrowserVoiceInputPlatform,
  createConversationDestination,
} from "./browserVoiceInput";

vi.mock("../connection/runtime", async () => {
  const [{ Atom }, { layerRemoteHttpClient }] = await Promise.all([
    import("effect/reactivity"),
    import("@t3tools/client-runtime/rpc"),
  ]);
  return {
    connectionAtomRuntime: Atom.runtime(
      layerRemoteHttpClient((input, init) => globalThis.fetch(input, init)),
    ),
  };
});

function capture() {
  let receive: ((event: { data: Float32Array | "stopped" }) => void) | undefined;
  const stopTrack = vi.fn();
  const resources = new DisposableStack();
  resources.use(
    stubGlobal(
      "AudioContext",
      class {
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          set onmessage(handler: typeof receive) {
            receive = handler;
          },
          postMessage(message: string) {
            if (message === "stop") receive?.({ data: "stopped" });
          },
          close() {},
        };
        connect() {}
        disconnect() {}
      },
    ),
  );
  resources.use(
    vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue({
      getTracks: () => [{ stop: stopTrack, addEventListener() {} }],
    } as unknown as MediaStream),
  );
  return {
    feed: (data: Float32Array) => receive?.({ data }),
    stopTrack,
    [Symbol.dispose]: () => resources.dispose(),
  };
}

const target = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("remote-transcription"),
  label: "Remote transcription",
  connectionId: "remote",
});
const prepared = {
  environmentId: target.environmentId,
  label: target.label,
  target,
  httpBaseUrl: "https://transcription.example.test",
  socketUrl: "wss://transcription.example.test/ws",
  httpAuthorization: { _tag: "Bearer" as const, token: "audio-grant" },
};
const status = {
  supported: true,
  state: "ready",
  modelId: "native-streaming",
  model: "Native streaming",
  size: 1,
  supportsStreaming: true,
  supportsBufferedStreaming: true,
  supportsTranslation: true,
  languages: ["en", "fr"],
  supportsLanguageDetection: false,
  acceleration: "cpu",
  modelUnloadTimeout: "never",
  gpuDevices: [],
  benchmarkTier: "cpu",
} satisfies EnvironmentSpeechStatus;

it("retains all PCM until stop, retries batch audio, and captures preferences before status resolves", async () => {
  using microphone = capture();
  let streaming = false;
  let options = { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "fr" };
  const requests: Array<{ pcm: Uint8Array; options: typeof options }> = [];
  let resolveStatus!: (response: Response) => void;
  const pendingStatus = new Promise<Response>((resolve) => {
    resolveStatus = resolve;
  });
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === `${prepared.httpBaseUrl}/api/voice/status`)
      return (await pendingStatus).clone();
    if (request.url === `${prepared.httpBaseUrl}/api/voice/transcribe`) {
      expect(request.headers.get("authorization")).toBe("Bearer audio-grant");
      requests.push(decodeSpeechPcmRequest(new Uint8Array(await request.arrayBuffer())));
      return requests.length === 1
        ? new Response(null, { status: 503 })
        : Response.json({ text: "bonjour" });
    }
    return fetch(input, init);
  });
  const onError = vi.fn();
  const platform = createBrowserVoiceInputPlatform({
    prepared,
    hasAudioConsent: () => true,
    getStreamingEnabled: () => streaming,
    getTranscriptionOptions: () => options,
    getMicrophoneId: () => "",
    onLevel() {},
    onDurationLimit() {},
    onText() {},
    onError,
  });
  const commitDraft = vi.fn();
  const controller = new VoiceInputController({
    recorder: platform.recorder,
    retryFailedRecording: true,
    getTranscriber: () => platform.transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => platform.cancelRecording(),
    deleteRecording: platform.deleteRecording,
    readDraft: () => ({
      ownerKey: "draft",
      text: "",
      selection: { start: 0, end: 0 },
      revision: 0,
    }),
    commitDraft,
    onStateChange() {},
  });
  using _controller = { [Symbol.dispose]: () => controller.dispose() };
  const start = controller.start();
  await vi.waitFor(() => expect(_network).toHaveBeenCalled());
  streaming = true;
  options = { ...options, speechLanguage: "en" };
  await start;
  expect(controller.currentState.phase).toBe("recording");
  microphone.feed(new Float32Array([0.1, 0.2]));
  microphone.feed(new Float32Array([0.3]));
  expect(requests).toHaveLength(0);
  const stop = controller.stop();
  await vi.waitFor(() => expect(microphone.stopTrack).toHaveBeenCalledOnce());
  resolveStatus(Response.json(status));
  await stop;
  expect(controller.currentState.phase).toBe("error");
  expect(platform.recorder.uri).not.toBeNull();
  await controller.start();
  expect(controller.currentState.phase).toBe("idle");
  expect(commitDraft).toHaveBeenCalledWith("bonjour", { start: 7, end: 7 });
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect([...new Float32Array(request.pcm.slice().buffer)]).toEqual([
      Math.fround(0.1),
      Math.fround(0.2),
      Math.fround(0.3),
    ]);
    expect(request.options.speechLanguage).toBe("fr");
  }
  expect(platform.recorder.uri).toBeNull();
  expect(microphone.stopTrack).toHaveBeenCalledOnce();
  expect(onError).not.toHaveBeenCalled();
  streaming = false;
  await controller.start();
  microphone.feed(new Float32Array([0.4]));
  controller.cancel();
  await vi.waitFor(() => expect(microphone.stopTrack).toHaveBeenCalledTimes(2));
  expect(requests).toHaveLength(2);
  expect(platform.recorder.uri).toBeNull();
});

it.each([
  ["fr", ["en-US"], "fr"],
  ["auto", ["nl-NL", "en-US"], "en-US"],
] as const)(
  "resolves Apple Speech language %s with Mac preferences %j",
  (preference, system, expected) => {
    expect(resolveAppleSpeechLocale(["en-US", "fr-FR"], preference, system)).toBe(expected);
  },
);

it.each(["prepare", "transcribe"] as const)(
  "cancels Apple Speech while native %s is pending",
  async (stage) => {
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<{ ok: true; value: string }>();
    using _bridge = stubGlobal("desktopBridge", {
      appleSpeech: {
        prepare: async () => {
          if (stage !== "prepare") return { ok: true, value: "en-US" };
          entered.resolve();
          return pending.promise;
        },
        transcribe: async () => {
          entered.resolve();
          return pending.promise;
        },
      },
    });
    const platform = createAppleSpeechVoiceInputPlatform({
      hasAudioConsent: () => true,
      getTranscriptionOptions: () => DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      getMicrophoneId: () => "",
      onLevel() {},
      onDurationLimit() {},
      onError() {},
    });
    const abort = new AbortController();
    using _cleanup = {
      [Symbol.dispose]: () => {
        abort.abort();
        pending.resolve({ ok: true, value: "late" });
        platform.cancelRecording();
      },
    };
    const options = { signal: abort.signal };
    const transcription = await platform.transcriber.prepare(options);
    const uri = URL.createObjectURL(new Blob([new Float32Array([0.5])]));
    using _blob = { [Symbol.dispose]: () => URL.revokeObjectURL(uri) };
    const result = transcription.transcribe(uri, options);
    await entered.promise;
    abort.abort();
    await expect(result).rejects.toThrow();
  },
);

it("streams the opening audio in order when the destination becomes ready during capture", async () => {
  using microphone = capture();
  const feed = vi.fn();
  const finish = vi.fn(async () => "hello");
  const ready = Promise.withResolvers<void>();
  const platform = createBrowserPcmCapture(
    {
      getMicrophoneId: () => "",
      onLevel() {},
      onDurationLimit() {},
      onError() {},
    },
    async () => {
      await ready.promise;
      return { locale: "en", streaming: { feed, finish }, transcribe: async () => "" };
    },
  );
  const abort = new AbortController();
  using _abort = {
    [Symbol.dispose]: () => {
      abort.abort();
      platform.cancelRecording();
    },
  };
  const transcription = await platform.transcriber.prepare({ signal: abort.signal });
  await platform.recorder.prepareToRecordAsync(abort.signal);
  platform.recorder.record({ forDuration: 1 });
  const opening = new Float32Array([0.1]);
  const continuing = new Float32Array([0.2]);
  microphone.feed(opening);
  expect(feed).not.toHaveBeenCalled();
  ready.resolve();
  await vi.waitFor(() => expect(feed).toHaveBeenCalledExactlyOnceWith(opening));
  microphone.feed(continuing);
  await platform.recorder.stop();
  expect(feed.mock.calls).toEqual([[opening], [continuing]]);
  expect(platform.recorder.uri).toBeNull();
  await expect(transcription.streaming?.finish({ signal: abort.signal })).resolves.toBe("hello");
});

it.each([
  { native: true, enabled: true, buffered: true, live: true },
  { native: true, enabled: false, buffered: true, live: false },
  { native: false, enabled: false, buffered: true, live: true },
  { native: false, enabled: true, buffered: true, live: true },
  { native: false, enabled: false, buffered: false, live: false },
])(
  "selects the destination model's processing path: %j",
  async ({ native, enabled, buffered, live }) => {
    const sockets: string[] = [];
    using _socket = stubGlobal(
      "WebSocket",
      class extends EventTarget {
        constructor(url: string) {
          super();
          sockets.push(url);
        }
        close() {}
      },
    );
    using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/api/voice/status"))
        return Response.json({
          ...status,
          supportsStreaming: native,
          supportsBufferedStreaming: buffered,
        });
      if (request.url.includes("/api/auth/websocket-ticket/"))
        return Response.json({ ticket: "stream-ticket", expiresAt: "2030-01-01T00:00:00.000Z" });
      throw new Error(`Unexpected request: ${request.url}`);
    });
    const abort = new AbortController();
    using _abort = { [Symbol.dispose]: () => abort.abort() };
    const platform = createBrowserVoiceInputPlatform({
      prepared,
      hasAudioConsent: () => true,
      getStreamingEnabled: () => enabled,
      getTranscriptionOptions: () => ({
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechTranslateToEnglish: true,
        speechLanguage: "fr",
      }),
      getMicrophoneId: () => "",
      onLevel() {},
      onDurationLimit() {},
      onText() {},
      onError() {},
    });
    const transcription = await platform.transcriber.prepare({ signal: abort.signal });
    await vi.waitFor(() => expect(transcription.locale).toBe(native && enabled ? "fr" : "en"));
    expect(Boolean(transcription.streaming)).toBe(live);
    expect(sockets).toEqual(
      live ? ["wss://transcription.example.test/ws/voice?wsTicket=stream-ticket"] : [],
    );
  },
);

// Conversation capture: the real worklet, capture, destination and controller; fakes stand in for
// the microphone, the audio graph, `/ws/voice` and the environment's HTTP routes. Tests that script
// the fallback endpoint's events pass `fallback`; the rest run the real one.

const RATE = 16_000;
const QUANTUM = 128;
const MS = RATE / 1000;
const ORIGIN_FRAME = 800; // the graph had run 50 ms before the worklet's first quantum
const CLOCK_START = 5_000; // controller-clock ms at graph time 0

// Deterministic noise per capture sample, so any run of delivered samples names its position.
const noise = (i: number) => {
  let t = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
  t = Math.imul(t ^ (t >>> 13), 0xc2b2ae35);
  return (((t ^ (t >>> 16)) >>> 0) / 2 ** 32) * 2 - 1;
};
type Sound = "silence" | "speech";
const level = { silence: 0.001, speech: 0.3 };

// Commands reach the worklet at once (test code always runs between quanta); its messages queue
// for the main thread, delivered after each quantum or on the next microtask unless held.
class Port {
  send: (data: unknown) => void = () => {};
  onmessage: ((event: { data: unknown }) => void) | null = null;
  postMessage(data: unknown) {
    this.send(data);
  }
  close() {}
}

class ProcessorBase {
  readonly port = new Port();
}

type Processor = ProcessorBase & { process(inputs: Float32Array[][]): boolean };
const processors = await (async () => {
  const registered = new Map<string, new (options: unknown) => Processor>();
  Object.assign(globalThis, {
    sampleRate: RATE,
    currentFrame: ORIGIN_FRAME,
    AudioWorkletProcessor: ProcessorBase,
    registerProcessor: (name: string, processor: new (options: unknown) => Processor) => {
      registered.set(name, processor);
    },
  });
  await import("./pcmWorklet");
  return registered;
})();

interface FakeSocket {
  readonly url: string;
  readonly sent: Array<string | Uint8Array>;
  closed: boolean;
  open(): void;
  receive(event: SpeechStreamEvent): void;
  acknowledgeClose(): void; // the closing handshake completes
}

const commands = (socket: FakeSocket) =>
  socket.sent
    .filter((frame): frame is string => typeof frame === "string")
    .map((frame) => JSON.parse(frame));
const audioFrames = (socket: FakeSocket) =>
  socket.sent.filter((frame): frame is Uint8Array => typeof frame !== "string");
const samplesOf = (bytes: Uint8Array) => new Float32Array(bytes.slice().buffer);

// The capture positions of delivered samples, checked against what the microphone heard there.
function positions(heard: Float32Array[], from: number, pcm: Float32Array) {
  const start = locate(heard, from, pcm);
  for (let i = 0; i < pcm.length; i++) expect(pcm[i]).toBe(heard[0]![start + i]);
  return { start, end: start + pcm.length };
}
function locate(heard: Float32Array[], from: number, pcm: Float32Array) {
  const signal = heard[0]!;
  for (let start = Math.max(0, from); start + 8 <= signal.length; start++) {
    let match = true;
    for (let i = 0; i < Math.min(8, pcm.length) && match; i++) match = signal[start + i] === pcm[i];
    if (match) return start;
  }
  throw new Error("delivered audio was never captured");
}

async function conversation(
  options: {
    readonly transcriber?: ConversationTranscriber;
    readonly status?: Partial<EnvironmentSpeechStatus>;
    readonly fallback?: (from: number) => FallbackEndpoint;
    readonly latency?: number;
    readonly route?: (request: Request) => Promise<Response> | undefined;
    readonly resume?: () => Promise<void>;
    readonly closeHandshake?: boolean; // a closed socket reports close only once acknowledged
    readonly throttled?: boolean; // controller timers never fire, as in a hidden tab
  } = {},
) {
  const resources = new AsyncDisposableStack();
  let graphTime = ORIGIN_FRAME / RATE;
  let clock = CLOCK_START + graphTime * 1000;
  let consent = true;
  const consentListeners = new Set<() => void>();
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const heard = [new Float32Array(RATE * 400)]; // the 16 kHz signal by capture sample
  let captured = 0;
  let processor: Processor | null = null;
  let held = false; // worklet messages wait until `flush()`
  const inbox: Array<{ readonly port: Port; readonly data: unknown }> = [];
  const flush = () => {
    while (inbox.length) {
      const { port, data } = inbox.shift()!;
      port.onmessage?.({ data });
    }
  };
  const stopTrack = vi.fn();
  const deviceChanges = vi.fn();
  const sockets: FakeSocket[] = [];
  const chunks: Array<{ readonly start: number; readonly end: number }> = []; // delivered PCM
  const requests: Request[] = [];
  const submits: SpokenSubmit[] = [];
  const states: ConversationState[] = [];

  resources.use(
    stubGlobal(
      "AudioContext",
      class {
        readonly sampleRate = RATE;
        get currentTime() {
          return graphTime;
        }
        audioWorklet = { addModule: async () => {} };
        destination = {};
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = options.resume ?? (async () => {});
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        readonly port = new Port();
        constructor(_context: unknown, name: string, init: unknown) {
          const worklet = new (processors.get(name)!)(init);
          processor = worklet;
          this.port.send = (data) => worklet.port.onmessage?.({ data });
          worklet.port.send = (data) => {
            const message = data as ListenMessage;
            if (message.t === "pcm")
              chunks.push({ start: message.sample, end: message.sample + message.pcm.length });
            inbox.push({ port: this.port, data });
            if (!held && inbox.length === 1) queueMicrotask(flush);
          };
        }
        connect() {}
        disconnect() {}
      },
    ),
  );
  const microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockImplementation(
    async () =>
      ({
        getTracks: () => [{ stop: stopTrack }],
        getAudioTracks: () => [{ getSettings: () => ({ latency: options.latency ?? 0 }) }],
      }) as unknown as MediaStream,
  );
  resources.defer(() => microphone.mockRestore());
  resources.use(
    stubGlobal(
      "WebSocket",
      class extends EventTarget implements FakeSocket {
        readonly sent: Array<string | Uint8Array> = [];
        closed = false;
        constructor(readonly url: string) {
          super();
          sockets.push(this);
        }
        send(data: string | Uint8Array) {
          this.sent.push(typeof data === "string" ? data : data.slice());
        }
        close() {
          if (this.closed) return;
          this.closed = true;
          if (!options.closeHandshake) this.dispatchEvent(new Event("close"));
        }
        acknowledgeClose() {
          this.dispatchEvent(new Event("close"));
        }
        open() {
          this.dispatchEvent(new Event("open"));
        }
        receive(event: SpeechStreamEvent) {
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
        }
      },
    ),
  );
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    requests.push(request.clone());
    const routed = options.route?.(request);
    if (routed) return routed;
    if (request.url.endsWith("/api/voice/status"))
      return Response.json({ ...status, ...options.status });
    if (request.url.includes("/api/auth/websocket-ticket/"))
      return Response.json({ ticket: "media-ticket", expiresAt: "2030-01-01T00:00:00.000Z" });
    if (request.url.endsWith("/api/voice/cloud/keys"))
      return Response.json({ openai: true, xai: false });
    throw new Error(`Unexpected request: ${request.url}`);
  });
  resources.defer(() => network.mockRestore());

  const transcriber = options.transcriber ?? { kind: "environment", prepared };
  const { capture, utterances } = createBrowserConversationCapture({
    getMicrophoneId: () => "",
    hasAudioConsent: () => consent,
    onConsentChange: (listener) => {
      consentListeners.add(listener);
      return () => consentListeners.delete(listener);
    },
    onDeviceChange: deviceChanges,
    destination: createConversationDestination({
      transcriber,
      getTranscriptionOptions: () => ({
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechSilenceFiltering: false,
        speechCorrectionWord: "scratch",
      }),
    }),
    ...(options.fallback ? { fallbackEndpoint: options.fallback } : {}),
    now: () => clock,
  });
  const ledger = createSpokenSendLedger();
  const started = await startConversation({
    threadId: ThreadId.make("thread-voice"),
    view: {
      running: false,
      turns: null,
      followUpBehavior: "steer",
      pendingRequest: false,
      live: true,
      hasMessage: () => false,
    },
    capture,
    utterances,
    ledger,
    submit: async (input, admit) => {
      if (admit() !== null) return { kind: "failed", committed: "no" };
      submits.push(input);
      return { kind: "sent" };
    },
    speech: {
      output: { kind: "device", speak: async () => {}, cue: async () => {} },
      voice: () => ({ id: "voice", language: "en", rate: 1 }),
      requestSummary: () => undefined,
    },
    ids: () => {
      const n = submits.length + 1;
      return { messageId: MessageId.make(`m${n}`), commandId: CommandId.make(`c${n}`) };
    },
    now: () => clock,
    timer: (ms, run) => {
      const timer = { at: clock + ms, run, live: !options.throttled };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    uiLocale: () => "en",
    onStateChange: (state) => states.push(state),
  });
  const controller = started!;
  resources.defer(() => controller.end());
  await vi.waitFor(() => expect(processor).not.toBeNull());

  const h = {
    controller,
    capture,
    sockets,
    chunks,
    requests,
    submits,
    states,
    heard,
    stopTrack,
    deviceChanges,
    microphone,
    state: () => states.at(-1)!,
    get captured() {
      return captured;
    },
    get clock() {
      return clock;
    },
    get consentListeners() {
      return consentListeners.size;
    },
    /** Changes the bound grant; `notify` false is a change no storage event reported. */
    consent(granted: boolean, notify = true) {
      consent = granted;
      if (notify) for (const listener of consentListeners) listener();
    },
    /** Worklet messages queue until `flush()` while held, like a busy main thread. */
    hold(next: boolean) {
      held = next;
      if (!next) flush();
    },
    flush,
    /** Time passes with no audio graph running, firing due timers. */
    advance(ms: number) {
      graphTime += ms / 1000;
      clock = CLOCK_START + graphTime * 1000;
      for (const timer of timers.filter((entry) => entry.live && entry.at <= clock)) {
        timer.live = false;
        timer.run();
      }
    },
    /** The microphone hears `ms` of `sound`; graph and controller clocks move with it. */
    play(ms: number, sound: Sound, block = QUANTUM) {
      for (let left = ms * MS; left > 0; left -= block) {
        const length = Math.min(block, left);
        const samples = new Float32Array(length);
        for (let i = 0; i < length; i++) samples[i] = level[sound] * noise(captured + i);
        heard[0]!.set(samples, captured);
        processor!.process([[samples]]);
        captured += length;
        graphTime += length / RATE;
        clock = CLOCK_START + graphTime * 1000;
        for (const timer of timers.filter((entry) => entry.live && entry.at <= clock)) {
          timer.live = false;
          timer.run();
        }
        if (!held) flush();
      }
    },
    /** The controller-clock time of capture sample `sample`. */
    timeOf: (sample: number) =>
      CLOCK_START + (ORIGIN_FRAME / RATE + sample / RATE - (options.latency ?? 0)) * 1000,
    /** Waits until the controller armed a timer `ms` from now, such as a busy retry. */
    timer: (ms: number) =>
      vi.waitFor(() =>
        expect(timers.some((timer) => timer.live && timer.at === clock + ms)).toBe(true),
      ),
    async socket(index: number) {
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(index));
      return sockets[index]!;
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
  return h;
}

type Harness = Awaited<ReturnType<typeof conversation>>;
const status_ = status;

// The fallback endpoint, scripted on capture samples: speech once at `speechAt`, the end at `endAt`.
function scriptedFallback(script: {
  readonly speechAt?: number;
  readonly endAt: number;
  readonly endSample: number;
}) {
  const pushed: number[] = [];
  return {
    pushed,
    create: (): FallbackEndpoint => {
      let spoke = false;
      let ended = false;
      return {
        push(frame) {
          pushed.push(frame.sample);
          if (script.speechAt !== undefined && !spoke && frame.sample >= script.speechAt) {
            spoke = true;
            return { kind: "speech" };
          }
          if (!ended && frame.sample >= script.endAt) {
            ended = true;
            return { kind: "end", endSample: script.endSample, voicedMs: 600 };
          }
          return null;
        },
      };
    },
  };
}

// A fallback endpoint replaying `events`, each on the first frame at or past its capture sample.
function fallbackScript(
  events: ReadonlyArray<{ readonly at: number; readonly event: FallbackEvent }>,
) {
  return (): FallbackEndpoint => {
    let next = 0;
    return {
      push(frame) {
        const due = events[next];
        if (!due || frame.sample < due.at) return null;
        next++;
        return due.event;
      },
    };
  };
}

const speechBusy = () =>
  Response.json(
    {
      _tag: "EnvironmentRequestInvalidError",
      code: "invalid_request",
      reason: "speech_busy",
      traceId: "trace-busy",
    },
    { status: 400 },
  );

const transcribedPcm = async (request: Request) =>
  new Float32Array(
    decodeSpeechPcmRequest(new Uint8Array(await request.arrayBuffer())).pcm.slice().buffer,
  );

describe("conversation capture", () => {
  it.each([
    ["a streaming model", {}],
    [
      "a model with streaming off and no buffered streaming",
      { supportsStreaming: false, supportsBufferedStreaming: false },
    ],
  ])(
    "an onset streams %s over one socket from the pre-roll and the endpoint ends it",
    async (_label, modelStatus) => {
      await using h = await conversation({ status: modelStatus });
      h.controller.headphones(true); // no echo pause after the send cue
      h.play(1_000, "silence");
      h.play(800, "speech");
      const socket = await h.socket(0);
      socket.open();
      const [start] = commands(socket);
      expect(start).toMatchObject({ type: "start", endpointing: true });
      expect(start.options).toMatchObject({ speechSilenceFiltering: true });
      expect(start.options).not.toHaveProperty("speechCorrectionWord");
      socket.receive({ type: "ready", endpointing: true });
      const first = positions(h.heard, 0, samplesOf(audioFrames(socket)[0]!));
      expect(first.start).toBe(1_000 * MS - 500 * MS); // the onset's pre-roll
      socket.receive({ type: "speech-start", startSample: 8_000 });
      h.play(400, "silence");
      for (let ack = 1; ack <= audioFrames(socket).length; ack++)
        socket.receive({ type: "update", revision: ack, text: null });
      expect(audioFrames(socket).every((frame) => frame.byteLength <= 6_400)).toBe(true);
      const sent = audioFrames(socket).length;
      socket.receive({ type: "endpoint", endSample: 8_000 + 800 * MS, voicedMs: 780 });
      expect(h.state()).toMatchObject({
        status: { kind: "transcribing" },
        utterance: { phase: "transcribing", text: "" },
        transcript: null,
      });
      h.play(300, "speech"); // spoken while transcribing: nothing is captured or sent
      expect(audioFrames(socket)).toHaveLength(sent);
      expect(h.sockets).toHaveLength(1);
      socket.receive({ type: "finished", text: "run the tests" });
      await vi.waitFor(() =>
        expect(h.submits.map((submit) => submit.text)).toEqual(["run the tests"]),
      );
      expect(commands(socket).map((command) => command.type)).toEqual(["start"]);
      expect(h.state().transcript).toEqual({ text: "run the tests", seq: 1 });
      expect(h.states.every((state) => !state.utterance?.text)).toBe(true);

      h.play(100, "silence");
      h.play(800, "speech");
      const next = await h.socket(1);
      next.open();
      next.receive({ type: "ready", endpointing: true });
      // The pre-roll reaches back only to the handoff, never into the transcribing gap.
      expect(positions(h.heard, 0, samplesOf(audioFrames(next)[0]!)).start).toBe(2_500 * MS);
      expect(h.requests.filter((request) => request.url.endsWith("/status"))).toHaveLength(2);
    },
  );

  it("listening, muted or gated sends nothing; standby stops the track and reopening asks for the same processing", async () => {
    await using h = await conversation();
    h.play(30_000, "silence", 1_600);
    h.controller.mute(true);
    h.play(2_000, "speech", 1_600);
    h.controller.mute(false);
    h.play(1_000, "silence", 1_600);
    expect(h.requests).toEqual([]);
    expect(h.sockets).toEqual([]);
    navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
    expect(h.deviceChanges).toHaveBeenCalledOnce();

    h.play(5 * 60_000, "silence", 1_600);
    expect(h.state().status).toEqual({ kind: "standby", reason: "idle" });
    expect(h.stopTrack).toHaveBeenCalledOnce();
    navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
    expect(h.deviceChanges).toHaveBeenCalledOnce();
    await h.controller.resume();
    const processing = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    expect(h.microphone.mock.calls).toEqual([[{ audio: processing }], [{ audio: processing }]]);
    expect(h.requests).toEqual([]);
  });

  it("no speech closes the stream without finishing and re-arms", async () => {
    await using h = await conversation();
    h.play(1_000, "silence");
    h.play(300, "speech");
    const noise = await h.socket(0);
    noise.open();
    noise.receive({ type: "ready", endpointing: true });
    noise.receive({ type: "no-speech" });
    expect(noise.closed).toBe(true);
    expect(commands(noise).map((command) => command.type)).toEqual(["start"]);
    expect(h.state()).toMatchObject({ utterance: null, notice: null });

    h.play(1_000, "silence");
    h.play(300, "speech");
    await h.socket(1);
  });

  it("a busy environment is retried on a fresh socket fed from the pre-roll, probing status once", async () => {
    await using h = await conversation();
    h.play(1_000, "silence");
    h.play(200, "speech");
    const busy = await h.socket(0);
    busy.open();
    busy.receive({ type: "error", code: "busy", message: "Speech is busy." });
    await h.timer(250);
    h.play(260, "speech");
    const retry = await h.socket(1);
    retry.open();
    retry.receive({ type: "ready", endpointing: true });
    expect(audioFrames(busy)).toEqual([]);
    expect(positions(h.heard, 0, samplesOf(audioFrames(retry)[0]!)).start).toBe(500 * MS);
    expect(h.requests.filter((request) => request.url.endsWith("/status"))).toHaveLength(1);
    expect(h.requests.filter((request) => request.url.includes("websocket-ticket"))).toHaveLength(
      2,
    );
  });

  it("cloud streams send one finish after the endpoint and no audio past it", async () => {
    await using h = await conversation({
      transcriber: { kind: "cloud", prepared, provider: "openai", streams: true },
    });
    h.play(1_000, "silence");
    h.play(800, "speech");
    const socket = await h.socket(0);
    socket.open();
    expect(commands(socket)[0]).toMatchObject({ endpointing: true, cloud: { provider: "openai" } });
    socket.receive({ type: "ready", endpointing: true });
    h.play(300, "silence");
    socket.receive({ type: "endpoint", endSample: 8_000 + 800 * MS, voicedMs: 780 });
    const sent = audioFrames(socket).length;
    h.play(200, "speech");
    for (let ack = 1; ack <= 2; ack++)
      socket.receive({ type: "update", revision: ack, text: null });
    await vi.waitFor(() =>
      expect(commands(socket).at(-1)).toEqual({ type: "finish", endSample: 8_000 + 800 * MS }),
    );
    expect(audioFrames(socket)).toHaveLength(sent);
    expect(commands(socket).filter((command) => command.type === "finish")).toHaveLength(1);
    socket.receive({ type: "finished", text: "deploy it" });
    await vi.waitFor(() => expect(h.submits.map((submit) => submit.text)).toEqual(["deploy it"]));
    expect(h.requests.filter((request) => request.url.endsWith("/status"))).toEqual([]);
  });

  it("an environment that refuses a cloud stream before ready gets no socket audio and one cloud upload", async () => {
    const fallback = scriptedFallback({
      speechAt: 1_100 * MS,
      endAt: 3_000 * MS,
      endSample: 1_800 * MS,
    });
    const uploads: Request[] = [];
    await using h = await conversation({
      transcriber: { kind: "cloud", prepared, provider: "openai", streams: true },
      fallback: fallback.create,
      route: (request) => {
        if (!request.url.endsWith("/api/voice/cloud/openai/transcribe")) return undefined;
        uploads.push(request);
        return Promise.resolve(Response.json({ text: "cloud phrase" }));
      },
    });
    h.play(1_000, "silence");
    h.play(800, "speech");
    const socket = await h.socket(0);
    socket.open();
    // An older environment runs `start.cloud` as local dictation and has no local model.
    socket.receive({ type: "error", message: "No speech model is installed." });
    expect(socket.closed).toBe(true);
    h.play(1_300, "silence");
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    expect(audioFrames(socket)).toEqual([]);
    expect(positions(h.heard, 0, await transcribedPcm(uploads[0]!))).toEqual({
      start: 500 * MS,
      end: 1_800 * MS,
    });
    await vi.waitFor(() =>
      expect(h.submits.map((submit) => submit.text)).toEqual(["cloud phrase"]),
    );
  });

  it("a cloud environment without the voice stream gets one cloud upload and no socket", async () => {
    const fallback = scriptedFallback({
      speechAt: 1_100 * MS,
      endAt: 3_000 * MS,
      endSample: 1_800 * MS,
    });
    const uploads: Request[] = [];
    await using h = await conversation({
      transcriber: { kind: "cloud", prepared, provider: "openai", streams: false },
      fallback: fallback.create,
      route: (request) => {
        if (!request.url.endsWith("/api/voice/cloud/openai/transcribe")) return undefined;
        uploads.push(request);
        return Promise.resolve(Response.json({ text: "cloud phrase" }));
      },
    });
    h.play(1_000, "silence");
    h.play(800, "speech");
    h.play(1_300, "silence");
    await vi.waitFor(() =>
      expect(h.submits.map((submit) => submit.text)).toEqual(["cloud phrase"]),
    );
    expect(uploads).toHaveLength(1);
    expect(h.sockets).toEqual([]);
  });

  it("a stream that fails right after ready, before any speech-start, cues a retry and submits nothing", async () => {
    await using h = await conversation();
    h.play(1_000, "silence");
    h.play(300, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    socket.receive({
      type: "error",
      message: "Live transcription failed. Please try recording again.",
    });
    expect(socket.closed).toBe(true);
    expect(h.state()).toMatchObject({ utterance: null, notice: { kind: "didnt-catch-that" } });
    h.play(1_000, "silence");
    expect(h.submits).toEqual([]);
  });

  it.each([
    ["muted", (h: Harness) => h.controller.mute(true)],
    ["its grant changes", (h: Harness) => h.consent(false)],
  ])(
    "a cloud utterance sealed but not yet uploaded sends no finish when %s",
    async (_label, stop) => {
      await using h = await conversation({
        transcriber: { kind: "cloud", prepared, provider: "openai", streams: true },
      });
      h.play(1_000, "silence");
      h.play(800, "speech");
      const socket = await h.socket(0);
      socket.open();
      socket.receive({ type: "ready", endpointing: true });
      socket.receive({ type: "endpoint", endSample: 8_000 + 600 * MS, voicedMs: 580 });
      h.play(40, "silence"); // the worklet acknowledges the end; the socket window stays full
      h.hold(true);
      stop(h);
      socket.receive({ type: "update", revision: 1, text: null });
      socket.receive({ type: "update", revision: 2, text: null });
      expect(socket.closed).toBe(true);
      expect(commands(socket).map((command) => command.type)).toEqual(["start"]);
      expect(h.submits).toEqual([]);
    },
  );

  it("a grant change after the cloud finish closes the socket even while the worklet is quiet", async () => {
    await using h = await conversation({
      transcriber: { kind: "cloud", prepared, provider: "openai", streams: true },
    });
    h.play(1_000, "silence");
    h.play(200, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    socket.receive({ type: "endpoint", endSample: 3_000, voicedMs: 300 });
    h.play(40, "silence");
    for (let ack = 1; ack <= 2; ack++)
      socket.receive({ type: "update", revision: ack, text: null });
    await vi.waitFor(() =>
      expect(commands(socket).at(-1)).toEqual({ type: "finish", endSample: 3_000 }),
    );
    h.hold(true); // no ticks: the vendor lookup is pending server-side
    h.consent(false);
    expect(socket.closed).toBe(true);
    expect(h.state().notice).toMatchObject({ kind: "didnt-catch-that" });
    expect(h.submits).toEqual([]);
  });

  it("consent revoked while speaking stops the stream on the next tick", async () => {
    await using h = await conversation();
    h.play(1_000, "silence");
    h.play(200, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    socket.receive({ type: "speech-start", startSample: 8_000 });
    const sent = audioFrames(socket).length;
    h.consent(false, false);
    h.play(200, "speech");
    expect(socket.closed).toBe(true);
    expect(audioFrames(socket)).toHaveLength(sent);
    expect(h.state().notice).toMatchObject({ kind: "didnt-catch-that" });
  });

  it("mute while speaking sends nothing more from the socket queue", async () => {
    await using h = await conversation();
    h.play(1_000, "silence");
    h.play(200, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    h.play(600, "speech"); // unacknowledged: the rest queues
    const sent = audioFrames(socket).length;
    h.controller.mute(true);
    socket.receive({ type: "update", revision: 1, text: null });
    expect(socket.closed).toBe(true);
    expect(audioFrames(socket)).toHaveLength(sent);
    expect(commands(socket).map((command) => command.type)).toEqual(["start"]);
  });

  it("without Silero at ready no audio is sent and the fallback's recording, cut at its end, is uploaded once", async () => {
    const fallback = scriptedFallback({
      speechAt: 1_100 * MS,
      endAt: 3_000 * MS,
      endSample: 1_800 * MS,
    });
    const uploads: Request[] = [];
    await using h = await conversation({
      fallback: fallback.create,
      route: (request) => {
        if (!request.url.endsWith("/api/voice/transcribe")) return undefined;
        uploads.push(request);
        return Promise.resolve(Response.json({ text: "first phrase" }));
      },
    });
    h.play(1_000, "silence");
    h.play(800, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: false });
    expect(socket.closed).toBe(true);
    h.play(300, "silence");
    h.play(400, "speech"); // a second phrase before the fallback ends the first
    h.play(600, "silence");
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    expect(audioFrames(socket)).toEqual([]);
    expect(commands(socket).map((command) => command.type)).toEqual(["start"]);
    const pcm = await transcribedPcm(uploads[0]!);
    expect(positions(h.heard, 0, pcm)).toEqual({ start: 500 * MS, end: 1_800 * MS });
    await vi.waitFor(() =>
      expect(h.submits.map((submit) => submit.text)).toEqual(["first phrase"]),
    );
  });

  it("a fallback end trims socket audio still queued past it", async () => {
    const fallback = scriptedFallback({
      speechAt: 1_100 * MS,
      endAt: 3_000 * MS,
      endSample: 1_800 * MS,
    });
    await using h = await conversation({ fallback: fallback.create });
    h.play(1_000, "silence");
    h.play(200, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    socket.receive({ type: "endpointing-lost" });
    h.play(600, "speech");
    h.play(300, "silence");
    h.play(400, "speech"); // a second phrase, queued behind the unacknowledged window
    h.play(600, "silence");
    for (let ack = 1; audioFrames(socket).length >= ack; ack++)
      socket.receive({ type: "update", revision: ack, text: null });
    await vi.waitFor(() =>
      expect(commands(socket).filter((command) => command.type === "finish")).toHaveLength(1),
    );
    const sent = audioFrames(socket).map((frame) => positions(h.heard, 0, samplesOf(frame)));
    expect(sent[0]!.start).toBe(500 * MS);
    expect(Math.max(...sent.map(({ end }) => end))).toBe(1_800 * MS);
  });

  it("a fallback end the environment never saw bounds the finish, even for audio already sent", async () => {
    const fallback = scriptedFallback({
      speechAt: 1_100 * MS,
      endAt: 3_000 * MS,
      endSample: 1_800 * MS,
    });
    await using h = await conversation({ fallback: fallback.create });
    h.play(1_000, "silence");
    h.play(200, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    let acked = 0;
    const ack = () => {
      while (acked < audioFrames(socket).length)
        socket.receive({ type: "update", revision: ++acked, text: null });
    };
    socket.receive({ type: "endpointing-lost" });
    for (const [ms, sound] of [
      [600, "speech"],
      [300, "silence"],
      [400, "speech"], // a second phrase, sent before the fallback ends the first
      [600, "silence"],
    ] as const) {
      h.play(ms, sound);
      ack();
    }
    await vi.waitFor(() =>
      expect(commands(socket).at(-1)).toEqual({ type: "finish", endSample: 1_300 * MS }),
    );
    const sent = audioFrames(socket).map((frame) => positions(h.heard, 0, samplesOf(frame)));
    expect(sent[0]!.start).toBe(500 * MS);
    expect(Math.max(...sent.map(({ end }) => end))).toBeGreaterThan(2_100 * MS);
  });

  it("endpointing lost after the speaker resumed ignores the fallback's earlier end", async () => {
    await using h = await conversation({
      fallback: fallbackScript([
        { at: 1_100 * MS, event: { kind: "speech" } },
        { at: 2_000 * MS, event: { kind: "end", endSample: 1_800 * MS, voicedMs: 600 } },
        { at: 2_600 * MS, event: { kind: "resume" } },
        { at: 4_500 * MS, event: { kind: "end", endSample: 4_200 * MS, voicedMs: 2_000 } },
      ]),
    });
    h.play(1_000, "silence");
    h.play(200, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    let acked = 0;
    const ack = () => {
      while (acked < audioFrames(socket).length)
        socket.receive({ type: "update", revision: ++acked, text: null });
    };
    h.play(1_600, "speech");
    ack();
    socket.receive({ type: "endpointing-lost" });
    h.play(200, "speech");
    ack();
    expect(commands(socket).map((command) => command.type)).toEqual(["start"]);
    expect(h.state().status).toEqual({ kind: "capturing" });
    h.play(1_600, "silence");
    ack();
    await vi.waitFor(() =>
      expect(commands(socket).at(-1)).toEqual({ type: "finish", endSample: 3_700 * MS }),
    );
  });

  it("endpointing lost mid-stream hands the utterance to the fallback, which finishes it once", async () => {
    const fallback = scriptedFallback({
      speechAt: 1_100 * MS,
      endAt: 3_000 * MS,
      endSample: 1_800 * MS,
    });
    await using h = await conversation({ fallback: fallback.create });
    h.play(1_000, "silence");
    h.play(200, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    let acked = 0;
    const ack = () => {
      while (acked < audioFrames(socket).length)
        socket.receive({ type: "update", revision: ++acked, text: null });
    };
    h.play(600, "speech");
    ack();
    socket.receive({ type: "endpointing-lost" });
    h.play(1_300, "silence");
    ack();
    await vi.waitFor(() =>
      expect(commands(socket).filter((command) => command.type === "finish")).toHaveLength(1),
    );
    socket.receive({ type: "finished", text: "lost and found" });
    await vi.waitFor(() =>
      expect(h.submits.map((submit) => submit.text)).toEqual(["lost and found"]),
    );
  });

  it("a server that predates conversation mode gets no audio; the fallback's recording is uploaded once", async () => {
    const fallback = scriptedFallback({
      speechAt: 1_100 * MS,
      endAt: 3_000 * MS,
      endSample: 1_800 * MS,
    });
    const uploads: Request[] = [];
    await using h = await conversation({
      fallback: fallback.create,
      route: (request) => {
        if (!request.url.endsWith("/api/voice/transcribe")) return undefined;
        uploads.push(request);
        return Promise.resolve(Response.json({ text: "older server" }));
      },
    });
    h.play(1_000, "silence");
    h.play(800, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready" });
    h.play(1_300, "silence");
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    expect(audioFrames(socket)).toEqual([]);
    const pcm = await transcribedPcm(uploads[0]!);
    expect(positions(h.heard, 0, pcm)).toEqual({ start: 500 * MS, end: 1_800 * MS });
    await vi.waitFor(() =>
      expect(h.submits.map((submit) => submit.text)).toEqual(["older server"]),
    );
  });

  it("Apple Speech resolved after the phrase still ends at the fallback's end and keeps its speech", async () => {
    const prepare = Promise.withResolvers<{ ok: true; value: string }>();
    const transcribe = vi.fn(async (_input: { locale: string; pcm: Uint8Array }) => ({
      ok: true as const,
      value: "on this Mac",
    }));
    using _bridge = stubGlobal("desktopBridge", {
      appleSpeech: { prepare: () => prepare.promise, transcribe, supportedLocales: async () => [] },
      getPreferredSystemLanguages: () => ["en-US"],
    });
    const fallback = scriptedFallback({
      speechAt: 1_100 * MS,
      endAt: 3_000 * MS,
      endSample: 1_800 * MS,
    });
    await using h = await conversation({
      transcriber: { kind: "device" },
      fallback: fallback.create,
    });
    h.play(1_000, "silence");
    h.play(800, "speech");
    h.play(1_300, "silence");
    expect(h.state().utterance).toBeNull(); // nothing confirmed before the destination is known
    prepare.resolve({ ok: true, value: "en-US" });
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
    const pcm = new Float32Array(transcribe.mock.calls[0]![0].pcm.slice().buffer);
    expect(positions(h.heard, 0, pcm)).toEqual({ start: 500 * MS, end: 1_800 * MS });
    await vi.waitFor(() => expect(h.submits.map((submit) => submit.text)).toEqual(["on this Mac"]));
    expect(h.sockets).toEqual([]);
    expect(h.requests).toEqual([]);
  });

  it.each([
    ["Apple Speech", { kind: "device" } as const],
    ["cloud batch", { kind: "cloud", prepared, provider: "openai", streams: true } as const],
  ])(
    "%s takes its end from the fallback, cutting the chunk that straddles it",
    async (_label, transcriber) => {
      const transcribe = vi.fn(async (_input: { locale: string; pcm: Uint8Array }) => ({
        ok: true as const,
        value: "batched",
      }));
      using _bridge = stubGlobal("desktopBridge", {
        appleSpeech: {
          prepare: async () => ({ ok: true, value: "en-US" }),
          transcribe,
          supportedLocales: async () => [],
        },
        getPreferredSystemLanguages: () => ["en-US"],
      });
      const uploads: Request[] = [];
      await using h = await conversation({
        transcriber,
        route: (request) => {
          if (!request.url.endsWith("/api/voice/cloud/openai/transcribe")) return undefined;
          uploads.push(request);
          return Promise.resolve(Response.json({ text: "batched" }));
        },
      });
      h.play(1_000, "silence");
      h.play(810, "speech"); // the last voiced frame ends at 1 820 ms, inside a 100 ms chunk
      // An environment that cannot endpoint gets the cloud utterance as a batch.
      const socket = transcriber.kind === "cloud" ? await h.socket(0) : null;
      socket?.open();
      socket?.receive({ type: "ready" });
      await vi.waitFor(() => expect(h.state().status).toEqual({ kind: "capturing" }));
      h.play(1_400, "silence");
      await vi.waitFor(() => expect(h.submits.map((submit) => submit.text)).toEqual(["batched"]));
      const pcm =
        transcriber.kind === "device"
          ? new Float32Array(transcribe.mock.calls[0]![0].pcm.slice().buffer)
          : await transcribedPcm(uploads[0]!);
      const end = 1_820 * MS;
      expect(positions(h.heard, 0, pcm)).toEqual({ start: 500 * MS, end });
      expect(h.chunks.some((chunk) => chunk.start < end && chunk.end > end)).toBe(true);
      expect(h.sockets.flatMap(audioFrames)).toEqual([]);
    },
  );

  it("with the tab hidden and timers throttled, the fallback ends on frame time", async () => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    using _hidden = { [Symbol.dispose]: () => Reflect.deleteProperty(document, "hidden") };
    using _timers = fakeTimers(); // never advanced: no timer fires while hidden
    const transcribe = vi.fn(async (_input: { locale: string; pcm: Uint8Array }) => ({
      ok: true as const,
      value: "while hidden",
    }));
    using _bridge = stubGlobal("desktopBridge", {
      appleSpeech: {
        prepare: async () => ({ ok: true, value: "en-US" }),
        transcribe,
        supportedLocales: async () => [],
      },
      getPreferredSystemLanguages: () => ["en-US"],
    });
    await using h = await conversation({ transcriber: { kind: "device" }, throttled: true });
    h.play(1_000, "silence");
    h.play(800, "speech");
    await vi.waitFor(() => expect(h.state().status).toEqual({ kind: "capturing" }));
    h.play(1_180, "silence");
    expect(h.state().status).toEqual({ kind: "capturing" });
    h.play(20, "silence"); // the frame that completes 1.2 s below the margin
    expect(h.state().status).toEqual({ kind: "transcribing" });
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
    const pcm = new Float32Array(transcribe.mock.calls[0]![0].pcm.slice().buffer);
    expect(positions(h.heard, 0, pcm)).toEqual({ start: 500 * MS, end: 1_800 * MS });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("endpointing lost after the fallback's end keeps the audio the server heard and finishes once", async () => {
    await using h = await conversation();
    h.play(1_000, "silence");
    h.play(200, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    socket.receive({ type: "speech-start", startSample: 8_000 });
    let acked = 0;
    const ack = () => {
      while (acked < audioFrames(socket).length)
        socket.receive({ type: "update", revision: ++acked, text: null });
    };
    h.play(600, "speech");
    h.play(1_500, "silence"); // the fallback ended at 1 800 ms while the server still listened
    ack();
    expect(h.state().status).toEqual({ kind: "capturing" });
    socket.receive({ type: "endpointing-lost" });
    h.play(40, "silence"); // the worklet acknowledges the cut
    ack();
    // The loss arrived at 3 300 ms; positions on the socket count from the pre-roll at 500 ms.
    await vi.waitFor(() =>
      expect(commands(socket).at(-1)).toEqual({ type: "finish", endSample: 2_800 * MS }),
    );
    expect(commands(socket).filter((command) => command.type === "finish")).toHaveLength(1);
    socket.receive({ type: "finished", text: "kept it all" });
    await vi.waitFor(() => expect(h.submits.map((submit) => submit.text)).toEqual(["kept it all"]));
  });

  it("endpointing lost while resumed speech is still unconfirmed keeps the new phrase", async () => {
    await using h = await conversation();
    h.play(1_000, "silence");
    h.play(200, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    socket.receive({ type: "speech-start", startSample: 8_000 });
    let acked = 0;
    const ack = () => {
      while (acked < audioFrames(socket).length)
        socket.receive({ type: "update", revision: ++acked, text: null });
    };
    h.play(600, "speech");
    h.play(1_400, "silence"); // the fallback ended at 1 800 ms while the server still listened
    h.play(100, "speech"); // the speaker resumes; too short for the fallback to confirm
    ack();
    socket.receive({ type: "endpointing-lost" });
    h.play(500, "speech");
    ack();
    expect(commands(socket).filter((command) => command.type === "finish")).toEqual([]);
    h.play(1_240, "silence");
    ack();
    // The resumed phrase ended at 3 800 ms; positions on the socket count from the pre-roll at 500 ms.
    await vi.waitFor(() =>
      expect(commands(socket).filter((command) => command.type === "finish")).toEqual([
        { type: "finish", endSample: 3_300 * MS },
      ]),
    );
  });

  it("speech right after unmuting starts the pre-roll at the unmute, and the fallback sees no muted energy", async () => {
    const fallback = scriptedFallback({ endAt: Infinity, endSample: 0 });
    await using h = await conversation({ fallback: fallback.create });
    h.play(1_000, "silence");
    h.controller.mute(true);
    h.play(1_000, "speech");
    h.controller.mute(false);
    const unmuted = h.captured;
    h.play(400, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    const first = positions(h.heard, 0, samplesOf(audioFrames(socket)[0]!));
    expect(first.start).toBeGreaterThanOrEqual(unmuted);
    expect(first.start).toBeLessThan(unmuted + 2 * QUANTUM);
    expect(Math.min(...fallback.pushed)).toBeGreaterThanOrEqual(first.start);
  });

  it("speech right after unmuting never takes audio the microphone heard before the unmute", async () => {
    const fallback = scriptedFallback({ endAt: Infinity, endSample: 0 });
    await using h = await conversation({ fallback: fallback.create, latency: 0.02 });
    h.play(1_000, "silence");
    h.controller.mute(true);
    h.play(1_000, "speech");
    h.controller.mute(false);
    const unmuted = h.captured;
    h.play(100, "silence");
    h.play(400, "speech");
    const socket = await h.socket(0);
    socket.open();
    socket.receive({ type: "ready", endpointing: true });
    // 20 ms of input latency: the first 320 samples after the unmute were heard while muted.
    const first = positions(h.heard, 0, samplesOf(audioFrames(socket)[0]!));
    expect(first.start).toBe(unmuted + 320);
    expect(Math.min(...fallback.pushed)).toBeGreaterThanOrEqual(first.start);
  });

  it("a destination that cannot be resolved releases the utterance's consent subscription", async () => {
    await using h = await conversation({
      transcriber: { kind: "cloud", prepared, provider: "openai", streams: true },
      route: (request) =>
        request.url.endsWith("/api/voice/cloud/keys")
          ? Promise.resolve(Response.json({ openai: false, xai: false }))
          : undefined,
    });
    h.play(1_000, "silence");
    h.play(300, "speech");
    expect(h.consentListeners).toBe(1); // the admitted utterance's
    await vi.waitFor(() =>
      expect(h.requests.some((request) => request.url.endsWith("/cloud/keys"))).toBe(true),
    );
    await vi.waitFor(() => expect(h.consentListeners).toBe(0));
    expect(h.sockets).toEqual([]);
  });

  it("a recording refused by a socket uploads once that socket closed, retrying a busy slot", async () => {
    const fallback = scriptedFallback({
      speechAt: 1_100 * MS,
      endAt: 2_000 * MS,
      endSample: 1_800 * MS,
    });
    let released = false; // the environment holds its speech slot until the socket closes
    const uploads: Array<{ readonly request: Request; readonly released: boolean }> = [];
    await using h = await conversation({
      fallback: fallback.create,
      closeHandshake: true,
      route: (request) => {
        if (!request.url.endsWith("/api/voice/transcribe")) return undefined;
        uploads.push({ request, released });
        // Even once closed, the slot frees a moment after the close reaches the client.
        const busy = !released || uploads.filter((upload) => upload.released).length === 1;
        return Promise.resolve(busy ? speechBusy() : Response.json({ text: "after the slot" }));
      },
    });
    h.play(1_000, "silence");
    h.play(800, "speech");
    const socket = await h.socket(0);
    h.play(300, "silence"); // the fallback has found the end before the socket is ready
    socket.open();
    socket.receive({ type: "ready", endpointing: false });
    expect(socket.closed).toBe(true);
    await vi.waitFor(() => expect(h.state().status).toEqual({ kind: "transcribing" }));
    h.play(100, "silence");

    released = true;
    socket.acknowledgeClose();
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    h.play(100, "silence");
    expect(uploads).toHaveLength(1);
    h.play(200, "silence");
    await vi.waitFor(() =>
      expect(h.submits.map((submit) => submit.text)).toEqual(["after the slot"]),
    );
    expect(uploads.map((upload) => upload.released)).toEqual([true, true]);
    const pcm = await transcribedPcm(uploads[1]!.request);
    expect(positions(h.heard, 0, pcm)).toEqual({ start: 500 * MS, end: 1_800 * MS });
  });

  it("an older open that fails after a reopen leaves the newer capture's utterance and devicechange alone", async () => {
    const modules: Array<PromiseWithResolvers<void>> = [];
    using _context = stubGlobal(
      "AudioContext",
      class {
        readonly sampleRate = RATE;
        readonly currentTime = 0;
        audioWorklet = {
          addModule: () => {
            const loaded = Promise.withResolvers<void>();
            modules.push(loaded);
            return loaded.promise;
          },
        };
        destination = {};
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    );
    using _node = stubGlobal(
      "AudioWorkletNode",
      class {
        readonly port = new Port();
        constructor(_context: unknown, name: string, init: unknown) {
          const worklet = new (processors.get(name)!)(init);
          this.port.send = (data) => worklet.port.onmessage?.({ data });
        }
        connect() {}
        disconnect() {}
      },
    );
    using _microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue({
      getTracks: () => [{ stop() {} }],
      getAudioTracks: () => [{ getSettings: () => ({}) }],
    } as unknown as MediaStream);
    const prepare = Promise.withResolvers<{ ok: true; value: string }>();
    using _bridge = stubGlobal("desktopBridge", {
      appleSpeech: { prepare: () => prepare.promise, supportedLocales: async () => [] },
      getPreferredSystemLanguages: () => ["en-US"],
    });
    const deviceChanges = vi.fn();
    const { capture, utterances } = createBrowserConversationCapture({
      getMicrophoneId: () => "",
      hasAudioConsent: () => true,
      onConsentChange: () => () => {},
      onDeviceChange: deviceChanges,
      destination: createConversationDestination({
        transcriber: { kind: "device" },
        getTranscriptionOptions: () => DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      }),
    });
    const listener = { onset() {}, frame() {} };
    const older = capture.open(listener, { gated: false }).catch(() => undefined);
    await vi.waitFor(() => expect(modules).toHaveLength(1));
    await capture.close();
    const newer = capture.open(listener, { gated: false });
    await vi.waitFor(() => expect(modules).toHaveLength(2));
    modules[1]!.resolve();
    await newer;
    await vi.waitFor(() => {
      navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
      expect(deviceChanges).toHaveBeenCalled();
    });
    const held = utterances.open(
      { kind: "held", at: 0, maxMs: 10_000 },
      {
        speechStart() {},
        endpoint() {},
        noSpeech() {},
        capped() {},
        failed() {},
      },
    );
    const streamed = held.stream();

    modules[0]!.resolve(); // the older open now fails: it was closed
    await older;
    deviceChanges.mockClear();
    navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
    expect(deviceChanges).toHaveBeenCalledOnce();
    prepare.resolve({ ok: true, value: "en-US" });
    await expect(streamed).resolves.toBe("ok");
    held.cancel();
    await capture.close();
  });

  it("an audio graph that never starts after the grant reads as a lost microphone", async () => {
    await using h = await conversation({ resume: () => new Promise(() => {}) });
    h.advance(9_000);
    expect(h.state().status).toEqual({ kind: "listening" });
    h.advance(1_000);
    expect(h.state().status).toEqual({ kind: "paused", reason: "microphone-lost" });
    expect(h.stopTrack).toHaveBeenCalledOnce();
  });

  it.each([
    ["the environment model", undefined, "/api/voice/transcribe"],
    [
      "a cloud provider",
      { kind: "cloud", prepared, provider: "openai", streams: true } as const,
      "/api/voice/cloud/openai/transcribe",
    ],
  ])(
    "a hold to %s records locally and uploads exactly what was captured between press and release",
    async (_label, transcriber, path) => {
      const status = Promise.withResolvers<void>();
      const uploads: Request[] = [];
      await using h = await conversation({
        ...(transcriber ? { transcriber } : {}),
        latency: 0.02,
        route: (request) => {
          if (request.url.endsWith("/api/voice/status") || request.url.endsWith("/cloud/keys"))
            return status.promise.then(() =>
              request.url.endsWith("/keys")
                ? Response.json({ openai: true, xai: false })
                : Response.json(status_),
            );
          if (!request.url.endsWith(path)) return undefined;
          uploads.push(request);
          return Promise.resolve(Response.json({ text: "held words" }));
        },
      });
      h.play(1_000, "silence");
      expect(h.controller.hold.start()).toBe(true);
      const pressed = h.captured;
      h.play(1_010, "speech"); // not a whole number of chunks
      h.hold(true);
      h.controller.hold.release();
      const released = h.captured;
      h.play(500, "speech"); // after release, while the destination and the worklet lag
      status.resolve();
      await vi.waitFor(() =>
        expect(
          h.requests.filter((request) => request.url.includes("/api/voice/")),
        ).not.toHaveLength(0),
      );
      expect(uploads).toEqual([]);
      h.hold(false);
      await vi.waitFor(() => expect(uploads).toHaveLength(1));
      // 20 ms of input latency: the press and release reached the graph 320 samples later.
      const pcm = await transcribedPcm(uploads[0]!);
      expect(positions(h.heard, 0, pcm)).toEqual({ start: pressed + 320, end: released + 320 });
      await vi.waitFor(() =>
        expect(h.submits.map((submit) => submit.text)).toEqual(["held words"]),
      );
      expect(h.sockets).toEqual([]);
    },
  );

  it("an Apple Speech hold transcribes once on the Mac and opens no socket", async () => {
    const transcribe = vi.fn(async (_input: { locale: string; pcm: Uint8Array }) => ({
      ok: true as const,
      value: "held on device",
    }));
    using _bridge = stubGlobal("desktopBridge", {
      appleSpeech: {
        prepare: async () => ({ ok: true, value: "en-US" }),
        transcribe,
        supportedLocales: async () => [],
      },
      getPreferredSystemLanguages: () => ["en-US"],
    });
    await using h = await conversation({ transcriber: { kind: "device" } });
    h.play(500, "silence");
    expect(h.controller.hold.start()).toBe(true);
    const pressed = h.captured;
    h.play(700, "speech");
    h.controller.hold.release();
    const released = h.captured;
    h.play(40, "silence");
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
    const pcm = new Float32Array(transcribe.mock.calls[0]![0].pcm.slice().buffer);
    expect(positions(h.heard, 0, pcm)).toEqual({ start: pressed, end: released });
    await vi.waitFor(() =>
      expect(h.submits.map((submit) => submit.text)).toEqual(["held on device"]),
    );
    expect(h.sockets).toEqual([]);
  });

  it("a grant changed while a hold's upload is in flight never yields its transcript", async () => {
    const upload = Promise.withResolvers<Response>();
    await using h = await conversation({
      route: (request) =>
        request.url.endsWith("/api/voice/transcribe") ? upload.promise : undefined,
    });
    h.play(500, "silence");
    h.controller.hold.start();
    h.play(700, "speech");
    h.controller.hold.release();
    h.play(40, "silence");
    await vi.waitFor(() =>
      expect(h.requests.some((request) => request.url.endsWith("/transcribe"))).toBe(true),
    );
    h.hold(true); // no ticks, and no storage event reports the change
    h.consent(false, false);
    upload.resolve(Response.json({ text: "should not send" }));
    await vi.waitFor(() => expect(h.state().notice).toMatchObject({ kind: "didnt-catch-that" }));
    expect(h.submits).toEqual([]);
  });
});
