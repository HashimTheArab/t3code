/**
 * One frame of capture energy on the capture's own sample clock. Keep frames at 20 ms or
 * shorter: longer ones smear a key click across enough of the window to open the gate.
 */
export interface EnergyFrame {
  readonly rms: number; // root-mean-square of the frame's mono samples, not the meter level
  readonly sample: number; // capture-clock index of the frame's first sample
  readonly samples: number;
}

/** Capture samples where speech began and where the utterance's audio should start. */
export interface Onset {
  readonly onsetSample: number;
  readonly preRollStart: number;
}

/**
 * Decides only when an utterance may have begun; its end belongs to the server's VAD or the
 * fallback endpoint. Tuned to err towards opening: a false onset costs one short discarded stream.
 */
export interface OnsetGate {
  /** Returns the onset when this frame opens the gate; it then stays closed until re-armed. */
  push(frame: EnergyFrame): Onset | null;
  /** Opens again on speech in frames pushed after this call. */
  rearm(): void;
  /** Forgets speech heard so far, keeping the adapted floor: frames before it never open the gate. */
  reset(): void;
  readonly floor: number; // the adapted noise floor in dBFS
}

const WINDOW_MS = 150;
// Share of the trailing window that must be voiced; a click or a key press fills far less.
const VOICED_SHARE = 0.6;
export const VOICED_MARGIN_DB = 10; // above the adaptive floor
const PRE_ROLL_MS = 500;
// dBFS; the floor starts here and never sinks below it, so capture that opens mid-word or on
// digital silence cannot set a floor far from the room's real noise.
const AMBIENT_FLOOR_DB = -65;
const FLOOR_FALL_SECONDS = 0.2;
// Fast enough to follow automatic gain rising through silence, slow enough that speech cannot.
const FLOOR_RISE_DB_PER_SECOND = 6;

export const levelDb = (rms: number) => 20 * Math.log10(Math.max(rms, 1e-5));
/** Returns the noise floor after `seconds` at `level`: falls fast, rises slowly, never below the room's. */
export const adaptFloor = (floor: number, level: number, seconds: number) =>
  Math.max(
    AMBIENT_FLOOR_DB,
    level < floor
      ? floor + (level - floor) * (1 - Math.exp(-seconds / FLOOR_FALL_SECONDS))
      : floor + Math.min(level - floor, FLOOR_RISE_DB_PER_SECOND * seconds),
  );

/** Returns a pure onset gate: no clock or timers, only the frames' sample positions. */
export function createOnsetGate(sampleRate: number): OnsetGate {
  const windowSamples = Math.round((WINDOW_MS * sampleRate) / 1000);
  const voicedNeeded = windowSamples * VOICED_SHARE;
  const preRollSamples = Math.round((PRE_ROLL_MS * sampleRate) / 1000);

  let floor = AMBIENT_FLOOR_DB;
  let captureStart: number | null = null;
  let armed = true;
  let voiced: Array<{ readonly start: number; readonly end: number }> = []; // in the window

  return {
    push({ rms, sample, samples }) {
      captureStart ??= sample;
      const end = sample + samples;
      const level = levelDb(rms);
      const isVoiced = level >= floor + VOICED_MARGIN_DB;
      floor = adaptFloor(floor, level, samples / sampleRate);
      if (!armed) return null;

      if (isVoiced) voiced.push({ start: sample, end });
      const windowStart = end - windowSamples;
      while (voiced.length > 0 && voiced[0]!.end <= windowStart) voiced.shift();
      let voicedSamples = 0;
      for (const frame of voiced) voicedSamples += frame.end - Math.max(frame.start, windowStart);
      if (voicedSamples < voicedNeeded) return null;

      const onsetSample = voiced[0]!.start;
      armed = false;
      voiced = [];
      return { onsetSample, preRollStart: Math.max(captureStart, onsetSample - preRollSamples) };
    },
    rearm() {
      armed = true;
    },
    reset() {
      voiced = [];
    },
    get floor() {
      return floor;
    },
  };
}
