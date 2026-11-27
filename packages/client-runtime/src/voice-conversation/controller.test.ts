import {
  CommandId,
  type FrontModelHistory,
  type FrontModelProblem,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type VoiceSessionClientMessage,
  VoiceSessionError,
  type VoiceSessionEvent,
} from "@t3tools/contracts";
import {
  buildThreadStateBlock,
  type ConversationEngine,
  type ConversationState,
  type ConversationThreadView,
  createRenderedSpeechOutput,
  createSpokenSendLedger,
  PCM_SAMPLE_RATE,
  type SpeechOutput,
  type SpeechVoice,
  type SpokenRecoveryReason,
  type SpokenSubmit,
  type SpokenSubmitOutcome,
  type UtteranceCut,
  type UtteranceListener,
  type UtteranceStart,
  type UtteranceTranscript,
  startConversation,
  type VoiceThreadEvent,
} from "@t3tools/client-runtime/voice-conversation";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import type { Onset } from "./onset.ts";
import { createSpeechQueue } from "./speech.ts";
import { applyFixtureEvents, fixtureThread } from "./events.testFixtures.ts";

import {
  acquireVoiceSession,
  releaseVoiceSession,
  resetVoiceInputGlobalsForTests,
  VoiceBusyError,
  VoiceInputController,
} from "../voice-input/controller.ts";
import { resetConversationGlobalsForTests } from "./controller.ts";

beforeEach(() => {
  resetVoiceInputGlobalsForTests();
  resetConversationGlobalsForTests();
});

const MINUTE = 60_000;

const THREAD = ThreadId.make("thread-voice");

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

interface FakeUtterance {
  readonly start: UtteranceStart;
  readonly events: UtteranceListener;
  readonly streams: Deferred<"ok" | "busy">[];
  readonly ends: Array<{
    readonly cut: UtteranceCut;
    readonly done: Deferred<UtteranceTranscript>;
  }>;
  readonly seals: UtteranceCut[];
  cancelled: boolean;
  withdraws: boolean; // what `mute()` answers: nothing reached the transcriber yet
  readonly sealed: Deferred<void>; // `end` was called
}

// What the fake output was asked to play; cues read as `cue:<kind>`.
interface FakeSound {
  readonly text: string;
  readonly voice: SpeechVoice | null;
  readonly rate: number | null;
  readonly signal: AbortSignal;
  readonly gateOpen: boolean; // the capture gate when the sound started
  readonly done: Deferred<void>;
  readonly onStart: ((latencyMs?: number) => void) | undefined;
  settled: Promise<void>; // what the queue awaits for this sound
  audible?: Promise<void>; // a rendered sound's first chunk reached the player
}

type Play = (
  text: string,
  voice: SpeechVoice | null,
  rate: number | null,
  signal: AbortSignal,
  onStart?: (latencyMs?: number) => void,
) => Promise<void>;

// Records each sound in `sounds`; it ends when the test resolves its `done`.
function recordSounds(sounds: FakeSound[], gateOpen: () => boolean): Play {
  return (text, voice, rate, signal, onStart) => {
    const done = deferred<void>();
    const settled = done.promise;
    sounds.push({ text, voice, rate, signal, gateOpen: gateOpen(), done, onStart, settled });
    return done.promise;
  };
}

// The audio device behind a rendered voice: what it has played and its ducks, set and read by tests.
interface FakeAudio {
  heard: number; // share of the segment playing or last cut
  readonly ducks: boolean[];
  loaded: Promise<void>; // the voice model, which synthesizes nothing before it settles
}
const fakeAudio = (): FakeAudio => ({ heard: 0, ducks: [], loaded: Promise.resolve() });

// A rendered voice fakes its engine and audio device: each segment is one second of audio, synthesized
// at once, and it plays until the test ends the sound.
function fakeOutput(
  kind: SpeechOutput["kind"],
  sounds: FakeSound[],
  play: Play,
  audio = fakeAudio(),
): SpeechOutput {
  const cue: SpeechOutput["cue"] = (cueKind, { signal }) =>
    play(`cue:${cueKind}`, null, null, signal);
  if (kind === "device") {
    return {
      kind,
      speak: (text, { voice, rate, signal, onStart }) => play(text, voice, rate, signal, onStart),
      cue,
    };
  }
  let sounding = Promise.resolve();
  const output = createRenderedSpeechOutput({
    source: {
      async *stream(text, { voice, rate, signal }) {
        sounding = play(text, voice, rate, signal);
        await audio.loaded;
        yield new Int16Array(PCM_SAMPLE_RATE);
      },
    },
    player: {
      async play(open, { signal, onStart }) {
        audio.heard = 0;
        const iterator = open(signal)[Symbol.asyncIterator]();
        const aborted = new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        while (!(await Promise.race([iterator.next(), aborted])).done);
        onStart?.();
        await Promise.race([sounding, aborted]);
      },
      duck: (on) => audio.ducks.push(on),
      playedMs: () => 0,
      heard: () => audio.heard,
    },
    cue,
  });
  return {
    ...output,
    speak(text, options) {
      const audible = deferred<void>();
      const spoken = output.speak(text, {
        ...options,
        onStart: (latencyMs) => {
          audible.resolve();
          options.onStart?.(latencyMs);
        },
      });
      sounds.at(-1)!.settled = spoken;
      sounds.at(-1)!.audible = audible.promise;
      return spoken;
    },
  };
}

const answer = (run: string, text: string, item = `${run}-answer`): VoiceThreadEvent => ({
  kind: "answer",
  runId: RunId.make(run),
  itemId: TurnItemId.make(item),
  text,
});

const idle = (overrides: Partial<ConversationThreadView> = {}): ConversationThreadView => ({
  running: false,
  pendingRequest: false,
  ...overrides,
});

// Fakes the server boundary: each submit whose `ready()` holds is a sent frame whose outcome a test
// settles. With `lane`, it waits behind another command on the thread until `free()`.
function sharedLedger(options: { lane?: boolean } = {}) {
  const submits: SpokenSubmit[] = [];
  const outcomes: Deferred<SpokenSubmitOutcome>[] = [];
  const held: Array<() => void> = [];
  const submit = (input: SpokenSubmit, ready: () => boolean) => {
    const outcome = deferred<SpokenSubmitOutcome>();
    outcomes.push(outcome);
    const enter = () => {
      if (ready()) submits.push(input);
      else outcome.resolve({ kind: "unsent", reason: { kind: "failed" } });
    };
    if (options.lane) held.push(enter);
    else enter();
    return outcome.promise;
  };
  return {
    ledger: createSpokenSendLedger(),
    submit,
    submits,
    free: () => {
      for (const enter of held.splice(0)) enter();
    },
    outcome: (index: number) => outcomes[index]!.promise,
    async settle(index: number, outcome: SpokenSubmitOutcome) {
      outcomes[index]!.resolve(outcome);
      await outcomes[index]!.promise;
    },
  };
}

type Shared = ReturnType<typeof sharedLedger>;

// One voice session as the client sees it; a test delivers its events and releases it by hand.
interface FakeLink {
  readonly history: FrontModelHistory;
  readonly historyDestination: string | undefined;
  readonly sent: VoiceSessionClientMessage[];
  ends: number;
  refuse: (message: VoiceSessionClientMessage) => boolean;
  emit(event: VoiceSessionEvent): void;
  ready(destination?: string): void;
  /** The server let the thread go. */
  release(): Promise<void>;
  /** The stream failed, so `done` rejects. */
  lose(): Promise<void>;
  /** The server refused the start. */
  refuseStart(code: VoiceSessionError["code"]): Promise<void>;
}

// Fakes the voice session RPC at the engine boundary.
function fakeEngine() {
  const links: FakeLink[] = [];
  const logged: string[] = [];
  const waiters = new Set<{ test(): boolean; resolve(): void }>();
  const check = () => {
    for (const waiter of waiters) {
      if (!waiter.test()) continue;
      waiters.delete(waiter);
      waiter.resolve();
    }
  };
  // Resolves once a call into the fake made `test` true.
  const until = (test: () => boolean) =>
    new Promise<void>((resolve) => {
      if (test()) resolve();
      else waiters.add({ test, resolve });
    });
  const engine: ConversationEngine = {
    open(history, on, historyDestination) {
      const done = deferred<void>();
      const link: FakeLink = {
        history,
        historyDestination,
        sent: [],
        ends: 0,
        refuse: () => false,
        emit: on,
        ready: (destination) =>
          on({
            type: "ready",
            sessionId: `s${links.indexOf(link)}`,
            capabilities: { input: "transcript", output: "text", bargeIn: "client" },
            ...(destination === undefined ? {} : { destination }),
          }),
        async release() {
          done.resolve();
          await done.promise;
        },
        async lose() {
          done.reject(new Error("stream lost"));
          await done.promise.catch(() => undefined);
        },
        async refuseStart(code) {
          done.reject(new VoiceSessionError({ code }));
          await done.promise.catch(() => undefined);
        },
      };
      links.push(link);
      check();
      return {
        done: done.promise,
        send(message) {
          link.sent.push(message);
          check();
          return link.refuse(message) ? Promise.reject(new Error("refused")) : Promise.resolve();
        },
        end() {
          link.ends++;
          check();
        },
      };
    },
    log(message, detail) {
      logged.push(`${message}: ${String(detail.utteranceId)}`);
    },
  };
  const ofType = (link: FakeLink, type: VoiceSessionClientMessage["type"]) =>
    link.sent.filter((message) => message.type === type);
  return {
    engine,
    links,
    logged,
    async link(index: number) {
      await until(() => links.length > index);
      return links[index]!;
    },
    /** The `count`th message of `type` the link sent, once it has. */
    async sent(link: FakeLink, type: VoiceSessionClientMessage["type"], count = 1) {
      await until(() => ofType(link, type).length >= count);
      return ofType(link, type)[count - 1]!;
    },
    ofType,
    ended: (link: FakeLink) => until(() => link.ends > 0),
  };
}

type FakeEngine = ReturnType<typeof fakeEngine>;

