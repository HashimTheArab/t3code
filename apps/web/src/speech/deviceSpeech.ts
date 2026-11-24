import type { SpeechOutput, SpeechVoice } from "@t3tools/client-runtime/voice-conversation";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import {
  holdThreadSounds,
  playConversationCue,
  unlockNotificationAudio,
} from "../threadNotifications";

export interface DeviceVoice {
  readonly id: string;
  readonly name: string;
  readonly language: string;
}

export type DeviceSpeechSupport =
  | { readonly captionsOnly: false; readonly voices: ReadonlyArray<DeviceVoice> }
  | { readonly captionsOnly: true; readonly notice: string };

// Chromium lists no voices until its first voiceschanged; an engine without voices never fires it.
const VOICES_WAIT_MS = 1_500;

const synthesis = () => (typeof speechSynthesis === "undefined" ? null : speechSynthesis);

// Voices with localService false send the text to a vendor; release 1 never uses them.
const installedVoices = (voices: ReadonlyArray<SpeechSynthesisVoice>) =>
  voices.filter((voice) => voice.localService);

const normalizeLanguage = (language: string) => language.replace(/_/g, "-").toLowerCase();

// Exact tag over the same primary language; an empty language matches every voice.
function languageScore(voice: SpeechSynthesisVoice, language: string) {
  const wanted = normalizeLanguage(language);
  if (!wanted) return 1;
  const actual = normalizeLanguage(voice.lang);
  if (actual === wanted) return 2;
  return actual.split("-")[0] === wanted.split("-")[0] ? 1 : 0;
}

// Apple names its downloadable voices Premium and Enhanced, and its Eloquence and novelty voices
// by these URIs; other platforms report nothing, so `default` breaks the tie.
function qualityScore(voice: SpeechSynthesisVoice) {
  const label = `${voice.voiceURI} ${voice.name}`;
  if (/premium/i.test(label)) return 3;
  if (/enhanced|natural|neural/i.test(label)) return 2;
  if (/com\.apple\.(eloquence|speech\.synthesis\.voice)\./i.test(voice.voiceURI)) return 0;
  return 1;
}

/** Returns the installed voice to speak with: the explicit one, else the best for the language. */
export function pickDeviceVoice(
  voices: ReadonlyArray<SpeechSynthesisVoice>,
  wanted: SpeechVoice,
): SpeechSynthesisVoice | null {
  const installed = installedVoices(voices);
  const explicit = installed.find((voice) => voice.voiceURI === wanted.id);
  if (explicit) return explicit;
  let best: SpeechSynthesisVoice | null = null;
  let bestScore = 0;
  for (const voice of installed) {
    const language = languageScore(voice, wanted.language);
    const score = language * 100 + qualityScore(voice) * 10 + (voice.default ? 1 : 0);
    if (language > 0 && score > bestScore) {
      best = voice;
      bestScore = score;
    }
  }
  return best;
}

function loadVoices(speech: SpeechSynthesis, signal: AbortSignal) {
  return new Promise<SpeechSynthesisVoice[]>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      speech.removeEventListener("voiceschanged", refresh);
      signal.removeEventListener("abort", abort);
    };
    const refresh = () => {
      const voices = speech.getVoices();
      if (voices.length === 0) return;
      cleanup();
      resolve(voices);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    const timeout = setTimeout(() => {
      cleanup();
      resolve([]);
    }, VOICES_WAIT_MS);
    speech.addEventListener("voiceschanged", refresh);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else refresh();
  });
}

function captionsOnlyNotice() {
  return /linux/i.test(globalThis.navigator?.platform ?? "")
    ? m(
        msg(
          "No on-device voice is installed, so replies show as captions. Install speech-dispatcher and espeak-ng, then restart to hear them.",
        ),
      )
    : m(
        msg(
          "No on-device voice is installed, so replies show as captions. Add a voice in your system's speech settings to hear them.",
        ),
      );
}

/** Returns the installed voices, or captions only with a notice naming what to install. */
export async function loadDeviceSpeech(signal: AbortSignal): Promise<DeviceSpeechSupport> {
  const speech = synthesis();
  const voices = speech === null ? [] : installedVoices(await loadVoices(speech, signal));
  if (voices.length === 0) return { captionsOnly: true, notice: captionsOnlyNotice() };
  return {
    captionsOnly: false,
    voices: voices.map((voice) => ({ id: voice.voiceURI, name: voice.name, language: voice.lang })),
  };
}

/**
 * Primes speech and the cue AudioContext and holds the thread's ordinary sounds; returns End.
 * Call inside the start gesture: replies arrive long after it, and browsers need activation.
 */
export function beginDeviceConversation(thread: ScopedThreadRef) {
  unlockNotificationAudio();
  const speech = synthesis();
  if (speech !== null) {
    const utterance = new SpeechSynthesisUtterance(" ");
    utterance.volume = 0;
    const voice = installedVoices(speech.getVoices())[0];
    if (voice) utterance.voice = voice;
    speech.speak(utterance);
  }
  return holdThreadSounds(thread);
}

/** System speech with installed voices; cues play on the notification AudioContext. */
export function createDeviceSpeechOutput(): SpeechOutput {
  return {
    kind: "device",
    async speak(segment, { voice, rate, signal }) {
      const speech = synthesis();
      if (speech === null) throw new Error("System speech is unavailable.");
      signal.throwIfAborted();
      const listed = speech.getVoices();
      const chosen = pickDeviceVoice(
        listed.length > 0 ? listed : await loadVoices(speech, signal),
        voice,
      );
      if (chosen === null) throw new Error(`No installed voice speaks ${voice.language}.`);
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const utterance = new SpeechSynthesisUtterance(segment);
        utterance.voice = chosen;
        utterance.lang = chosen.lang;
        utterance.rate = rate;
        const finish = (error?: unknown) => {
          signal.removeEventListener("abort", abort);
          utterance.onend = null;
          utterance.onerror = null;
          if (error === undefined) return resolve();
          speech.cancel();
          reject(error);
        };
        const abort = () => finish(signal.reason);
        utterance.onend = () => finish();
        utterance.onerror = (event) => finish(new Error(`System speech failed: ${event.error}`));
        signal.addEventListener("abort", abort, { once: true });
        if (speech.paused) speech.resume();
        speech.speak(utterance);
      });
    },
    cue: (kind, { signal }) => playConversationCue(kind, signal),
  };
}
