import { type EnergyFrame, adaptFloor, levelDb, VOICED_MARGIN_DB } from "./onset.ts";

/** `speech` is the confirmed onset, reported once; `resume` is any voice after an `end`, withdrawing it. */
export type FallbackEvent =
  | { readonly kind: "speech" }
  | { readonly kind: "resume" }
  | { readonly kind: "end"; readonly endSample: number; readonly voicedMs: number };

/** Ends utterances no server endpointer hears, from energy alone; deliberately coarse. */
export interface FallbackEndpoint {
  push(frame: EnergyFrame): FallbackEvent | null;
  readonly voicedMs: number; // voiced audio pushed so far
}

// Longer than the server's ~700 ms: a late end costs a pause, a mid-word one costs the words.
const HANGOVER_MS = 1_200;
const CONFIRM_MS = 250; // sustained level that confirms speech, as Silero's speech-start does
const CONFIRM_GAP_MS = 100; // a dip this short (a plosive's closure) keeps a run going

/**
 * Pure; its floor adapts as the gate's but never above the seed, so speech cannot raise it and
 * noise that never drops below the margin runs to the utterance cap.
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
  let confirmed = false;
  let ended = false;
  const voicedMs = () => Math.round((voiced * 1000) / sampleRate);

  return {
    push({ rms, sample, samples }) {
      const level = levelDb(rms);
      const isVoiced = level >= floor + VOICED_MARGIN_DB;
      floor = Math.min(floorDb, adaptFloor(floor, level, samples / sampleRate));
      const end = sample + samples;
      if (isVoiced) {
        if (sample - lastVoiced > confirmGap) run = 0;
        run += samples;
        voiced += samples;
        lastVoiced = end;
        if (ended) {
          ended = false;
          return { kind: "resume" };
        }
        if (confirmed || run < confirm) return null;
        confirmed = true;
        return { kind: "speech" };
      }
      if (ended || end - lastVoiced < hangover) return null;
      ended = true;
      return {
        kind: "end",
        endSample: lastVoiced,
        voicedMs: voicedMs(),
      };
    },
    get voicedMs() {
      return voicedMs();
    },
  };
}