// Fakes only the capture, transcription and server boundaries; time and samples move by hand.
async function harness(
  options: {
    shared?: Shared;
    view?: ConversationThreadView;
    open?: () => void;
    prompt?: boolean; // capture waits on a permission prompt until `grant()`
    silent?: boolean; // capture never delivers a frame
    close?: () => Promise<void>;
    streamLog?: string[];
    log?: string[];
    name?: string;
    engine?: FakeEngine;
    output?: SpeechOutput["kind"];
  } = {},
) {
  const shared = options.shared ?? sharedLedger();
  let listener!: { onset(onset: Onset): void; frame(at: number): void };
  let opened = deferred<void>();
  let clock = 1000;
  let sample = 16_000;
  let nextId = 0;
  const capture = {
    gatedAtOpen: null as boolean | null,
    gate: [] as boolean[],
    armed: true, // the onset gate fires once, then waits for a rearm
    rearms: 0,
    cuts: 0,
    opens: 0,
    closes: 0,
    get closed() {
      return capture.closes > 0;
    },
    live: false, // open and delivering a frame whenever time passes
    silent: options.silent ?? false,
    prompt: options.prompt ?? false,
    log: [] as string[], // cut, rearm, gate:<open>, utterance
  };
  const utterances: FakeUtterance[] = [];
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const states: ConversationState[] = [];
  const sounds: FakeSound[] = [];
  const audio = fakeAudio();
  const requests = new Map<string, string | null>(); // open requests and their summaries
  const gateOpen = () => capture.gate.at(-1) ?? capture.gatedAtOpen === false;
  const play = recordSounds(sounds, gateOpen);
  // Granted capture delivers its first frame at once.
  const grant = async () => {
    capture.live = true;
    opened.resolve();
    await opened.promise;
    if (!capture.silent) listener.frame(clock);
  };
  const deny = async (
    error: unknown = new DOMException("Permission denied", "NotAllowedError"),
  ) => {
    opened.reject(error);
    await opened.promise.catch(() => undefined);
  };

  const started = await startConversation({
    threadId: THREAD,
    view: options.view ?? idle(),
    capture: {
      open(next, { gated }) {
        try {
          options.open?.();
        } catch (error) {
          return Promise.reject(error); // the contract: rejects, never throws
        }
        listener = next;
        capture.gatedAtOpen = gated;
        capture.opens++;
        sample = 0; // a fresh capture restarts its sample clock
        options.log?.push(`${options.name}:open`);
        opened = deferred<void>();
        if (!capture.prompt) void grant();
        return opened.promise;
      },
      close: () => {
        capture.closes++;
        capture.live = false;
        options.log?.push(`${options.name}:close`);
        return options.close?.() ?? Promise.resolve();
      },
      setGate: (open) => {
        capture.gate.push(open);
        capture.log.push(`gate:${open}`);
      },
      cut: () => {
        capture.cuts++;
        capture.log.push("cut");
      },
      rearm: () => {
        if (capture.armed) return;
        capture.armed = true;
        capture.rearms++;
        capture.log.push("rearm");
      },
    },
    utterances: {
      open(start, events) {
        capture.log.push("utterance");
        const utterance: FakeUtterance = {
          start,
          events,
          streams: [],
          ends: [],
          seals: [],
          cancelled: false,
          withdraws: true,
          sealed: deferred<void>(),
        };
        utterances.push(utterance);
        return {
          stream() {
            options.streamLog?.push("stream");
            const result = deferred<"ok" | "busy">();
            utterance.streams.push(result);
            return result.promise;
          },
          seal(cut) {
            options.streamLog?.push("seal");
            utterance.seals.push(cut);
          },
          end() {
            options.streamLog?.push("end");
            const done = deferred<UtteranceTranscript>();
            utterance.ends.push({ cut: utterance.seals.at(-1)!, done });
            utterance.sealed.resolve();
            return done.promise;
          },
          mute() {
            if (utterance.withdraws) utterance.cancelled = true;
            return utterance.withdraws;
          },
          cancel() {
            utterance.cancelled = true;
          },
        };
      },
    },
    ledger: shared.ledger,
    submit: shared.submit,
    speech: {
      output: fakeOutput(options.output ?? "device", sounds, play, audio),
      voice: () => ({ id: "chosen-voice", language: "fr", rate: 1.25 }),
      requestSummary: (key) => (requests.has(key) ? requests.get(key) : undefined),
    },
    ids: () => {
      nextId++;
      return { messageId: MessageId.make(`m${nextId}`), commandId: CommandId.make(`c${nextId}`) };
    },
    now: () => clock,
    timer: (ms, run) => {
      const timer = { at: clock + ms, run, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    uiLocale: () => "en",
    onStateChange: (state) => {
      states.push(state);
    },
    ...(options.engine ? { engine: options.engine.engine } : {}),
  });
  const controller = started!;

  const advance = (to: number) => {
    sample += (to - clock) * 16;
    clock = to;
    if (capture.live && !capture.silent) listener.frame(clock);
  };
  const due = (until: number) =>
    timers.filter((timer) => timer.live && timer.at <= until).sort((a, b) => a.at - b.at)[0];

  const h = {
    ...shared,
    grant,
    deny,
    controller,
    capture,
    utterances,
    states,
    sounds,
    audio,
    requests,
    gateOpen,
    heard: () => sounds.map((sound) => sound.text),
    /** Ends the sound now playing, if any; returns whether one was. */
    async played() {
      const sound = sounds.findLast((entry) => !entry.signal.aborted);
      if (!sound) return false;
      sound.done.resolve();
      await sound.settled;
      return true;
    },
    /** Plays everything queued to the end; returns what was heard. */
    async drain() {
      let more = true;
      while (more) more = await h.played();
      return h.heard();
    },
    state: () => states.at(-1)!,
    status: () => states.at(-1)!.status,
    get clock() {
      return clock;
    },
    /** Delivers a frame captured at `at`, however late. */
    frame: (at: number) => listener.frame(at),
    /** Moves the capture forward, firing timers as they fall due; returns the current sample. */
    pass(ms: number) {
      const target = clock + ms;
      let timer = due(target);
      while (timer) {
        advance(timer.at); // its frame may cancel the timer
        if (timer.live) {
          timer.live = false;
          timer.run();
        }
        timer = due(target);
      }
      advance(target);
      return sample;
    },
    /** Delivers an onset at the current sample; returns the utterance it began, if any. */
    onset(onset: Partial<Onset> = {}) {
      const before = utterances.length;
      const onsetSample = onset.onsetSample ?? sample;
      capture.armed = false;
      listener.onset({ onsetSample, preRollStart: onset.preRollStart ?? onsetSample - 8000 });
      return utterances.length > before ? utterances.at(-1)! : null;
    },
    request: (open: boolean) => controller.updateThread(idle({ pendingRequest: open })),
    /** Speaks one hands-free utterance up to its endpoint. */
    speak(voicedMs = 800) {
      h.pass(100);
      const utterance = h.onset()!;
      utterance.streams[0]!.resolve("ok");
      utterance.events.speechStart("server");
      utterance.events.endpoint({ endSample: h.pass(voicedMs), voicedMs, source: "server" });
      return utterance;
    },
    /** Waits until the controller sealed the utterance's audio. */
    async sealed(utterance: FakeUtterance) {
      await utterance.sealed.promise;
      return utterance.ends.map(({ cut }) => cut);
    },
    async finish(utterance: FakeUtterance, text: string, language = "en") {
      await utterance.sealed.promise;
      const end = utterance.ends.at(-1)!;
      const endSample = "sample" in end.cut ? end.cut.sample : sample;
      end.done.resolve({ text, endSample, language });
      await end.done.promise;
    },
    async say(text: string, voicedMs = 800) {
      const utterance = h.speak(voicedMs);
      await h.finish(utterance, text);
      return utterance;
    },
    texts: () => shared.submits.map((submit) => submit.text),
    items: () =>
      shared.ledger
        .items(THREAD)
        .map(({ text, status, reason }) => [text, status, reason?.kind ?? null]),
  };
  return h;
}

type Harness = Awaited<ReturnType<typeof harness>>;

describe("conversation controller", () => {
  it("discards a no-speech onset silently and re-arms", async () => {
    const h = await harness();
    h.pass(500);
    const utterance = h.onset()!;
    utterance.streams[0]!.resolve("ok");
    utterance.events.noSpeech();

    expect(utterance.cancelled).toBe(true);
    expect(h.states.every((state) => state.utterance === null && state.notice === null)).toBe(true);
    expect(h.submits).toEqual([]);
    expect(h.capture.rearms).toBe(1);
    expect(h.items()).toEqual([]);
  });

  it.each([
    ["a server endpoint", 800],
    ["a fallback endpoint", 260],
  ])(
    "submits once at transcript time after %s, spoken, own ids, no slash",
    async (_label, voicedMs) => {
      const h = await harness();
      const utterance = h.speak(voicedMs);
      expect(await h.sealed(utterance)).toEqual([{ sample: h.pass(0) }]);
      expect(h.state().utterance).toEqual({ mode: "hands-free", phase: "transcribing", text: "" });
      expect(h.states.every((state) => state.transcript === null)).toBe(true);
      expect(h.submits).toEqual([]);

      await h.finish(utterance, " /fix the bug ");
      expect(h.state().transcript).toEqual({ text: "fix the bug", seq: 1 });
      expect(h.submits).toStrictEqual([
        {
          threadId: THREAD,
          text: "fix the bug",
          messageId: MessageId.make("m1"),
          commandId: CommandId.make("c1"),
        },
      ]);
      expect(h.state().utterance).toBeNull();
      expect(h.items()).toEqual([["fix the bug", "sending", null]]);

      await h.settle(0, { kind: "sent" });
      expect(h.items()).toEqual([]);
      expect(h.submits).toHaveLength(1);
    },
  );

  it("admits no speech while an utterance transcribes, then resumes capture with a cut before re-arming", async () => {
    const h = await harness();
    const utterance = h.speak();
    expect(h.status()).toEqual({ kind: "transcribing" });
    h.pass(200);
    expect(h.onset()).toBeNull();
    expect(h.controller.hold.start()).toBe(false);
    expect(h.capture.cuts).toBe(0);

    h.capture.log.length = 0;
    h.pass(100);
    await h.finish(utterance, "first");
    expect(h.capture.log).toEqual(["cut", "rearm"]);
    h.pass(20);
    expect(h.onset()).not.toBeNull();
  });

  it("a capped utterance Silero never confirmed reads transcribing", async () => {
    const h = await harness();
    h.pass(100);
    const utterance = h.onset()!;
    utterance.streams[0]!.resolve("ok");
    expect(h.state().utterance).toBeNull();
    utterance.events.capped({ endSample: h.pass(60_000) });

    expect(h.state()).toMatchObject({
      status: { kind: "transcribing" },
      utterance: { mode: "hands-free", phase: "transcribing", text: "" },
    });
  });
});

describe("conversation filters", () => {
  it.each([
    ["an empty transcript", "", "en", "empty"],
    ["a transcript with no words", " / … ", "en", "empty"],
    ["a cancel phrase", "Cancel.", "en", "cancel-phrase"],
    ["a known hallucination", "Thanks for watching!", "en", "hallucination"],
    ["English hallucination under a translated transcript", "Silence.", "en", "hallucination"],
  ])("drops %s with its reason and listens again", async (_label, text, language, reason) => {
    const h = await harness();
    const utterance = h.speak();
    await h.finish(utterance, text, language);

    expect(h.submits).toEqual([]);
    expect(h.items()).toEqual([]);
    expect(h.state()).toMatchObject({ utterance: null, notice: { kind: reason } });
    expect(h.state().transcript?.seq).toBe(1);
    expect(h.capture.rearms).toBe(1);
  });

  it.each([
    ["a Silero-confirmed one-word answer", "Yes.", 260, "en"],
    ["a cancel phrase inside longer text", "never mind, run the tests", 800, "en"],
    ["a word that is a hallucination only in another language", "Silence !", 800, "fr"],
  ])("sends %s", async (_label, text, voicedMs, language) => {
    const h = await harness();
    const utterance = h.speak(voicedMs);
    await h.finish(utterance, text, language);

    expect(h.texts()).toEqual([text]);
  });

  it("drops a fallback endpoint shorter than Silero's speech start without transcribing", async () => {
    const h = await harness();
    h.pass(100);
    const utterance = h.onset()!;
    utterance.streams[0]!.resolve("ok");
    utterance.events.endpoint({ endSample: h.pass(200), voicedMs: 200, source: "server" });

    expect(utterance.ends).toEqual([]);
    expect(utterance.cancelled).toBe(true);
    expect(h.state().notice).toMatchObject({ kind: "too-short" });
    expect(h.items()).toEqual([]);
    h.pass(20);
    expect(h.onset()).not.toBeNull();
  });

  it("a stream attempt that rejects cancels its utterance, so nothing it staged outlives it", async () => {
    const h = await harness();
    h.pass(100);
    const utterance = h.onset()!;
    utterance.streams[0]!.reject(new Error("no ticket"));
    await utterance.streams[0]!.promise.catch(() => undefined);

    expect(utterance.cancelled).toBe(true);
    expect(h.capture.log).toEqual(["utterance", "cut", "rearm"]);
  });

  it.each([
    ["a hallucination-like phrase", "Thank you", ["Thank you"], null],
    ["an empty transcript", "", [], "empty"],
    ["a cancel phrase", "cancel", [], "cancel-phrase"],
  ])(
    "push-to-talk ignores endpoints, sends on release and keeps %s accordingly",
    async (_label, text, sent, notice) => {
      const h = await harness();
      expect(h.controller.hold.start()).toBe(true);
      const held = h.utterances[0]!;
      expect(held.start).toEqual({ kind: "held", at: h.clock, maxMs: 300_000 });
      expect(h.state().utterance).toEqual({ mode: "held", phase: "hearing", text: "" });
      expect(h.controller.hold.start()).toBe(false);
      held.streams[0]!.resolve("ok");
      held.events.endpoint({ endSample: h.pass(400), voicedMs: 100, source: "server" });
      held.events.noSpeech();
      expect(held.ends).toEqual([]);
      expect(held.cancelled).toBe(false);

      h.pass(2000);
      h.controller.hold.release();
      expect(await h.sealed(held)).toEqual([{ at: h.clock }]);
      await h.finish(held, text);

      expect(h.texts()).toEqual(sent);
      expect(h.state().notice?.kind ?? null).toBe(notice);
    },
  );

  it("a held utterance ends at its capture cap", async () => {
    const h = await harness();
    h.controller.hold.start();
    const held = h.utterances[0]!;
    held.streams[0]!.resolve("ok");
    held.events.capped({ endSample: h.pass(300_000) });
    expect(await h.sealed(held)).toEqual([{ sample: h.pass(0) }]);
    await h.finish(held, "long dictation");

    expect(h.texts()).toEqual(["long dictation"]);
  });

  it("cancelling a hold drops only that utterance and cuts capture", async () => {
    const h = await harness();
    await h.say("before the hold");
    h.controller.hold.start();
    const held = h.utterances[1]!;
    h.pass(1000);
    h.controller.hold.cancel();

    expect(held.cancelled).toBe(true);
    expect(h.capture.cuts).toBe(2); // the first handoff's, then the cancel's
    expect(h.state().utterance).toBeNull();
    expect(h.items()).toEqual([["before the hold", "sending", null]]);
    h.pass(100);
    expect(h.onset()).not.toBeNull();
  });
});

describe("conversation pipeline", () => {
  it("captures one utterance at a time and submits three in capture order, unmerged", async () => {
    const h = await harness();
    const first = h.speak();
    h.pass(100);
    expect(h.onset()).toBeNull(); // still transcribing
    expect(first.cancelled).toBe(false);
    await h.finish(first, "first");

    const second = h.speak();
    await h.finish(second, "second");
    h.pass(100);
    const third = h.onset()!;
    third.streams[0]!.resolve("ok");
    third.events.speechStart("server");
    h.pass(100);
    expect(h.onset()).toBeNull(); // still hearing
    expect(third.ends).toEqual([]);
    third.events.endpoint({ endSample: h.pass(500), voicedMs: 500, source: "server" });
    await h.finish(third, "third");

    expect(h.utterances.map((utterance) => utterance.ends.length)).toEqual([1, 1, 1]);
    expect(h.texts()).toEqual(["first"]);
    expect(h.items()).toEqual([
      ["first", "sending", null],
      ["second", "waiting", null],
      ["third", "waiting", null],
    ]);
    await h.settle(0, { kind: "sent" });
    expect(h.texts()).toEqual(["first", "second"]);
    await h.settle(1, { kind: "sent" });
    expect(h.texts()).toEqual(["first", "second", "third"]);
  });

  it("a busy destination fails the utterance once with didn't catch that", async () => {
    const h = await harness();
    h.pass(100);
    const utterance = h.onset()!;
    utterance.events.speechStart("server");
    utterance.events.endpoint({ endSample: h.pass(800), voicedMs: 800, source: "server" });
    utterance.streams[0]!.resolve("busy");
    await utterance.streams[0]!.promise;
    h.pass(1000);

    expect(utterance.streams).toHaveLength(1);
    expect(utterance.ends).toEqual([]);
    expect(utterance.cancelled).toBe(true);
    expect(h.capture.log).toEqual(["utterance", "cut", "rearm"]);
    expect(h.state().notice).toMatchObject({ kind: "didnt-catch-that" });
    expect(h.items()).toEqual([]);
    h.pass(100);
    expect(h.onset()).not.toBeNull();
  });

  it.each([
    ["after", true],
    ["before", false],
  ])(
    "a stream failure while hearing, %s speech-start, cues a retry and keeps its audio from the next",
    async (_label, started) => {
      const h = await harness();
      h.pass(100);
      const failing = h.onset()!;
      failing.streams[0]!.resolve("ok");
      if (started) failing.events.speechStart("server");
      h.pass(300);
      failing.events.failed();

      expect(h.capture.log).toEqual(["utterance", "cut", "rearm"]);
      expect(h.state()).toMatchObject({ utterance: null, notice: { kind: "didnt-catch-that" } });
      expect(h.items()).toEqual([]);
      await h.say("next");
      expect(h.texts()).toEqual(["next"]);
    },
  );

  it.each([
    ["a stream failure", async (utterance: FakeUtterance) => utterance.events.failed()],
    [
      "a rejected finish",
      async (utterance: FakeUtterance) => {
        await utterance.sealed.promise;
        const { done } = utterance.ends[0]!;
        done.reject(new Error("asr"));
        await done.promise.catch(() => undefined);
      },
    ],
  ])(
    "%s after the endpoint cuts capture before the next utterance can begin",
    async (_label, fail) => {
      const h = await harness();
      const failing = h.speak();
      h.pass(300); // speech after the endpoint, before the failure
      await fail(failing);

      expect(h.capture.log).toEqual(["utterance", "cut", "rearm"]);
      expect(h.state()).toMatchObject({ utterance: null, notice: { kind: "didnt-catch-that" } });
      expect(h.items()).toEqual([]);
      h.pass(20);
      expect(h.onset({ preRollStart: 1234 })!.start).toMatchObject({ preRollStart: 1234 });
    },
  );

  it.each([
    ["Stop", (h: Harness): void => h.controller.stop(), { kind: "paused", reason: "stopped" }],
    ["End", (h: Harness): void => void h.controller.end(), { kind: "ended", reason: "user" }],
  ] as const)(
    "%s drops everything not yet submitted and keeps the send in flight",
    async (label, stop, status) => {
      const h = await harness();
      await h.say("first");
      await h.say("second");
      h.request(true); // "second" was never submitted: unsent
      h.request(false);
      await h.say("third");
      h.pass(100);
      const hearing = h.onset()!;
      stop(h);

      expect(hearing.cancelled).toBe(true);
      expect(h.items()).toEqual([["first", "sending", null]]);
      expect(h.state().utterance).toBeNull();
      expect(h.capture.closed).toBe(label === "End");
      expect(h.status()).toEqual(status);
      await h.settle(0, { kind: "unsent", reason: { kind: "failed" } });
      expect(h.texts()).toEqual(["first"]);
      expect(h.items()).toEqual([["first", "unsent", "failed"]]);
    },
  );
});

describe("conversation request gate", () => {
  it("starts gated behind a pending request and opens capture once it clears", async () => {
    const h = await harness({ view: idle({ pendingRequest: true }) });

    expect(h.capture.gatedAtOpen).toBe(true);
    expect(h.state().gate).toEqual(["request"]);
    expect(h.onset()).toBeNull();
    expect(h.controller.hold.start()).toBe(false);

    h.pass(100);
    h.controller.updateThread(idle());
    expect(h.capture.gate).toEqual([true]);
    expect(h.state().gate).toEqual([]);
    h.pass(20);
    expect(h.onset()).not.toBeNull();
  });

  it.each([
    ["captured", "hearing"],
    ["transcribed", "transcribing"],
  ] as const)(
    "speech %s while a request opens is offered back even if it clears first",
    async (_label, stage) => {
      const h = await harness();
      h.pass(100);
      const utterance = h.onset()!;
      utterance.streams[0]!.resolve("ok");
      utterance.events.speechStart("server");
      if (stage === "transcribing")
        utterance.events.endpoint({ endSample: h.pass(600), voicedMs: 600, source: "server" });
      h.pass(100);
      h.request(true);

      expect(h.capture.gate).toEqual([false]);
      expect(await h.sealed(utterance)).toEqual([
        stage === "hearing" ? { at: h.clock } : { sample: h.pass(0) - 1600 },
      ]);
      h.request(false);
      await h.finish(utterance, "deploy it");

      expect(h.submits).toEqual([]);
      expect(h.items()).toEqual([["deploy it", "unsent", "request"]]);
    },
  );

  it("speech waiting behind a send when a request opens is offered back, not sent", async () => {
    const h = await harness();
    await h.say("first");
    await h.say("second");
    h.controller.updateThread(idle({ pendingRequest: true }));
    h.controller.updateThread(idle());
    await h.settle(0, { kind: "sent" });

    expect(h.texts()).toEqual(["first"]);
    expect(h.items()).toEqual([["second", "unsent", "request"]]);
  });

  it("a second start forgets the first's waiting speech; the first's send keeps its outcome", async () => {
    const shared = sharedLedger();
    const first = await harness({ shared });
    await first.say("first");
    await first.say("second");

    const next = await harness({ shared });
    expect(first.status()).toEqual({ kind: "ended", reason: "replaced" });
    expect(next.items()).toEqual([["first", "sending", null]]);
    await shared.settle(0, { kind: "sent" });
    expect(shared.submits).toHaveLength(1);
    expect(next.items()).toEqual([]);
  });

  it("an onset Silero never confirmed is discarded silently when a request opens", async () => {
    const h = await harness();
    await h.say("first");
    h.pass(100);
    const noise = h.onset()!;
    const shownBefore = h.states.length;
    noise.streams[0]!.resolve("ok");
    h.request(true);

    expect(noise.cancelled).toBe(true);
    expect(noise.ends).toEqual([]);
    expect(h.states.slice(shownBefore)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ utterance: expect.anything() })]),
    );
    expect(h.state().notice).toBeNull();
    expect(h.items().map(([text]) => text)).toEqual(["first"]);
    expect(h.texts()).toEqual(["first"]);
  });
});

