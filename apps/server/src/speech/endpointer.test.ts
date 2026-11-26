import { expect, it } from "vite-plus/test";
import { createEndpointer } from "./endpointer.ts";

const frames = (count: number, probability: number) => Array<number>(count).fill(probability);
const run = (probabilities: readonly number[]) => createEndpointer().push(probabilities);

it("starts at the first speech frame and ends inside the hangover with voiced time from positive frames only", () => {
  const sequence = [
    ...frames(5, 0),
    ...frames(10, 0.9),
    ...frames(4, 0.4), // held speech, not voiced
    ...frames(6, 0.6),
    ...frames(22, 0.1),
    ...frames(10, 0.9), // the next utterance is never scored
  ];
  expect(run(sequence)).toEqual([
    { type: "speech-start", startSample: 5 * 512 },
    { type: "endpoint", endSample: 25 * 512 + 3200, voicedMs: 16 * 32 },
  ]);
});

it("keeps one utterance across a 400 ms pause", () => {
  expect(run([...frames(10, 0.9), ...frames(12, 0), ...frames(10, 0.9), ...frames(21, 0)])).toEqual(
    [{ type: "speech-start", startSample: 0 }],
  );
});

it("reports no speech after 1.5 s of low probabilities, and never confirms a weak run", () => {
  expect(run(frames(46, 0.1))).toEqual([]);
  expect(run(frames(47, 0.1))).toEqual([{ type: "no-speech" }]);
  expect(run([0.6, ...frames(7, 0.4), ...frames(60, 0.1)])).toEqual([{ type: "no-speech" }]);
});

it("resolves a candidate that opened before the no-speech deadline within its window", () => {
  expect(run([...frames(46, 0), ...frames(8, 0.9)])).toEqual([
    { type: "speech-start", startSample: 46 * 512 },
  ]);
  expect(run([...frames(46, 0), ...frames(3, 0.9), 0.1])).toEqual([{ type: "no-speech" }]);
  expect(run([...frames(46, 0), ...frames(3, 0.9)])).toEqual([]);
  // An expiring weak candidate keeps the onset of speech that began inside its window.
  expect(run([...frames(34, 0), 0.9, ...frames(10, 0.4), ...frames(10, 0.9)])).toEqual([
    { type: "speech-start", startSample: 45 * 512 },
  ]);
});

it("gives every confirmed utterance at least 256 ms of voiced time", () => {
  const sparse = Array.from({ length: 16 }, (_, index) => (index % 2 ? 0.4 : 0.9));
  expect(run([...sparse, ...frames(22, 0)])).toEqual([
    { type: "speech-start", startSample: 0 },
    { type: "endpoint", endSample: 16 * 512 + 3200, voicedMs: 256 },
  ]);
});

it("emits the same events for every split of the same frames", () => {
  const sequence = [...frames(3, 0), ...frames(12, 0.8), ...frames(5, 0.2), ...frames(30, 0)];
  const whole = run(sequence);
  expect(whole.map((event) => event.type)).toEqual(["speech-start", "endpoint"]);
  for (const size of [1, 2, 5, 7, 13]) {
    const endpointer = createEndpointer();
    const events = [];
    for (let offset = 0; offset < sequence.length; offset += size)
      events.push(...endpointer.push(sequence.slice(offset, offset + size)));
    expect(events).toEqual(whole);
    expect(endpointer.done).toBe(true);
  }
});

it("asks once per pause after 6 silent frames and holds an unfinished one to 62 silent frames", () => {
  const speech = [...frames(10, 0.9), ...frames(5, 0)];
  const held = createEndpointer();
  expect(held.push(speech)).toEqual([{ type: "speech-start", startSample: 0 }]);
  expect(held.askTurn()).toBeUndefined();
  held.push(frames(1, 0));
  const pause = held.askTurn();
  expect(pause).toBe(10);
  expect(held.askTurn()).toBeUndefined();
  held.extend(pause!);
  expect(held.push(frames(55, 0))).toEqual([]);
  const endpoint = { type: "endpoint", endSample: 10 * 512 + 3200, voicedMs: 10 * 32 };
  expect(held.push(frames(1, 0))).toEqual([endpoint]);

  const finished = createEndpointer();
  finished.push([...speech, 0]);
  expect(finished.askTurn()).toBe(10);
  expect(finished.push(frames(55, 0))).toEqual([endpoint]);
});

