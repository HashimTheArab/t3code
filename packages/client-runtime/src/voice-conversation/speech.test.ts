import { describe, expect, it } from "vite-plus/test";

import {
  createFallbackSpeechOutput,
  createRenderedSpeechOutput,
  createSpeechQueue,
  type PcmPlayer,
  type SpeechOutput,
  type SpeechVoice,
} from "./speech.ts";

const ENGLISH: SpeechVoice = { id: null, language: "en-US" };

// The page player as rendered speech sees it: the test decides when audio starts, is heard and fails.
// Every segment is a second long.
function fakePlayer() {
  let heard = 0;
  const ducks: boolean[] = [];
  let waiting = Promise.withResolvers<void>();
  const plays: Array<{ fail(error: unknown): void; hear(ms: number): void; start(): void }> = [];
  const player: PcmPlayer = {
    play: (_open, { signal, onStart }) =>
      new Promise<void>((_resolve, reject) => {
        heard = 0;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        plays.push({
          fail: reject,
          hear: (ms) => {
            heard += ms;
          },
          start: () => onStart?.(30),
        });
        waiting.resolve();
        waiting = Promise.withResolvers<void>();
      }),
    duck: (on) => ducks.push(on),
    playedMs: () => heard,
    heard: () => heard / 1000,
  };
  return { player, plays, ducks, next: () => waiting.promise };
}

// System speech: each sound waits for the test; `next` resolves when the next one starts.
function fakeDevice(starts: boolean) {
  const spoken: Array<{ text: string; done(): void }> = [];
  let waiting = Promise.withResolvers<void>();
  const output: SpeechOutput = {
    kind: "device",
    speak: (text, { signal, onStart }) =>
      new Promise<void>((resolve, reject) => {
        if (starts) onStart?.();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        spoken.push({ text, done: resolve });
        waiting.resolve();
        waiting = Promise.withResolvers<void>();
      }),
    cue: async () => {},
  };
  return { output, spoken, next: () => waiting.promise };
}

function setup({ deviceStarts = true } = {}) {
  const { player, plays, ducks, next } = fakePlayer();
  const device = fakeDevice(deviceStarts);
  const fallbacks: unknown[] = [];
  const output = createFallbackSpeechOutput({
    rendered: createRenderedSpeechOutput({
      source: { stream: async function* () {} },
      player,
      cue: async () => {},
    }),
    device: device.output,
    renders: (voice) => voice.id === null && voice.language.startsWith("en"),
    onFallback: (error) => fallbacks.push(error),
  });
  return { output, plays, ducks, next, device, fallbacks };
}

const crash = new Error("worker crashed");
const live = () => new AbortController().signal;

describe("createFallbackSpeechOutput", () => {
  it("a segment that failed before any of it was heard is spoken by the device voice", async () => {
    const h = setup();
    const starts: Array<number | undefined> = [];
    const spoken = h.output.speak("Hello.", {
      voice: ENGLISH,
      rate: 1,
      signal: live(),
      onStart: (latencyMs) => starts.push(latencyMs),
    });
    h.plays[0]!.start(); // the first frame is scheduled 30 ms ahead
    const replay = h.device.next();
    h.plays[0]!.fail(crash); // and the engine dies before it plays
    await replay;
    h.device.spoken[0]!.done();
    await spoken;
    expect(h.device.spoken.map(({ text }) => text)).toEqual(["Hello."]);
    expect(h.fallbacks).toEqual([crash]);
    expect(starts).toEqual([30]);
    expect(h.output.heard()).toBeUndefined();

    const later = h.device.next();
    const next = h.output.speak("Next.", { voice: ENGLISH, rate: 1, signal: live() });
    await later;
    h.device.spoken[1]!.done();
    await next;
    expect(h.plays).toHaveLength(1);
    expect(h.fallbacks).toHaveLength(1);
  });

  it("an abort never falls back", async () => {
    const h = setup();
    const abort = new AbortController();
    const spoken = h.output.speak("Hello.", { voice: ENGLISH, rate: 1, signal: abort.signal });
    abort.abort(new Error("barge-in"));
    await expect(spoken).rejects.toThrow("barge-in");
    expect(h.fallbacks).toEqual([]);
    expect(h.device.spoken).toEqual([]);
  });

  it("a sound the rendered voice does not take goes to the device without falling back", async () => {
    const h = setup();
    const started = h.device.next();
    const spoken = h.output.speak("Bonjour.", {
      voice: { id: null, language: "fr" },
      rate: 1,
      signal: live(),
    });
    await started;
    h.device.spoken[0]!.done();
    await spoken;
    expect(h.plays).toEqual([]);

    void h.output.speak("Hello.", { voice: ENGLISH, rate: 1, signal: live() });
    expect(h.plays).toHaveLength(1);
    expect(h.fallbacks).toEqual([]);
  });

  it("over a rendered fallback, it still renders, ducks and reports heard after its fall, and closes both", async () => {
    const h = setup();
    const outer = fakePlayer();
    const closed: string[] = [];
    const output = createFallbackSpeechOutput({
      rendered: createRenderedSpeechOutput({
        source: { stream: async function* () {}, close: () => closed.push("outer") },
        player: outer.player,
        cue: async () => {},
      }),
      device: h.output,
      renders: (voice) => voice.reply === true,
      onFallback() {},
    });
    const reply = { ...ENGLISH, reply: true as const };
    expect(output.rendersNext(reply)).toBe(true);
    void output.speak("Hello.", { voice: reply, rate: 1, signal: live() });
    const inner = h.next();
    outer.plays[0]!.fail(crash); // before any of it was heard
    await inner; // the inner rendered voice took the segment
    expect(output.rendersNext(reply)).toBe(true);
    output.duck(true);
    expect(h.ducks).toEqual([true]);
    h.plays[0]!.hear(500);
    expect(output.heard()).toBe(0.5);
    output.close?.();
    expect(closed).toEqual(["outer"]);
  });
});

