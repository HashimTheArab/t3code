import { CommandId, MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import {
  type ConversationState,
  type ConversationThreadView,
  createSpokenSendLedger,
  type SpeechVoice,
  type SpokenAdmission,
  type SpokenSubmit,
  type SpokenSubmitOutcome,
  spokenDispatchMode,
  type StampedOnset,
  type UtteranceCut,
  type UtteranceListener,
  type UtteranceStart,
  type UtteranceTranscript,
  startConversation,
  type VoiceThreadEvent,
} from "@t3tools/client-runtime/voice-conversation";
import { beforeEach, describe, expect, it } from "vite-plus/test";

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
}

const answer = (run: string, text: string, item = `${run}-answer`): VoiceThreadEvent => ({
  kind: "answer",
  runId: RunId.make(run),
  itemId: TurnItemId.make(item),
  text,
});

const idle = (overrides: Partial<ConversationThreadView> = {}): ConversationThreadView => ({
  running: false,
  turns: null,
  followUpBehavior: "steer",
  pendingRequest: false,
  live: true,
  hasMessage: () => false,
  ...overrides,
});

// Fakes the server boundary: the submit command and the reconcile query. A submit admits at
// once, as a send that reaches its frame does, unless `hold()` keeps it in preflight.
function sharedLedger() {
  const submits: SpokenSubmit[] = [];
  const outcomes: Deferred<SpokenSubmitOutcome>[] = [];
  const preflight: Array<() => SpokenAdmission> = [];
  let holding = false;
  const reconciles: Array<{
    readonly messageId: MessageId;
    readonly result: Deferred<"committed" | "absent">;
  }> = [];
  const submit = (input: SpokenSubmit, admit: () => SpokenAdmission) => {
    const outcome = deferred<SpokenSubmitOutcome>();
    outcomes.push(outcome);
    const send = () => {
      const refused = admit();
      if (refused === null) submits.push(input);
      else
        outcome.resolve({
          kind: "failed",
          committed: "no",
          ...(refused === "withdrawn" ? {} : { cause: refused }),
        });
    };
    if (holding) preflight.push(() => (send(), null));
    else send();
    return outcome.promise;
  };
  const ledger = createSpokenSendLedger({
    reconcile({ messageId }) {
      const result = deferred<"committed" | "absent">();
      reconciles.push({ messageId, result });
      return result.promise;
    },
  });
  return {
    ledger,
    submit,
    submits,
    reconciles,
    settled: (index: number) => outcomes[index]!.promise,
    /** Later submits wait in preflight, before admission, until `release()`. */
    hold() {
      holding = true;
    },
    release() {
      holding = false;
      for (const send of preflight.splice(0)) send();
    },
    async settle(index: number, outcome: SpokenSubmitOutcome) {
      outcomes[index]!.resolve(outcome);
      await outcomes[index]!.promise;
    },
    async reconcile(index: number, result: "committed" | "absent") {
      reconciles[index]!.result.resolve(result);
      await reconciles[index]!.result.promise;
    },
  };
}

