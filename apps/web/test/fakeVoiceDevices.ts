// The device side of a voice conversation, faked at the browser's own boundaries: the
// microphone and audio graph (running the real capture worklet), the /ws/voice socket, the
// environment's speech HTTP routes, system speech and the clock audio is stamped with.
import type { SpeechStreamEvent, SpeechStreamText } from "@t3tools/contracts";
import { vi } from "vite-plus/test";

import { voiceClock } from "../src/speech/useVoiceConversation";
import { stubGlobal } from "./render";

const RATE = 16_000;
const ORIGIN_FRAME = 4_096;
const MS = RATE / 1000;
const QUANTUM = 128;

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
  await import("../src/speech/pcmWorklet");
  return registered;
})();

const noise = (i: number) => {
  let t = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
  t = Math.imul(t ^ (t >>> 13), 0xc2b2ae35);
  return (((t ^ (t >>> 16)) >>> 0) / 2 ** 32) * 2 - 1;
};
const LEVEL = { silence: 0.001, speech: 0.3 };

export interface FakeVoiceSocket {
  readonly url: string;
  closed: boolean;
  /** Commands the client sent, such as `start` and `finish`. */
  readonly commands: Array<{ readonly type: string }>;
  /** Live preview text each later audio acknowledgement carries, as an older server sends. */
  preview: SpeechStreamText | null;
  /** The server accepts the stream with endpointing. */
  ready(): void;
  receive(event: SpeechStreamEvent): void;
}

export interface SpokenSegment {
  readonly text: string;
  /** The engine finished the segment. */
  end(): void;
}

const STATUS = {
  supported: true,
  state: "ready",
  modelId: "native-streaming",
  model: "Native streaming",
  size: 1,
  supportsStreaming: true,
  supportsBufferedStreaming: true,
  supportsTranslation: false,
  languages: ["en"],
  supportsLanguageDetection: false,
  acceleration: "cpu",
  modelUnloadTimeout: "never",
  gpuDevices: [],
  benchmarkTier: "cpu",
};

/** Installs the fakes; call after `installFakeEnvironment`, whose fetch it wraps. */
export function installVoiceDevices() {
  const resources = new DisposableStack();
  let graphTime = ORIGIN_FRAME / RATE;
  const clockStart = performance.now();
  const clock = () => clockStart + graphTime * 1000;
  let captured = 0;
  let processor: Processor | null = null;
  const sockets: FakeVoiceSocket[] = [];
  const spoken: SpokenSegment[] = [];
  const uploads: Array<{ respond(text: string): void }> = [];
  const stopTrack = vi.fn();

  // The conversation's clock moves with the audio the microphone hears.
  const realClock = voiceClock.now;
  voiceClock.now = clock;
  resources.defer(() => {
    voiceClock.now = realClock;
  });
  resources.use(
    stubGlobal(
      "AudioContext",
      class {
        readonly sampleRate = RATE;
        get currentTime() {
          return graphTime;
        }
        readonly audioWorklet = { addModule: async () => {} };
        readonly destination = {};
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
        readonly port = new Port();
        constructor(_context: unknown, name: string, init: unknown) {
          const worklet = new (processors.get(name)!)(init);
          processor = worklet;
          this.port.send = (data) => worklet.port.onmessage?.({ data });
          const port = this.port;
          worklet.port.send = (data) => queueMicrotask(() => port.onmessage?.({ data }));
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
        getAudioTracks: () => [{ getSettings: () => ({}) }],
      }) as unknown as MediaStream,
  );
  resources.defer(() => microphone.mockRestore());
  resources.use(
    stubGlobal(
      "WebSocket",
      class extends EventTarget implements FakeVoiceSocket {
        closed = false;
        readonly commands: Array<{ readonly type: string }> = [];
        preview: SpeechStreamText | null = null;
        constructor(readonly url: string) {
          super();
          sockets.push(this);
        }
        private revision = 0;
        send(data: string | Uint8Array) {
          if (typeof data === "string") this.commands.push(JSON.parse(data));
          // The server acknowledges each audio frame, so the client keeps sending.
          else
            queueMicrotask(() =>
              this.receive({ type: "update", revision: ++this.revision, text: this.preview }),
            );
        }
        close() {
          if (this.closed) return;
          this.closed = true;
          this.dispatchEvent(new Event("close"));
        }
        ready() {
          this.dispatchEvent(new Event("open"));
          this.receive({ type: "ready", endpointing: true });
        }
        receive(event: SpeechStreamEvent) {
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
        }
      },
    ),
  );
  const environmentFetch = globalThis.fetch;
  resources.use(
    stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new Request(input, init).url;
      if (url.endsWith("/api/voice/status")) return Response.json(STATUS);
      if (url.endsWith("/api/voice/transcribe")) {
        const { promise, resolve } = Promise.withResolvers<Response>();
        uploads.push({ respond: (text) => resolve(Response.json({ text })) });
        return promise;
      }
      if (url.includes("/api/auth/websocket-ticket")) {
        return Response.json({ ticket: "media-ticket", expiresAt: "2030-01-01T00:00:00.000Z" });
      }
      return environmentFetch(input, init);
    }),
  );
  // An installed voice; the engine starts each segment at once and ends it when told.
  resources.use(
    stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        voice: unknown = null;
        lang = "";
        rate = 1;
        volume = 1;
        onstart: (() => void) | null = null;
        onend: (() => void) | null = null;
        onerror: ((event: { error: string }) => void) | null = null;
        constructor(readonly text: string) {}
      },
    ),
  );
  const voice = { localService: true, lang: "en-US", name: "Ava", voiceURI: "ava", default: true };
  resources.use(
    stubGlobal(
      "speechSynthesis",
      Object.assign(new EventTarget(), {
        paused: false,
        getVoices: () => [voice],
        cancel() {},
        resume() {},
        speak(utterance: {
          readonly text: string;
          readonly onstart: (() => void) | null;
          readonly onend: (() => void) | null;
        }) {
          if (!utterance.text.trim()) return;
          utterance.onstart?.();
          spoken.push({ text: utterance.text, end: () => utterance.onend?.() });
        },
      }),
    ),
  );

  return {
    sockets,
    /** Held recordings, uploaded once each; `respond` is the environment's transcript. */
    uploads,
    spoken,
    stopTrack,
    microphone,
    /** Waits for the capture worklet to exist: the conversation opened its microphone. */
    get listening() {
      return processor !== null;
    },
    /** The microphone hears `ms` of `sound`; the page clock moves with it. */
    play(ms: number, sound: keyof typeof LEVEL) {
      for (let left = ms * MS; left > 0; left -= QUANTUM) {
        const length = Math.min(QUANTUM, left);
        const samples = new Float32Array(length);
        for (let i = 0; i < length; i++) samples[i] = LEVEL[sound] * noise(captured + i);
        processor?.process([[samples]]);
        captured += length;
        graphTime += length / RATE;
      }
    },
    [Symbol.dispose]: () => resources.dispose(),
  };
}

export type VoiceDevices = ReturnType<typeof installVoiceDevices>;
