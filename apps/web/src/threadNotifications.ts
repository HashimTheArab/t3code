import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { SpeechCue } from "@t3tools/client-runtime/voice-conversation";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import completionUrl from "./assets/notification-completion.mp3";
import inputUrl from "./assets/notification-input.mp3";

type NotificationMode = ClientSettings["notificationMode"];
export const NOTIFICATION_MODE_LABELS = {
  off: msg("Off", { $context: "notification setting, no notifications or sound" }),
  notifications: msg("Notifications only"),
  sound: msg("Sound only"),
  "notifications-and-sound": msg("Notifications with sound"),
} satisfies Record<NotificationMode, string>;

export function hasNotificationSound(mode: NotificationMode) {
  return mode === "sound" || mode === "notifications-and-sound";
}

export function hasDesktopNotifications(mode: NotificationMode) {
  return mode === "notifications" || mode === "notifications-and-sound";
}

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/** Windows drops toast notifications with the 73-character environment/thread tag. */
export function threadNotificationTag(environmentId: EnvironmentId, threadId: ThreadId): string {
  const key = `${environmentId}:${threadId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

let originalFavicon: HTMLLinkElement | undefined;
let badgeFavicon: HTMLLinkElement | undefined;

export function setNotificationBadge(count: number) {
  const bridge = window.desktopBridge;
  let image: string | null = null;
  if (count > 0 && (!bridge || bridge.getClientPlatform() === "win32")) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d");
    if (context) {
      context.fillStyle = "#e5484d";
      context.beginPath();
      context.arc(32, 32, 28, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = "white";
      context.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(count > 9 ? "9+" : String(count), 32, 34);
      image = canvas.toDataURL("image/png");
    }
  }
  if (!bridge) {
    if (image) {
      if (!badgeFavicon) {
        originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
        badgeFavicon = document.createElement("link");
        badgeFavicon.rel = "icon";
        badgeFavicon.type = "image/png";
        badgeFavicon.sizes.value = "64x64";
        originalFavicon?.remove();
        document.head.append(badgeFavicon);
      }
      badgeFavicon.href = image;
    } else if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
  }
  void bridge?.setNotificationBadge({ count, image }).catch(() => undefined);
}

let audioContext: AudioContext | undefined;
const buffers = new Map<string, Promise<AudioBuffer>>();
/** When each sound's current playback ends, on the audio context's clock. */
const playingUntil = new Map<string, number>();

function loadNotificationBuffer(context: AudioContext, url: string): Promise<AudioBuffer> {
  let buffer = buffers.get(url);
  if (!buffer) {
    buffer = fetch(url)
      .then((response) => response.arrayBuffer())
      .then((data) => context.decodeAudioData(data))
      .catch((error: unknown) => {
        buffers.delete(url);
        throw error;
      });
    buffers.set(url, buffer);
  }
  return buffer;
}

/** Called from a gesture so browsers allow later background playback. */
export function unlockNotificationAudio() {
  const firstUnlock = audioContext === undefined;
  audioContext ??= new AudioContext();
  void audioContext.resume().catch(() => undefined);
  if (!firstUnlock) return;
  // Fetch and decode during interaction so the first alert is ready when the thread finishes.
  for (const url of [completionUrl, inputUrl]) {
    void loadNotificationBuffer(audioContext, url).catch(() => undefined);
  }
}

/** The context `unlockNotificationAudio` primed, if it ran; rendered voices share it. */
export const notificationAudioContext = () => audioContext;

// Threads whose conversation cues replace their ordinary sounds; one voice owner per origin.
const conversationThreads = new Set<string>();

/** Skips the thread's ordinary sounds until the returned release runs. */
export function holdThreadSounds(thread: ScopedThreadRef): () => void {
  const key = threadKey(thread);
  conversationThreads.add(key);
  return () => conversationThreads.delete(key);
}

export const threadSoundsHeld = (thread: ScopedThreadRef) =>
  conversationThreads.has(threadKey(thread));

function startBuffer(context: AudioContext, buffer: AudioBuffer): AudioScheduledSourceNode {
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.start();
  return source;
}

export async function playNotificationSound(
  kind: "completion" | "input",
  shouldPlay: () => boolean,
) {
  if (!audioContext || audioContext.state !== "running") return;
  const context = audioContext;
  const url = kind === "completion" ? completionUrl : inputUrl;
  try {
    const decoded = await loadNotificationBuffer(context, url);
    if (!shouldPlay() || context.state !== "running") return;
    // Coalesce same-sound bursts after decode to avoid clipping; input and completion alerts keep separate slots.
    if (context.currentTime < (playingUntil.get(url) ?? 0)) return;
    startBuffer(context, decoded);
    playingUntil.set(url, context.currentTime + decoded.duration);
  } catch {
    // A failed load is retried on the next alert.
  }
}

// A notification sound's URL, or Hz per note for a tone.
const CUES = {
  done: completionUrl,
  "needs-you": inputUrl,
  sent: [880],
  screen: [660, 660],
  error: [440, 330],
  stopped: [523, 392],
  "talk-start": [523, 784], // rising: speak now
  "talk-end": [784, 523],
} satisfies Record<SpeechCue, string | number[]>;
const CUE_NOTE_SECONDS = 0.09;
const CUE_GAIN = 0.15;

function startTone(context: AudioContext, notes: ReadonlyArray<number>): AudioScheduledSourceNode {
  const start = context.currentTime;
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  gain.gain.setValueAtTime(0, start);
  notes.forEach((hz, index) => {
    const at = start + index * CUE_NOTE_SECONDS;
    oscillator.frequency.setValueAtTime(hz, at);
    // Short ramps keep each note from clicking.
    gain.gain.linearRampToValueAtTime(CUE_GAIN, at + 0.01);
    gain.gain.linearRampToValueAtTime(0, at + CUE_NOTE_SECONDS);
  });
  oscillator.connect(gain).connect(context.destination);
  oscillator.start(start);
  oscillator.stop(start + notes.length * CUE_NOTE_SECONDS);
  return oscillator;
}

/** Plays a conversation cue on the notification context; settles when it ends or `signal` aborts. */
export async function playConversationCue(kind: SpeechCue, signal: AbortSignal): Promise<void> {
  const context = audioContext;
  if (!context || context.state !== "running" || signal.aborted) return;
  let stop = () => {};
  let abort = () => {};
  const aborted = new Promise<null>((resolve) => {
    abort = () => {
      stop();
      resolve(null);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const cue = CUES[kind];
    let source: AudioScheduledSourceNode;
    if (typeof cue === "string") {
      // The shared buffer load keeps going for later sounds; only this cue's wait ends.
      const decoded = await Promise.race([
        loadNotificationBuffer(context, cue).catch(() => null),
        aborted,
      ]);
      if (decoded === null || signal.aborted || context.state !== "running") return;
      source = startBuffer(context, decoded);
    } else {
      source = startTone(context, cue);
    }
    stop = () => {
      source.onended = null;
      source.stop();
    };
    await Promise.race([
      aborted,
      new Promise<void>((resolve) => {
        source.onended = () => resolve();
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
