/// <reference lib="dom" />
import type { EnvironmentSpeechStatus, SpeechStreamEvent } from "@t3tools/contracts";
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

interface FakeVoiceSocket {
  readonly commands: Array<{ readonly type: string }>;
  readonly wasOpen: boolean;
  readonly samples: number;
  readonly readyState: number;
  /** Silero's verdicts; after an endpoint the environment sends `finished` on its own. */
  speechStart(): void;
  endpoint(voicedMs: number): void;
  noSpeech(): void;
}

declare global {
  interface Window {
    voiceFake: {
      readonly sockets: ReadonlyArray<FakeVoiceSocket>;
      readonly spoken: ReadonlyArray<string>;
      /** Everything the app played, in order: spoken text, and `cue` for each sampled cue. */
      readonly played: ReadonlyArray<string>;
      /** What the environment transcribes from an utterance it heard speech in. */
      transcript: string;
      /** Where the app's capture worklet has ticked through, in 16 kHz samples. */
      readonly captured: number;
      /** The microphone hears speech-level noise for `ms`; settles once it has played. */
      say(ms: number): Promise<void>;
      /** Settles once socket `index` has opened, even if it has closed since. */
      opened(index: number): Promise<void>;
      heard(socket: number, samples: number): Promise<void>;
      /** Settles once the app's capture has processed through `sample`. */
      capturedThrough(sample: number): Promise<void>;
      speaking(): Promise<void>;
      /** System speech finishes every segment it was given. */
      endSpeech(): void;
    };
  }
}

const SAID = "Give me a short tour";

