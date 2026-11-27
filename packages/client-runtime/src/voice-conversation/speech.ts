import type { RunId } from "@t3tools/contracts";
import { readAloudLead, splitReadAloudText } from "@t3tools/shared/readAloud";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { requestAnnouncement, type VoiceThreadEvent } from "./events.ts";

export type SpeechCue =
  | "sent"
  | "needs-you"
  | "screen"
  | "done"
  | "error"
  | "stopped"
  | "talk-start" // a global Talk press opens the microphone
  | "talk-end"; // ...and the next one sealed it

/** A null `id` asks for the output's best installed voice for `language`. */
export interface SpeechVoice {
  readonly id: string | null;
  readonly language: string;
  readonly reply?: true; // agent text, which a reply voice such as ElevenLabs may speak
}

/** Where speech and cues play; each call settles when its sound ends or `signal` aborts, and rejects, never throws. */
interface SpeechOutputBase {
  speak(
    segment: string,
    options: {
      readonly voice: SpeechVoice;
      readonly rate: number;
      readonly signal: AbortSignal;
      /** When the segment's audio starts; `latencyMs`: the output device's, where it is known. */
      readonly onStart?: (latencyMs?: number) => void;
    },
  ): Promise<void>;
  cue(kind: SpeechCue, options: { readonly signal: AbortSignal }): Promise<void>;
  close?(): void; // the conversation ended: release what stays open between segments
}

export type SpeechOutput =
  | (SpeechOutputBase & { readonly kind: "device" }) // installed system voices
  | RenderedSpeechOutput;

/** A voice synthesized to PCM and played in the page, inside the browser's echo reference. */
export interface RenderedSpeechOutput extends SpeechOutputBase, Pick<PcmPlayer, "duck" | "heard"> {
  readonly kind: "rendered";
  rendersNext(voice: SpeechVoice): boolean; // false: the sound goes to a device voice
}

export const PCM_SAMPLE_RATE = 24_000; // rendered voices deliver mono PCM16 at this rate

/** Synthesizes one segment, streaming its audio; stops producing once `signal` aborts. */
export interface PcmSource {
  stream(
    segment: string,
    options: { readonly voice: SpeechVoice; readonly rate: number; readonly signal: AbortSignal },
  ): AsyncIterable<Int16Array>;
  close?(): void;
}

/** The page's one output for rendered audio; a new segment replaces the one playing. */
export interface PcmPlayer {
  /**
   * Settles once the last chunk played; rejects when `signal` aborts or the chunks fail. `open`
   * runs inside playback; its signal also aborts when another segment replaces this one.
   */
  play(
    open: (signal: AbortSignal) => AsyncIterable<Int16Array>,
    options: { readonly signal: AbortSignal; readonly onStart?: (latencyMs?: number) => void },
  ): Promise<void>;
  /** Lowers or restores the volume of what plays now and later, without a gap. */
  duck(on: boolean): void;
  playedMs(): number; // the current or last segment's audio that reached the output so far
  /** Share of the current or last segment heard so far, 0 to 1; undefined until its length is known. */
  heard(): number | undefined;
}

/** Returns a rendered voice: `source` synthesizes each segment and `player` plays it. */
export function createRenderedSpeechOutput(deps: {
  readonly source: PcmSource;
  readonly player: PcmPlayer;
  readonly cue: SpeechOutputBase["cue"];
}): RenderedSpeechOutput & Pick<PcmPlayer, "playedMs"> {
  const { source, player } = deps;
  return {
    kind: "rendered",
    speak: (segment, { voice, rate, signal, onStart }) =>
      player.play((sourceSignal) => source.stream(segment, { voice, rate, signal: sourceSignal }), {
        signal,
        ...(onStart ? { onStart } : {}),
      }),
    cue: deps.cue,
    duck: (on) => player.duck(on),
    playedMs: () => player.playedMs(),
    heard: () => player.heard(),
    rendersNext: () => true,
    ...(source.close ? { close: () => source.close?.() } : {}),
  };
}