describe("spoken send ledger", () => {
  it("returns the same items array until it notifies, so a store snapshot is stable", async () => {
    const h = await harness();
    const before = h.ledger.items(THREAD);
    expect(h.ledger.items(THREAD)).toBe(before);
    await h.say("rename the file");
    const after = h.ledger.items(THREAD);
    expect(after).not.toBe(before);
    expect(after.map((item) => item.text)).toEqual(["rename the file"]);
    expect(h.ledger.items(THREAD)).toBe(after);
  });

  it("latest stays on the newest send; an older one's confirmation cues sent without taking it", async () => {
    const h = await harness();
    await h.say("first");
    await h.say("second");
    const second = h.ledger.latest(THREAD);
    expect(second).toMatchObject({ text: "second", sent: false });

    await h.settle(0, { kind: "sent" });
    expect(h.ledger.latest(THREAD)).toBe(second);
    expect(await h.drain()).toEqual(["cue:sent"]);
    await h.settle(1, { kind: "sent" });
    expect(h.ledger.latest(THREAD)).toMatchObject({ text: "second", sent: true });
  });

  it("a send that confirms after Stop leaves latest empty", async () => {
    const h = await harness();
    await h.say("first");
    h.controller.stop();
    expect(h.ledger.latest(THREAD)).toBeNull();
    await h.settle(0, { kind: "sent" });
    expect(h.ledger.latest(THREAD)).toBeNull();
  });

  const refused: SpokenSubmitOutcome = {
    kind: "unsent",
    reason: { kind: "refused", refusal: "request-pending" },
  };
  it.each<[string, SpokenSubmitOutcome, "hearing" | "transcribing", ReadonlyArray<string | null>]>([
    ["refused", refused, "transcribing", ["unsent", "refused"]],
    ["not sent", { kind: "unsent", reason: { kind: "failed" } }, "hearing", ["unsent", "failed"]],
    ["may not have been sent", { kind: "uncertain" }, "transcribing", ["uncertain", null]],
    ["may not have been sent", { kind: "uncertain" }, "hearing", ["uncertain", null]],
  ])(
    "speech behind a send that settles %s, the follower %s then, is offered back, not sent",
    async (_label, outcome, stage, settled) => {
      const h = await harness();
      await h.say("delete the old branch");
      await h.say("and push main");
      h.pass(100);
      const follower = h.onset()!;
      follower.streams[0]!.resolve("ok");
      follower.events.speechStart("server");
      const endpoint = () =>
        follower.events.endpoint({ endSample: h.pass(600), voicedMs: 600, source: "server" });
      if (stage === "transcribing") endpoint();
      await h.settle(0, outcome);
      if (stage === "hearing") endpoint();
      await h.finish(follower, "and tag it");

      expect(h.texts()).toEqual(["delete the old branch"]);
      expect(h.items()).toEqual([
        ["delete the old branch", ...settled],
        ["and push main", "unsent", "preceding-unsent"],
        ["and tag it", "unsent", "preceding-unsent"],
      ]);
      expect(h.state().gate).toEqual([]);
      const [first] = h.ledger.items(THREAD);
      expect(h.ledger.take(first!.id)).toBe(
        outcome.kind === "uncertain" ? null : "delete the old branch",
      );
    },
  );

  it("an utterance opened after a failed send is sent as usual", async () => {
    const h = await harness();
    await h.say("first");
    await h.settle(0, { kind: "uncertain" });
    await h.say("second");

    expect(h.texts()).toEqual(["first", "second"]);
    expect(h.items()).toEqual([
      ["first", "uncertain", null],
      ["second", "sending", null],
    ]);
  });

  it("a send that may not have been sent gates nothing and leaves only through Dismiss", async () => {
    const h = await harness();
    await h.say("rename the file");
    await h.settle(0, { kind: "uncertain" });
    const [item] = h.ledger.items(THREAD);

    expect(item).toMatchObject({ status: "uncertain", reason: null, messageId: "m1" });
    expect(h.state().gate).toEqual([]);
    expect(h.status()).toEqual({ kind: "listening" });
    expect(h.ledger.take(item!.id)).toBeNull();
    h.ledger.dismiss(item!.id);
    expect(h.items()).toEqual([]);
  });

  it("a replacement controller waits for the earlier controller's send", async () => {
    const shared = sharedLedger();
    const first = await harness({ shared });
    await first.say("first route");
    await first.controller.end();

    const second = await harness({ shared });
    await second.say("second route");
    expect(shared.submits).toHaveLength(1);
    await shared.settle(0, { kind: "sent" });
    expect(shared.submits.map((submit) => submit.text)).toEqual(["first route", "second route"]);
  });

  it.each<[string, (h: Harness) => void, ReadonlyArray<ReadonlyArray<string | null>>]>([
    ["Stop forgets it", (h) => h.controller.stop(), []],
    ["End forgets it", (h) => void h.controller.end(), []],
    ["a request offers it back", (h) => h.request(true), [["held", "unsent", "request"]]],
    [
      "connection loss offers it back",
      (h) => h.controller.pause("connection-lost"),
      [["held", "unsent", "connection-lost"]],
    ],
  ])(
    "a send still behind another command on the thread writes no frame once withdrawn: %s",
    async (_label, withdraw, after) => {
      const shared = sharedLedger({ lane: true });
      const h = await harness({ shared });
      await h.say("held");
      expect(h.items()).toEqual([["held", "sending", null]]);

      withdraw(h);
      expect(h.items()).toEqual(after);
      shared.free();
      await shared.outcome(0);
      expect(h.texts()).toEqual([]);
      expect(h.items()).toEqual(after);
    },
  );

  it("reports once per change that leaves a front-model item unsent or uncertain", async () => {
    const ledger = createSpokenSendLedger();
    // Each change's `onFailed` calls, joined; a second call in one change would show as "a+b".
    const corrections: Array<string | null> = [];
    let calls: string | null = null;
    ledger.subscribe(() => {
      corrections.push(calls);
      calls = null;
    });
    const onFailed = (kind: string) => {
      calls = calls === null ? kind : `${calls}+${kind}`;
    };
    const outcomes: Array<Deferred<SpokenSubmitOutcome>> = [];
    const send = (text: string, origin?: "front-model", withheld?: SpokenRecoveryReason) =>
      ledger.send(THREAD, {
        text,
        messageId: MessageId.make(text),
        submit: () => {
          const outcome = deferred<SpokenSubmitOutcome>();
          outcomes.push(outcome);
          return outcome.promise;
        },
        ...(origin === undefined ? {} : { onFailed }),
        ...(withheld === undefined ? {} : { withheld }),
      });
    const settle = async (index: number, outcome: SpokenSubmitOutcome) => {
      outcomes[index]!.resolve(outcome);
      await outcomes[index]!.promise;
    };

    send("withheld", "front-model", { kind: "request" });
    send("direct");
    send("voiced", "front-model");
    send("voiced too", "front-model");
    expect(corrections).toEqual(["unsent", null, null, null]);
    await settle(0, { kind: "uncertain" }); // the direct send; both behind it never left
    expect(corrections.at(-1)).toBe("unsent");
    send("voiced again", "front-model");
    await settle(1, { kind: "uncertain" });
    expect(corrections.at(-1)).toBe("uncertain");
    send("voiced last", "front-model");
    ledger.withdraw(THREAD);
    expect(corrections.slice(-2)).toEqual([null, "unsent"]);
    send("direct again");
    ledger.withdraw(THREAD);
    expect(corrections.slice(-2)).toEqual([null, null]);
  });

  it("records an outcome that lands after End", async () => {
    const h = await harness();
    await h.say("first");
    h.controller.end();
    await h.settle(0, { kind: "uncertain" });

    expect(h.items()).toEqual([["first", "uncertain", null]]);
  });
});

