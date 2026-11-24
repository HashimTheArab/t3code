import {
  createOnsetGate,
  type EnergyFrame,
  type OnsetGate,
} from "@t3tools/client-runtime/voice-conversation";
import { describe, expect, it } from "vite-plus/test";

const RATE = 16_000;
const CLOCK_START = 123_456; // the capture's clock, not the gate's own count
const at = (ms: number) => CLOCK_START + (ms * RATE) / 1000;
const PRE_ROLL = (500 * RATE) / 1000;

/** Splits a mono signal into whole frames; a trailing partial frame is dropped. */
function energyFrames(
  signal: Float32Array,
  frameSamples: number,
  startSample: number,
): EnergyFrame[] {
  const frames: EnergyFrame[] = [];
  for (let offset = 0; offset + frameSamples <= signal.length; offset += frameSamples) {
    let energy = 0;
    for (let i = offset; i < offset + frameSamples; i++) energy += signal[i]! * signal[i]!;
    frames.push({
      rms: Math.sqrt(energy / frameSamples),
      sample: startSample + offset,
      samples: frameSamples,
    });
  }
  return frames;
}

// Each onset with the end sample of the frame that reported it; `rearmAt` and `resetAt` act before a frame.
function run(
  gate: OnsetGate,
  frames: ReadonlyArray<EnergyFrame>,
  rearmAt: number[] = [],
  resetAt: number[] = [],
) {
  const opened = [];
  for (const frame of frames) {
    if (rearmAt.includes(frame.sample)) gate.rearm();
    if (resetAt.includes(frame.sample)) gate.reset();
    const onset = gate.push(frame);
    if (onset) opened.push({ ...onset, atSample: frame.sample + frame.samples });
  }
  return opened;
}

// Deterministic uniform noise in [-1, 1].
function noiseSource(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * 2 - 1;
  };
}

function render(totalMs: number, sampleAt: (seconds: number, noise: () => number) => number) {
  const noise = noiseSource(7);
  const signal = new Float32Array((totalMs * RATE) / 1000);
  for (let i = 0; i < signal.length; i++) signal[i] = sampleAt(i / RATE, noise);
  return signal;
}

const room = (noise: () => number) => noise() * 0.001; // about -65 dBFS
const within = (seconds: number, [startMs, endMs]: readonly [number, number]) =>
  seconds >= startMs / 1000 && seconds < endMs / 1000;

// Voiced harmonics under a 4 Hz syllable envelope, at conversational level.
function speechAt(seconds: number, startMs: number, noise: () => number) {
  const t = seconds - startMs / 1000;
  const syllable = 0.65 + 0.35 * Math.cos(2 * Math.PI * 4 * t);
  const voice =
    Math.sin(2 * Math.PI * 150 * t) + 0.5 * Math.sin(2 * Math.PI * 300 * t) + 0.3 * noise();
  return 0.2 * syllable * voice;
}

function speech(spansMs: ReadonlyArray<readonly [number, number]>, totalMs: number) {
  return render(totalMs, (seconds, noise) => {
    const span = spansMs.find((candidate) => within(seconds, candidate));
    return room(noise) + (span ? speechAt(seconds, span[0], noise) : 0);
  });
}

describe.each([10, 20])("onset gate with %i ms frames", (frameMs) => {
  const frames = (signal: Float32Array) =>
    energyFrames(signal, (frameMs * RATE) / 1000, CLOCK_START);
  const gate = () => createOnsetGate(RATE);

  it("opens once at a burst's first sample with half a second of pre-roll", () => {
    const signal = frames(speech([[2000, 2800]], 4000));
    const opened = run(gate(), signal);

    expect(opened).toEqual([
      { onsetSample: at(2000), preRollStart: at(2000) - PRE_ROLL, atSample: expect.any(Number) },
    ]);
    expect(opened[0]!.atSample).toBeLessThanOrEqual(at(2000 + 150));
    expect(run(gate(), signal)).toEqual(opened);
  });

  it("clamps the pre-roll to the capture's first sample", () => {
    expect(run(gate(), frames(speech([[200, 1000]], 1500)))).toEqual([
      { onsetSample: at(200), preRollStart: CLOCK_START, atSample: expect.any(Number) },
    ]);
  });

  it("stays closed after opening until re-armed, then opens on the next burst", () => {
    const signal = frames(
      speech(
        [
          [1000, 1600],
          [2500, 3100],
          [5000, 5600],
        ],
        6500,
      ),
    );

    expect(run(gate(), signal).map(({ onsetSample }) => onsetSample)).toEqual([at(1000)]);
    expect(run(gate(), signal, [at(4000)]).map(({ onsetSample }) => onsetSample)).toEqual([
      at(1000),
      at(5000),
    ]);
  });

  it("a reset drops a half-heard burst and keeps the floor adapted to steady noise", () => {
    const burst = frames(speech([[2000, 2800]], 4000));
    const [opened] = run(gate(), burst, [], [at(2080)]);
    expect(opened!.onsetSample).toBeGreaterThanOrEqual(at(2080));

    // The fan opens the gate once at its start; re-armed and reset later, it stays closed.
    const fan = frames(render(5000, (seconds, noise) => room(noise) + 0.02 * noise()));
    expect(run(gate(), fan, [at(3000)], [at(3000)]).map(({ onsetSample }) => onsetSample)).toEqual([
      CLOCK_START,
    ]);
  });

  it("does not open on a single click", () => {
    const signal = render(3000, (seconds, noise) => {
      const click = seconds >= 2 ? 0.8 * Math.exp(-(seconds - 2) / 0.004) * noise() : 0;
      return room(noise) + click;
    });

    expect(run(gate(), frames(signal))).toEqual([]);
  });

  it("keeps adapting while open, so steady noise that began meanwhile does not reopen it", () => {
    // A fan switches on during the utterance; the controller re-arms 4.4 s later.
    const signal = render(10_000, (seconds, noise) => {
      const fan =
        seconds >= 1.3 ? 0.02 * noise() + 0.01 * Math.sin(2 * Math.PI * 120 * seconds) : 0;
      return (
        room(noise) + fan + (within(seconds, [1000, 1600]) ? speechAt(seconds, 1000, noise) : 0)
      );
    });

    expect(run(gate(), frames(signal), [at(6000)]).map(({ onsetSample }) => onsetSample)).toEqual([
      at(1000),
    ]);
  });

  it("does not open while automatic gain raises the floor through silence", () => {
    // Room noise rising 4 dB a second from about -65 to -35 dBFS.
    const signal = render(8000, (seconds, noise) => room(noise) * 10 ** ((4 * seconds) / 20));

    expect(run(gate(), frames(signal))).toEqual([]);
  });
});