/**
 * Speaks through `rendered` until its first failure, then through `device` for good, reporting the
 * failure once. A segment that failed before any of it was heard is spoken again by `device`;
 * otherwise the failure stands, so the queue keeps the rendered cut and nothing is repeated.
 * A rendered `device` still ducks and reports what was heard of the sounds it takes.
 */
export function createFallbackSpeechOutput(deps: {
  readonly rendered: ReturnType<typeof createRenderedSpeechOutput>;
  readonly device: SpeechOutput;
  /** Whether `rendered` takes this sound; the rest go to `device` without falling back. */
  renders(voice: SpeechVoice): boolean;
  onFallback(error: unknown): void;
}): RenderedSpeechOutput {
  let fallen = false;
  let last: "rendered" | "device" = "device";
  const inner = deps.device.kind === "rendered" ? deps.device : null;
  const rendersNext = (voice: SpeechVoice) => !fallen && deps.renders(voice);
  return {
    kind: "rendered",
    async speak(segment, options) {
      const { onStart } = options;
      let started = false; // a replay after a scheduled but unheard frame must not start twice
      const once = {
        ...options,
        onStart: (latencyMs?: number) => {
          if (started) return;
          started = true;
          onStart?.(latencyMs);
        },
      };
      if (!rendersNext(options.voice)) {
        last = "device";
        return deps.device.speak(segment, once);
      }
      last = "rendered";
      try {
        return await deps.rendered.speak(segment, once);
      } catch (error) {
        if (options.signal.aborted) throw error;
        fallen = true;
        deps.onFallback(error);
        if (deps.rendered.playedMs() > 0) throw error;
        last = "device";
        return deps.device.speak(segment, once);
      }
    },
    cue: (kind, options) => deps.device.cue(kind, options),
    duck(on) {
      deps.rendered.duck(on);
      inner?.duck(on);
    },
    heard: () => (last === "rendered" ? deps.rendered.heard() : inner?.heard()),
    rendersNext: (voice) => rendersNext(voice) || (inner?.rendersNext(voice) ?? false),
    close() {
      deps.rendered.close?.();
      deps.device.close?.();
    },
  };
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

/** One clause of a front model's reply, reported back as it plays. */
export interface SpeechClause {
  readonly text: string;
  audio(latencyMs?: number): void;
  /**
   * Once, however it leaves the queue. `reached`: its sound ended on its own, or Voice off turned
   * replies into captions only, so the user reads it instead.
   */
  done(reached: boolean, heard?: number): void; // heard: share of a rendered cut's audio, 0 to 1
}

type Item =
  | {
      readonly kind: "cue";
      readonly cue: SpeechCue;
      readonly key?: string;
      readonly boundary?: true; // plays first, past any hold: it confirms a press outside capture
    }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "clause"; readonly clause: SpeechClause }
  | { readonly kind: "phrase"; readonly text: string } // fixed copy in the UI language
  | { readonly kind: "announce"; readonly key: string };

// A missing end event must not hold the queue (and a half-duplex microphone) forever. The pace
// allows CJK voices, which speak about four code points a second at rate 1.
const WATCHDOG_MS = 5_000;
const WATCHDOG_MS_PER_CODE_POINT = 400;
// A rendered voice may still be loading its model when the first sound waits on it; it bounds
// that wait itself, and the watchdog restarts once the audio begins.
const RENDERED_START_MS = 45_000;

// A pending request's cue or announcement, or a fixed phrase, which Repeat and Read more keep.
const isAlert = (item: Item) =>
  item.kind === "phrase" ||
  ((item.kind === "cue" || item.kind === "announce") && item.key !== undefined);
const isAgentText = (item: Item) => item.kind === "text" || item.kind === "clause";