// Real dictation over a fake recorder and transcriber, so the shared lock is what is tested.
function dictation() {
  return new VoiceInputController({
    recorder: {
      uri: "file:///dictation.m4a",
      prepareToRecordAsync: async () => undefined,
      record: () => undefined,
      stop: async () => undefined,
    },
    getTranscriber: () => ({
      prepare: async () => ({ locale: "en-US", transcribe: async () => "typed by voice" }),
    }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => undefined,
    releaseRecording: async () => undefined,
    deleteRecording: () => undefined,
    readDraft: () => ({
      ownerKey: "environment:thread",
      text: "",
      selection: { start: 0, end: 0 },
    }),
    commitDraft: () => undefined,
    onStateChange: () => undefined,
  });
}

describe("conversation lifecycle", () => {
  type Step = (h: Harness) => unknown;
  it.each<[string, Step, Step]>([
    [
      "a run",
      (h) => h.controller.updateThread(idle({ running: true })),
      (h) => h.controller.updateThread(idle()),
    ],
    [
      "a send in flight",
      (h) => h.say("first"),
      async (h) => {
        await h.settle(0, { kind: "sent" });
        await h.played(); // the sent cue
      },
    ],
    [
      "a send that turns uncertain",
      (h) => h.say("first"),
      (h) => h.settle(0, { kind: "uncertain" }),
    ],
    ["a pending request", (h) => h.request(true), (h) => h.request(false)],
    [
      "an open utterance",
      (h) => {
        h.pass(100);
        h.onset()!.events.speechStart("server");
      },
      (h) => h.utterances[0]!.events.noSpeech(),
    ],
  ])(
    "the idle clock waits for %s, then closes capture after 5 idle minutes",
    async (_label, busy, done) => {
      const h = await harness();
      await busy(h);
      h.pass(12 * MINUTE);
      expect(h.status().kind).not.toBe("standby");
      expect(h.capture.closed).toBe(false);

      await done(h);
      h.pass(5 * MINUTE - 1);
      expect(h.capture.closed).toBe(false);
      h.pass(1);
      expect(h.status()).toEqual({ kind: "standby", reason: "idle" });
      expect(h.capture.closes).toBe(1);
    },
  );

  it("standby releases capture and the voice session lock so dictation can start; a tap re-arms", async () => {
    const h = await harness();
    await h.say("before standby");
    await h.settle(0, { kind: "sent" });
    await h.played(); // the sent cue
    const typing = dictation();
    await typing.start();
    expect(typing.currentState).toMatchObject({ phase: "error", errorCode: "already-recording" });

    h.pass(5 * MINUTE);
    expect(h.status()).toEqual({ kind: "standby", reason: "idle" });
    expect(h.onset()).toBeNull();
    await typing.start();
    expect(typing.currentState.phase).toBe("recording");
    await h.controller.resume();
    expect(h.status()).toEqual({ kind: "paused", reason: "microphone-busy" });
    expect(h.capture.opens).toBe(1);

    await typing.stop();
    await h.controller.resume();
    expect(h.status()).toEqual({ kind: "listening" });
    expect(h.capture).toMatchObject({ opens: 2, gatedAtOpen: false });
    h.pass(100); // the new capture's samples restart below the last utterance's end
    expect(h.onset()).not.toBeNull();
  });

  it("hands-free sends without a tap, key or hold keep listening until thirty minutes pass", async () => {
    const h = await harness();
    for (let n = 1; n <= 11; n++) await h.say(`message ${n}`);
    expect(h.status()).toEqual({ kind: "sending" });
    expect(h.capture.closes).toBe(0);

    h.pass(30 * MINUTE);
    expect(h.status()).toEqual({ kind: "standby", reason: "presence" });
    expect(h.items()).toHaveLength(11); // standby keeps what was already handed to the ledger
  });

  it("thirty minutes without a tap, key or hold reach standby even during a run", async () => {
    const h = await harness({ view: idle({ running: true }) });
    h.pass(20 * MINUTE);
    h.controller.presence();
    h.pass(30 * MINUTE - 1);
    expect(h.status()).toEqual({ kind: "listening" });
    h.pass(1);
    expect(h.status()).toEqual({ kind: "standby", reason: "presence" });
  });

  it("mute gates capture without releasing the microphone or the lock", async () => {
    const h = await harness();
    h.controller.mute(true);
    expect(h.status()).toEqual({ kind: "muted" });
    expect(h.capture).toMatchObject({ gate: [false], closes: 0 });
    expect(acquireVoiceSession()).toBeNull();
    h.pass(100);
    expect(h.onset()).toBeNull();
    expect(h.controller.hold.start()).toBe(false);

    h.controller.mute(false);
    expect(h.capture.gate).toEqual([false, true]);
    h.pass(100);
    expect(h.onset()).not.toBeNull();
  });

  it.each([
    ["a heard hands-free utterance", true],
    ["a hold", false],
  ])("mute while hearing cancels %s and transcribes nothing", async (_label, handsFree) => {
    const h = await harness();
    h.pass(100);
    const utterance = handsFree ? h.onset()! : (h.controller.hold.start(), h.utterances[0]!);
    utterance.streams[0]!.resolve("ok");
    utterance.events.speechStart("server");
    h.pass(500);
    h.controller.mute(true);

    expect(utterance.cancelled).toBe(true);
    expect(utterance.seals).toEqual([]);
    expect(h.state()).toMatchObject({ status: { kind: "muted" }, utterance: null, notice: null });
  });

  it.each([
    ["withdraws audio not yet with the transcriber", true, []],
    ["lets a transcription already under way hand off", false, ["already sent"]],
  ])("mute while transcribing %s", async (_label, withdraws, sent) => {
    const h = await harness();
    const utterance = h.speak();
    utterance.withdraws = withdraws;
    h.controller.mute(true);
    h.controller.mute(false);

    expect(utterance.cancelled).toBe(withdraws);
    // Capture stays paused until the utterance leaves, whatever the gate did meanwhile.
    expect(h.capture.cuts).toBe(withdraws ? 1 : 0);
    if (!withdraws) await h.finish(utterance, "already sent");
    expect(h.texts()).toEqual(sent);
    expect(h.state().notice).toBeNull();
  });

  it("a hold waits for the capture's first frame, through a slow permission prompt", async () => {
    const h = await harness({ prompt: true, silent: true });
    expect(h.controller.hold.start()).toBe(false);
    h.controller.hold.release();
    await h.grant();
    expect(h.controller.hold.start()).toBe(false);

    h.capture.silent = false;
    h.pass(20);
    expect(h.controller.hold.start()).toBe(true);
    expect(h.utterances).toHaveLength(1);
  });

  it("a backlog of late frames counts from their capture time, not their delivery", async () => {
    const h = await harness();
    h.pass(500);
    const last = h.clock;
    h.capture.silent = true;
    h.pass(1500);
    h.frame(last + 100);
    h.pass(599);
    expect(h.status()).toEqual({ kind: "listening" });
    h.pass(1);
    expect(h.status()).toEqual({ kind: "paused", reason: "microphone-lost" });
  });

  it("a frame source silent for 2 s pauses with microphone lost, and Resume reopens it", async () => {
    const h = await harness();
    h.pass(1500);
    h.capture.silent = true;
    h.pass(1999);
    expect(h.status()).toEqual({ kind: "listening" });
    h.pass(1);
    expect(h.status()).toEqual({ kind: "paused", reason: "microphone-lost" });
    expect(h.capture.closes).toBe(1);

    h.capture.silent = false;
    await h.controller.resume();
    expect(h.status()).toEqual({ kind: "listening" });
    expect(h.capture.opens).toBe(2);
  });

  it("a capture that never delivers a frame pauses with microphone lost and frees the lock, on start and on Resume", async () => {
    const h = await harness({ silent: true });
    expect(h.controller.hold.start()).toBe(false);
    h.pass(9_999);
    expect(h.status()).toEqual({ kind: "listening" });
    h.pass(1);
    expect(h.status()).toEqual({ kind: "paused", reason: "microphone-lost" });
    const typing = dictation();
    await typing.start();
    expect(typing.currentState.phase).toBe("recording");
    await typing.stop();

    await h.controller.resume();
    expect(h.capture.opens).toBe(2);
    h.pass(10_000);
    expect(h.status()).toEqual({ kind: "paused", reason: "microphone-lost" });
    expect(h.capture.closes).toBe(2);
  });

  it("a slow permission prompt is not a lost microphone; the first-frame bound starts once granted", async () => {
    const h = await harness({ prompt: true });
    h.pass(MINUTE);
    expect(h.status()).toEqual({ kind: "listening" });
    expect(h.capture.closes).toBe(0);

    h.capture.silent = true;
    await h.grant();
    h.pass(9_999);
    expect(h.status()).toEqual({ kind: "listening" });
    h.pass(1);
    expect(h.status()).toEqual({ kind: "paused", reason: "microphone-lost" });
  });

  it.each<[string, boolean]>([
    ["rejects at once", false],
    ["is denied after a prompt", true],
  ])(
    "a capture that %s pauses with microphone lost and frees the lock; Resume retries",
    async (_label, prompt) => {
      let fail = !prompt;
      const h = await harness({
        prompt,
        open: () => {
          if (fail) throw new Error("NotReadableError");
        },
      });
      if (prompt) {
        expect(h.status()).toEqual({ kind: "listening" });
        await h.deny();
      }
      expect(h.status()).toEqual({ kind: "paused", reason: "microphone-lost" });
      const lock = acquireVoiceSession();
      expect(lock).not.toBeNull();
      releaseVoiceSession(lock);

      fail = false;
      h.capture.prompt = false;
      await h.controller.resume();
      expect(h.status()).toEqual({ kind: "listening" });
      expect(h.capture.opens).toBe(prompt ? 2 : 1);
    },
  );

  it("listening asks nothing of the destination; the first onset streams at once", async () => {
    const streamLog: string[] = [];
    const h = await harness({ streamLog });
    h.pass(4 * MINUTE);
    expect(streamLog).toEqual([]);
    expect(h.onset()!.streams).toHaveLength(1);
  });

  it("Stop while Resume waits for standby's teardown keeps capture closed until the next Resume", async () => {
    let released = Promise.resolve();
    const teardown = deferred<void>();
    const h = await harness({ close: () => released });
    released = teardown.promise;
    h.pass(5 * MINUTE);
    expect(h.status()).toEqual({ kind: "standby", reason: "idle" });

    const resuming = h.controller.resume();
    h.controller.stop();
    teardown.resolve();
    await resuming;
    expect(h.status()).toEqual({ kind: "paused", reason: "stopped" });
    expect(h.capture.opens).toBe(1);

    await h.controller.resume();
    expect(h.status()).toEqual({ kind: "listening" });
    expect(h.capture.opens).toBe(2);
  });

  it("a hold released while its destination resolves seals capture at once and transcribes once accepted", async () => {
    const streamLog: string[] = [];
    const h = await harness({ streamLog });
    h.controller.hold.start();
    h.pass(1000);
    const releasedAt = h.clock;
    h.controller.hold.release();
    const held = h.utterances[0]!;
    expect(held.seals).toEqual([{ at: releasedAt }]);
    expect(streamLog).toEqual(["stream", "seal"]);

    held.streams[0]!.resolve("ok");
    expect(await h.sealed(held)).toEqual([{ at: releasedAt }]);
    expect(streamLog).toEqual(["stream", "seal", "end"]);
    await h.finish(held, "first hold");
    expect(h.texts()).toEqual(["first hold"]);
  });

  it("a released hold that fails before its stream was accepted is never transcribed", async () => {
    const streamLog: string[] = [];
    const h = await harness({ streamLog });
    h.controller.hold.start();
    h.pass(1000);
    h.controller.hold.release();
    const held = h.utterances[0]!;
    held.events.failed();
    held.streams[0]!.resolve("ok");
    await held.streams[0]!.promise;
    expect(streamLog).toEqual(["stream", "seal"]);
    expect(h.controller.hold.start()).toBe(true);
  });

  it("a second start ends the first before it opens capture; end is idempotent and settles after release", async () => {
    const log: string[] = [];
    const closeCalled = deferred<void>();
    const released = deferred<void>();
    const first = await harness({
      log,
      name: "first",
      close: () => {
        closeCalled.resolve();
        return released.promise;
      },
    });
    const starting = harness({ log, name: "second" });
    await closeCalled.promise;
    expect(log).toEqual(["first:open", "first:close"]);
    expect(acquireVoiceSession()).toBeNull(); // held until the microphone is released

    released.resolve();
    const second = await starting;
    expect(log).toEqual(["first:open", "first:close", "second:open"]);
    expect(first.status()).toEqual({ kind: "ended", reason: "replaced" });
    expect(second.status()).toEqual({ kind: "listening" });

    const ending = second.controller.end();
    expect(second.controller.end()).toBe(ending);
    await ending;
    const lock = acquireVoiceSession();
    expect(lock).not.toBeNull();
    releaseVoiceSession(lock);
  });

  it.each<[string, (h: Harness) => Promise<string[]> | string[]]>([
    [
      "transcribing",
      (h) => {
        h.speak();
        return [];
      },
    ],
    [
      "speaking after a run was stopped from another device",
      async (h) => {
        h.controller.updateThread(idle({ running: true }));
        await h.say("first");
        h.speak();
        h.controller.updateThread(idle());
        return ["first"];
      },
    ],
  ])("Stop while %s sends nothing unsent and pauses until Resume", async (_label, setup) => {
    const h = await harness();
    const submitted = await setup(h);
    h.controller.stop();
    expect(h.status()).toEqual({ kind: "paused", reason: "stopped" });
    expect(h.capture.gate.at(-1)).toBe(false);

    for (const { ends } of h.utterances) {
      for (const { done } of ends) {
        done.resolve({ text: "late words", endSample: 0, language: "en" });
        await done.promise;
      }
    }
    if (h.submits.length > 0) {
      await h.settle(0, { kind: "sent" });
      await h.played(); // the sent cue
    }
    expect(h.texts()).toEqual(submitted);
    h.pass(400); // past the cue's echo tail
    expect(h.onset()).toBeNull();

    await h.controller.resume();
    expect(h.status()).toEqual({ kind: "listening" });
    h.pass(100);
    expect(h.onset()).not.toBeNull();
  });

  it("a start whose signal aborts while the previous conversation ends opens nothing", async () => {
    const released = deferred<void>();
    const first = await harness({ close: () => released.promise });
    const abort = new AbortController();
    let opened = 0;
    const second = startConversation(
      {
        threadId: THREAD,
        view: idle(),
        capture: {
          open: async () => {
            opened++;
          },
          close: async () => {},
          setGate() {},
          cut() {},
          rearm() {},
        },
        utterances: { open: () => first.utterances[0] as never },
        ledger: createSpokenSendLedger(),
        submit: async () => ({ kind: "sent" }),
        speech: {
          output: { kind: "device", speak: async () => {}, cue: async () => {} },
          voice: () => ({ id: null, language: "en", rate: 1 }),
          requestSummary: () => undefined,
        },
        ids: () => ({ messageId: MessageId.make("m"), commandId: CommandId.make("c") }),
        now: () => 0,
        timer: () => () => {},
        uiLocale: () => "en",
        onStateChange() {},
      },
      abort.signal,
    );
    abort.abort(); // the thread left while the first conversation released the microphone
    released.resolve();

    expect(await second).toBeNull();
    expect(opened).toBe(0);
    expect(first.status()).toEqual({ kind: "ended", reason: "replaced" });
  });

  it("another tab owning voice pauses with microphone busy and frees the in-tab lock", async () => {
    const h = await harness({ prompt: true });
    await h.deny(new VoiceBusyError());

    expect(h.status()).toEqual({ kind: "paused", reason: "microphone-busy" });
    expect(h.capture.closed).toBe(true);
    await h.controller.end();
    const lock = acquireVoiceSession();
    expect(lock).not.toBeNull();
    releaseVoiceSession(lock);
  });

  it("connection loss drops the utterance, offers waiting speech back, and outranks Stop and a lost microphone until Resume", async () => {
    const h = await harness();
    await h.say("first");
    await h.say("second");
    h.pass(100);
    const hearing = h.onset()!;
    h.controller.pause("connection-lost");

    expect(hearing.cancelled).toBe(true);
    expect(h.items()).toEqual([
      ["first", "sending", null],
      ["second", "unsent", "connection-lost"],
    ]);
    expect(h.status()).toEqual({ kind: "paused", reason: "connection-lost" });
    expect(h.capture.gate.at(-1)).toBe(false);
    expect(h.controller.hold.start()).toBe(false);

    h.controller.stop(); // a reconnect snapshot that replays a Stop
    expect(h.status()).toEqual({ kind: "paused", reason: "connection-lost" });
    h.capture.silent = true;
    h.pass(2_100); // past the lost-frames bound
    expect(h.capture.closed).toBe(true);
    expect(h.status()).toEqual({ kind: "paused", reason: "connection-lost" });

    h.capture.silent = false;
    await h.controller.resume();
    expect(h.status()).toEqual({ kind: "sending" }); // "first" was admitted before the loss
    h.pass(100);
    expect(h.onset()).not.toBeNull();
  });

  it("a transcription host lost with the connection keeps the connection-lost reason", async () => {
    const h = await harness();
    h.controller.pause("connection-lost");
    h.controller.pause("transcription-lost");
    expect(h.status()).toEqual({ kind: "paused", reason: "connection-lost" });
  });

  it("an edit suspends capture, drops speech already heard without sending it, and reopens when it closes", async () => {
    const h = await harness();
    h.pass(100);
    const heard = h.onset()!;
    heard.streams[0]!.resolve("ok");
    heard.events.speechStart("server");
    h.controller.suspend("editing", true);

    expect(heard.cancelled).toBe(true);
    expect(heard.seals).toEqual([]);
    expect(h.state().gate).toEqual(["editing"]);
    expect(h.controller.hold.start()).toBe(false);

    h.controller.suspend("editing", false);
    expect(h.state().gate).toEqual([]);
    h.pass(100);
    expect(h.onset()).not.toBeNull();
    expect(h.submits).toEqual([]);
  });

  it.each<[string, (h: Harness) => void, ReadonlyArray<ReadonlyArray<string | null>>]>([
    [
      "an edit opened",
      (h) => h.controller.suspend("editing", true),
      [["second", "unsent", "editing"]],
    ],
    ["a request opened", (h) => h.request(true), [["second", "unsent", "request"]]],
    [
      "the connection dropped",
      (h) => h.controller.pause("connection-lost"),
      [["second", "unsent", "connection-lost"]],
    ],
    ["Stop", (h) => h.controller.stop(), []],
    ["End", (h) => void h.controller.end(), []],
  ])(
    "%s withdraws speech waiting behind a send, which keeps its outcome",
    async (_label, act, items) => {
      const h = await harness();
      await h.say("first");
      await h.say("second");
      act(h);
      await h.settle(0, { kind: "sent" });

      expect(h.texts()).toEqual(["first"]);
      expect(h.items()).toEqual(items);
    },
  );

  it("after Stop a hold still sends, and hands-free stays paused until Resume", async () => {
    const h = await harness();
    h.controller.stop();
    expect(h.controller.hold.start()).toBe(true);
    h.utterances[0]!.streams[0]!.resolve("ok");
    expect(h.capture.gate).toEqual([false, true]);
    expect(h.capture.log.slice(-2)).toEqual(["gate:true", "utterance"]);
    h.pass(1000);
    h.controller.hold.release();
    await h.finish(h.utterances[0]!, "run the tests");

    expect(h.texts()).toEqual(["run the tests"]);
    expect(h.status()).toEqual({ kind: "paused", reason: "stopped" });
    expect(h.capture.gate).toEqual([false, true, false]);
  });
});

describe.each<SpeechOutput["kind"]>(["device", "rendered"])("conversation speech: %s", (output) => {
  const REPLY = answer("run-1", "Done. Tests pass.");
  const SPOKEN = ["Done.", "Tests pass."];

  // An open hands-free utterance whose stream was accepted.
  function open(h: Harness, confirmed = true) {
    h.pass(100);
    const utterance = h.onset()!;
    utterance.streams[0]!.resolve("ok");
    if (confirmed) utterance.events.speechStart("server");
    return utterance;
  }

  it("a 30-second instruction with a reply at second 5 is sent whole, then replies play", async () => {
    const h = await harness({ output });
    const utterance = open(h);
    h.pass(5_000);
    h.controller.threadEvents([REPLY]);
    expect(h.sounds).toEqual([]);
    expect(h.state().speech).toMatchObject({ replyReady: true, caption: "Done. Tests pass." });

    const endSample = h.pass(25_000);
    utterance.events.endpoint({ endSample, voicedMs: 29_000, source: "server" });
    h.controller.threadEvents([answer("run-2", "Second.")]);
    expect(h.status()).toEqual({ kind: "transcribing" });
    expect(h.sounds).toEqual([]);
    expect(h.capture.gate).not.toContain(false);

    await h.finish(utterance, "a long instruction");
    expect(await h.sealed(utterance)).toEqual([{ sample: endSample }]);
    expect(h.texts()).toEqual(["a long instruction"]);
    expect(h.sounds).toMatchObject([{ text: "Done.", gateOpen: false }]);
    expect(h.state().speech.replyReady).toBe(false);
    expect(await h.drain()).toEqual([...SPOKEN, "Second."]);
  });

  it.each<[string, (h: Harness, utterance: FakeUtterance) => unknown]>([
    [
      "a cancel phrase",
      async (h, utterance) => {
        utterance.events.speechStart("server");
        utterance.events.endpoint({ endSample: h.pass(800), voicedMs: 800, source: "server" });
        await h.finish(utterance, "never mind");
      },
    ],
    [
      "a hallucination at the utterance cap",
      async (h, utterance) => {
        utterance.events.speechStart("server");
        utterance.events.capped({ endSample: h.pass(60_000) });
        await h.finish(utterance, "Thanks for watching!");
      },
    ],
    [
      "a too-short endpoint",
      (h, utterance) =>
        utterance.events.endpoint({ endSample: h.pass(100), voicedMs: 100, source: "server" }),
    ],
    ["no speech after a gate onset", (_h, utterance) => utterance.events.noSpeech()],
  ])("%s releases a held reply at once", async (_label, drop) => {
    const h = await harness({ output });
    const utterance = open(h, false);
    h.controller.threadEvents([REPLY]);
    expect(h.sounds).toEqual([]);

    await drop(h, utterance);
    expect(h.submits).toEqual([]);
    expect(h.heard()).toEqual(["Done."]);
  });

  it("half-duplex closes capture before each sound and reopens it after the echo tail", async () => {
    const h = await harness({ output });
    h.controller.threadEvents([REPLY]);
    expect(h.sounds).toMatchObject([{ text: "Done.", gateOpen: false }]);
    expect(h.state()).toMatchObject({ status: { kind: "listening" }, gate: ["playback"] });
    h.pass(100);
    expect(h.onset()).toBeNull();

    expect(await h.drain()).toEqual(SPOKEN);
    expect(h.sounds.some((sound) => sound.gateOpen)).toBe(false);
    h.pass(299);
    expect(h.capture.gate).toEqual([false]);
    expect(h.state().gate).toEqual(["playback"]);
    h.pass(1);
    expect(h.capture.gate).toEqual([false, true]);
    expect(h.state().gate).toEqual([]);
    h.pass(100);
    expect(h.onset()).not.toBeNull();
  });

  it("a hold over our audio stops it and its queue, and records at once", async () => {
    const h = await harness({ output });
    h.controller.threadEvents([REPLY]);
    expect(h.gateOpen()).toBe(false);
    expect(h.controller.hold.start()).toBe(true);
    expect(h.sounds[0]!.signal.aborted).toBe(true);
    expect(h.gateOpen()).toBe(true);
    expect(h.capture.log.slice(-2)).toEqual(["gate:true", "utterance"]);
    expect(h.state().gate).toEqual([]);

    h.utterances[0]!.streams[0]!.resolve("ok");
    h.pass(1000);
    h.controller.hold.release();
    await h.finish(h.utterances[0]!, "wait, use pnpm");
    expect(h.texts()).toEqual(["wait, use pnpm"]);
    expect(h.heard()).toEqual(["Done."]);
  });

  it("with headphones, speech confirmed after its onset's segment ended drops only that reply", async () => {
    const h = await harness({ output });
    h.controller.headphones(true);
    h.controller.threadEvents([REPLY]);
    h.pass(100);
    const utterance = h.onset()!; // over "Done."
    utterance.streams[0]!.resolve("ok");
    await h.played(); // "Done." ends before the server confirms speech
    h.controller.threadEvents([answer("run-2", "Second.")]);
    utterance.events.speechStart("server");

    utterance.events.endpoint({ endSample: h.pass(600), voicedMs: 500, source: "server" });
    await h.finish(utterance, "stop");
    expect(h.texts()).toEqual([]);
    expect(await h.drain()).toEqual(["Done.", "Second."]);
  });

  it("with headphones, a gate onset that ends in no speech leaves playback running", async () => {
    const h = await harness({ output });
    h.controller.headphones(true);
    h.controller.threadEvents([REPLY]);
    const utterance = open(h, false);
    utterance.events.noSpeech();

    expect(h.sounds[0]!.signal.aborted).toBe(false);
    expect(await h.drain()).toEqual(SPOKEN);
    expect(h.sounds.every((sound) => sound.gateOpen)).toBe(true);
  });

  it("the headphones declaration clears on a device change and does not outlive End", async () => {
    const h = await harness({ output });
    h.controller.headphones(true);
    h.controller.threadEvents([REPLY]);
    expect(h.state().headphones).toBe(true);
    expect(h.gateOpen()).toBe(true);

    h.controller.headphones(false); // the adapter's devicechange listener
    expect(h.state().headphones).toBe(false);
    expect(h.gateOpen()).toBe(false);
    h.pass(100);
    expect(h.onset()).toBeNull();

    h.controller.headphones(true);
    await h.controller.end();
    expect(h.sounds[0]!.signal.aborted).toBe(true);
    const next = await harness({ output });
    next.controller.threadEvents([REPLY]);
    expect(next.state().headphones).toBe(false);
    expect(next.sounds).toMatchObject([{ text: "Done.", gateOpen: false }]);
  });

  it("Stop audio aborts the sound and the queue and dispatches nothing", async () => {
    const h = await harness({ output });
    await h.say("first");
    h.requests.set("request:r1", "Run tests?");
    h.controller.threadEvents([REPLY, { kind: "request", key: "request:r1" }]);
    h.controller.speech.stop();

    expect(h.sounds[0]!.signal.aborted).toBe(true);
    expect(h.state().speech.speaking).toBe(false);
    h.pass(10_000);
    expect(h.heard()).toEqual(["Done."]);
    expect(h.texts()).toEqual(["first"]);
    expect(h.items()).toEqual([["first", "sending", null]]);
    expect(h.status()).toEqual({ kind: "sending" });
    expect(h.gateOpen()).toBe(true);
  });

  it("Repeat replays the last reply's lead and Read more speaks its remainder", async () => {
    const h = await harness({ output });
    h.controller.threadEvents([answer("run-1", "One. Two. Three. Four is the rest.")]);
    expect(await h.drain()).toEqual(["One.", "Two. Three."]);
    expect(h.state().speech).toMatchObject({ caption: "One. Two. Three.", more: true });

    h.controller.speech.repeat();
    expect((await h.drain()).slice(2)).toEqual(["One.", "Two. Three."]);
    h.controller.speech.readMore();
    expect((await h.drain()).slice(4)).toEqual(["Four is the rest."]);
    expect(h.sounds.at(-1)).toMatchObject({
      voice: { id: "chosen-voice", language: "fr" },
      rate: 1.25,
    });
  });

  it("Repeat and Read more keep a pending request's cue and announcement", async () => {
    const h = await harness({ output });
    h.requests.set("request:r1", "Run tests?");
    h.controller.threadEvents([
      answer("run-1", "One. Two. Three. Four is the rest."),
      { kind: "request", key: "request:r1" },
    ]);
    h.controller.speech.repeat();
    expect(h.sounds[0]!.signal.aborted).toBe(true);
    await h.played(); // the needs-you cue

    h.controller.speech.readMore();
    const announcing = h.sounds.at(-1)!;
    expect(announcing).toMatchObject({ text: "The agent needs you on screen: Run tests?" });
    expect(announcing.signal.aborted).toBe(false);
    expect(await h.drain()).toEqual([
      "One.",
      "cue:needs-you",
      "The agent needs you on screen: Run tests?",
      "Four is the rest.",
    ]);
  });

  it("a request cleared on another device stops its announcement mid-sentence", async () => {
    const h = await harness({ output });
    h.requests.set("request:r1", "Run tests?");
    h.controller.threadEvents([{ kind: "request", key: "request:r1" }, REPLY]);
    await h.played(); // the needs-you cue
    const announcing = h.sounds[1]!;
    expect(announcing.text).toBe("The agent needs you on screen: Run tests?");

    h.requests.delete("request:r1");
    h.controller.threadEvents([{ kind: "request-cleared", key: "request:r1" }]);
    expect(announcing.signal.aborted).toBe(true);
    expect(await h.drain()).toEqual([
      "cue:needs-you",
      "The agent needs you on screen: Run tests?",
      ...SPOKEN,
    ]);
  });

  it("Voice off speaks no agent text while captions and cues continue", async () => {
    const h = await harness({ output });
    h.controller.threadEvents([REPLY]);
    h.controller.speech.voiceOff(true);
    expect(h.sounds[0]!.signal.aborted).toBe(true);

    h.requests.set("request:r1", "Run tests?");
    h.controller.threadEvents([answer("run-2", "Second."), { kind: "request", key: "request:r1" }]);
    h.controller.speech.repeat();
    // Captions only: nothing is read aloud, so the done cue says the run finished.
    expect(await h.drain()).toEqual(["Done.", "cue:done", "cue:needs-you"]);
    expect(h.state().speech).toMatchObject({ voiceOff: true, caption: "Second." });

    h.controller.speech.voiceOff(false);
    h.controller.threadEvents([answer("run-3", "Third.")]);
    expect((await h.drain()).slice(3)).toEqual(["Third."]);
  });

  it("settles a sound whose end never comes after a bound set by its length and rate", async () => {
    const h = await harness({ output });
    h.controller.threadEvents([REPLY]);
    const stuck = h.sounds[0]!; // "Done.": 5 s plus 400 ms per code point at rate 1.25
    await stuck.audible; // a rendered voice's bound runs from its audio, not its synthesis
    h.pass(6_599);
    expect(stuck.signal.aborted).toBe(false);
    h.pass(1);
    expect(stuck.signal.aborted).toBe(true);
    expect(h.heard()).toEqual(SPOKEN);

    stuck.done.resolve();
    await stuck.done.promise;
    expect(h.sounds[1]!.signal.aborted).toBe(false);
  });

  it("the watchdog lets a CJK voice read a long remainder at its own pace", async () => {
    const h = await harness({ output });
    h.controller.threadEvents([answer("run-1", `好。\n\n${"测".repeat(399)}。`)]);
    await h.drain();
    h.controller.speech.readMore();
    const reading = h.sounds.at(-1)!;
    expect(Array.from(reading.text)).toHaveLength(400);
    await reading.audible;

    h.pass(80_000); // four code points a second at rate 1.25
    expect(reading.signal.aborted).toBe(false);
    h.pass(5_000 + (400 * 400) / 1.25 - 80_000);
    expect(reading.signal.aborted).toBe(true);
  });

  it("a send that may not have been sent plays no sent cue and leaves capture open", async () => {
    const h = await harness({ output });
    await h.say("rename the file");
    await h.settle(0, { kind: "uncertain" });

    expect(await h.drain()).toEqual([]);
    expect(h.gateOpen()).toBe(true);
    h.pass(100);
    expect(h.onset()).not.toBeNull();
  });

  it("plays each cue once per event, and announcements in the UI language", async () => {
    const h = await harness({ output });
    await h.say("go");
    await h.settle(0, { kind: "sent" });
    expect(await h.drain()).toEqual(["cue:sent"]);

    h.requests.set("request:r1", "Run the migration?");
    h.requests.set("request:r2", null);
    const screen = { kind: "screen", itemId: TurnItemId.make("screen-1") } as const;
    const request = { kind: "request", key: "request:r1" } as const;
    h.controller.threadEvents([
      answer("run-1", "First.", "item-1"),
      answer("run-1", "Second.", "item-2"),
      answer("run-1", "First.", "item-1"),
      { kind: "run-ended", runId: RunId.make("run-1"), status: "failed" },
      screen,
      screen,
      request,
      request,
      { kind: "request", key: "request:r2" },
      { kind: "request-cleared", key: "request:r2" },
      { kind: "run-ended", runId: RunId.make("run-2"), status: "interrupted" },
      { kind: "run-ended", runId: RunId.make("run-3"), status: "failed" },
    ]);
    expect((await h.drain()).slice(1)).toEqual([
      "First.",
      "Second.",
      "cue:screen",
      "cue:needs-you",
      "The agent needs you on screen: Run the migration?",
      "cue:stopped",
      "cue:error",
    ]);
    expect(h.sounds[5]!.voice).toEqual({ id: null, language: "en" });
  });

  it("a spoken answer starts with its first word, however its items fall, and an unspoken one cues", async () => {
    const h = await harness({ output });
    h.controller.threadEvents([
      answer("run-1", "![chart](chart.png)", "item-1"),
      answer("run-1", "Tests pass.", "item-2"),
    ]);
    expect(h.sounds[0]?.text).toBe("Tests pass.");
    h.controller.threadEvents([answer("run-2", "![chart](chart.png)", "item-3")]);
    expect(await h.drain()).toEqual(["Tests pass.", "cue:done"]);
  });

  it("a clause cut mid-sound reports the share heard where the output can tell", async () => {
    const sounds: FakeSound[] = [];
    const audio = fakeAudio();
    const queue = createSpeechQueue({
      output: fakeOutput(
        output,
        sounds,
        recordSounds(sounds, () => false),
        audio,
      ),
      voice: () => ({ id: null, language: "en", rate: 1 }),
      requestSummary: () => undefined,
      uiLocale: () => "en",
      timer: () => () => {},
      onChange() {},
    });
    const audible = deferred<void>();
    const reports: Array<[boolean, number | undefined]> = [];
    const clause = {
      text: "Sure,",
      audio: () => audible.resolve(),
      done: (reached: boolean, heard?: number) => reports.push([reached, heard]),
    };
    queue.clause(clause);
    if (output === "rendered") await audible.promise; // its whole second reached the player
    audio.heard = 0.4;

    queue.cut(new Set([clause]));
    expect(sounds[0]!.signal.aborted).toBe(true);
    expect(reports).toEqual([[false, output === "rendered" ? 0.4 : undefined]]);
  });

  it("the idle clock waits for our speech", async () => {
    const h = await harness({ output });
    h.pass(4 * MINUTE);
    h.controller.threadEvents([REPLY]);
    h.pass(3_000);
    await h.drain();
    h.pass(5 * MINUTE - 1);
    expect(h.status()).toEqual({ kind: "listening" });
    h.pass(1);
    expect(h.status()).toEqual({ kind: "standby", reason: "idle" });
  });
});

describe("talking over our audio on headphones", () => {
  const REPLY = answer("run-1", "Done. Tests pass.");

  // Headphones declared, "Done." playing, and an onset over it accepted.
  async function overReply(output: SpeechOutput["kind"]) {
    const h = await harness({ output });
    h.controller.headphones(true);
    h.controller.threadEvents([REPLY]);
    const speaking = h.sounds[0]!;
    expect(speaking).toMatchObject({ text: "Done.", gateOpen: true });
    await speaking.audible;
    h.pass(100);
    const utterance = h.onset()!;
    return { h, speaking, utterance };
  }

  it.each([
    ["the server's speech-start", "run the linter too", ["run the linter too"]],
    ["a fallback's confirmed onset before its stream is accepted", "stop", []],
  ])(
    "a device voice: %s stops audio at once and the utterance is handled as usual",
    async (label, text, sent) => {
      const { h, speaking, utterance } = await overReply("device");
      const fallback = label.startsWith("a fallback");
      if (!fallback) utterance.streams[0]!.resolve("ok");
      expect(speaking.signal.aborted).toBe(false);
      utterance.events.speechStart("server");
      expect(speaking.signal.aborted).toBe(true);

      if (fallback) utterance.streams[0]!.resolve("ok");
      utterance.events.endpoint({ endSample: h.pass(600), voicedMs: 500, source: "server" });
      await h.finish(utterance, text);
      expect(h.texts()).toEqual(sent);
      expect(h.heard()).toEqual(["Done."]);
    },
  );

  it("a device voice: talk-over drops the reply but a pending request's alert plays once it ends", async () => {
    const h = await harness({ output: "device" });
    h.controller.headphones(true);
    h.requests.set("request:r1", "Run tests?");
    h.controller.threadEvents([REPLY, { kind: "request", key: "request:r1" }]);
    h.pass(100);
    const utterance = h.onset()!;
    utterance.streams[0]!.resolve("ok");
    utterance.events.speechStart("server");
    expect(h.heard()).toEqual(["Done."]);
    utterance.events.endpoint({ endSample: h.pass(600), voicedMs: 500, source: "server" });
    await h.finish(utterance, "run the linter too");
    expect(await h.drain()).toEqual([
      "Done.",
      "cue:needs-you",
      "The agent needs you on screen: Run tests?",
    ]);
  });

  it("a device voice: speech the fallback ends without confirming stops it then, and is sent", async () => {
    const { h, speaking, utterance } = await overReply("device");
    utterance.streams[0]!.resolve("ok");
    utterance.events.voiced(280);
    utterance.events.endpoint({ endSample: h.pass(1_500), voicedMs: 280, source: "fallback" });
    expect(speaking.signal.aborted).toBe(true);
    await h.finish(utterance, "run it");
    expect(h.texts()).toEqual(["run it"]);
  });

  it("a rendered voice still loading its model is stopped by speech as a device voice is", async () => {
    const h = await harness({ output: "rendered" });
    h.controller.headphones(true);
    h.audio.loaded = new Promise(() => {});
    h.controller.threadEvents([REPLY]);
    const loading = h.sounds[0]!;
    h.pass(100);
    const utterance = h.onset()!;
    utterance.streams[0]!.resolve("ok");
    utterance.events.speechStart("server");
    expect(loading.signal.aborted).toBe(true);
    utterance.events.endpoint({ endSample: h.pass(500), voicedMs: 380, source: "server" });
    await h.finish(utterance, "retry");
    expect(h.texts()).toEqual(["retry"]);
    expect(h.audio.ducks).toEqual([]);
  });

  it("a rendered voice ducks at speech-start, and ~600 ms voiced stops it, drops its rest and sends as usual", async () => {
    const { h, speaking, utterance } = await overReply("rendered");
    utterance.streams[0]!.resolve("ok");
    utterance.events.voiced(300);
    expect(h.audio.ducks).toEqual([]);
    utterance.events.speechStart("server");
    expect(h.audio.ducks).toEqual([true]);
    expect(speaking.signal.aborted).toBe(false);

    utterance.events.voiced(590);
    expect(speaking.signal.aborted).toBe(false);
    utterance.events.voiced(610);
    expect(speaking.signal.aborted).toBe(true);
    expect(h.audio.ducks).toEqual([true, false]);

    utterance.events.endpoint({ endSample: h.pass(1_200), voicedMs: 1_100, source: "server" });
    await h.finish(utterance, "run the linter too");
    expect(h.texts()).toEqual(["run the linter too"]);
    expect(await h.drain()).toEqual(["Done."]);
  });

  it("a rendered voice stops when the endpoint counts ~600 ms voiced the capture had not", async () => {
    const { h, speaking, utterance } = await overReply("rendered");
    utterance.streams[0]!.resolve("ok");
    utterance.events.speechStart("server");
    utterance.events.voiced(400);
    utterance.events.endpoint({ endSample: h.pass(900), voicedMs: 650, source: "server" });
    expect(speaking.signal.aborted).toBe(true);
    await h.finish(utterance, "use pnpm");
    expect(h.texts()).toEqual(["use pnpm"]);
  });

  it.each<[string, (h: Harness, utterance: FakeUtterance) => unknown, ReadonlyArray<boolean>]>([
    ["no speech", (_h, utterance) => utterance.events.noSpeech(), []],
    [
      "a cough",
      (h, utterance) => {
        utterance.events.speechStart("server");
        utterance.events.voiced(280);
        utterance.events.endpoint({ endSample: h.pass(300), voicedMs: 200, source: "server" });
      },
      [true, false],
    ],
    [
      "two short bursts the fallback ends without confirming",
      async (h, utterance) => {
        utterance.events.voiced(280);
        utterance.events.endpoint({ endSample: h.pass(1_500), voicedMs: 280, source: "fallback" });
        await h.finish(utterance, "mm-hm");
      },
      [true, false],
    ],
    [
      "a short backchannel",
      async (h, utterance) => {
        utterance.events.speechStart("server");
        utterance.events.voiced(450);
        utterance.events.endpoint({ endSample: h.pass(500), voicedMs: 420, source: "server" });
        expect(h.audio.ducks).toEqual([true]); // until its transcript shows it was no stop
        await h.finish(utterance, "yeah");
      },
      [true, false],
    ],
  ])(
    "a rendered voice: %s restores the volume, keeps playing and sends nothing",
    async (_label, talk, ducks) => {
      const { h, speaking, utterance } = await overReply("rendered");
      utterance.streams[0]!.resolve("ok");
      await talk(h, utterance);
      expect(h.audio.ducks).toEqual(ducks);
      expect(speaking.signal.aborted).toBe(false);
      expect(h.state()).toMatchObject({ utterance: null, notice: null, transcript: null });
      expect(await h.drain()).toEqual(["Done.", "Tests pass."]);
      expect(h.submits).toEqual([]);
    },
  );

  it("a rendered voice: the next clause plays on, ducked, when the one talked over ends", async () => {
    const { h, utterance } = await overReply("rendered");
    utterance.streams[0]!.resolve("ok");
    utterance.events.speechStart("server");
    await h.played(); // "Done." ends under the talk-over
    expect(h.heard()).toEqual(["Done.", "Tests pass."]);
    utterance.events.endpoint({ endSample: h.pass(500), voicedMs: 420, source: "server" });
    await h.finish(utterance, "mm-hm");
    expect(h.audio.ducks).toEqual([true, false]);
    expect(h.submits).toEqual([]);
    expect(await h.drain()).toEqual(["Done.", "Tests pass."]);
  });

  it("a rendered voice: the reply plays on past a cue that waits for the talk-over to end", async () => {
    const { h, utterance } = await overReply("rendered");
    h.controller.threadEvents([
      { kind: "screen", itemId: TurnItemId.make("screen-1") },
      answer("run-1", "Lint is clean.", "run-1-more"),
    ]);
    utterance.streams[0]!.resolve("ok");
    utterance.events.speechStart("server");
    await h.played();
    await h.played();
    expect(h.heard()).toEqual(["Done.", "Tests pass.", "Lint is clean."]);
    utterance.events.endpoint({ endSample: h.pass(500), voicedMs: 420, source: "server" });
    await h.finish(utterance, "yeah");
    expect(h.submits).toEqual([]);
    expect(await h.drain()).toEqual(["Done.", "Tests pass.", "Lint is clean.", "cue:screen"]);
  });

  it("a rendered voice: speech confirmed once its sound ended stops the rest, and a short answer is sent", async () => {
    const { h, utterance } = await overReply("rendered");
    utterance.streams[0]!.resolve("ok");
    await h.played(); // "Done." ends before the server confirms speech
    utterance.events.speechStart("server");
    utterance.events.endpoint({ endSample: h.pass(500), voicedMs: 350, source: "server" });
    await h.finish(utterance, "yes");
    expect(h.texts()).toEqual(["yes"]);
    expect(h.audio.ducks).toEqual([]);
    expect(await h.drain()).toEqual(["Done."]);
  });

  it("a rendered voice: a short answer over the reply's last words is sent once nothing is left of it", async () => {
    const h = await harness({ output: "rendered" });
    h.controller.headphones(true);
    h.controller.threadEvents([answer("run-1", "Want me to run the tests?")]);
    await h.sounds[0]!.audible;
    h.pass(100);
    const utterance = h.onset()!;
    utterance.streams[0]!.resolve("ok");
    utterance.events.speechStart("server");
    await h.played(); // the question ends under the answer
    utterance.events.endpoint({ endSample: h.pass(500), voicedMs: 350, source: "server" });
    await h.finish(utterance, "yes");
    expect(h.texts()).toEqual(["yes"]);
    expect(h.audio.ducks).toEqual([true, false]);
  });

  it("a rendered voice: a bare stop under ~600 ms stops it and is dropped as today", async () => {
    const { h, speaking, utterance } = await overReply("rendered");
    utterance.streams[0]!.resolve("ok");
    utterance.events.speechStart("server");
    utterance.events.endpoint({ endSample: h.pass(500), voicedMs: 380, source: "server" });
    await h.finish(utterance, "Stop.");
    expect(speaking.signal.aborted).toBe(true);
    expect(h.audio.ducks).toEqual([true, false]);
    expect(h.state().notice).toMatchObject({ kind: "cancel-phrase" });
    expect(await h.drain()).toEqual(["Done."]);
    expect(h.submits).toEqual([]);
  });
});

it("a rendered source that fails to open rejects, and the queue moves on", async () => {
  const output = createRenderedSpeechOutput({
    source: {
      stream(text) {
        if (text === "First.") throw new Error("synthesizer unavailable");
        return (async function* () {
          yield new Int16Array(2_400);
        })();
      },
    },
    player: {
      async play(open, { signal }) {
        const iterator = open(signal)[Symbol.asyncIterator]();
        while (!(await iterator.next()).done);
      },
      duck() {},
      playedMs: () => 0,
      heard: () => undefined,
    },
    cue: async () => {},
  });
  const queue = createSpeechQueue({
    output,
    voice: () => ({ id: null, language: "en", rate: 1 }),
    requestSummary: () => undefined,
    uiLocale: () => "en",
    timer: () => () => {},
    onChange() {},
  });
  const reports: Array<[string, boolean]> = [];
  const second = deferred<void>();
  const clause = (text: string) => ({
    text,
    audio() {},
    done(reached: boolean) {
      reports.push([text, reached]);
      if (text === "Second.") second.resolve();
    },
  });
  queue.clause(clause("First."));
  queue.clause(clause("Second."));
  await second.promise;
  expect(reports).toEqual([
    ["First.", false],
    ["Second.", true],
  ]);
});

describe("front model", () => {
  const delta = (text: string, utteranceId = "u1", replyId = "r1"): VoiceSessionEvent => ({
    type: "reply.delta",
    replyId,
    utteranceId,
    text,
  });
  const replyEnd = (
    utteranceId = "u1",
    problem?: FrontModelProblem,
    replyId = "r1",
  ): VoiceSessionEvent => ({
    type: "reply.end",
    replyId,
    utteranceId,
    ...(problem === undefined ? {} : { problem }),
  });
  const verbatim = (utteranceId = "u1", delegationId = "d1"): VoiceSessionEvent => ({
    type: "delegate",
    delegationId,
    utteranceId,
    mode: "verbatim",
  });
  const rewrite = (text: string, utteranceId = "u1", delegationId = "d1"): VoiceSessionEvent => ({
    type: "delegate",
    delegationId,
    utteranceId,
    mode: "rewrite",
    text,
  });
  const FAILED = "Voice replies stopped working. Check the screen.";
  const UNSENT = "That didn't send.";
  const UNSURE = "Not sure that sent; check the screen.";

  // A conversation whose session is ready and has been handed `text` as utterance u1.
  async function engaged(options: Parameters<typeof harness>[0] = {}, text = "run the tests") {
    const e = fakeEngine();
    const h = await harness({ ...options, engine: e });
    const link = await e.link(0);
    link.ready();
    await h.say(text);
    await e.sent(link, "utterance");
    return { h, e, link };
  }

  it("a verbatim delegate for the awaited utterance sends its transcript once, after the first clause played", async () => {
    const { h, e, link } = await engaged();
    expect(link.sent).toEqual([
      { type: "utterance", utteranceId: "u1", transcript: "run the tests" },
    ]);
    expect(h.state().frontModel).toMatchObject({ link: "ready", replying: true });
    expect(h.state().speech.speaking).toBe(false);

    link.emit(delta("Sure, I'll pass "));
    link.emit(verbatim());
    link.emit(delta("that on."));
    expect(h.heard()).toEqual(["Sure,"]);
    expect(h.submits).toEqual([]);

    await h.played();
    expect(h.submits).toEqual([
      { threadId: THREAD, text: "run the tests", messageId: "m1", commandId: "c1" },
    ]);
    expect(h.ledger.latest(THREAD)).not.toHaveProperty("heard");
    link.emit(replyEnd());
    expect(await h.drain()).toEqual(["Sure,", "I'll pass that on."]);
    expect(h.submits).toHaveLength(1);
    expect(e.logged).toEqual([]);
    expect(h.state().frontModel).toMatchObject({
      replying: false,
      reply: "Sure, I'll pass that on.",
      preview: null,
    });
  });

  it.each<[string, (h: Harness) => unknown, ReadonlyArray<ReadonlyArray<string | null>>]>([
    ["Stop", (h) => h.controller.stop(), []],
    ["End", (h) => void h.controller.end(), []],
    ["a request", (h) => h.request(true), [["run the tests", "unsent", "request"]]],
    [
      "a lost connection",
      (h) => h.controller.pause("connection-lost"),
      [["run the tests", "unsent", "connection-lost"]],
    ],
  ])("a delegate after %s is refused and logged", async (_label, clear, rows) => {
    const { h, e, link } = await engaged();
    link.emit(delta("On it, "));
    clear(h);
    link.emit(verbatim());
    link.emit(replyEnd());
    h.pass(1_500);

    expect(h.submits).toEqual([]);
    expect(e.logged).toEqual(["voice delegate refused: u1"]);
    expect(h.items()).toEqual(rows);
  });

  it("with headphones, speech confirmed over the first clause cancels its held delegate", async () => {
    const { h, e, link } = await engaged();
    h.controller.headphones(true);
    link.emit(delta("Let me pass that on."));
    link.emit(verbatim());
    link.emit(replyEnd());
    h.pass(100);
    const onset = h.onset()!;
    onset.streams[0]!.resolve("ok");
    onset.events.speechStart("server");

    expect(h.sounds[0]!.signal.aborted).toBe(true);
    expect(h.submits).toEqual([]);
    expect(h.items()).toEqual([["run the tests", "unsent", "front-model"]]);
    expect(await e.sent(link, "interrupt")).toEqual({
      type: "interrupt",
      replyId: "r1",
      heardChars: 0,
    });
  });

  it("on a rendered voice, talk-over that reaches ~600 ms cancels the held delegate and reports the words heard", async () => {
    const { h, e, link } = await engaged({ output: "rendered" });
    h.controller.headphones(true);
    link.emit(delta("Let me pass that on."));
    link.emit(verbatim());
    link.emit(replyEnd());
    await h.sounds[0]!.audible; // the clause's whole second reached the player
    h.pass(100);
    const onset = h.onset()!;
    onset.streams[0]!.resolve("ok");
    onset.events.speechStart("server");
    h.pass(1_500); // the delegate's cap passes while the talk-over is undecided
    expect(h.submits).toEqual([]);
    h.audio.heard = 0.5;
    onset.events.voiced(600);

    expect(h.sounds[0]!.signal.aborted).toBe(true);
    expect(h.submits).toEqual([]);
    expect(h.items()).toEqual([["run the tests", "unsent", "front-model"]]);
    expect(await e.sent(link, "interrupt")).toEqual({
      type: "interrupt",
      replyId: "r1",
      heardChars: "Let me".length,
    });
  });

  it.each<[string, SpeechOutput["kind"], (h: Harness) => Promise<unknown>]>([
    [
      "talk-over on a device voice",
      "device",
      async (h) => {
        const onset = h.onset()!;
        onset.streams[0]!.resolve("ok");
        onset.events.speechStart("server");
        onset.events.endpoint({ endSample: h.pass(900), voicedMs: 800, source: "server" });
        await h.finish(onset, "wait, not that");
      },
    ],
    [
      "talk-over on a rendered voice",
      "rendered",
      async (h) => {
        await h.sounds[0]!.audible;
        const onset = h.onset()!;
        onset.streams[0]!.resolve("ok");
        onset.events.speechStart("server");
        onset.events.voiced(600);
        onset.events.endpoint({ endSample: h.pass(900), voicedMs: 800, source: "server" });
        await h.finish(onset, "wait, not that");
      },
    ],
    ["Stop audio", "device", async (h) => h.controller.speech.stop()],
    [
      "a hold",
      "device",
      async (h) => {
        expect(h.controller.hold.start()).toBe(true);
        h.controller.hold.cancel();
      },
    ],
  ])("%s cancelling a held delegate speaks no correction", async (_label, output, cancel) => {
    const { h, link } = await engaged({ output });
    h.controller.headphones(true);
    link.emit(delta("Let me pass that on."));
    link.emit(verbatim());
    link.emit(replyEnd());
    h.pass(100);
    await cancel(h);

    expect(h.items()).toEqual([["run the tests", "unsent", "front-model"]]);
    expect(await h.drain()).toEqual(["Let me pass that on."]);
  });

  it.each([
    ["during", false],
    ["just before", true],
  ])(
    "a correction for a send that fails %s talk-over waits until the utterance ends",
    async (_label, before) => {
      const { h, link } = await engaged({ output: "rendered" });
      h.controller.headphones(true);
      link.emit(verbatim());
      link.emit(replyEnd());
      expect(h.texts()).toEqual(["run the tests"]);
      h.controller.threadEvents([answer("run-1", "Done. Tests pass.")]);
      await h.sounds[0]!.audible;
      h.pass(100);
      const fail = () => h.settle(0, { kind: "unsent", reason: { kind: "failed" } });
      if (before) await fail();
      const onset = h.onset()!;
      onset.streams[0]!.resolve("ok");
      onset.events.speechStart("server");

      if (!before) await fail();
      await h.played();
      await h.played(); // the ducked reply goes on to its end
      expect(h.heard()).toEqual(["Done.", "Tests pass."]);

      onset.events.endpoint({ endSample: h.pass(500), voicedMs: 420, source: "server" });
      expect(h.heard()).toEqual(["Done.", "Tests pass."]);
      await h.finish(onset, "mm-hm");
      expect(await h.drain()).toEqual(["Done.", "Tests pass.", UNSENT]);
    },
  );

  it("on a rendered voice, talk-over that restores the volume lets the held delegate send", async () => {
    const { h, link } = await engaged({ output: "rendered" });
    h.controller.headphones(true);
    link.emit(delta("Let me pass that on."));
    link.emit(verbatim());
    link.emit(replyEnd());
    await h.sounds[0]!.audible;
    h.pass(100);
    const onset = h.onset()!;
    onset.streams[0]!.resolve("ok");
    onset.events.speechStart("server");
    onset.events.endpoint({ endSample: h.pass(1_500), voicedMs: 400, source: "server" });
    expect(h.submits).toEqual([]);

    await h.finish(onset, "mm-hm");
    expect(h.texts()).toEqual(["run the tests"]);
    expect(h.sounds[0]!.signal.aborted).toBe(false);
    expect(h.audio.ducks).toEqual([true, false]);
  });

  it("speech still transcribing when the front model fails is offered back, never relayed", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const link = await e.link(0);
    link.ready();
    const utterance = h.speak();
    link.emit({ type: "closed", reason: "engine-closed" });
    await h.finish(utterance, "push main");

    expect(h.submits).toEqual([]);
    expect(e.ofType(link, "utterance")).toEqual([]);
    expect(h.items()).toEqual([["push main", "unsent", "front-model"]]);
  });

  it("a send that fails while the next utterance awaits its delegate withholds that delegate", async () => {
    const { h, e, link } = await engaged();
    h.controller.headphones(true);
    link.emit(verbatim());
    link.emit(replyEnd());
    expect(h.texts()).toEqual(["run the tests"]);
    await h.say("and push main");
    await e.sent(link, "utterance", 2);

    await h.settle(0, { kind: "unsent", reason: { kind: "failed" } });
    link.emit(delta("Pushing main.", "u2", "r2"));
    link.emit(verbatim("u2", "d2"));
    link.emit(replyEnd("u2", undefined, "r2"));
    h.pass(1_500);

    expect(h.texts()).toEqual(["run the tests"]);
    expect(h.items()).toEqual([
      ["run the tests", "unsent", "failed"],
      ["and push main", "unsent", "preceding-unsent"],
    ]);
    expect(await h.drain()).toEqual([UNSENT]);
  });

  it("a rewrite preview closes capture at once, even with nothing to play", async () => {
    const { h, link } = await engaged();
    h.controller.speech.voiceOff(true);
    expect(h.gateOpen()).toBe(true);
    link.emit(delta("Here is what I'd send."));
    link.emit(rewrite("Rename foo to bar"));
    link.emit(replyEnd());

    expect(h.state().frontModel?.preview?.text).toBe("Rename foo to bar");
    expect(h.gateOpen()).toBe(false);
    h.controller.frontModel.discard("u1");
    expect(h.gateOpen()).toBe(true);
  });

  it("a session whose stream fails fails the front model, and Retry opens the next", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const first = await e.link(0);
    await first.lose();
    expect(h.state().frontModel).toMatchObject({ mode: "failed", link: null });

    h.controller.frontModel.use(true);
    expect(e.links).toHaveLength(2);
  });

  it("capture closing for any reason puts the session on standby, even one ready only after", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e, prompt: true });
    const link = await e.link(0);
    await h.deny();
    expect(h.status()).toEqual({ kind: "paused", reason: "microphone-lost" });
    link.ready();
    expect(await e.sent(link, "standby")).toEqual({ type: "standby" });

    h.capture.prompt = false;
    await h.controller.resume();
    expect(await e.sent(link, "resume")).toEqual({ type: "resume" });
    h.pass(1_500);
    h.capture.silent = true;
    h.pass(2_000);
    expect(h.status()).toEqual({ kind: "paused", reason: "microphone-lost" });
    await e.sent(link, "standby", 2);
    expect(link.sent.map((message) => message.type)).toEqual(["standby", "resume", "standby"]);
  });

  it("a session ready during a held pause with the microphone open is never put on standby", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const link = await e.link(0);
    h.controller.pause("transcription-lost");
    link.ready();
    await h.controller.resume();

    expect(h.status()).toEqual({ kind: "listening" });
    expect(link.sent.map((message) => message.type)).toEqual([]);
  });

  it("a send that fails while a later answer with no delegate still plays leaves that answer alone", async () => {
    const { h, e, link } = await engaged();
    h.controller.headphones(true);
    link.emit(verbatim());
    link.emit(replyEnd());
    await h.say("what is it doing");
    await e.sent(link, "utterance", 2);
    link.emit(delta("Running the tests.", "u2", "r2"));
    link.emit(replyEnd("u2", undefined, "r2"));

    await h.settle(0, { kind: "unsent", reason: { kind: "failed" } });
    expect(h.sounds[0]!.signal.aborted).toBe(false);
    expect(await h.drain()).toEqual(["Running the tests.", UNSENT]);
    expect(e.ofType(link, "interrupt")).toEqual([]);
    h.controller.frontModel.use(false);
    h.controller.frontModel.use(true);
    await link.release();
    expect((await e.link(1)).history).toEqual([
      { user: "run the tests", reply: "" },
      { user: "what is it doing", reply: "Running the tests." },
    ]);
  });

  it("a direct send that fails behind the front model's held delegate plays the correction", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const first = await e.link(0);
    first.ready();
    h.controller.frontModel.use(false);
    h.controller.headphones(true);
    await h.say("push main");
    expect(h.texts()).toEqual(["push main"]);
    h.controller.frontModel.use(true);
    await first.release();
    const link = await e.link(1);
    link.ready();
    await h.say("and tag it");
    await e.sent(link, "utterance");
    link.emit(delta("Tagging it.", "u1"));
    link.emit(verbatim("u1"));
    link.emit(replyEnd("u1"));

    await h.settle(0, { kind: "unsent", reason: { kind: "failed" } });
    expect(h.items()).toEqual([
      ["push main", "unsent", "failed"],
      ["and tag it", "unsent", "preceding-unsent"],
    ]);
    expect(await h.drain()).toEqual(["Tagging it.", UNSENT]);
  });

  it("a request opening over a waiting send and a held delegate plays one correction", async () => {
    const { h, e, link } = await engaged({ shared: sharedLedger({ lane: true }) });
    h.controller.headphones(true);
    link.emit(verbatim());
    link.emit(replyEnd());
    await h.say("and push main");
    await e.sent(link, "utterance", 2);
    link.emit(delta("Pushing main.", "u2", "r2"));
    link.emit(verbatim("u2", "d2"));
    link.emit(replyEnd("u2", undefined, "r2"));

    h.request(true);
    expect(h.items()).toEqual([
      ["run the tests", "unsent", "request"],
      ["and push main", "unsent", "request"],
    ]);
    expect(await h.drain()).toEqual(["Pushing main.", UNSENT]);
  });

  it("an utterance whose session never becomes ready fails after 4 s and is offered back", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const link = await e.link(0);
    await h.say("run the tests");
    h.pass(3_999);
    expect(h.state().frontModel?.mode).toBe("on");

    h.pass(1);
    expect(h.state().frontModel).toMatchObject({ mode: "failed", link: "releasing" });
    expect(link.ends).toBe(1);
    expect(await h.drain()).toEqual([FAILED, UNSENT]);
    expect(h.items()).toEqual([["run the tests", "unsent", "front-model"]]);
  });

  it("a lost connection ends the session, and only Resume opens the next", async () => {
    const { h, e, link } = await engaged();
    h.controller.pause("connection-lost");
    expect(link.ends).toBe(1);
    await link.release();
    expect(e.links).toHaveLength(1);
    expect(h.state().frontModel?.mode).toBe("on");

    await h.controller.resume();
    expect((await e.link(1)).history).toEqual([{ user: "run the tests", reply: "[interrupted]" }]);
  });

  it("a delegate for another utterance or from a replaced session is refused", async () => {
    const { h, e, link } = await engaged();
    link.emit(verbatim("u9"));
    // Cut before the reply began: the engine cannot be told, so a new session takes the history.
    h.controller.speech.stop();
    expect(link.ends).toBe(1);
    await link.release();
    const next = await e.link(1);
    link.emit(verbatim("u1"));
    next.ready();
    next.emit(verbatim("u1"));

    expect(h.submits).toEqual([]);
    expect(e.logged).toEqual([
      "voice delegate refused: u9",
      "voice delegate refused: u1",
      "voice delegate refused: u1",
    ]);
    expect(next.history).toEqual([{ user: "run the tests", reply: "[interrupted]" }]);
  });

  it("speech whose transcription outlived a request never reaches the front model", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const link = await e.link(0);
    link.ready();
    const utterance = h.speak();
    h.request(true);
    h.request(false);
    await h.finish(utterance, "delete the branch");

    expect(h.items()).toEqual([["delete the branch", "unsent", "request"]]);
    expect(link.sent).toEqual([]);
    expect(h.state().frontModel?.replying).toBe(false);
  });

  it.each<[string, (h: Harness, link: FakeLink) => void]>([
    ["the cap passes", (h) => h.pass(1)],
    ["the reply ends with nothing to say", (_h, link) => link.emit(replyEnd())],
    [
      "Voice off has nothing to play",
      (h, link) => {
        h.controller.speech.voiceOff(true);
        link.emit(delta("Sure, passing it on."));
      },
    ],
  ])("a held delegate goes once %s", async (_label, release) => {
    const { h, link } = await engaged();
    link.emit(verbatim());
    h.pass(1_499);
    expect(h.submits).toEqual([]);
    release(h, link);
    expect(h.texts()).toEqual(["run the tests"]);
  });

  it.each([
    ["Silero dismisses it, so it goes", (u: FakeUtterance) => u.events.noSpeech(), true],
    [
      "Silero confirms it, so it is cancelled",
      (u: FakeUtterance) => u.events.speechStart("server"),
      false,
    ],
  ])(
    "a delegate held past its cap and its reply's end waits for an onset over the reply: %s",
    async (_label, decide, sends) => {
      const { h, e, link } = await engaged();
      h.controller.headphones(true);
      link.emit(delta("Let me pass that on."));
      link.emit(verbatim());
      link.emit(replyEnd());
      expect(h.heard()).toEqual(["Let me pass that on."]);
      h.pass(100);
      const onset = h.onset()!;
      onset.streams[0]!.resolve("ok");
      await h.played();
      h.pass(1_500);
      expect(h.submits).toEqual([]);

      decide(onset);
      expect(h.texts()).toEqual(sends ? ["run the tests"] : []);
      expect(h.items()).toEqual(
        sends ? [["run the tests", "sending", null]] : [["run the tests", "unsent", "front-model"]],
      );
      // The whole reply played before the cut, so it settles whole and the engine needs no word.
      expect(e.ofType(link, "interrupt")).toEqual([]);
      h.controller.frontModel.use(false);
      h.controller.frontModel.use(true);
      await link.release();
      expect((await e.link(1)).history).toEqual([
        { user: "run the tests", reply: "Let me pass that on." },
      ]);
    },
  );

  it("Stop audio after the delegate went cuts only the audio and reports what played", async () => {
    const { h, e, link } = await engaged();
    link.emit(delta("Sure, passing it on. Anything "));
    link.emit(verbatim());
    await h.played();
    expect(h.texts()).toEqual(["run the tests"]);

    h.controller.speech.stop();
    link.emit(delta("else?"));
    link.emit(replyEnd());
    expect(h.heard()).toEqual(["Sure,", "passing it on."]);
    expect(h.sounds[1]!.signal.aborted).toBe(true);
    expect(await e.sent(link, "interrupt")).toEqual({
      type: "interrupt",
      replyId: "r1",
      heardChars: 5,
    });
    expect(h.texts()).toEqual(["run the tests"]);
    expect(h.items()).toEqual([["run the tests", "sending", null]]);
  });

  it.each<[string, (h: Harness, link: FakeLink) => Promise<unknown> | void, number]>([
    // Captions are what Voice off gives the user, so they count as heard, a partial clause too.
    [
      "captions only",
      (h, link) => {
        h.controller.speech.voiceOff(true);
        link.emit(delta("Sure, done. More"));
      },
      16,
    ],
    [
      "Voice off turned on mid-reply",
      async (h, link) => {
        link.emit(delta("Sure, done. More"));
        await h.played();
        h.controller.speech.voiceOff(true);
      },
      16,
    ],
    [
      "a first clause that failed to play",
      async (h, link) => {
        link.emit(delta("Sure, done. More"));
        h.sounds[0]!.done.reject(new Error("no voice"));
        await h.sounds[0]!.done.promise.catch(() => undefined);
        await h.played(); // "done." plays to its end
      },
      0,
    ],
  ])("a cut reports only what reached the user as heard: %s", async (_label, play, heardChars) => {
    const { h, e, link } = await engaged();
    await play(h, link);
    expect(h.state().frontModel?.reply).toBe("Sure, done. More");
    h.controller.speech.stop();
    expect(await e.sent(link, "interrupt")).toEqual({
      type: "interrupt",
      replyId: "r1",
      heardChars,
    });
  });

  it("a refused interrupt reopens with the history cut at what played", async () => {
    const { h, e, link } = await engaged();
    link.refuse = (message) => message.type === "interrupt";
    link.emit(delta("Sure, done. More"));
    await h.played();
    h.controller.speech.stop();
    await e.ended(link);
    await link.release();
    expect(link.ends).toBe(1);
    expect((await e.link(1)).history).toEqual([
      { user: "run the tests", reply: "Sure, [interrupted]" },
    ]);
  });

  it.each([
    {
      label: "a clause failed to play",
      captions: false,
      play: async (h: Harness) => {
        await h.played(); // "Sure,"
        h.sounds[1]!.done.reject(new Error("no voice"));
        await h.sounds[1]!.done.promise.catch(() => undefined);
        await h.drain();
      },
      reply: "Sure, [interrupted]",
      heardChars: 5,
    },
    {
      label: "every clause played",
      captions: false,
      play: (h: Harness) => h.drain(),
      reply: "Sure, done. More.",
      heardChars: null,
    },
    {
      label: "captions only",
      captions: true,
      play: (h: Harness) => h.drain(),
      reply: "Sure, done. More.",
      heardChars: null,
    },
  ])(
    "a reply that ended settles at what reached the user, before and after a reconnect: $label",
    async ({ captions, play, reply, heardChars }) => {
      const { h, e, link } = await engaged({}, "status");
      h.controller.speech.voiceOff(captions);
      link.emit(delta("Sure, done. More."));
      link.emit(replyEnd());
      await play(h);
      // The engine is told exactly when the client's history keeps less than the whole reply.
      if (heardChars === null) expect(e.ofType(link, "interrupt")).toEqual([]);
      else {
        expect(await e.sent(link, "interrupt")).toEqual({
          type: "interrupt",
          replyId: "r1",
          heardChars,
        });
      }
      h.controller.frontModel.use(false);
      h.controller.frontModel.use(true);
      await link.release();
      expect((await e.link(1)).history).toEqual([{ user: "status", reply }]);
    },
  );

  it("a rewrite shows a preview, is never spoken, and sends only on its own Send", async () => {
    const { h, link } = await engaged({}, "do the second one");
    link.emit(delta("Here is what I'd send."));
    link.emit(rewrite("Rename foo to bar in utils.ts"));
    link.emit(replyEnd());
    await h.played();
    expect(h.state().frontModel?.preview).toEqual({
      id: "u1",
      text: "Rename foo to bar in utils.ts",
      heard: "do the second one",
    });
    expect(h.state().gate).toEqual(["preview", "playback"]);

    h.controller.frontModel.send("u2");
    h.controller.frontModel.discard("u2");
    expect(h.submits).toEqual([]);
    h.controller.frontModel.send("u1");
    expect(h.submits).toEqual([
      {
        threadId: THREAD,
        text: "Rename foo to bar in utils.ts",
        spokenHeard: "do the second one",
        messageId: "m1",
        commandId: "c1",
      },
    ]);
    expect(h.state().frontModel?.preview).toBeNull();
    expect(h.state().gate).not.toContain("preview");
    expect(h.ledger.latest(THREAD)).toMatchObject({
      text: "Rename foo to bar in utils.ts",
      heard: "do the second one",
    });
    expect(await h.drain()).toEqual(["Here is what I'd send."]);
  });

  it("a discarded preview sends nothing, and a stale tap never approves a newer one", async () => {
    const { h, e, link } = await engaged({}, "do the second one");
    link.emit(rewrite("Rename foo"));
    link.emit(replyEnd());
    h.controller.frontModel.discard("u1");
    expect(h.state().frontModel?.preview).toBeNull();

    link.emit({ type: "closed", reason: "engine-closed" });
    await link.release();
    h.controller.frontModel.use(true);
    const next = await e.link(1);
    next.ready();
    await h.drain();
    h.pass(300);
    await h.say("do the first one");
    await e.sent(next, "utterance");
    next.emit(rewrite("Rename bar", "u2", "d1")); // the same delegation id
    next.emit(replyEnd("u2"));
    h.controller.frontModel.send("u1");
    expect(h.submits).toEqual([]);
    h.controller.frontModel.send("u2");
    expect(h.texts()).toEqual(["Rename bar"]);
  });

  it.each<[string, SpokenSubmitOutcome, string]>([
    ["sent", { kind: "sent" }, "cue:sent"],
    [
      "refused",
      { kind: "unsent", reason: { kind: "refused", refusal: "request-pending" } },
      UNSENT,
    ],
    ["uncertain", { kind: "uncertain" }, UNSURE],
  ])(
    "a front-model send that settles %s plays only the ledger's cue",
    async (_label, outcome, cue) => {
      const { h, link } = await engaged();
      link.emit(verbatim());
      link.emit(replyEnd());
      expect(h.texts()).toEqual(["run the tests"]);
      await h.settle(0, outcome);
      expect(await h.drain()).toEqual([cue]);
    },
  );

  it("a correction still plays after Switch to direct relay; a direct send plays none", async () => {
    const { h, link } = await engaged();
    link.emit(verbatim());
    link.emit(replyEnd());
    h.controller.frontModel.use(false);
    await h.settle(0, { kind: "uncertain" });
    expect(await h.drain()).toEqual([UNSURE]);
    h.pass(300);
    await h.say("and push");
    await h.settle(1, { kind: "unsent", reason: { kind: "failed" } });
    expect(h.texts()).toEqual(["run the tests", "and push"]);
    expect(await h.drain()).toEqual([UNSURE]);
  });

  it.each<FrontModelProblem>(["malformed", "incomplete", "empty-speech"])(
    "a reply that ends %s with nothing sent offers the transcript back with a correction",
    async (problem) => {
      const { h, link } = await engaged();
      link.emit(delta("Passing that on."));
      link.emit(replyEnd("u1", problem));
      expect(await h.drain()).toEqual(["Passing that on.", UNSENT]);
      expect(h.items()).toEqual([["run the tests", "unsent", "front-model"]]);
    },
  );

  it("a reply with no delegate settles with no row and joins the history", async () => {
    const { h, e, link } = await engaged({}, "what is it doing");
    link.emit(delta("Running the tests."));
    link.emit(replyEnd());
    expect(await h.drain()).toEqual(["Running the tests."]);
    expect(h.items()).toEqual([]);
    h.controller.frontModel.use(false);
    h.controller.frontModel.use(true);
    await link.release();
    expect((await e.link(1)).history).toEqual([
      { user: "what is it doing", reply: "Running the tests." },
    ]);
  });

  it.each<[string, (h: Harness, link: FakeLink) => void]>([
    [
      "a failed turn with a delegate held",
      (h, link) => {
        link.emit(verbatim());
        h.pass(1_000);
        link.emit({ type: "error", code: "turn-failed", utteranceId: "u1" });
      },
    ],
    [
      "a closed engine with a delegate held",
      (h, link) => {
        link.emit(verbatim());
        h.pass(1_000);
        link.emit({ type: "closed", reason: "engine-closed" });
      },
    ],
    ["no reply text within 4 s", (h) => h.pass(4_000)],
  ])("%s speaks the fixed phrase and offers the transcript back", async (_label, failure) => {
    const { h, link } = await engaged();
    failure(h, link);

    expect(h.submits).toEqual([]);
    expect(h.state().frontModel).toMatchObject({ mode: "failed", link: "releasing" });
    expect(h.state().gate).toEqual(["front-model", "playback"]);
    expect(link.ends).toBe(1);
    expect(await h.drain()).toEqual([FAILED, UNSENT]);
    const [row] = h.ledger.items(THREAD);
    expect(row).toMatchObject({ status: "unsent", reason: { kind: "front-model" } });
    expect(h.ledger.take(row!.id)).toBe("run the tests");
  });

  it("a failure after the delegate went keeps the ledger's outcome and offers nothing back", async () => {
    const { h, link } = await engaged();
    link.emit(delta("Sure, passing it on."));
    link.emit(verbatim());
    await h.played();
    link.emit({ type: "closed", reason: "engine-closed" });
    await h.settle(0, { kind: "uncertain" });

    expect(await h.drain()).toEqual(["Sure,", FAILED, UNSURE]);
    const [item] = h.ledger.items(THREAD);
    expect(item).toMatchObject({ text: "run the tests", status: "uncertain" });
    expect(h.ledger.take(item!.id)).toBeNull();
  });

  it.each<[string, VoiceSessionEvent & { type: "closed" }, "failed" | "on"]>([
    ["engine-closed", { type: "closed", reason: "engine-closed" }, "failed"],
    ["idle", { type: "closed", reason: "idle" }, "on"],
    // A policy or a removed generator: reopening would only be refused.
    ["policy-blocked", { type: "closed", reason: "policy-blocked" }, "failed"],
  ])("a session closed %s between turns", async (_label, closed, mode) => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const link = await e.link(0);
    link.ready();
    link.emit(closed);
    await link.release();

    expect(h.state().frontModel?.mode).toBe(mode);
    expect(e.links).toHaveLength(mode === "on" ? 2 : 1);
    expect(h.heard()).toEqual(mode === "on" ? [] : [FAILED]);
  });

  it("a refused start shows its own reason, and Switch to direct relay leaves only direct relay", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    await (await e.link(0)).refuseStart("codex-custom-provider");
    expect(h.state().frontModel).toMatchObject({ mode: "failed", reason: "codex-custom-provider" });

    h.controller.frontModel.use(false);
    expect(h.state().frontModel).toMatchObject({ mode: "direct", reason: null });
  });

  it("a lost stream fails with no reason, so Retry stays until a switch", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    await (await e.link(0)).lose();
    expect(h.state().frontModel).toMatchObject({ mode: "failed", reason: null });
    expect(h.state().gate).toContain("front-model");
  });

  it("history goes back only to its own host, and a host change drops it", async () => {
    const { h, e, link } = await engaged();
    link.emit({
      type: "ready",
      sessionId: "s0",
      capabilities: { input: "transcript", output: "text", bargeIn: "client" },
      destination: "https://a.test",
    });
    link.emit(delta("Sure, done. More"));
    await h.played();
    link.emit({ type: "closed", reason: "consent-required" });
    await link.release();
    h.controller.frontModel.use(true);
    const second = await e.link(1);
    expect(second).toMatchObject({
      history: [{ user: "run the tests", reply: "Sure, [interrupted]" }],
      historyDestination: "https://a.test",
    });

    await second.refuseStart("destination-changed");
    expect(h.state().frontModel).toMatchObject({ mode: "failed", reason: "destination-changed" });
    h.controller.frontModel.use(true);
    expect(await e.link(2)).toMatchObject({ history: [], historyDestination: undefined });
  });

  it("a mid-session host change drops the history, so one Retry starts fresh on the new host", async () => {
    const { h, e, link } = await engaged();
    link.emit({
      type: "ready",
      sessionId: "s0",
      capabilities: { input: "transcript", output: "text", bargeIn: "client" },
      destination: "https://a.test",
    });
    link.emit(delta("Sure, done. More"));
    await h.played();
    link.emit({ type: "closed", reason: "destination-changed" });
    await link.release();
    expect(h.state().frontModel).toMatchObject({ mode: "failed", reason: "destination-changed" });

    h.controller.frontModel.use(true);
    expect(await e.link(1)).toMatchObject({ history: [], historyDestination: undefined });
  });

  it("revoked consent mid-reply pauses, and only Retry reopens with the history", async () => {
    const { h, e, link } = await engaged();
    link.emit(delta("Sure, done. More"));
    await h.played();
    link.emit({ type: "closed", reason: "consent-required" });
    await link.release();
    expect(h.state().frontModel?.mode).toBe("failed");
    expect(e.links).toHaveLength(1);

    h.controller.frontModel.use(true);
    expect(h.state().frontModel?.mode).toBe("on");
    expect((await e.link(1)).history).toEqual([
      { user: "run the tests", reply: "Sure, [interrupted]" },
    ]);
  });

  it("a refused start fails, and Retry opens once the old session let the thread go", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const first = await e.link(0);
    await first.refuseStart("consent-required");
    expect(h.state().frontModel?.mode).toBe("failed");

    h.controller.frontModel.use(true);
    const second = await e.link(1);
    second.ready();
    second.emit({ type: "error", code: "turn-failed", utteranceId: "u0" }); // no awaited turn
    expect(h.state().frontModel?.mode).toBe("on");
  });

  const LIMIT = "Voice replies hit a usage limit. What you say now goes straight to the agent.";
  const SIGNED_OUT =
    "Voice replies could not sign in. What you say now goes straight to the agent.";

  it("a usage limit mid-reply falls back to direct relay, offering the awaited utterance back", async () => {
    const { h, link } = await engaged();
    link.emit({ type: "closed", reason: "usage-limit" });
    await link.release();

    expect(h.state().frontModel).toMatchObject({ mode: "direct", reason: "usage-limit" });
    expect(h.submits).toEqual([]);
    expect(await h.drain()).toEqual([LIMIT, UNSENT]);
    const [row] = h.ledger.items(THREAD);
    expect(row).toMatchObject({ status: "unsent", reason: { kind: "front-model" } });
    expect(h.ledger.take(row!.id)).toBe("run the tests");

    h.pass(300);
    await h.say("push main");
    expect(h.texts()).toEqual(["push main"]);
    h.controller.frontModel.use(true);
    expect(h.state().frontModel).toMatchObject({ mode: "on", reason: null });
  });

  it("speech transcribing when the fallback lands is offered back, and the next goes direct", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const link = await e.link(0);
    link.ready();
    const late = h.speak();
    link.emit({ type: "closed", reason: "usage-limit" });
    await link.release();
    await h.finish(late, "push main");

    expect(h.submits).toEqual([]);
    expect(h.items()).toEqual([["push main", "unsent", "front-model"]]);
    expect(e.ofType(link, "utterance")).toEqual([]);
    await h.drain();
    h.pass(300);
    await h.say("tag it");
    expect(h.texts()).toEqual(["tag it"]);
  });

  it("a start refused as signed out falls back during capture; other refusals keep their reason", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const first = await e.link(0);
    const capturing = h.speak();
    await first.refuseStart("auth-failed");
    expect(h.state().frontModel).toMatchObject({ mode: "direct", reason: "auth-failed" });
    await h.finish(capturing, "run it");
    expect(h.items()).toEqual([["run it", "unsent", "front-model"]]);
    // Nothing was said about it, so no correction plays.
    expect(await h.drain()).toEqual([SIGNED_OUT]);
    h.pass(300);
    await h.say("push main");
    expect(h.texts()).toEqual(["push main"]);

    h.controller.frontModel.use(true);
    const second = await e.link(1);
    await second.refuseStart("policy-blocked");
    expect(h.state().frontModel).toMatchObject({ mode: "failed", reason: "policy-blocked" });
  });

  it("switching to direct relay and back during one transcription offers that speech back", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const link = await e.link(0);
    link.ready();
    const utterance = h.speak();
    h.controller.frontModel.use(false);
    h.controller.frontModel.use(true);
    await h.finish(utterance, "deploy it");

    expect(h.submits).toEqual([]);
    expect(h.items()).toEqual([["deploy it", "unsent", "front-model"]]);
    expect(h.state().frontModel?.replying).toBe(false);
  });

  it("Retry and the Off-On toggle wait for the server to let the thread go", async () => {
    const { h, e, link } = await engaged();
    link.emit({ type: "error", code: "turn-failed", utteranceId: "u1" });
    h.controller.frontModel.use(true);
    h.controller.frontModel.use(false);
    h.controller.frontModel.use(true);
    expect(h.state().frontModel).toMatchObject({ mode: "on", link: "releasing" });
    expect(h.state().gate).toEqual(["playback"]); // the failure's phrase
    expect(e.links).toHaveLength(1);

    await link.release();
    const next = await e.link(1);
    expect(e.links).toHaveLength(2);
    expect(next.history).toEqual([{ user: "run the tests", reply: "[interrupted]" }]);
  });

  it("Switch to direct relay sends the next utterance straight to the ledger, and back", async () => {
    const { h, e, link } = await engaged();
    link.emit({ type: "error", code: "turn-failed", utteranceId: "u1" });
    h.controller.frontModel.use(false);
    expect(h.state().frontModel?.mode).toBe("direct");
    expect(h.state().gate).toEqual(["playback"]);
    await h.drain();
    h.pass(300);
    await h.say("push main");
    expect(h.texts()).toEqual(["push main"]);
    expect(e.ofType(link, "utterance")).toHaveLength(1);

    h.controller.frontModel.use(true);
    await link.release();
    const next = await e.link(1);
    next.ready();
    await h.say("and tag it");
    expect(await e.sent(next, "utterance")).toEqual({
      type: "utterance",
      utteranceId: "u2",
      transcript: "and tag it",
    });
  });

  it("End settles, and Start on the thread opens capture, only once the server let the thread go", async () => {
    const e = fakeEngine();
    const log: string[] = [];
    const micClosed = deferred<void>();
    const first = await harness({ engine: e, log, name: "first", close: () => micClosed.promise });
    const link = await e.link(0);
    link.ready();
    const ending = first.controller.end().then(() => log.push("ended"));
    expect(link.ends).toBe(1);
    const starting = harness({ engine: e, log, name: "second" });
    micClosed.resolve();
    // One step past the controller's own close chain, so an End blind to the engine has settled.
    await micClosed.promise
      .catch(() => undefined)
      .then(() => undefined)
      .then(() => undefined);
    expect(log).toEqual(["first:open", "first:close"]);

    log.push("released");
    await link.release();
    await ending;
    const second = await starting;
    expect(log).toEqual(["first:open", "first:close", "released", "ended", "second:open"]);
    expect(second.state().frontModel?.mode).toBe("on");
    expect((await e.link(1)).history).toEqual([]);
  });

  it("pushes the thread state rebuilt whole on ready and when the thread changes, never for the clock", async () => {
    const t = fixtureThread();
    const running = applyFixtureEvents(t.run("run-1", "running")).projection;
    const input = {
      projection: running,
      requests: { onScreen: false, secret: false },
      pendingRequest: null,
      now: 0,
    };
    const e = fakeEngine();
    const h = await harness({ engine: e, view: idle({ running: true, state: input }) });
    const link = await e.link(0);
    link.ready();
    expect(await e.sent(link, "context")).toEqual({
      type: "context",
      stateBlock: buildThreadStateBlock(input),
    });
    expect(buildThreadStateBlock(input)).toContain("Run: running");

    h.controller.updateThread(idle({ running: true, state: { ...input, now: 60_000 } }));
    const done = {
      ...input,
      now: 90_000,
      projection: applyFixtureEvents(t.run("run-1", "completed"), running).projection,
    };
    h.controller.updateThread(idle({ state: done }));
    expect(await e.sent(link, "context", 2)).toEqual({
      type: "context",
      stateBlock: buildThreadStateBlock(done),
    });
    expect(e.ofType(link, "context")).toHaveLength(2);
  });

  it("traces each turn from where the controller sealed its capture", async () => {
    const e = fakeEngine();
    const h = await harness({ engine: e });
    const link = await e.link(0);
    link.ready();
    const utterance = h.speak();
    h.pass(200);
    await h.finish(utterance, "run the tests");
    await e.sent(link, "utterance");
    h.pass(300);
    link.emit(delta("Sure"));
    h.pass(100);
    link.emit(delta(", ok"));
    h.pass(50);
    h.sounds[0]!.onStart?.(20);
    link.emit(replyEnd());
    await h.drain();

    expect(await e.sent(link, "trace")).toEqual({
      type: "trace",
      utteranceId: "u1",
      transcriptMs: 200,
      firstDeltaMs: 500,
      firstClauseMs: 600,
      firstAudioMs: 670,
    });
  });
});

