import { type EnergyFrame, FLOOR_FALL_SECONDS, levelDb, VOICED_MARGIN_DB } from "./onset.ts";

/** A `speech` after an `end` withdraws that end. */
export type FallbackEvent =
  | { readonly kind: "speech" }
  | { readonly kind: "end"; readonly endSample: number; readonly voicedMs: number };

/** Ends utterances no server endpointer hears, from energy alone; deliberately coarse. */
export interface FallbackEndpoint {
  push(frame: EnergyFrame): FallbackEvent | null;
}

// Longer than the server's ~700 ms: a late end costs a pause, a mid-word one costs the words.
const HANGOVER_MS = 1_200;
const CONFIRM_MS = 250; // sustained level that confirms speech, as Silero's speech-start does
const CONFIRM_GAP_MS = 100; // a dip this short (a plosive's closure) keeps a run going

/**
 * Returns a pure endpoint over frames from `fromSample`, seeded with the onset gate's floor in
 * dBFS. Its floor only falls, so noise that never drops below the margin runs to the utterance cap.
 */
export function createFallbackEndpoint(
  sampleRate: number,
  fromSample: number,
  floorDb: number,
): FallbackEndpoint {
  const samplesOf = (ms: number) => Math.round((ms * sampleRate) / 1000);
  const hangover = samplesOf(HANGOVER_MS);
  const confirm = samplesOf(CONFIRM_MS);
  const confirmGap = samplesOf(CONFIRM_GAP_MS);
  let floor = floorDb;
  let lastVoiced = fromSample; // end of the last voiced frame
  let run = 0; // voiced samples in the current run
  let voiced = 0;
  let state: "listening" | "speaking" | "ended" = "listening";

  return {
    push({ rms, sample, samples }) {
      const level = levelDb(rms);
      const isVoiced = level >= floor + VOICED_MARGIN_DB;
      if (level < floor)
        floor += (level - floor) * (1 - Math.exp(-samples / sampleRate / FLOOR_FALL_SECONDS));
      const end = sample + samples;
      if (isVoiced) {
        if (sample - lastVoiced > confirmGap) run = 0;
        run += samples;
        voiced += samples;
        lastVoiced = end;
        if (state === "speaking" || run < confirm) return null;
        state = "speaking";
        return { kind: "speech" };
      }
      if (state === "ended" || end - lastVoiced < hangover) return null;
      state = "ended";
      return {
        kind: "end",
        endSample: lastVoiced,
        voicedMs: Math.round((voiced * 1000) / sampleRate),
      };
    },
  };
}
