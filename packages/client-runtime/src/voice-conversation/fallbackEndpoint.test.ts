import {
  createFallbackEndpoint,
  createOnsetGate,
  type EnergyFrame,
  type FallbackEvent,
} from "@t3tools/client-runtime/voice-conversation";
import { describe, expect, it } from "vite-plus/test";

const RATE = 16_000;
const FRAME = 320; // the worklet's 20 ms tick
const CLOCK_START = 987_520; // the capture's clock, a whole number of frames
const at = (ms: number) => CLOCK_START + (ms * RATE) / 1000;

type Segment = readonly [ms: number, dbfs: number];

// 20 ms frames at each segment's level, with a deterministic ±3 dB wobble like real speech or noise.
function frames(segments: ReadonlyArray<Segment>): EnergyFrame[] {
  const out: EnergyFrame[] = [];
  let sample = CLOCK_START;
  for (const [ms, dbfs] of segments) {
    for (let left = (ms * RATE) / 1000; left > 0; left -= FRAME) {
      const wobble = Math.sin(sample * 0.37) * 3;
      out.push({ rms: 10 ** ((dbfs + wobble) / 20), sample, samples: FRAME });
      sample += FRAME;
    }
  }
  return out;
}

// As the capture runs it: the gate's onset seeds the fallback, which replays from the pre-roll.
// Onsets before `settledMs` are the gate adapting to the room, re-armed as the controller would.
function listen(segments: ReadonlyArray<Segment>, settledMs = 0) {
  const all = frames(segments);
  const gate = createOnsetGate(RATE);
  let opened = -1;
  for (const [index, frame] of all.entries()) {
    const onset = gate.push(frame);
    if (!onset) continue;
    if (onset.onsetSample >= at(settledMs)) {
      opened = index;
      break;
    }
    gate.rearm();
  }
  expect(opened).toBeGreaterThan(-1);
  const preRollStart = Math.max(CLOCK_START, all[opened]!.sample - (500 * RATE) / 1000);
  const fallback = createFallbackEndpoint(RATE, preRollStart, gate.floor);
  const events: Array<{ readonly event: FallbackEvent; readonly atSample: number }> = [];
  for (const frame of all) {
    if (frame.sample < preRollStart) continue;
    const event = fallback.push(frame);
    if (event) events.push({ event, atSample: frame.sample + frame.samples });
  }
  return events;
}

const QUIET = -62;
const SPEECH = -20;

describe("fallback endpoint", () => {
  it.each([
    ["a quiet room", QUIET, SPEECH, 1_000],
    ["a room with fan noise", -42, -15, 6_000],
  ])(
    "in %s a burst followed by ~1.2 s below the floor margin ends once, on frame samples",
    (_label, room, voice, lead) => {
      const events = listen(
        [
          [lead, room],
          [800, voice],
          [3_000, room],
        ],
        lead,
      );
      expect(events).toEqual([
        { event: { kind: "speech" }, atSample: at(lead + 260) },
        {
          event: { kind: "end", endSample: at(lead + 800), voicedMs: 800 },
          atSample: at(lead + 800 + 1_200),
        },
      ]);
    },
  );

  it("a pause shorter than the hangover never ends the utterance", () => {
    const events = listen([
      [1_000, QUIET],
      [600, SPEECH],
      [1_100, QUIET],
      [40, SPEECH], // a lone short word: no confirmation needed to keep the utterance open
      [1_100, QUIET],
      [600, SPEECH],
      [1_300, QUIET],
    ]);
    expect(events).toEqual([
      { event: { kind: "speech" }, atSample: at(1_260) },
      {
        event: { kind: "end", endSample: at(4_440), voicedMs: 1_240 },
        atSample: at(5_640),
      },
    ]);
  });

  it("noise that never falls below the margin never ends; only the utterance cap can", () => {
    const events = listen([
      [1_000, QUIET],
      [120_000, -30], // music or a TV: loud, never dropping to the room
    ]);
    expect(events).toEqual([{ event: { kind: "speech" }, atSample: at(1_260) }]);
  });

  it("near-digital silence after speech cannot sink the floor below the room's, so faint noise still ends", () => {
    const events = listen([
      [1_000, QUIET],
      [800, SPEECH],
      [600, -100], // a suppressor or headset sending zeros between words
      [30_000, -85],
    ]);
    expect(events).toEqual([
      { event: { kind: "speech" }, atSample: at(1_260) },
      { event: { kind: "end", endSample: at(1_800), voicedMs: 800 }, atSample: at(3_000) },
    ]);
  });

  it("a brief dropout in a noisy room lets the floor recover to the room, so the pause still ends", () => {
    const events = listen(
      [
        [6_000, -50],
        [800, -15],
        [100, -100], // noise suppression cuts in for a moment
        [6_000, -50],
      ],
      6_000,
    );
    // Late by the floor's climb back to the room, long before the utterance cap.
    expect(events).toEqual([
      { event: { kind: "speech" }, atSample: at(6_260) },
      { event: { kind: "end", endSample: at(8_240), voicedMs: 1_640 }, atSample: at(9_440) },
    ]);
  });

  it("any voice after an end withdraws it and ends again later; speech is reported only once", () => {
    const events = listen([
      [1_000, QUIET],
      [800, SPEECH],
      [1_400, QUIET],
      ...Array.from({ length: 6 }, (): Segment[] => [
        [20, SPEECH], // key clicks: enough to withdraw the end, never a confirmed run
        [140, QUIET],
      ]).flat(),
      [500, SPEECH],
      [1_200, QUIET],
    ]);
    expect(events).toEqual([
      { event: { kind: "speech" }, atSample: at(1_260) },
      { event: { kind: "end", endSample: at(1_800), voicedMs: 800 }, atSample: at(3_000) },
      { event: { kind: "resume" }, atSample: at(3_220) },
      { event: { kind: "end", endSample: at(4_660), voicedMs: 1_420 }, atSample: at(5_860) },
    ]);
  });

  it("a lone blip after an end withdraws it only until one hangover past the blip", () => {
    const events = listen([
      [1_000, QUIET],
      [800, SPEECH],
      [1_400, QUIET],
      [40, SPEECH],
      [1_400, QUIET],
    ]);
    expect(events).toEqual([
      { event: { kind: "speech" }, atSample: at(1_260) },
      { event: { kind: "end", endSample: at(1_800), voicedMs: 800 }, atSample: at(3_000) },
      { event: { kind: "resume" }, atSample: at(3_220) },
      { event: { kind: "end", endSample: at(3_240), voicedMs: 840 }, atSample: at(4_440) },
    ]);
  });

  it("an onset that never confirms ends after the hangover with too little voice to send", () => {
    const events = listen([
      [1_000, QUIET],
      [160, SPEECH], // enough to open the gate, too short to confirm
      [1_400, QUIET],
    ]);
    expect(events).toEqual([
      { event: { kind: "end", endSample: at(1_160), voicedMs: 160 }, atSample: at(2_360) },
    ]);
  });
});