describe("global shortcut presses", () => {
  const talk = (h: Harness, hidden = true, linkPending = false) =>
    h.controller.press("talk", { hidden, linkPending });

  it("a Talk press pair is one hold and one send, the start tone before it opens and the end tone after its seal", async () => {
    const h = await harness();
    expect(talk(h)).toBe("done");
    expect(h.status()).toEqual({ kind: "opening" });
    expect(h.heard()).toEqual(["cue:talk-start"]);
    expect(h.sounds[0]!.gateOpen).toBe(false); // hands-free capture closed through the tone
    await h.played();
    expect(h.utterances).toHaveLength(0); // the echo tail
    h.pass(300);
    const held = h.utterances[0]!;
    expect(held.start).toEqual({ kind: "held", at: h.clock, maxMs: 300_000 });
    expect(h.state().utterance).toEqual({
      mode: "held",
      phase: "hearing",
      text: "",
      toggled: true,
    });
    held.streams[0]!.resolve("ok");
    h.pass(2000);

    expect(talk(h)).toBe("done");
    expect(held.seals).toEqual([{ at: h.clock }]);
    expect(h.heard()).toEqual(["cue:talk-start", "cue:talk-end"]);
    await h.played();
    await h.finish(held, "run the tests");
    expect(h.texts()).toEqual(["run the tests"]);
    expect(h.utterances).toHaveLength(1);
  });

  it("on headphones the hold still waits for the start tone, and a visible press plays no tone", async () => {
    const h = await harness();
    h.controller.headphones(true);
    talk(h);
    expect(h.utterances).toHaveLength(0);
    await h.played();
    expect(h.utterances).toHaveLength(1);
    talk(h);

    const quiet = await harness();
    talk(quiet, false);
    expect(quiet.utterances).toHaveLength(1);
    talk(quiet, false);
    expect(quiet.heard()).toEqual([]);
  });

  it("a silent press pair sends nothing", async () => {
    const h = await harness();
    talk(h, false);
    const held = h.utterances[0]!;
    held.streams[0]!.resolve("ok");
    h.pass(1000);
    talk(h, false);
    await h.finish(held, "");
    expect(h.texts()).toEqual([]);
    expect(h.items()).toEqual([]);
  });

  it("Stop audio stops playback; Stop agent leaves the run and the sends alone", async () => {
    const h = await harness({ view: idle({ running: true }) });
    await h.say("keep going");
    h.controller.threadEvents([answer("r1", "Halfway there.")]);
    const playing = h.sounds.findLast((sound) => sound.text === "Halfway there.")!;
    expect(h.controller.press("stopAudio", { hidden: true })).toBe("done");
    expect(playing.signal.aborted).toBe(true);

    expect(h.controller.press("stopAgent", { hidden: true })).toBe("stop-agent");
    expect(h.items()).toEqual([["keep going", "sending", null]]);
    expect(h.status()).toEqual({ kind: "sending" });
  });

  it.each([
    ["a pending request", { pendingRequest: true }, false],
    ["a link card", {}, true],
  ])("with %s Talk asks for it to be revealed and opens no capture", async (_label, view, link) => {
    const h = await harness({ view: idle(view) });
    expect(talk(h, true, link)).toBe("request");
    expect(h.utterances).toHaveLength(0);
    expect(h.heard()).toEqual([]);
    expect(h.status().kind).not.toBe("opening");
  });

  it("from standby a press reopens capture gated and holds from its first frame; a second press before it closes back to standby", async () => {
    let opens = 0;
    const reopened = [deferred<void>(), deferred<void>()];
    const h = await harness({ prompt: true, open: () => reopened[opens++ - 1]?.resolve() });
    await h.grant();
    h.pass(5 * MINUTE);
    expect(h.status()).toEqual({ kind: "standby", reason: "idle" });

    talk(h, false);
    expect(h.status()).toEqual({ kind: "opening" });
    await reopened[0]!.promise;
    expect(h.capture.gatedAtOpen).toBe(true);
    talk(h, false); // the first frame never came
    expect(h.status()).toEqual({ kind: "standby", reason: "idle" });
    expect(h.capture.closes).toBe(2);
    await h.grant();
    expect(h.utterances).toHaveLength(0);

    talk(h, false);
    await reopened[1]!.promise;
    expect(h.onset()).toBeNull(); // no hands-free utterance while it opens
    await h.grant();
    expect(h.utterances).toHaveLength(1);
    expect(h.state().utterance?.toggled).toBe(true);
  });

  it.each([
    ["a request", (h: Harness) => h.request(true)],
    ["mute", (h: Harness) => h.controller.mute(true)],
    ["Cancel", (h: Harness) => h.controller.cancelTalk()],
  ])("%s while capture reopens cancels the press back to standby", async (_label, cancel) => {
    let opens = 0;
    const reopened = deferred<void>();
    const h = await harness({ prompt: true, open: () => opens++ === 1 && reopened.resolve() });
    await h.grant();
    h.pass(5 * MINUTE);
    talk(h, false);
    await reopened.promise;
    cancel(h);
    expect(h.status()).toEqual({ kind: "standby", reason: "idle" });
    await h.grant();
    expect(h.utterances).toHaveLength(0);
    expect(h.submits).toEqual([]);
  });

  it("from standby a hidden press plays the start tone only once capture delivers its first frame", async () => {
    let opens = 0;
    const reopened = deferred<void>();
    const h = await harness({ prompt: true, open: () => opens++ === 1 && reopened.resolve() });
    await h.grant();
    h.pass(5 * MINUTE);
    talk(h);
    await reopened.promise;
    expect(h.heard()).toEqual([]); // speech after a tone now would be lost
    await h.grant();
    expect(h.heard()).toEqual(["cue:talk-start"]);
    expect(h.utterances).toHaveLength(0);
    await h.played();
    h.pass(300);
    expect(h.utterances).toHaveLength(1);
  });

  it("Talk from standby while dictation holds the microphone shows it busy, not opening", async () => {
    const h = await harness();
    h.pass(5 * MINUTE);
    const typing = dictation();
    await typing.start();
    talk(h, false);
    await h.controller.resume(); // settles after the press's own reopen
    expect(h.status()).toEqual({ kind: "paused", reason: "microphone-busy" });
    await typing.stop();
  });

  it("a second press while standby's teardown runs reopens nothing", async () => {
    let released = Promise.resolve();
    const teardown = deferred<void>();
    const h = await harness({ close: () => released });
    released = teardown.promise;
    h.pass(5 * MINUTE);
    talk(h, false);
    talk(h, false);
    teardown.resolve();
    await h.controller.resume(); // runs after the press's own wait for the teardown
    expect(h.capture.opens).toBe(2);
    expect(h.status()).toEqual({ kind: "listening" });
  });

  it("a Talk press before capture's first frame opens the hold at that frame", async () => {
    const h = await harness({ prompt: true });
    expect(talk(h, false)).toBe("done");
    expect(h.status()).toEqual({ kind: "opening" });
    await h.grant();
    expect(h.utterances).toHaveLength(1);
    expect(h.state().utterance?.toggled).toBe(true);
  });

  it("a request during a Talk hold seals it unsent, and the next press asks for the request", async () => {
    const h = await harness();
    talk(h, false);
    const held = h.utterances[0]!;
    held.streams[0]!.resolve("ok");
    h.pass(1000);
    h.request(true);
    await h.finish(held, "half a thought");
    expect(h.items()).toEqual([["half a thought", "unsent", "request"]]);
    expect(talk(h, false)).toBe("request");
    expect(h.utterances).toHaveLength(1);
    expect(h.texts()).toEqual([]);
  });

  it("a Talk hold that reaches its cap is offered back, never sent", async () => {
    const h = await harness();
    talk(h, false);
    const held = h.utterances[0]!;
    held.streams[0]!.resolve("ok");
    held.events.capped({ endSample: h.pass(300_000) });
    await h.finish(held, "a forgotten second press");
    expect(h.items()).toEqual([["a forgotten second press", "unsent", "capped"]]);
    expect(h.texts()).toEqual([]);
  });

  it("each hold keeps its input: a key-up cannot end a Talk hold, and Talk over a held key is refused without a tone", async () => {
    const h = await harness();
    talk(h, false);
    const toggled = h.utterances[0]!;
    h.controller.hold.release();
    h.controller.hold.cancel();
    expect(toggled.seals).toEqual([]);
    expect(toggled.cancelled).toBe(false);
    expect(h.controller.hold.start()).toBe(false);
    h.controller.cancelTalk();
    expect(toggled.cancelled).toBe(true);

    expect(h.controller.hold.start()).toBe(true);
    expect(talk(h)).toBe("refused");
    expect(h.state().notice?.kind).toBe("talk-refused");
    expect(h.heard()).toEqual([]);
    h.controller.hold.release();
    expect(h.utterances[1]!.seals).toHaveLength(1);
  });

  it("a muted conversation refuses Talk with a tone when hidden", async () => {
    const h = await harness();
    h.controller.mute(true);
    expect(talk(h)).toBe("refused");
    expect(h.heard()).toEqual(["cue:error"]);
    expect(h.utterances).toHaveLength(0);
  });

  it("presses are presence: no presence standby while they continue, and one thirty minutes after the last", async () => {
    const h = await harness({ view: idle({ running: true }) });
    for (let n = 0; n < 3; n++) {
      h.pass(20 * MINUTE);
      h.controller.press(n === 1 ? "stopAgent" : "stopAudio", { hidden: true });
    }
    expect(h.status()).toEqual({ kind: "listening" });
    h.pass(30 * MINUTE - 1);
    expect(h.status()).toEqual({ kind: "listening" });
    h.pass(1);
    expect(h.status()).toEqual({ kind: "standby", reason: "presence" });
  });
});