type Shared = ReturnType<typeof sharedLedger>;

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
  } = {},
) {
  const shared = options.shared ?? sharedLedger();
  let listener!: { onset(onset: StampedOnset): void; frame(at: number): void };
  let opened = deferred<void>();
  let clock = 1000;
  let sample = 16_000;
  let nextId = 0;
  const capture = {
    gatedAtOpen: null as boolean | null,
    gate: [] as boolean[],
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
  const requests = new Map<string, string | null>(); // open requests and their summaries
  const gateOpen = () => capture.gate.at(-1) ?? capture.gatedAtOpen === false;
  const play = (
    text: string,
    voice: SpeechVoice | null,
    rate: number | null,
    signal: AbortSignal,
  ) => {
    const done = deferred<void>();
    sounds.push({ text, voice, rate, signal, gateOpen: gateOpen(), done });
    return done.promise;
  };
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
        options.open?.();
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
      output: {
        kind: "device",
        speak: (text, { voice, rate, signal }) => play(text, voice, rate, signal),
        cue: (kind, { signal }) => play(`cue:${kind}`, null, null, signal),
      },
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
    requests,
    gateOpen,
    heard: () => sounds.map((sound) => sound.text),
    /** Ends the sound now playing, if any; returns whether one was. */
    async played() {
      const sound = sounds.findLast((entry) => !entry.signal.aborted);
      if (!sound) return false;
      sound.done.resolve();
      await sound.done.promise;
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
    /** Delivers an onset stamped now (or at `at`); returns the utterance it began, if any. */
    onset(onset: Partial<StampedOnset> = {}) {
      const before = utterances.length;
      const onsetSample = onset.onsetSample ?? sample;
      listener.onset({
        onsetSample,
        preRollStart: onset.preRollStart ?? onsetSample - 8000,
        at: onset.at ?? clock,
      });
      return utterances.length > before ? utterances.at(-1)! : null;
    },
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
          context: { spoken: true },
          dispatchMode: "auto",
        },
      ]);
      expect(h.state().utterance).toBeNull();
      expect(h.items()).toEqual([["fix the bug", "sending", null]]);

      await h.settle(0, { kind: "sent" });
      expect(h.items()).toEqual([]);
      expect(h.submits).toHaveLength(1);
    },
  );

  it("gives audio after an utterance's end only to the next utterance's pre-roll", async () => {
    const h = await harness();
    const first = h.speak();
    const endSample = h.pass(0);
    h.pass(300); // speech after the endpoint, before the transcript arrived
    await h.finish(first, "first");
    h.pass(20);

    expect(h.onset({ onsetSample: endSample - 1 })).toBeNull();
    const next = h.onset({ preRollStart: endSample - 4000 })!;
    expect(next.start).toMatchObject({ kind: "onset", preRollStart: endSample });
  });

  it("admits no speech while an utterance transcribes, then resumes capture with a cut before re-arming", async () => {
    const h = await harness();
    const utterance = h.speak();
    expect(h.status()).toEqual({ kind: "transcribing" });
    h.pass(200);
    const inGap = h.clock;
    expect(h.onset()).toBeNull();
    expect(h.controller.hold.start()).toBe(false);
    expect(h.capture.cuts).toBe(0);

    h.capture.log.length = 0;
    h.pass(100);
    await h.finish(utterance, "first");
    expect(h.capture.log).toEqual(["cut", "rearm"]);
    expect(h.onset({ at: inGap })).toBeNull();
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

  it("computes the dispatch mode when the send starts", async () => {
    const h = await harness();
    await h.say("first");
    await h.say("second");
    h.controller.updateThread(
      idle({
        running: true,
        turns: { supportsActiveSteering: true, activeSteeringInterruptsTools: true },
      }),
    );
    await h.settle(0, { kind: "sent" });

    expect(h.submits.map((submit) => submit.dispatchMode)).toEqual(["auto", "queue"]);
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
    ["a Silero-confirmed phrase a fallback ended with little voice", "Run it.", 120, "en"],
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

  it.each([
    ["the fallback's own onset", "fallback", false],
    ["Silero's speech-start", "server", true],
  ] as const)(
    "a short fallback endpoint after %s is transcribed only when Silero confirmed",
    async (_label, by, kept) => {
      const h = await harness();
      h.pass(100);
      const utterance = h.onset()!;
      utterance.streams[0]!.resolve("ok");
      utterance.events.speechStart(by);
      utterance.events.endpoint({ endSample: h.pass(200), voicedMs: 200, source: "server" });

      expect(utterance.cancelled).toBe(!kept);
      expect(h.state().notice?.kind ?? null).toBe(kept ? null : "too-short");
      expect(h.state().status).toEqual({ kind: kept ? "transcribing" : "listening" });
    },
  );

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

  it("cancelling a hold drops only that utterance and ignores onsets captured before it", async () => {
    const h = await harness();
    await h.say("before the hold");
    h.controller.hold.start();
    const held = h.utterances[1]!;
    const duringHold = h.clock + 500;
    h.pass(1000);
    h.controller.hold.cancel();

    expect(held.cancelled).toBe(true);
    expect(h.capture.cuts).toBe(2); // the first handoff's, then the cancel's
    expect(h.state().utterance).toBeNull();
    expect(h.items()).toEqual([["before the hold", "sending", null]]);
    expect(h.onset({ at: duringHold })).toBeNull();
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

  it("retries a busy destination within the bound, then reports didn't catch that", async () => {
    const h = await harness();
    h.pass(100);
    const utterance = h.onset()!;
    for (let attempt = 0; attempt < 8; attempt++) {
      utterance.streams[attempt]!.resolve("busy");
      await utterance.streams[attempt]!.promise;
      h.pass(249);
      expect(utterance.streams).toHaveLength(attempt + 1);
      h.pass(1);
    }
    utterance.streams[8]!.resolve("busy");
    await utterance.streams[8]!.promise;
    h.pass(1000);

    expect(utterance.streams).toHaveLength(9);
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
      h.pass(200);
      const duringFailed = h.clock;
      h.pass(100);
      failing.events.failed();

      expect(h.capture.log).toEqual(["utterance", "cut", "rearm"]);
      expect(h.onset({ at: duringFailed })).toBeNull();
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
    "%s after the endpoint gives the audio after it only to the next pre-roll",
    async (_label, fail) => {
      const h = await harness();
      const failing = h.speak();
      const endSample = h.pass(0);
      h.pass(300); // speech after the endpoint, before the failure
      await fail(failing);

      expect(h.capture.log).toEqual(["utterance", "cut", "rearm"]);
      expect(h.state()).toMatchObject({ utterance: null, notice: { kind: "didnt-catch-that" } });
      expect(h.items()).toEqual([]);
      h.pass(20);
      expect(h.onset({ onsetSample: endSample - 1 })).toBeNull();
      const next = h.onset({ onsetSample: endSample + 1600, preRollStart: endSample - 4000 })!;
      expect(next.start).toMatchObject({ kind: "onset", preRollStart: endSample });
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
      h.controller.request(true); // "second" was never submitted: unsent
      h.controller.request(false);
      await h.say("third");
      h.pass(100);
      const hearing = h.onset()!;
      stop(h);

      expect(hearing.cancelled).toBe(true);
      expect(h.items()).toEqual([["first", "sending", null]]);
      expect(h.state().utterance).toBeNull();
      expect(h.capture.closed).toBe(label === "End");
      expect(h.status()).toEqual(status);
      await h.settle(0, { kind: "failed", committed: "no" });
      expect(h.texts()).toEqual(["first"]);
      expect(h.items()).toEqual([["first", "unsent", "failed"]]);
    },
  );
});

describe("conversation request gate", () => {
  it("starts gated behind a pending request and admits only onsets captured after it clears", async () => {
    const h = await harness({ view: idle({ pendingRequest: true }) });

    expect(h.capture.gatedAtOpen).toBe(true);
    expect(h.state().gate).toEqual(["request"]);
    expect(h.onset()).toBeNull();
    expect(h.controller.hold.start()).toBe(false);

    const blocked = h.clock + 50;
    h.pass(100);
    h.controller.updateThread(idle());
    expect(h.capture.gate).toEqual([true]);
    expect(h.state().gate).toEqual([]);
    expect(h.onset({ at: blocked })).toBeNull(); // delivered late from the gated interval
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
      h.controller.request(true);

      expect(h.capture.gate).toEqual([false]);
      expect(await h.sealed(utterance)).toEqual([
        stage === "hearing" ? { at: h.clock } : { sample: h.pass(0) - 1600 },
      ]);
      h.controller.request(false);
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

  it("a live snapshot that confirms an unknown send and shows a request sends nothing behind it", async () => {
    const h = await harness();
    await h.say("first");
    h.pass(100);
    const follower = h.onset()!;
    follower.streams[0]!.resolve("ok");
    follower.events.speechStart("server");
    await h.settle(0, { kind: "failed", committed: "unknown" });
    await h.finish(follower, "second");
    h.controller.updateThread(idle({ pendingRequest: true, hasMessage: (id) => id === "m1" }));

    expect(h.submits).toHaveLength(1);
    expect(h.items()).toEqual([["second", "unsent", "request"]]);
    expect(h.state().gate).toEqual(["request", "playback"]); // the confirmed send's cue
  });

  it("a start on a live snapshot that confirms an unknown send and shows a request sends nothing queued behind it", async () => {
    const shared = sharedLedger();
    const seed = (text: string, n: number) => {
      const ids = { messageId: MessageId.make(`seed${n}`), commandId: CommandId.make(`seed${n}`) };
      shared.ledger.begin(THREAD).send({
        text,
        ...ids,
        submit: (admit) =>
          shared.submit(
            { threadId: THREAD, text, ...ids, context: { spoken: true }, dispatchMode: "auto" },
            admit,
          ),
      });
    };
    seed("first", 1);
    await shared.settle(0, { kind: "failed", committed: "unknown" });
    seed("second", 2);

    const h = await harness({
      shared,
      view: idle({ pendingRequest: true, hasMessage: (id) => id === "seed1" }),
    });
    expect(shared.submits).toHaveLength(1);
    expect(h.items()).toEqual([["second", "unsent", "request"]]);
  });

  it("a second start forgets the first's unsubmitted speech, so a confirming snapshot sends nothing", async () => {
    const shared = sharedLedger();
    const first = await harness({ shared });
    await first.say("first");
    await first.say("second");
    await shared.settle(0, { kind: "failed", committed: "unknown" });

    const next = await harness({
      shared,
      view: idle({ pendingRequest: true, hasMessage: (id) => id === "m1" }),
    });
    expect(first.status()).toEqual({ kind: "ended", reason: "replaced" });
    expect(shared.submits).toHaveLength(1);
    expect(next.items()).toEqual([]);
    expect(next.state().gate).toEqual(["request", "playback"]); // the confirmed send's cue
  });

  it.each([
    ["a request opens", async (h: Harness) => h.controller.request(true)],
    [
      "the send before it turns unknown",
      (h: Harness) => h.settle(0, { kind: "failed", committed: "unknown" }),
    ],
  ])("an onset Silero never confirmed is discarded silently when %s", async (_label, gate) => {
    const h = await harness();
    await h.say("first");
    h.pass(100);
    const noise = h.onset()!;
    const shownBefore = h.states.length;
    noise.streams[0]!.resolve("ok");
    await gate(h);

    expect(noise.cancelled).toBe(true);
    expect(noise.ends).toEqual([]);
    expect(h.states.slice(shownBefore)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ utterance: expect.anything() })]),
    );
    expect(h.state().notice).toBeNull();
    expect(h.items().map(([text]) => text)).toEqual(["first"]);
    h.controller.updateThread(idle({ hasMessage: (id) => id === "m1" }));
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

  it("keeps an unknown send unknown and gated until a live projection shows its message", async () => {
    const h = await harness();
    await h.say("rename the file");
    h.pass(100);
    const hearing = h.onset()!;
    hearing.streams[0]!.resolve("ok");
    hearing.events.speechStart("server");
    // The server accepted the command; the socket closed before its response.
    await h.settle(0, { kind: "failed", committed: "unknown" });

    const [item] = h.ledger.items(THREAD);
    expect(item).toMatchObject({ status: "unknown", messageId: "m1" });
    expect(h.ledger.take(item!.id)).toBeNull();
    expect(h.state().gate).toEqual(["send-unknown"]);
    expect(h.capture.gate).toEqual([false]);
    expect(await h.sealed(hearing)).toEqual([{ at: h.clock }]);
    expect(h.reconciles.map(({ messageId }) => messageId)).toEqual(["m1"]);
    await h.finish(hearing, "and the tests");

    h.controller.updateThread(idle({ live: false, hasMessage: () => true })); // reconnecting
    h.controller.updateThread(idle()); // a live projection without it
    expect(h.items()).toEqual([
      ["rename the file", "unknown", null],
      ["and the tests", "waiting", null],
    ]);
    expect(h.onset()).toBeNull();

    h.controller.updateThread(idle({ hasMessage: (id) => id === "m1" }));
    expect(h.texts()).toEqual(["rename the file", "and the tests"]);
    expect(h.state().gate).toEqual(["playback"]); // the confirmed send's cue
  });

  it("a live projection seen while sending resolves a later unknown outcome; a cached one proves nothing", async () => {
    const seen = await harness();
    await seen.say("rename the file");
    seen.controller.updateThread(idle({ hasMessage: (id) => id === "m1" }));
    await seen.settle(0, { kind: "failed", committed: "unknown" });
    expect(seen.items()).toEqual([]);
    expect(seen.reconciles).toEqual([]);

    const cached = await harness();
    await cached.say("rename the file");
    cached.controller.updateThread(idle({ live: false, hasMessage: () => true }));
    await cached.settle(0, { kind: "failed", committed: "unknown" });
    expect(cached.items()).toEqual([["rename the file", "unknown", null]]);
  });

  it("offers an unknown send back for the composer only once reconciliation reports it absent", async () => {
    const h = await harness();
    await h.say("delete the old branch");
    await h.settle(0, { kind: "failed", committed: "unknown" });
    await h.reconcile(0, "absent");

    const [item] = h.ledger.items(THREAD);
    expect(item).toMatchObject({ status: "unsent", reason: { kind: "absent" } });
    expect(h.state().gate).toEqual([]);
    expect(h.ledger.take(item!.id)).toBe("delete the old branch");
    expect(h.items()).toEqual([]);
    expect(h.submits).toHaveLength(1);
  });

  it("dismissing an unknown send releases the gate without submitting anything", async () => {
    const h = await harness();
    await h.say("rename the file");
    await h.settle(0, { kind: "failed", committed: "unknown" });
    h.ledger.dismiss(h.ledger.items(THREAD)[0]!.id);

    expect(h.state().gate).toEqual([]);
    expect(h.items()).toEqual([]);
    await h.reconcile(0, "committed");
    expect(h.submits).toHaveLength(1);
    await h.say("next");
    expect(h.texts()).toEqual(["rename the file", "next"]);
  });

  it.each([
    [
      "request-pending refused",
      { kind: "refused", reason: "request-pending" },
      { kind: "refused", refusal: "request-pending" },
    ],
    ["failed", { kind: "failed", committed: "no" }, { kind: "failed" }],
    ["reconciled absent", { kind: "failed", committed: "unknown" }, { kind: "absent" }],
  ] as const)(
    "speech behind a %s send is offered back, not sent",
    async (_label, outcome, reason) => {
      const h = await harness();
      await h.say("delete the old branch");
      await h.say("and push main");
      const hearing = h.speak(); // still transcribing when the send settles
      await h.settle(0, outcome);
      if (outcome.kind === "failed" && outcome.committed === "unknown")
        await h.reconcile(0, "absent");
      await h.finish(hearing, "and tag it");

      expect(h.texts()).toEqual(["delete the old branch"]);
      expect(h.ledger.items(THREAD)[0]).toEqual({
        id: expect.any(String),
        text: "delete the old branch",
        status: "unsent",
        reason,
        messageId: MessageId.make("m1"),
      });
      expect(h.state().gate).toEqual([]);
      expect(h.items()).toEqual([
        ["delete the old branch", "unsent", reason.kind],
        ["and push main", "unsent", "preceding-unsent"],
        ["and tag it", "unsent", "preceding-unsent"],
      ]);
      await h.say("next");
      expect(h.texts()).toEqual(["delete the old branch", "next"]);
    },
  );

  it("an unknown send does not submit a hold before it is released", async () => {
    const h = await harness();
    await h.say("first");
    h.controller.hold.start();
    const held = h.utterances[1]!;
    held.streams[0]!.resolve("ok");
    await h.settle(0, { kind: "failed", committed: "unknown" });
    expect(await h.sealed(held)).toEqual([{ at: h.clock }]);
    await h.finish(held, "held words");
    h.controller.updateThread(idle({ hasMessage: (id) => id === "m1" }));

    expect(h.texts()).toEqual(["first"]);
    expect(h.state().utterance).toEqual({
      mode: "held",
      phase: "transcribing",
      text: "held words",
    });
    h.controller.hold.release();
    expect(h.texts()).toEqual(["first", "held words"]);
  });

  it("a replacement controller waits for the earlier controller's send", async () => {
    const shared = sharedLedger();
    const first = await harness({ shared });
    await first.say("first route");
    await first.controller.end();

    const second = await harness({ shared });
    await second.say("second route");
    expect(shared.submits).toHaveLength(1);
    await shared.settle(0, { kind: "failed", committed: "unknown" });
    expect(second.state().gate).toEqual(["send-unknown"]);
    second.controller.updateThread(idle({ hasMessage: (id) => id === "m1" }));
    expect(shared.submits.map((submit) => submit.text)).toEqual(["first route", "second route"]);

    await shared.settle(1, { kind: "failed", committed: "unknown" });
    const third = await harness({ shared });
    expect(third.capture.gatedAtOpen).toBe(true);
    expect(third.state().gate).toEqual(["send-unknown"]);
    expect(third.onset()).toBeNull();
    third.controller.updateThread(idle({ hasMessage: (id) => id === "m1" }));
    expect(await third.drain()).toEqual(["cue:sent"]);
    third.pass(300);
    expect(third.capture.gate).toEqual([true]);
  });

  it("records an outcome that lands after End", async () => {
    const h = await harness();
    await h.say("first");
    h.controller.end();
    await h.settle(0, { kind: "failed", committed: "unknown" });

    expect(h.items()).toEqual([["first", "unknown", null]]);
    await h.reconcile(0, "absent");
    expect(h.items()).toEqual([["first", "unsent", "absent"]]);
  });
});

describe("spoken dispatch mode", () => {
  const activeSteer = { supportsActiveSteering: true } as const;
  const noActiveSteer = { supportsActiveSteering: false } as const;
  // Each row copies the adapter's declared turn capabilities.
  it.each([
    [
      "Claude (ClaudeAdapterV2)",
      { supportsActiveSteering: true, activeSteeringInterruptsTools: false },
      "auto",
    ],
    ["Codex (CodexAdapterV2)", activeSteer, "auto"],
    [
      "Grok (provider-grok)",
      { supportsActiveSteering: true, activeSteeringInterruptsTools: false },
      "auto",
    ],
    ["OpenCode (provider-opencode)", activeSteer, "auto"],
    ["OpenCode 2 (provider-opencode v2)", activeSteer, "auto"],
    ["Muse (provider-muse)", activeSteer, "auto"],
    ["Pi (provider-pi)", activeSteer, "auto"],
    [
      "Kiro (provider-kiro)",
      { supportsActiveSteering: true, activeSteeringInterruptsTools: false },
      "auto",
    ],
    ["Antigravity agy >= 1.5.0 (steersWithPrompt)", activeSteer, "auto"],
    ["Antigravity agy < 1.5.0 (ACP base)", noActiveSteer, "queue"],
    [
      "Cursor (provider-cursor)",
      { supportsActiveSteering: true, activeSteeringInterruptsTools: true },
      "queue",
    ],
    ["fx (ACP base)", noActiveSteer, "queue"],
    ["ACP base (AcpProviderCapabilitiesV2)", noActiveSteer, "queue"],
    ["ACP registry (ACP base)", noActiveSteer, "queue"],
    ["Replay (dev) (ACP base)", noActiveSteer, "queue"],
    ["an interrupt-restart-only session", noActiveSteer, "queue"],
    ["the provider-startup gap", null, "queue"],
  ] as const)("%s", (_label, turns, steering) => {
    expect(spokenDispatchMode({ running: true, turns, followUpBehavior: "steer" })).toBe(steering);
    expect(spokenDispatchMode({ running: true, turns, followUpBehavior: "queue" })).toBe("queue");
    expect(spokenDispatchMode({ running: false, turns, followUpBehavior: "queue" })).toBe("auto");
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
    ["a pending request", (h) => h.controller.request(true), (h) => h.controller.request(false)],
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

  it("ten hands-free sends without a tap, key or hold reach standby; a tap resets the count", async () => {
    const h = await harness();
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) await h.say(`message ${n}`);
    h.controller.presence();
    for (const n of [10, 11, 12, 13, 14, 15, 16, 17, 18]) await h.say(`message ${n}`);
    expect(h.status()).toEqual({ kind: "sending" });

    await h.say("message 19");
    expect(h.status()).toEqual({ kind: "standby", reason: "presence" });
    expect(h.capture.closes).toBe(1);
    expect(h.items()).toHaveLength(19); // standby keeps what was already handed to the ledger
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
    ["throws", false],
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

    held.streams[0]!.resolve("busy");
    await held.streams[0]!.promise;
    h.pass(250);
    held.streams[1]!.resolve("ok");
    expect(await h.sealed(held)).toEqual([{ at: releasedAt }]);
    expect(streamLog).toEqual(["stream", "seal", "stream", "end"]);
    await h.finish(held, "first hold");
    expect(h.texts()).toEqual(["first hold"]);
  });

  it("a hold released between a busy stream and its retry seals only once a stream is accepted", async () => {
    const streamLog: string[] = [];
    const h = await harness({ streamLog });
    h.controller.hold.start();
    const held = h.utterances[0]!;
    held.streams[0]!.resolve("busy");
    await held.streams[0]!.promise;
    h.pass(200);
    const releasedAt = h.clock;
    h.controller.hold.release();
    expect(streamLog).toEqual(["stream", "seal"]);

    h.pass(50);
    held.streams[1]!.resolve("ok");
    expect(await h.sealed(held)).toEqual([{ at: releasedAt }]);
    expect(streamLog).toEqual(["stream", "seal", "stream", "end"]);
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
      [["first", "unsent", "editing"]],
    ],
    ["Stop", (h) => h.controller.stop(), []],
    ["End", (h) => void h.controller.end(), []],
  ])("%s while a send is in preflight sends nothing", async (_label, act, items) => {
    const h = await harness();
    h.hold();
    await h.say("first");
    act(h);
    h.release();
    await h.settled(0);

    expect(h.submits).toEqual([]);
    expect(h.items()).toEqual(items);
  });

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

describe("conversation speech", () => {
  const REPLY = answer("run-1", "Done. Tests pass.");
  const SPOKEN = ["cue:done", "Done.", "Tests pass."];

  // An open hands-free utterance whose stream was accepted.
  function open(h: Harness, confirmed = true) {
    h.pass(100);
    const utterance = h.onset()!;
    utterance.streams[0]!.resolve("ok");
    if (confirmed) utterance.events.speechStart("server");
    return utterance;
  }

  it("a 30-second instruction with a reply at second 5 is sent whole, then replies play", async () => {
    const h = await harness();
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
    expect(h.sounds).toMatchObject([{ text: "cue:done", gateOpen: false }]);
    expect(h.state().speech.replyReady).toBe(false);
    expect(await h.drain()).toEqual([...SPOKEN, "cue:done", "Second."]);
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
    const h = await harness();
    const utterance = open(h, false);
    h.controller.threadEvents([REPLY]);
    expect(h.sounds).toEqual([]);

    await drop(h, utterance);
    expect(h.submits).toEqual([]);
    expect(h.heard()).toEqual(["cue:done"]);
  });

  it("half-duplex closes capture before each sound and reopens it after the echo tail", async () => {
    const h = await harness();
    h.controller.threadEvents([REPLY]);
    expect(h.sounds).toMatchObject([{ text: "cue:done", gateOpen: false }]);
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
    const h = await harness();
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
    expect(h.heard()).toEqual(["cue:done"]);
  });

  it.each([
    ["the server's speech-start", "run the linter too", ["run the linter too"]],
    ["a fallback's confirmed onset before its stream is accepted", "stop", []],
  ])(
    "with headphones, %s over playback stops audio at once and the utterance is handled as usual",
    async (label, text, sent) => {
      const h = await harness();
      h.controller.headphones(true);
      h.controller.threadEvents([REPLY]);
      await h.played(); // the done cue
      const speaking = h.sounds[1]!;
      expect(speaking).toMatchObject({ text: "Done.", gateOpen: true });

      h.pass(100);
      const utterance = h.onset()!;
      const fallback = label.startsWith("a fallback");
      if (!fallback) utterance.streams[0]!.resolve("ok");
      expect(speaking.signal.aborted).toBe(false);
      utterance.events.speechStart("server");
      expect(speaking.signal.aborted).toBe(true);

      if (fallback) utterance.streams[0]!.resolve("ok");
      utterance.events.endpoint({ endSample: h.pass(600), voicedMs: 500, source: "server" });
      await h.finish(utterance, text);
      expect(h.texts()).toEqual(sent);
      expect(h.heard()).toEqual(["cue:done", "Done."]);
    },
  );

  it("with headphones, speech confirmed after its onset's segment ended drops only that reply", async () => {
    const h = await harness();
    h.controller.headphones(true);
    h.controller.threadEvents([REPLY]);
    await h.played(); // the done cue
    h.pass(100);
    const utterance = h.onset()!; // over "Done."
    utterance.streams[0]!.resolve("ok");
    await h.played(); // "Done." ends before the server confirms speech
    h.controller.threadEvents([answer("run-2", "Second.")]);
    utterance.events.speechStart("server");

    utterance.events.endpoint({ endSample: h.pass(600), voicedMs: 500, source: "server" });
    await h.finish(utterance, "stop");
    expect(h.texts()).toEqual([]);
    expect(await h.drain()).toEqual(["cue:done", "Done.", "cue:done", "Second."]);
  });

  it("with headphones, a gate onset that ends in no speech leaves playback running", async () => {
    const h = await harness();
    h.controller.headphones(true);
    h.controller.threadEvents([REPLY]);
    const utterance = open(h, false);
    utterance.events.noSpeech();

    expect(h.sounds[0]!.signal.aborted).toBe(false);
    expect(await h.drain()).toEqual(SPOKEN);
    expect(h.sounds.every((sound) => sound.gateOpen)).toBe(true);
  });

  it("the headphones declaration clears on a device change and does not outlive End", async () => {
    const h = await harness();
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
    const next = await harness();
    next.controller.threadEvents([REPLY]);
    expect(next.state().headphones).toBe(false);
    expect(next.sounds).toMatchObject([{ text: "cue:done", gateOpen: false }]);
  });

  it("Stop audio aborts the sound and the queue and dispatches nothing", async () => {
    const h = await harness();
    await h.say("first");
    h.requests.set("request:r1", "Run tests?");
    h.controller.threadEvents([REPLY, { kind: "request", key: "request:r1" }]);
    h.controller.speech.stop();

    expect(h.sounds[0]!.signal.aborted).toBe(true);
    expect(h.state().speech.speaking).toBe(false);
    h.pass(10_000);
    expect(h.heard()).toEqual(["cue:done"]);
    expect(h.texts()).toEqual(["first"]);
    expect(h.items()).toEqual([["first", "sending", null]]);
    expect(h.status()).toEqual({ kind: "sending" });
    expect(h.gateOpen()).toBe(true);
  });

  it("Repeat replays the last reply's lead and Read more speaks its remainder", async () => {
    const h = await harness();
    h.controller.threadEvents([answer("run-1", "One. Two. Three. Four is the rest.")]);
    expect(await h.drain()).toEqual(["cue:done", "One.", "Two. Three."]);
    expect(h.state().speech).toMatchObject({ caption: "One. Two. Three.", more: true });

    h.controller.speech.repeat();
    expect((await h.drain()).slice(3)).toEqual(["One.", "Two. Three."]);
    h.controller.speech.readMore();
    expect((await h.drain()).slice(5)).toEqual(["Four is the rest."]);
    expect(h.sounds.at(-1)).toMatchObject({
      voice: { id: "chosen-voice", language: "fr" },
      rate: 1.25,
    });
  });

  it("Repeat and Read more keep a pending request's cue and announcement", async () => {
    const h = await harness();
    h.requests.set("request:r1", "Run tests?");
    h.controller.threadEvents([
      answer("run-1", "One. Two. Three. Four is the rest."),
      { kind: "request", key: "request:r1" },
    ]);
    await h.played(); // the done cue
    h.controller.speech.repeat();
    expect(h.sounds[1]!.signal.aborted).toBe(true);
    await h.played(); // the needs-you cue

    h.controller.speech.readMore();
    const announcing = h.sounds.at(-1)!;
    expect(announcing).toMatchObject({ text: "The agent needs you on screen: Run tests?" });
    expect(announcing.signal.aborted).toBe(false);
    expect((await h.drain()).slice(1)).toEqual([
      "One.",
      "cue:needs-you",
      "The agent needs you on screen: Run tests?",
      "Four is the rest.",
    ]);
  });

  it("a request cleared on another device stops its announcement mid-sentence", async () => {
    const h = await harness();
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
    const h = await harness();
    h.controller.threadEvents([REPLY]);
    await h.played(); // the done cue
    h.controller.speech.voiceOff(true);
    expect(h.sounds[1]!.signal.aborted).toBe(true);

    h.requests.set("request:r1", "Run tests?");
    h.controller.threadEvents([answer("run-2", "Second."), { kind: "request", key: "request:r1" }]);
    h.controller.speech.repeat();
    expect(await h.drain()).toEqual(["cue:done", "Done.", "cue:done", "cue:needs-you"]);
    expect(h.state().speech).toMatchObject({ voiceOff: true, caption: "Second." });

    h.controller.speech.voiceOff(false);
    h.controller.threadEvents([answer("run-3", "Third.")]);
    expect((await h.drain()).slice(4)).toEqual(["cue:done", "Third."]);
  });

  it("settles a sound whose end never comes after a bound set by its length and rate", async () => {
    const h = await harness();
    h.controller.threadEvents([REPLY]);
    await h.played(); // the done cue
    const stuck = h.sounds[1]!; // "Done.": 5 s plus 400 ms per code point at rate 1.25
    h.pass(6_599);
    expect(stuck.signal.aborted).toBe(false);
    h.pass(1);
    expect(stuck.signal.aborted).toBe(true);
    expect(h.heard()).toEqual(SPOKEN);

    stuck.done.resolve();
    await stuck.done.promise;
    expect(h.sounds[2]!.signal.aborted).toBe(false);
  });

  it("the watchdog lets a CJK voice read a long remainder at its own pace", async () => {
    const h = await harness();
    h.controller.threadEvents([answer("run-1", `好。\n\n${"测".repeat(399)}。`)]);
    await h.drain();
    h.controller.speech.readMore();
    const reading = h.sounds.at(-1)!;
    expect(Array.from(reading.text)).toHaveLength(400);

    h.pass(80_000); // four code points a second at rate 1.25
    expect(reading.signal.aborted).toBe(false);
    h.pass(5_000 + (400 * 400) / 1.25 - 80_000);
    expect(reading.signal.aborted).toBe(true);
  });

  it("an uncertain send plays the sent cue once confirmed, and not when dismissed", async () => {
    const h = await harness();
    await h.say("rename the file");
    await h.settle(0, { kind: "failed", committed: "unknown" });
    h.controller.updateThread(idle({ hasMessage: (id) => id === "m1" }));
    expect(await h.drain()).toEqual(["cue:sent"]);

    h.pass(300); // the echo tail
    await h.say("and the tests");
    await h.settle(1, { kind: "failed", committed: "unknown" });
    await h.reconcile(1, "committed");
    expect(await h.drain()).toEqual(["cue:sent", "cue:sent"]);

    h.pass(300);
    await h.say("and push");
    await h.settle(2, { kind: "failed", committed: "unknown" });
    h.ledger.dismiss(h.ledger.items(THREAD)[0]!.id);
    await h.reconcile(2, "committed");
    expect(h.heard()).toEqual(["cue:sent", "cue:sent"]);
  });

  it("plays each cue once per event, and announcements in the UI language", async () => {
    const h = await harness();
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
      "cue:done",
      "First.",
      "Second.",
      "cue:screen",
      "cue:needs-you",
      "The agent needs you on screen: Run the migration?",
      "cue:stopped",
      "cue:error",
    ]);
    expect(h.sounds[6]!.voice).toEqual({ id: null, language: "en" });
  });

  it("the idle clock waits for our speech", async () => {
    const h = await harness();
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