describe("speech queue with a rendered voice", () => {
  function queueOn(h: ReturnType<typeof setup>, language = ENGLISH.language) {
    const timers: Array<{ ms: number; run: () => void; live: boolean }> = [];
    const queue = createSpeechQueue({
      output: h.output,
      voice: () => ({ id: null, language, rate: 1 }),
      requestSummary: () => undefined,
      uiLocale: () => "en",
      timer: (ms, run) => {
        const timer = { ms, run, live: true };
        timers.push(timer);
        return () => {
          timer.live = false;
        };
      },
      onChange() {},
    });
    return { queue, timers };
  }

  it("a sound still waiting for its model is bounded from when its audio starts", () => {
    const h = setup();
    const { queue, timers } = queueOn(h);
    const done: boolean[] = [];
    queue.clause({ text: "Sure.", audio() {}, done: (reached) => done.push(reached) });
    // "Sure." at rate 1 plays for 5 s plus 400 ms per code point; loading gets 45 s before that.
    expect(timers.map(({ ms, live }) => [ms, live])).toEqual([[52_000, true]]);
    h.plays[0]!.start();
    expect(timers.map(({ ms, live }) => [ms, live])).toEqual([
      [52_000, false],
      [7_000, true],
    ]);
    timers[1]!.run();
    expect(done).toEqual([false]);
  });

  // A system engine that hangs never reports a start, so only the first bound ends its sound.
  it("a sound sent straight to the device voice gets no model startup allowance", () => {
    const h = setup({ deviceStarts: false });
    const { queue, timers } = queueOn(h, "fr");
    queue.clause({ text: "Sure.", audio() {}, done() {} });
    expect(timers.map(({ ms, live }) => [ms, live])).toEqual([[7_000, true]]);
  });

  it("after a fallback, the next sound gets no model startup allowance", async () => {
    const h = setup({ deviceStarts: false });
    const { queue, timers } = queueOn(h);
    queue.clause({ text: "Sure,", audio() {}, done() {} });
    queue.clause({ text: "Ok.", audio() {}, done() {} });
    const replay = h.device.next();
    h.plays[0]!.fail(crash);
    await replay;
    const next = h.device.next();
    h.device.spoken[0]!.done();
    await next;
    expect(h.device.spoken.map(({ text }) => text)).toEqual(["Sure,", "Ok."]);
    expect(timers.filter(({ live }) => live).map(({ ms }) => ms)).toEqual([6_200]);
  });

  it("only rendered audio being heard can be ducked: not while its model loads, nor once a device voice took over", async () => {
    const h = setup();
    const { queue } = queueOn(h);
    queue.clause({ text: "Sure.", audio() {}, done() {} });
    expect([queue.playing, queue.rendering]).toEqual([true, false]);
    h.plays[0]!.start();
    expect(queue.rendering).toBe(true);
    const replay = h.device.next();
    h.plays[0]!.fail(crash); // before any of it was heard
    await replay;
    expect([queue.playing, queue.rendering]).toEqual([true, false]);
  });

  it("a clause cut by a failure after audio keeps what was heard, and the next goes to the device", async () => {
    const h = setup();
    const { queue } = queueOn(h);
    const reports: Array<[string, boolean, number | undefined]> = [];
    const clause = (text: string) => ({
      text,
      audio() {},
      done: (reached: boolean, heard?: number) => reports.push([text, reached, heard]),
    });
    queue.clause(clause("Sure,"));
    queue.clause(clause("let me look."));
    h.plays[0]!.start();
    h.plays[0]!.hear(120);
    const next = h.device.next();
    h.plays[0]!.fail(crash);
    await next;
    expect(reports).toEqual([["Sure,", false, 0.12]]);
    expect(h.device.spoken.map(({ text }) => text)).toEqual(["let me look."]);
    expect(h.fallbacks).toEqual([crash]);
    queue.stop();
    expect(reports.at(-1)).toEqual(["let me look.", false, undefined]);
  });

  it("end closes the output, so a socket held between segments is released", () => {
    const h = setup();
    const closed: string[] = [];
    const { queue } = queueOn({
      ...h,
      output: { ...h.output, close: () => closed.push("closed") },
    });
    queue.end();
    expect(closed).toEqual(["closed"]);
  });
});
