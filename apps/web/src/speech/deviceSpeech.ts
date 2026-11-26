import type { SpeechOutput, SpeechVoice } from "@t3tools/client-runtime/voice-conversation";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import {
  holdThreadSounds,
  playConversationCue,
  unlockNotificationAudio,
} from "../threadNotifications";

// Chromium lists no voices until its first voiceschanged; an engine without voices never fires it.
const VOICES_WAIT_MS = 1_500;

const synthesis = () => (typeof speechSynthesis === "undefined" ? null : speechSynthesis);

// Voices with localService false send the text to a vendor; release 1 never uses them.
const installedVoices = (voices: ReadonlyArray<SpeechSynthesisVoice>) =>
  voices.filter((voice) => voice.localService);

export const normalizeLanguage = (language: string) => language.replace(/_/g, "-").toLowerCase();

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

// Playback and the start check share this, so every refusal to speak has a notice explaining it.
async function loadDeviceVoice(wanted: SpeechVoice, signal: AbortSignal) {
  const speech = synthesis();
  if (speech === null) {
    return {
      notice: m(
        msg(
          "This browser has no system speech, so replies show as captions. Use a browser that supports speech synthesis to hear them.",
        ),
      ),
    };
  }
  const voices = await loadVoices(speech, signal);
  const voice = pickDeviceVoice(voices, wanted);
  if (voice !== null) return { speech, voice };
  if (installedVoices(voices).length === 0) return { notice: captionsOnlyNotice() };
  return {
    notice: m(
      msg(
        "No on-device voice speaks the conversation's language, so replies show as captions. Add one in your system's speech settings to hear them.",
      ),
    ),
  };
}

/** Calls `onChange` with the installed voices now and on each engine change; returns unsubscribe. */
export function subscribeInstalledVoices(
  onChange: (voices: ReadonlyArray<SpeechSynthesisVoice>) => void,
): () => void {
  const speech = synthesis();
  if (speech === null) {
    onChange([]);
    return () => {};
  }
  const refresh = () => onChange(installedVoices(speech.getVoices()));
  speech.addEventListener("voiceschanged", refresh);
  refresh();
  return () => speech.removeEventListener("voiceschanged", refresh);
}

/** Returns null when an installed voice speaks `voice`, else the captions-only notice saying why. */
export async function loadCaptionsOnlyNotice(
  voice: SpeechVoice,
  signal: AbortSignal,
): Promise<string | null> {
  const device = await loadDeviceVoice(voice, signal);
  return "notice" in device ? device.notice : null;
}

/**
 * Primes speech and the cue AudioContext and holds the thread's ordinary sounds; returns End.
 * Call inside the start gesture: replies arrive long after it, and browsers need activation.
 */
export function beginDeviceConversation(thread: ScopedThreadRef) {
  unlockNotificationAudio();
  const speech = synthesis();
  // Without a listed installed voice the engine would pick its default, which may be a network one.
  const voice = speech === null ? undefined : installedVoices(speech.getVoices())[0];
  if (speech !== null && voice) {
    const utterance = new SpeechSynthesisUtterance(" ");
    utterance.volume = 0;
    utterance.voice = voice;
    speech.speak(utterance);
  }
  return holdThreadSounds(thread);
}

/**
 * System speech with installed voices; cues play on the notification AudioContext.
 * `onAudioStart` fires when the engine starts a segment's audio, not when it was queued.
 */
export function createDeviceSpeechOutput(onAudioStart: () => void = () => {}): SpeechOutput {
  return {
    kind: "device",
    async speak(segment, { voice, rate, signal, onStart }) {
      const device = await loadDeviceVoice(voice, signal);
      if ("notice" in device) throw new Error(device.notice);
      const { speech, voice: chosen } = device;
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const utterance = new SpeechSynthesisUtterance(segment);
        utterance.voice = chosen;
        utterance.lang = chosen.lang;
        utterance.rate = rate;
        const finish = (error?: unknown) => {
          signal.removeEventListener("abort", abort);
          utterance.onstart = null;
          utterance.onend = null;
          utterance.onerror = null;
          if (error === undefined) return resolve();
          speech.cancel();
          reject(error);
        };
        const abort = () => finish(signal.reason);
        // System speech reports no output latency.
        utterance.onstart = () => {
          onAudioStart();
          onStart?.();
        };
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