test(
  "A voice conversation sends speech once, ignores noise and its own playback, and reads only the final answer",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", { "src/math.ts": "export const sum = 1 + 1;\n" });
    const thread = await t3.thread({ project, title: "Voice tour", messages: ["first"] });

    const status = {
      supported: true,
      state: "ready",
      modelId: "scenario-speech",
      model: "Scenario speech model",
      size: 1_048_576,
      supportsStreaming: true,
      supportsTranslation: false,
      acceleration: "cpu",
      benchmarkTier: "cpu",
      modelUnloadTimeout: "never",
      gpuDevices: [],
    } satisfies EnvironmentSpeechStatus;
    await browser.route(/\/api\/voice\/status$/, (route) => route.fulfill({ json: status }));

    // Fakes at the device boundary: the microphone, the environment's /ws/voice and system speech.
    await browser.addInitScript(() => {
      const waiters: Array<() => void> = [];
      const changed = () => waiters.splice(0).forEach((wake) => wake());
      const until = (ready: () => boolean) =>
        new Promise<void>((resolve) => {
          const check = () => (ready() ? resolve() : void waiters.push(check));
          check();
        });

      let audio: { context: AudioContext; output: MediaStreamAudioDestinationNode } | null = null;
      // The app's sampled cues (done, needs-you) start buffer sources on its own context.
      const played: string[] = [];
      const fakeContexts = new WeakSet<BaseAudioContext>();
      const createBufferSource = AudioContext.prototype.createBufferSource;
      AudioContext.prototype.createBufferSource = function (this: AudioContext) {
        const source = createBufferSource.call(this);
        if (fakeContexts.has(this)) return source;
        const start = source.start.bind(source);
        source.start = (...args: Parameters<AudioBufferSourceNode["start"]>) => {
          played.push("cue");
          start(...args);
        };
        return source;
      };
      // A hash, so every run hears the same samples.
      const sample = (i: number) => {
        let t = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
        t = Math.imul(t ^ (t >>> 13), 0xc2b2ae35);
        return (((t ^ (t >>> 16)) >>> 0) / 2 ** 32) * 2 - 1;
      };
      const noise = (context: AudioContext, ms: number, level: number) => {
        const length = Math.ceil((context.sampleRate * ms) / 1000);
        const buffer = context.createBuffer(1, length, context.sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < length; i++) data[i] = level * sample(i);
        const source = context.createBufferSource();
        source.buffer = buffer;
        return source;
      };
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async () => {
          if (audio === null) {
            const context = new AudioContext({ sampleRate: 16_000 });
            fakeContexts.add(context);
            const output = context.createMediaStreamDestination();
            const room = noise(context, 2_000, 0.001);
            room.loop = true;
            room.connect(output);
            room.start();
            audio = { context, output };
          }
          await audio.context.resume();
          changed();
          return audio.output.stream;
        },
      });

      // Observes the app's capture worklet ticks: frames it heard, not frames the fake played.
      let captured = 0;
      window.AudioWorkletNode = new Proxy(window.AudioWorkletNode, {
        construct: (target, args: ConstructorParameters<typeof AudioWorkletNode>) => {
          const node = Reflect.construct(target, args) as AudioWorkletNode;
          node.port.addEventListener("message", ({ data }: MessageEvent) => {
            const tick = data as { t?: string; sample?: number; samples?: number };
            if (tick.t !== "tick") return;
            captured = Math.max(captured, (tick.sample ?? 0) + (tick.samples ?? 0));
            changed();
          });
          return node;
        },
      });

      // Answers as apps/server/src/speech/stream.ts does for an endpointing, non-cloud stream.
      const sockets: VoiceSocket[] = [];
      class VoiceSocket extends EventTarget {
        readonly commands: Array<{ readonly type: string }> = [];
        samples = 0;
        readyState = 0;
        wasOpen = false;
        binaryType = "arraybuffer";
        private revision = 0;
        private verdict: "endpoint" | "no-speech" | null = null;
        constructor() {
          super();
          sockets.push(this);
          queueMicrotask(() => {
            this.readyState = 1;
            this.wasOpen = true;
            this.dispatchEvent(new Event("open"));
            changed();
          });
        }
        send(data: string | ArrayBuffer | ArrayBufferView) {
          if (typeof data === "string") {
            const command = JSON.parse(data) as { readonly type: string };
            this.commands.push(command);
            if (command.type === "start") this.emit({ type: "ready", endpointing: true });
            // Past an endpoint the utterance is already being transcribed; no-speech leaves nothing.
            else if (this.verdict !== "endpoint")
              this.finished(this.verdict === "no-speech" ? "" : fake.transcript);
          } else {
            this.samples += data.byteLength / 4;
            this.emit({ type: "update", revision: ++this.revision, text: null });
          }
          changed();
        }
        speechStart() {
          this.emit({ type: "speech-start", startSample: 0 });
        }
        endpoint(voicedMs: number) {
          this.verdict = "endpoint";
          this.emit({ type: "endpoint", endSample: this.samples, voicedMs });
          this.finished(fake.transcript);
        }
        noSpeech() {
          this.verdict = "no-speech";
          this.emit({ type: "no-speech" });
        }
        private finished(text: string) {
          this.emit({ type: "finished", text });
          queueMicrotask(() => this.close());
        }
        // Delivered after the call that caused it, as a network reply is.
        private emit(event: SpeechStreamEvent) {
          queueMicrotask(() => {
            if (this.readyState !== 1) return;
            this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
          });
        }
        close() {
          if (this.readyState === 3) return;
          this.readyState = 3;
          this.dispatchEvent(new CloseEvent("close"));
          changed();
        }
      }
      window.WebSocket = new Proxy(window.WebSocket, {
        construct: (target, args: ConstructorParameters<typeof WebSocket>) =>
          String(args[0]).includes("/ws/voice")
            ? (new VoiceSocket() as unknown as WebSocket)
            : Reflect.construct(target, args),
      });

      const spoken: string[] = [];
      const playing: Array<() => void> = [];
      const voice = {
        localService: true,
        lang: "en-US",
        name: "Ava",
        voiceURI: "ava",
        default: true,
      };
      // Chrome's utterance only accepts real voices, so the fake engine brings its own.
      class FakeUtterance extends EventTarget {
        voice: unknown = null;
        lang = "";
        rate = 1;
        pitch = 1;
        volume = 1;
        onstart: ((event: Event) => void) | null = null;
        onend: ((event: Event) => void) | null = null;
        onerror: ((event: Event) => void) | null = null;
        text: string;
        constructor(text = "") {
          super();
          this.text = text;
        }
      }
      Object.defineProperty(window, "SpeechSynthesisUtterance", {
        configurable: true,
        value: FakeUtterance,
      });
      Object.defineProperty(window, "speechSynthesis", {
        configurable: true,
        value: Object.assign(new EventTarget(), {
          paused: false,
          getVoices: () => [voice],
          cancel() {},
          resume() {},
          speak(utterance: SpeechSynthesisUtterance) {
            if (!utterance.text.trim()) return;
            spoken.push(utterance.text);
            played.push(utterance.text);
            utterance.onstart?.(new Event("start") as SpeechSynthesisEvent);
            playing.push(() => utterance.onend?.(new Event("end") as SpeechSynthesisEvent));
            changed();
          },
        }),
      });

      const fake: Window["voiceFake"] = {
        sockets,
        spoken,
        played,
        transcript: "",
        get captured() {
          return captured;
        },
        say: (ms) =>
          new Promise((resolve, reject) => {
            if (audio === null) return reject(new Error("The microphone is not open"));
            const speech = noise(audio.context, ms, 0.3);
            speech.connect(audio.output);
            speech.onended = () => resolve();
            speech.start();
          }),
        opened: (index) => until(() => sockets[index]?.wasOpen ?? false),
        heard: (socket, samples) => until(() => (sockets[socket]?.samples ?? 0) >= samples),
        capturedThrough: (sample) => until(() => captured >= sample),
        speaking: () => until(() => playing.length > 0),
        endSpeech: () => playing.splice(0).forEach((end) => end()),
      };
      window.voiceFake = fake;
    });

    // Consent for this device: the only paired environment transcribes.
    await t3.open(thread);
    const threadPath = new URL(await browser.url()).pathname;
    await screen.getByRole("button", "Start voice input").tap();
    await screen.getByRole("combobox", "Transcribe with").tap();
    await screen.getByRole("option").nth(1).tap();
    await app.open(threadPath);

    await screen.getByRole("button", "Voice conversation").tap();
    await screen.getByText("Listening", { exact: true }).waitFor();

    // A noise burst opens a stream the environment hears no speech in: nothing is sent.
    await browser.evaluate(async () => {
      await window.voiceFake.say(300);
      await window.voiceFake.opened(0);
      window.voiceFake.sockets[0]!.noSpeech();
      return null;
    });

    // Speech: the environment confirms it, ends it, and transcribes it once.
    await browser.evaluate(async (text) => {
      const fake = window.voiceFake;
      fake.transcript = text;
      const said = fake.say(1_200);
      // The app drops the burst's stream on no-speech, so this utterance opens the next socket.
      await fake.opened(1);
      fake.sockets[1]!.speechStart();
      await said;
      await fake.heard(1, 16_000);
      fake.sockets[1]!.endpoint(1_200);
      return null;
    }, SAID);
    await screen.getByText("Sent", { exact: true }).waitFor();
    await app.screenshot("voice-message-sent");

    // The reply to the spoken message is read aloud. Which items count as the answer is
    // covered per provider shape by the voice event reducer's tests.
    await browser.evaluate(() => window.voiceFake.speaking().then(() => null));
    await app.screenshot("speaking-final-answer");

    // Our own audio on speakers: capture stays closed, so speech-level sound opens nothing.
    const sockets = await browser.evaluate(async () => {
      const fake = window.voiceFake;
      const from = fake.captured;
      await fake.say(1_000);
      // Past the burst's last frame, with room for the hop from the fake's graph to the app's.
      await fake.capturedThrough(from + 24_000);
      return fake.sockets.length;
    });
    expect(sockets, "Sound during playback opens no stream").toBe(2);
    await browser.evaluate(() => {
      window.voiceFake.endSpeech();
      return null;
    });
    // Once playback drains, capture reopens; a duplicate reply would have played first.
    await screen.getByText("Listening", { exact: true }).waitFor();
    const spoken = await browser.evaluate(() => [...window.voiceFake.spoken]);
    expect(spoken, "The reply is read aloud once").toEqual(["second fixture turn complete."]);
    // A spoken answer is its own signal: no done cue holds back its first word.
    const played = await browser.evaluate(() => [...window.voiceFake.played]);
    expect(played, "The answer plays first, with no done cue").toEqual([
      "second fixture turn complete.",
    ]);

    // With the strip gone, the thread holds the one message: the burst and playback sent none.
    await screen.getByRole("button", "End voice conversation").tap();
    await expect(screen.getByText(SAID, { exact: true })).toHaveCount(1);
    const streams = await browser.evaluate(() =>
      window.voiceFake.sockets.map((socket) => socket.commands.map((command) => command.type)),
    );
    expect(streams, "The burst is never finished and nothing opened after the reply").toEqual([
      ["start"],
      ["start"],
    ]);
  },
);
