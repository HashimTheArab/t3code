import { SPEECH_SAMPLE_RATE, type SpeechStreamEvent } from "@t3tools/contracts";

export type EndpointerEvent = Extract<
  SpeechStreamEvent,
  { readonly type: "speech-start" | "endpoint" | "no-speech" }
>;

export const VAD_FRAME_SAMPLES = 512;
const FRAME_MS = (VAD_FRAME_SAMPLES / SPEECH_SAMPLE_RATE) * 1000;
const POSITIVE = 0.5;
const NEGATIVE = 0.35;
// 8 positive frames (256 ms) keep every confirmed utterance above the client's minimum voiced time.
const CONFIRM_POSITIVE_FRAMES = 8;
const CONFIRM_WINDOW_FRAMES = 16;
const HANGOVER_FRAMES = 22;
// Smart Turn trained on 200 ms of trailing silence; an unfinished thought may hold the pause to ~2 s.
const TURN_ASK_FRAMES = 6;
const UNFINISHED_HANGOVER_FRAMES = 62;
const END_PAD_SAMPLES = 3200;
const NO_SPEECH_FRAMES = 47;

/**
 * Turns in-order Silero frame probabilities into utterance events; emits nothing after endpoint or no-speech.
 * A pause's hangover is extended only between pushes, so a verdict never ends a turn earlier.
 */
export function createEndpointer() {
  let frame = 0;
  let done = false;
  let candidate: number[] | undefined; // positive frame indices; the first is the onset
  let speech:
    | {
        positives: number;
        silentFrom: number | undefined;
        askedPause?: number;
        extendedPause?: number;
      }
    | undefined;

  const score = (probability: number): EndpointerEvent | undefined => {
    const index = frame++;
    if (speech) {
      if (probability >= NEGATIVE) {
        speech.silentFrom = undefined;
        if (probability >= POSITIVE) speech.positives += 1;
        return;
      }
      speech.silentFrom ??= index;
      const hangover =
        speech.extendedPause === speech.silentFrom ? UNFINISHED_HANGOVER_FRAMES : HANGOVER_FRAMES;
      if (index - speech.silentFrom + 1 < hangover) return;
      done = true;
      return {
        type: "endpoint",
        endSample: speech.silentFrom * VAD_FRAME_SAMPLES + END_PAD_SAMPLES,
        voicedMs: speech.positives * FRAME_MS,
      };
    }
    if (candidate) {
      if (probability < NEGATIVE) candidate = undefined;
      else {
        if (probability >= POSITIVE) candidate.push(index);
        if (candidate.length >= CONFIRM_POSITIVE_FRAMES) {
          speech = { positives: candidate.length, silentFrom: undefined };
          const startSample = candidate[0]! * VAD_FRAME_SAMPLES;
          candidate = undefined;
          return { type: "speech-start", startSample };
        }
        // An expired window slides to its next onset so speech starting inside it is kept.
        if (index - candidate[0]! + 1 >= CONFIRM_WINDOW_FRAMES) {
          candidate.shift();
          if (candidate.length === 0 || candidate[0]! >= NO_SPEECH_FRAMES) candidate = undefined;
        }
      }
    } else if (probability >= POSITIVE && index < NO_SPEECH_FRAMES) {
      candidate = [index];
    }
    if (!candidate && index + 1 >= NO_SPEECH_FRAMES) {
      done = true;
      return { type: "no-speech" };
    }
  };

  return {
    get done() {
      return done;
    },
    push(probabilities: readonly number[]): EndpointerEvent[] {
      const events: EndpointerEvent[] = [];
      for (const probability of probabilities) {
        if (done) break;
        const event = score(probability);
        if (event) events.push(event);
      }
      return events;
    },
    /** The current pause's id the first time it is long enough to judge, else undefined. */
    askTurn(): number | undefined {
      if (done || speech?.silentFrom === undefined || speech.askedPause === speech.silentFrom)
        return;
      if (frame - speech.silentFrom < TURN_ASK_FRAMES) return;
      speech.askedPause = speech.silentFrom;
      return speech.silentFrom;
    },
    /** Holds that pause for an unfinished thought; ignored once speech resumed or the turn ended. */
    extend(pause: number) {
      if (!done && speech?.silentFrom === pause) speech.extendedPause = pause;
    },
  };
}