export type SpeechQueue = ReturnType<typeof createSpeechQueue>;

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
  let playing: {
    readonly item: Item;
    audible: boolean; // its audio started
    settle(played: boolean): void;
  } | null = null;
  let held: boolean | "reply" = false;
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

  const voiceOf = (item: Item, agent: SpeechVoice): SpeechVoice =>
    isAgentText(item)
      ? { id: agent.id, language: agent.language, reply: true }
      : { id: null, language: deps.uiLocale() };
  // Plays in the page, where it can be ducked; cues never do.
  const renders = (item: Item) =>
    item.kind !== "cue" &&
    deps.output.kind === "rendered" &&
    deps.output.rendersNext(voiceOf(item, deps.voice()));

  function sound(
    item: Item,
    signal: AbortSignal,
    watch: (ms: number) => void,
    rendered: boolean,
    audible: () => void,
  ) {
    if (item.kind === "cue") {
      watch(WATCHDOG_MS);
      return deps.output.cue(item.cue, { signal });
    }
    const agent = deps.voice();
    const text =
      item.kind === "clause"
        ? item.clause.text
        : item.kind === "announce"
          ? requestAnnouncement(deps.requestSummary(item.key) ?? null, translate)
          : item.text;
    const voice = voiceOf(item, agent);
    const ms = WATCHDOG_MS + (Array.from(text).length * WATCHDOG_MS_PER_CODE_POINT) / agent.rate;
    watch(rendered ? RENDERED_START_MS + ms : ms);
    const onStart =
      item.kind === "clause" || rendered
        ? {
            onStart: (latencyMs?: number) => {
              if (rendered) watch(ms);
              audible();
              if (item.kind === "clause") item.clause.audio(latencyMs);
            },
          }
        : {};
    return deps.output.speak(text, { voice, rate: agent.rate, signal, ...onStart });
  }

  // Every way out of the queue reports a clause, so its owner never waits on it.
  function drop(removed: (item: Item) => boolean, reached = false) {
    const gone = queue.filter(removed);
    queue = queue.filter((item) => !removed(item));
    if (playing !== null && removed(playing.item)) playing.settle(reached);
    for (const item of gone) if (item.kind === "clause") item.clause.done(reached);
  }

  // Returns whether a sound started.
  function pump(): boolean {
    if (ended || playing !== null) return false;
    const at = queue.findIndex(
      (item) =>
        (item.kind === "cue" && item.boundary === true) ||
        held === false ||
        (held === "reply" && isAgentText(item)),
    );
    if (at < 0) return false;
    const item = queue.splice(at, 1)[0]!;
    const abort = new AbortController();
    let unwatch = () => {};
    const rendered = renders(item);
    const entry = {
      item,
      audible: false,
      settle(played: boolean) {
        if (playing !== entry) return;
        const output = deps.output;
        const heard = !played && output.kind === "rendered" ? output.heard() : undefined;
        unwatch();
        abort.abort();
        playing = null;
        if (item.kind === "clause") item.clause.done(played, heard);
        if (!pump()) deps.onChange();
      },
    };
    playing = entry;
    deps.onChange(); // a half-duplex microphone closes before the sound starts
    const watch = (ms: number) => {
      if (playing !== entry) return;
      unwatch();
      unwatch = deps.timer(ms, () => entry.settle(false));
    };
    sound(item, abort.signal, watch, rendered, () => (entry.audible = true)).then(
      () => entry.settle(true),
      () => entry.settle(false),
    );
    return true;
  }

  function stop() {
    drop(() => true);
  }

  function replay(texts: ReadonlyArray<string>) {
    if (voiceOff) return;
    drop((item) => !isAlert(item));
    queue.push(...texts.flatMap(spoken));
    pump();
  }

  return {
    get playing() {
      return playing !== null;
    },
    /** Audio rendered in the page is being heard, so it can be ducked rather than stopped. */
    get rendering() {
      // Asked again: a rendered sound that failed before it was heard goes on in a device voice.
      return playing?.audible === true && renders(playing.item);
    },
    /** Lowers or restores rendered audio, now and for what plays next. */
    duck(on: boolean) {
      if (deps.output.kind === "rendered") deps.output.duck(on);
    },
    state(): SpeechState {
      return {
        speaking: playing !== null && playing.item.kind !== "cue",
        replyReady: held === true && queue.some(isAgentText),
        caption: reply?.leads.join("\n") || null,
        more: (reply?.rest.length ?? 0) > 0,
        voiceOff,
      };
    },
    /** Returns a barge-in that drops only what is playing or queued now, keeping queued alerts. */
    interruption() {
      const items = new Set(queue.filter((item) => !isAlert(item)));
      if (playing !== null) items.add(playing.item);
      return () => drop((item) => items.has(item));
    },
    /**
     * Only a boundary cue starts while held, and under `reply` agent text too, so a ducked reply
     * goes on past phrases and cues, which wait; a sound already playing finishes.
     */
    hold(next: boolean | "reply") {
      if (held === next) return;
      held = next;
      pump();
    },
    events(events: ReadonlyArray<VoiceThreadEvent>) {
      const leads = new Map<string, ReturnType<typeof readAloudLead>>();
      for (const event of events) {
        if (event.kind !== "answer" || played.has(`answer:${event.itemId}`)) continue;
        leads.set(
          event.itemId,
          readAloudLead(event.text, {
            code: translate(msg("Code is on screen.")),
            hash: translate(msg("a hash", { $context: "spoken in place of a hex identifier" })),
          }),
        );
      }
      // A run whose answer is read aloud needs no done cue first: its first word says it.
      const speaks = (runId: RunId) =>
        events.some(
          (event) =>
            event.kind === "answer" &&
            event.runId === runId &&
            spoken(leads.get(event.itemId)?.lead ?? "").length > 0,
        );
      for (const event of events) {
        if (event.kind === "answer") {
          if (once(`run:${event.runId}`) && !speaks(event.runId))
            queue.push({ kind: "cue", cue: "done" });
          const read = leads.get(event.itemId);
          if (read === undefined || !once(`answer:${event.itemId}`)) continue;
          if (reply?.runId !== event.runId) reply = { runId: event.runId, leads: [], rest: [] };
          const { lead, remainder } = read;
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
          drop(
            (item) => (item.kind === "cue" || item.kind === "announce") && item.key === event.key,
          );
        }
      }
      pump();
    },
    sent() {
      queue.push({ kind: "cue", cue: "sent" });
      pump();
    },
    /** Ahead of everything queued and past a hold; Stop audio drops it like any sound. */
    boundary(cue: SpeechCue) {
      queue.unshift({ kind: "cue", cue, boundary: true });
      pump();
    },
    /** False, queueing nothing, under Voice off or once ended. */
    clause(clause: SpeechClause): boolean {
      if (voiceOff || ended) return false;
      queue.push({ kind: "clause", clause });
      pump();
      return true;
    },
    phrase(text: string) {
      if (voiceOff) return;
      queue.push({ kind: "phrase", text });
      pump();
    },
    /** Drops `clauses` whether queued or playing. */
    cut(clauses: ReadonlySet<SpeechClause>) {
      drop((item) => item.kind === "clause" && clauses.has(item.clause));
    },
    /** Stop audio: aborts the sound and drops everything queued. */
    stop,
    repeat: () => replay(reply?.leads ?? []),
    readMore: () => replay(reply?.rest ?? []),
    /** Cues keep playing; agent text and announcements stop until it is turned back on. */
    voiceOff(off: boolean) {
      voiceOff = off;
      if (off) drop((item) => item.kind !== "cue", true);
    },
    end() {
      ended = true;
      stop();
      deps.output.close?.();
    },
  };
}
