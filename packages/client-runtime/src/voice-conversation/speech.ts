import type { RunId } from "@t3tools/contracts";
import { readAloudLead, splitReadAloudText } from "@t3tools/shared/readAloud";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { requestAnnouncement, type VoiceThreadEvent } from "./events.ts";

export type SpeechCue = "sent" | "needs-you" | "screen" | "done" | "error" | "stopped";

/** A null `id` asks for the output's best installed voice for `language`. */
export interface SpeechVoice {
  readonly id: string | null;
  readonly language: string;
}

/** Where speech and cues play; each call settles when its sound ends or `signal` aborts. */
export interface SpeechOutput {
  readonly kind: "device"; // installed system voices
  speak(
    segment: string,
    options: { readonly voice: SpeechVoice; readonly rate: number; readonly signal: AbortSignal },
  ): Promise<void>;
  cue(kind: SpeechCue, options: { readonly signal: AbortSignal }): Promise<void>;
}

export interface SpeechState {
  readonly speaking: boolean; // agent text or an announcement is playing
  readonly replyReady: boolean; // a reply waits for the user's utterance to end
  readonly caption: string | null; // the last reply's spoken lead
  readonly more: boolean; // the last reply has a remainder for Read more
  readonly voiceOff: boolean;
}

export interface SpeechDeps {
  readonly output: SpeechOutput;
  /** Voice for agent text: the chosen one, else one for the speech language. */
  voice(): SpeechVoice & { readonly rate: number };
  requestSummary(key: string): string | null | undefined; // undefined once the request is gone
  readonly translate?: MFunctionType;
}

type Item =
  | { readonly kind: "cue"; readonly cue: SpeechCue; readonly key?: string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "announce"; readonly key: string };

// A missing end event must not hold the queue (and a half-duplex microphone) forever.
const WATCHDOG_MS = 5_000;
const WATCHDOG_MS_PER_CODE_POINT = 150;

/** Plays one item at a time; `onChange` fires before a sound starts and after the queue drains. */
export function createSpeechQueue(
  deps: SpeechDeps & {
    uiLocale(): string;
    timer(ms: number, run: () => void): () => void;
    onChange(): void;
  },
) {
  const translate = deps.translate ?? mFallback;
  const played = new Set<string>();
  let queue: Item[] = [];
  let playing: { readonly item: Item; readonly abort: AbortController; unwatch(): void } | null =
    null;
  let held = false;
  let voiceOff = false;
  let ended = false;
  let reply: { readonly runId: RunId; leads: string[]; rest: string[] } | null = null;

  const once = (key: string) => {
    if (played.has(key)) return false;
    played.add(key);
    return true;
  };
  const spoken = (text: string): Item[] =>
    voiceOff || !text
      ? []
      : splitReadAloudText(text).map((chunk) => ({ kind: "text", text: chunk }));

  function sound(item: Item, signal: AbortSignal) {
    if (item.kind === "cue") {
      return { promise: deps.output.cue(item.cue, { signal }), ms: WATCHDOG_MS };
    }
    const agent = deps.voice();
    const text =
      item.kind === "text"
        ? item.text
        : requestAnnouncement(deps.requestSummary(item.key) ?? null, translate);
    const voice =
      item.kind === "text"
        ? { id: agent.id, language: agent.language }
        : { id: null, language: deps.uiLocale() };
    return {
      promise: deps.output.speak(text, { voice, rate: agent.rate, signal }),
      ms: WATCHDOG_MS + (Array.from(text).length * WATCHDOG_MS_PER_CODE_POINT) / agent.rate,
    };
  }

  // Returns whether a sound started.
  function pump(): boolean {
    while (!ended && !held && playing === null && queue.length > 0) {
      const item = queue.shift()!;
      if (item.kind === "announce" && deps.requestSummary(item.key) === undefined) continue;
      const abort = new AbortController();
      const entry = { item, abort, unwatch: () => {} };
      const settle = () => {
        if (playing !== entry) return;
        entry.unwatch();
        abort.abort();
        playing = null;
        if (!pump()) deps.onChange();
      };
      playing = entry;
      deps.onChange(); // a half-duplex microphone closes before the sound starts
      let started: ReturnType<typeof sound>;
      try {
        started = sound(item, abort.signal);
      } catch {
        playing = null;
        continue;
      }
      entry.unwatch = deps.timer(started.ms, settle);
      started.promise.then(settle, settle);
      return true;
    }
    return false;
  }

  function stop() {
    queue = [];
    const entry = playing;
    if (entry === null) return;
    entry.unwatch();
    entry.abort.abort();
    playing = null;
    deps.onChange();
  }

  function replay(texts: ReadonlyArray<string>) {
    if (voiceOff) return;
    stop();
    queue.push(...texts.flatMap(spoken));
    pump();
  }

  return {
    get playing() {
      return playing !== null;
    },
    state(): SpeechState {
      return {
        speaking: playing !== null && playing.item.kind !== "cue",
        replyReady: held && queue.some((item) => item.kind === "text"),
        caption: reply?.leads.join("\n") || null,
        more: (reply?.rest.length ?? 0) > 0,
        voiceOff,
      };
    },
    /** Nothing new starts while held; a sound already playing finishes. */
    hold(next: boolean) {
      if (held === next) return;
      held = next;
      pump();
    },
    events(events: ReadonlyArray<VoiceThreadEvent>) {
      for (const event of events) {
        if (event.kind === "answer") {
          if (once(`run:${event.runId}`)) queue.push({ kind: "cue", cue: "done" });
          if (!once(`answer:${event.itemId}`)) continue;
          if (reply?.runId !== event.runId) reply = { runId: event.runId, leads: [], rest: [] };
          const { lead, remainder } = readAloudLead(event.text, {
            code: translate(msg("Code is on screen.")),
            hash: translate(msg("a hash", { $context: "spoken in place of a hex identifier" })),
          });
          reply.leads.push(lead);
          if (remainder) reply.rest.push(remainder);
          queue.push(...spoken(lead));
        } else if (event.kind === "run-ended") {
          const cue = event.status === "failed" ? "error" : "stopped";
          if (once(`run:${event.runId}`)) queue.push({ kind: "cue", cue });
        } else if (event.kind === "screen") {
          if (once(`screen:${event.itemId}`)) queue.push({ kind: "cue", cue: "screen" });
        } else if (event.kind === "request") {
          if (!once(`request:${event.key}`)) continue;
          queue.push({ kind: "cue", cue: "needs-you", key: event.key });
          if (!voiceOff) queue.push({ kind: "announce", key: event.key });
        } else {
          queue = queue.filter((item) => item.kind === "text" || item.key !== event.key);
        }
      }
      pump();
    },
    sent(id: string) {
      if (once(`sent:${id}`)) queue.push({ kind: "cue", cue: "sent" });
      pump();
    },
    /** Stop audio and barge-in: aborts the sound and drops everything queued. */
    stop,
    repeat: () => replay(reply?.leads ?? []),
    readMore: () => replay(reply?.rest ?? []),
    /** Cues keep playing; agent text and announcements stop until it is turned back on. */
    voiceOff(off: boolean) {
      voiceOff = off;
      if (!off) return;
      queue = queue.filter((item) => item.kind === "cue");
      if (playing !== null && playing.item.kind !== "cue") {
        const rest = queue;
        stop();
        queue = rest;
        pump();
      }
    },
    end() {
      ended = true;
      stop();
    },
  };
}