it("forgets an extension when speech resumes, so the next unjudged pause ends at 22 frames", () => {
  const endpointer = createEndpointer();
  endpointer.push([...frames(10, 0.9), ...frames(6, 0)]);
  const first = endpointer.askTurn()!;
  endpointer.extend(first);
  expect(endpointer.push([...frames(30, 0), ...frames(4, 0.9), ...frames(6, 0)])).toEqual([]);
  expect(endpointer.askTurn()).toBe(50);
  endpointer.extend(first);
  expect(endpointer.push(frames(16, 0))).toEqual([
    { type: "endpoint", endSample: 50 * 512 + 3200, voicedMs: 14 * 32 },
  ]);
});

it("extends identically for every split whose verdict lands before the 22nd silent frame", () => {
  // Silence starts at frame 15; each size's asking push ends with 6–21 silent frames.
  const sequence = [...frames(3, 0), ...frames(12, 0.8), ...frames(70, 0)];
  const expected = [
    { type: "speech-start", startSample: 3 * 512 },
    { type: "endpoint", endSample: 15 * 512 + 3200, voicedMs: 12 * 32 },
  ];
  for (const size of [1, 2, 5, 7, 13, 22]) {
    const endpointer = createEndpointer();
    const events = [];
    let endpointAt: number | undefined;
    for (let offset = 0; offset < sequence.length; offset += size) {
      const pushed = endpointer.push(sequence.slice(offset, offset + size));
      if (pushed.some((event) => event.type === "endpoint")) endpointAt = offset;
      events.push(...pushed);
      const pause = endpointer.askTurn();
      if (pause !== undefined) endpointer.extend(pause);
    }
    expect(events).toEqual(expected);
    // The 62nd silent frame is frame 76.
    expect(endpointAt! <= 76 && 76 < endpointAt! + size).toBe(true);
  }
});

it("keeps the 22-frame endpoint when the pause is already over by the end of one push", () => {
  const endpointer = createEndpointer();
  const events = endpointer.push([...frames(3, 0), ...frames(12, 0.8), ...frames(70, 0)]);
  expect(events).toEqual([
    { type: "speech-start", startSample: 3 * 512 },
    { type: "endpoint", endSample: 15 * 512 + 3200, voicedMs: 12 * 32 },
  ]);
  expect(endpointer.askTurn()).toBeUndefined();
  endpointer.extend(15);
  expect(endpointer.push(frames(10, 0.9))).toEqual([]);
});

const confidentPause = () => {
  const endpointer = createEndpointer();
  endpointer.push([...frames(10, 0.9), ...frames(6, 0)]);
  endpointer.endEarly(endpointer.askTurn()!);
  return endpointer;
};
const pauseEnd = { type: "endpoint", endSample: 10 * 512 + 3200, voicedMs: 10 * 32 } as const;

it("ends a confident pause provisionally at 9 silent frames and finally 9 frames later", () => {
  const endpointer = confidentPause();
  expect(endpointer.push(frames(3, 0))).toEqual([{ ...pauseEnd, provisional: true }]);
  expect(endpointer.held).toBe(pauseEnd.endSample);
  expect(endpointer.push(frames(8, 0))).toEqual([]);
  expect(endpointer.push(frames(1, 0))).toEqual([pauseEnd]);
  expect(endpointer.held).toBeUndefined();
  expect(endpointer.done).toBe(true);
});

it.each([
  { resumeAt: 1, merged: true },
  { resumeAt: 9, merged: true },
  { resumeAt: 10, merged: false },
])("speech on hold frame $resumeAt continues the utterance: $merged", ({ resumeAt, merged }) => {
  const endpointer = confidentPause();
  endpointer.push(frames(3, 0));
  const events = endpointer.push([...frames(resumeAt - 1, 0), 0.9, ...frames(30, 0)]);
  const silentFrom = 19 + resumeAt;
  expect(events).toEqual(
    merged
      ? [{ type: "endpoint", endSample: silentFrom * 512 + 3200, voicedMs: 11 * 32 }]
      : [pauseEnd],
  );
});

it.each([
  { after: 14, provisional: 15 },
  { after: 20, provisional: 21 },
  { after: 21, provisional: undefined },
])("a confident verdict after silent frame $after still ends the pause at 22", (expected) => {
  const endpointer = createEndpointer();
  endpointer.push([...frames(10, 0.9), ...frames(expected.after, 0)]);
  endpointer.endEarly(endpointer.askTurn()!);
  const ends: [number, unknown][] = [];
  for (let silent = expected.after + 1; !endpointer.done; silent++)
    for (const event of endpointer.push([0])) ends.push([silent, event]);
  expect(ends).toEqual([
    ...(expected.provisional ? [[expected.provisional, { ...pauseEnd, provisional: true }]] : []),
    [22, pauseEnd],
  ]);
});
