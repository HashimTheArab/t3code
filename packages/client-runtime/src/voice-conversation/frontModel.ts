import {
  appendFrontModelExchange,
  type CommandId,
  type FrontModelHistory,
  FrontModelUnavailable,
  type MessageId,
  SPOKEN_HEARD_MAX_CHARS,
  type ThreadId,
  VOICE_TRACE_MAX_MS,
  type VoiceSessionClientMessage,
  VoiceSessionError,
  type VoiceSessionEvent,
} from "@t3tools/contracts";
import { nextSpeechClause } from "@t3tools/shared/readAloud";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type {
  ConversationThreadView,
  SpokenRecoveryReason,
  SpokenSendLedger,
  SpokenSubmit,
  SpokenSubmitOutcome,
} from "./ledger.ts";
import type { SpeechClause, SpeechQueue } from "./speech.ts";
import { buildThreadStateBlock, type ThreadStateInput } from "./stateBlock.ts";

const DELEGATE_HOLD_MS = 1_500;
const FIRST_TEXT_MS = 4_000;

/** A front model that answers the user and hands back what should reach the thread's agent. */
export interface ConversationEngine {
  /** Opens a session seeded with `history`, which went to `historyDestination`; `on` gets its events in order. */
  open(
    history: FrontModelHistory,
    on: (event: VoiceSessionEvent) => void,
    historyDestination?: string,
  ): EngineLink;
  /** Records what the client refused, such as a delegate for an utterance it no longer awaits. */
  log(message: string, detail: Readonly<Record<string, unknown>>): void;
}

export interface EngineLink {
  /**
   * Settles once the server let the thread go: after `closed`, a refused start or a lost stream.
   * A refused start rejects with the server's `VoiceSessionError`.
   */
  readonly done: Promise<void>;
  /** Rejects with the server's refusal. */
  send(message: VoiceSessionClientMessage): Promise<void>;
  /** Sends `end`, or abandons a start still in flight; idempotent. */
  end(): void;
}

/** `engine-unavailable`: the connected server has no voice sessions and needs an update. */
export type FrontModelReason = FrontModelUnavailable | "engine-unavailable";

export interface FrontModelState {
  /** `failed` holds capture until Retry front model or Switch to direct relay. */
  readonly mode: "on" | "failed" | "direct";
  /** `releasing`: the server has not yet let the thread go. */
  readonly link: "releasing" | "connecting" | "ready" | null;
  readonly reply: string | null; // the awaited or last reply's text, for captions
  readonly replying: boolean; // Stop audio applies, even before the first clause or between two
  /** A rewrite that sends only on its Send tap; `id` is the utterance's. */
  readonly preview: { readonly id: string; readonly text: string; readonly heard: string } | null;
  /** Why the front model stopped or fell back, when the server said; Retry and Switch to direct relay clear it. */
  readonly reason: FrontModelReason | null;
}

interface Link {
  readonly session: EngineLink;
  status: "connecting" | "ready" | "releasing";
  chain: Promise<unknown>; // each message leaves once the one before settled
  input: ThreadStateInput | null; // the thread state last pushed
  pushed: string | null;
}

interface Turn {
  readonly id: string;
  readonly transcript: string;
  readonly sealedAt: number; // where the controller ended the capture: the trace's zero
  readonly transcriptAt: number;
  link: Link | null; // set once its utterance left
  replyId: string | null;
  text: string;
  queued: number; // reply text up to here went to the speech queue
  heard: number; // end of the contiguous prefix whose clauses reached the user
  readonly reached: Map<number, number>; // clauses that reached the user past `heard`, from → to
  readonly clauses: Set<SpeechClause>;
  firstDone: boolean; // the first clause left the queue, or none will play
  ended: boolean;
  cut: boolean;
  held: { readonly text: string | null; capped: boolean; readonly uncap: () => void } | null;
  preview: string | null;
  admitted: boolean;
  firstDelta?: number;
  firstClause?: number;
  firstAudio?: number;
  stopFirstText: () => void;
}

export interface FrontModelHost {
  readonly threadId: ThreadId;
  readonly engine: ConversationEngine;
  readonly ledger: SpokenSendLedger;
  readonly speech: SpeechQueue;
  readonly translate: MFunctionType | undefined;
  view(): ConversationThreadView;
  submit(input: SpokenSubmit, ready: () => boolean): Promise<SpokenSubmitOutcome>;
  ids(): { readonly messageId: MessageId; readonly commandId: CommandId };
  now(): number;
  timer(ms: number, run: () => void): () => void;
  capturing(): boolean; // capture is open and no lost connection holds it, so a turn may come
  ducked(): boolean; // an onset not yet confirmed or dismissed, or talk-over not yet decided
  rerouted(): void; // hand-offs now go elsewhere, so speech already under way must not follow
  changed(): void;
}

const sameInput = (a: ThreadStateInput | null, b: ThreadStateInput) =>
  a !== null &&
  a.projection === b.projection &&
  a.pendingRequest === b.pendingRequest &&
  a.requests.onScreen === b.requests.onScreen &&
  a.requests.secret === b.requests.secret &&
  a.projectTerms === b.projectTerms;

const isVoiceSessionError = Schema.is(VoiceSessionError);
const isUnavailable = Schema.is(FrontModelUnavailable);
// The account ran out or signed out: speech can still go to the agent directly.
const isAccountLoss = (reason: FrontModelReason): reason is "usage-limit" | "auth-failed" =>
  reason === "usage-limit" || reason === "auth-failed";

// Where `share` of the clause's audio reaches in its text, back to a word's end: an estimate that
// never claims a word half heard.
function heardUpTo(text: string, from: number, to: number, share: number) {
  const at = from + Math.floor(share * (to - from));
  if (at >= to || /\s/u.test(text[at]!)) return at;
  for (let index = at - 1; index > from; index--) if (/\s/u.test(text[index]!)) return index;
  return from;
}

function traceMs(at: number | undefined, from: number): number | undefined {
  if (at === undefined) return undefined;
  const ms = Math.round(at - from);
  return ms >= 0 && ms <= VOICE_TRACE_MAX_MS ? ms : undefined;
}

/**
 * A conversation's engine path: hands each transcript to the front model, speaks its reply, and
 * sends through the ledger only a delegate for the utterance it still awaits.
 */
export function createFrontModel(host: FrontModelHost) {
  const { threadId, ledger, speech } = host;
  const translate = host.translate ?? mFallback;
  let mode: FrontModelState["mode"] = "on";
  let reason: FrontModelReason | null = null;
  let link: Link | null = null;
  let turn: Turn | null = null;
  let reply: string | null = null;
  let history: FrontModelHistory = [];
  let historyDestination: string | undefined; // where `history` was produced
  let nextId = 0;
  let standing = false; // capture closed: the server was told, or is told once ready
  let stepping = false;
  let again = false;

  // Its reply may have sounded like the message was passed on.
  const correct = (kind: "unsent" | "uncertain") =>
    speech.phrase(
      kind === "unsent"
        ? translate(msg("That didn't send."))
        : translate(msg("Not sure that sent; check the screen.")),
    );

  // A released link sends nothing more, so a message queued behind its end is refused here.
  function send(target: Link, message: VoiceSessionClientMessage): Promise<void> {
    const sent = target.chain.then(() =>
      target.status === "releasing"
        ? Promise.reject(new Error("voice session released"))
        : target.session.send(message),
    );
    target.chain = sent.catch(() => undefined);
    return sent;
  }

  function release(target: Link) {
    if (target.status === "releasing") return;
    target.status = "releasing";
    target.session.end();
  }

  function open() {
    let opened: Link | null = null;
    const session = host.engine.open(
      history,
      (event) => {
        if (opened !== null) onEvent(opened, event);
      },
      history.length === 0 ? undefined : historyDestination,
    );
    const created: Link = {
      session,
      status: "connecting",
      chain: Promise.resolve(),
      input: null,
      pushed: null,
    };
    opened = created;
    link = created;
    const gone = (error?: unknown) => {
      if (link !== created) return;
      link = null;
      // Only our own end or an idle close is expected; a refused start or lost stream fails.
      if (created.status !== "releasing") {
        const code = isVoiceSessionError(error) ? error.code : undefined;
        stop(
          code === "engine-unavailable" || (code !== undefined && isUnavailable(code))
            ? code
            : null,
        );
      }
      host.changed();
    };
    session.done.then(() => gone(), gone);
  }

  // Direct relay and the front model are two destinations: switching between them reroutes.
  function setMode(next: FrontModelState["mode"]) {
    const rerouted = (mode === "direct") !== (next === "direct");
    mode = next;
    if (rerouted) host.rerouted();
  }

  // Rebuilt whole from the thread; a passing clock alone is no change.
  function pushContext(target: Link) {
    const input = host.view().state;
    if (input === undefined || sameInput(target.input, input)) return;
    target.input = input;
    const block = buildThreadStateBlock(input);
    if (block === target.pushed) return;
    target.pushed = block;
    send(target, { type: "context", stateBlock: block }).catch((error: unknown) =>
      host.engine.log("voice context refused", { error: String(error) }),
    );
  }

  // `corrected`: none is due, since the same change spoke one or the user cut the turn.
  function addRow(text: string, reason: SpokenRecoveryReason, corrected = false) {
    ledger.send(threadId, {
      text,
      messageId: host.ids().messageId,
      withheld: reason,
      ...(corrected ? {} : { onFailed: correct }),
      submit: () => Promise.resolve({ kind: "unsent", reason }),
    });
  }

  // The only send: once per accepted delegate, at release or on the preview's Send.
  function admit(entry: Turn, text: string) {
    entry.admitted = true;
    const ids = host.ids();
    const heard = text === entry.transcript ? undefined : entry.transcript;
    ledger.send(threadId, {
      text,
      ...(heard === undefined ? {} : { heard }),
      messageId: ids.messageId,
      onFailed: correct,
      submit: (ready) =>
        host.submit(
          { threadId, text, ...ids, ...(heard === undefined ? {} : { spokenHeard: heard }) },
          ready,
        ),
    });
  }

  // Advances `heard` over every clause that reached the user without a gap before it.
  function reach(entry: Turn, from: number, to: number) {
    entry.reached.set(from, to);
    for (let next = entry.reached.get(entry.heard); next !== undefined;) {
      entry.reached.delete(entry.heard);
      entry.heard = next;
      next = entry.reached.get(entry.heard);
    }
  }

  function queueClauses(entry: Turn, final: boolean) {
    for (
      let next = nextSpeechClause(entry.text, entry.queued, final);
      next !== null;
      next = nextSpeechClause(entry.text, entry.queued, final)
    ) {
      const from = entry.queued;
      const to = next.end;
      entry.queued = to;
      entry.firstClause ??= host.now();
      if (next.speech === "") {
        reach(entry, from, to); // nothing to say
        continue;
      }
      const clause: SpeechClause = {
        text: next.speech,
        audio(latencyMs) {
          entry.firstAudio ??= host.now() + (latencyMs ?? 0);
        },
        done(reached, heard) {
          entry.clauses.delete(clause);
          entry.firstDone = true;
          // A clause that failed or was dropped freezes what was heard; captions go on.
          if (reached) reach(entry, from, to);
          else if (heard !== undefined && entry.heard === from)
            entry.heard = heardUpTo(entry.text, from, to, heard);
          host.changed();
        },
      };
      entry.clauses.add(clause);
      if (!speech.clause(clause)) {
        entry.clauses.delete(clause);
        entry.firstDone = true;
        // Captions only: what Voice off shows is what the user gets.
        if (speech.state().voiceOff) reach(entry, from, to);
      }
    }
  }

  function trace(entry: Turn) {
    const target = entry.link;
    if (target === null || target !== link || target.status !== "ready") return;
    const marks: Record<string, number> = {};
    for (const [key, at] of [
      ["transcriptMs", entry.transcriptAt],
      ["firstDeltaMs", entry.firstDelta],
      ["firstClauseMs", entry.firstClause],
      ["firstAudioMs", entry.firstAudio],
    ] as const) {
      const ms = traceMs(at, entry.sealedAt);
      if (ms !== undefined) marks[key] = ms;
    }
    send(target, { type: "trace", utteranceId: entry.id, ...marks }).catch(() => undefined);
  }

  // Once the reply ended, played out and its delegate was decided, or at a cut. A reply not heard
  // whole is kept, and told to the engine, at what was heard, so both sides settle it alike.
  function settle(entry: Turn) {
    if (turn !== entry) return;
    if (!entry.cut && (!entry.ended || entry.clauses.size > 0 || entry.held || entry.preview))
      return;
    turn = null;
    entry.stopFirstText();
    const target = entry.link;
    if (target !== null) {
      // Under Voice off the caption also shows the tail no clause boundary has closed yet.
      const heard =
        speech.state().voiceOff && entry.heard === entry.queued ? entry.text.length : entry.heard;
      const whole =
        entry.ended && entry.clauses.size === 0 && entry.text.slice(heard).trim() === "";
      history = appendFrontModelExchange(history, {
        user: entry.transcript,
        speech: entry.text,
        ...(whole ? {} : { heardChars: heard }),
      });
      if (!whole && target === link && target.status === "ready") {
        // When the engine cannot be told, it restarts from this history.
        if (entry.replyId !== null) {
          send(target, {
            type: "interrupt",
            replyId: entry.replyId,
            heardChars: heard,
          }).catch(() => {
            release(target);
            host.changed();
          });
        } else if (!entry.ended) release(target);
      }
    }
    trace(entry);
  }

  // Stops the awaited turn's audio and drops a delegate not yet admitted; offered back as `row` when
  // one was held, the front model never had it, or (`open`) its reply was open.
  function cut(entry: Turn, row: SpokenRecoveryReason | null, open: boolean, corrected = false) {
    if (turn !== entry || entry.cut) return;
    const offered =
      !entry.admitted &&
      (entry.held !== null ||
        entry.preview !== null ||
        entry.link === null ||
        (open && !entry.ended));
    entry.cut = true;
    entry.held?.uncap();
    entry.held = null;
    entry.preview = null;
    speech.cut(entry.clauses);
    if (offered && row !== null) addRow(entry.transcript, row, corrected);
    settle(entry);
  }

  // A usage limit or a lost sign-in falls back to direct relay, sending nothing awaited; anything
  // else waits for Retry.
  function stop(why: FrontModelReason | null = null) {
    const fallBack = why !== null && isAccountLoss(why);
    if (fallBack ? mode === "direct" : mode !== "on") return;
    setMode(fallBack ? "direct" : "failed");
    reason = why;
    speech.phrase(
      why === "usage-limit"
        ? translate(
            msg("Voice replies hit a usage limit. What you say now goes straight to the agent."),
          )
        : why === "auth-failed"
          ? translate(
              msg("Voice replies could not sign in. What you say now goes straight to the agent."),
            )
          : translate(msg("Voice replies stopped working. Check the screen.")),
    );
    if (link !== null) release(link);
    if (turn !== null) cut(turn, { kind: "front-model" }, true);
    // After the cut settled the turn: that history belongs to another host, so Retry starts fresh.
    if (why === "destination-changed") {
      history = [];
      historyDestination = undefined;
    }
  }

  function refuse(event: Extract<VoiceSessionEvent, { type: "delegate" }>) {
    host.engine.log("voice delegate refused", {
      delegationId: event.delegationId,
      utteranceId: event.utteranceId,
    });
  }

  function onEvent(source: Link, event: VoiceSessionEvent) {
    if (link !== source || source.status === "releasing") {
      if (event.type === "delegate") refuse(event);
      return;
    }
    const entry =
      "utteranceId" in event && turn?.id === event.utteranceId && turn.link === source && !turn.cut
        ? turn
        : null;
    switch (event.type) {
      case "ready":
        source.status = "ready";
        // The server refuses a start whose history went elsewhere, so this is that history's host.
        historyDestination = event.destination;
        // Capture closed while it opened: the server's grace timer starts now.
        if (standing) send(source, { type: "standby" }).catch(() => undefined);
        break;
      case "reply.delta":
        if (entry === null) break;
        entry.stopFirstText();
        entry.firstDelta ??= host.now();
        entry.replyId = event.replyId;
        entry.text += event.text;
        reply = entry.text;
        queueClauses(entry, false);
        break;
      case "reply.end":
        if (entry === null) break;
        entry.stopFirstText();
        entry.replyId = event.replyId;
        entry.ended = true;
        queueClauses(entry, true);
        // What it said may have sounded like an acknowledgement.
        if (event.problem !== undefined) addRow(entry.transcript, { kind: "front-model" });
        break;
      case "delegate": {
        // The server forwards one per utterance; the client accepts only the awaited one.
        if (entry === null) {
          refuse(event);
          break;
        }
        entry.stopFirstText();
        const held: NonNullable<Turn["held"]> = {
          text: event.mode === "rewrite" ? event.text : null,
          capped: false,
          uncap: host.timer(DELEGATE_HOLD_MS, () => {
            held.capped = true;
            host.changed();
          }),
        };
        entry.held = held;
        break;
      }
      case "error":
        if (entry !== null) stop();
        break;
      case "closed":
        // Only an idle close reopens by itself; a usage or sign-in loss falls back to direct
        // relay; a lost engine, revoked consent or policy waits for Retry.
        if (event.reason !== "ended" && event.reason !== "idle")
          stop(isUnavailable(event.reason) ? event.reason : null);
        else {
          release(source);
          if (turn?.link === source) cut(turn, { kind: "front-model" }, true);
        }
        break;
      case "heard":
        break; // only for a bound utterance stream, which this client does not open
    }
    host.changed();
  }

  // After the first clause played (or none will) or the cap passed, and no onset is undecided.
  function decide(entry: Turn) {
    const held = entry.held;
    if (held === null || host.ducked()) return;
    if (!entry.firstDone && !(entry.ended && entry.clauses.size === 0) && !held.capped) return;
    held.uncap();
    entry.held = null;
    if (held.text === null) admit(entry, entry.transcript);
    else entry.preview = held.text;
  }

  function hand(live: Link, entry: Turn) {
    entry.link = live;
    send(live, { type: "utterance", utteranceId: entry.id, transcript: entry.transcript }).catch(
      () => {
        if (turn !== entry || entry.cut || entry.link !== live) return;
        // Released behind an earlier turn's refused cut: the next session takes it.
        if (live.status === "releasing") entry.link = null;
        else stop();
        host.changed();
      },
    );
  }

  function stepOnce() {
    if (link === null && mode === "on" && (turn !== null || host.capturing())) open();
    const live = link;
    if (live?.status === "ready") {
      pushContext(live);
      if (turn !== null && turn.link === null) hand(live, turn);
    }
    if (turn !== null) {
      decide(turn);
      settle(turn);
    }
  }

  return {
    state(): FrontModelState {
      return {
        mode,
        link: link?.status ?? null,
        reply,
        replying: turn !== null && turn.link !== null && !turn.cut,
        preview:
          turn?.preview == null
            ? null
            : { id: turn.id, text: turn.preview, heard: turn.transcript },
        reason,
      };
    },
    /** Whether hand-offs go to the front model rather than straight to the ledger. */
    engaged: () => mode !== "direct",
    gate(): ReadonlyArray<"front-model" | "preview"> {
      if (mode === "failed") return ["front-model"];
      return turn?.preview == null ? [] : ["preview"];
    },
    busy: () => turn !== null,
    step() {
      if (stepping) {
        again = true;
        return;
      }
      stepping = true;
      try {
        do {
          again = false;
          stepOnce();
        } while (again);
      } finally {
        stepping = false;
      }
    },
    /** A screened transcript for the front model; `sealedAt` is where its capture ended. */
    utterance(transcript: string, sealedAt: number) {
      if (turn !== null) cut(turn, { kind: "front-model" }, false);
      // Failed: only Switch to direct relay sends speech verbatim.
      if (mode === "failed" || transcript.length > SPOKEN_HEARD_MAX_CHARS)
        return addRow(transcript, { kind: "front-model" });
      reply = null;
      const entry: Turn = {
        id: `u${++nextId}`,
        transcript,
        sealedAt,
        transcriptAt: host.now(),
        link: null,
        replyId: null,
        text: "",
        queued: 0,
        heard: 0,
        reached: new Map(),
        clauses: new Set(),
        firstDone: false,
        ended: false,
        cut: false,
        held: null,
        preview: null,
        admitted: false,
        stopFirstText: () => {},
      };
      turn = entry;
      // From the hand-off, so a session that never becomes ready is bounded too.
      entry.stopFirstText = host.timer(FIRST_TEXT_MS, () => {
        if (turn === entry && entry.firstDelta === undefined && !entry.ended) stop();
        host.changed();
      });
    },
    /**
     * Confirmed speech, a hold, Stop audio, Repeat or Read more over the awaited reply: the user cut
     * it, so a delegate it drops is offered back unspoken.
     */
    barge() {
      if (turn !== null) cut(turn, { kind: "front-model" }, false, true);
    },
    /**
     * A send before the awaited utterance failed: it is offered back unless already admitted, or
     * answered with no delegate to come. `corrected`: that failure already spoke a correction.
     */
    preceded(corrected: boolean) {
      if (turn === null || turn.admitted) return;
      if (turn.ended && turn.held === null && turn.preview === null) return;
      cut(turn, { kind: "preceding-unsent" }, true, corrected);
    },
    /**
     * Stop (`null`: nothing is offered back), a request, an edit or a lost connection;
     * `corrected`: the same change already spoke a correction.
     */
    abandon(row: SpokenRecoveryReason | null, corrected = false) {
      if (turn !== null) cut(turn, row, true, corrected);
      if (row?.kind === "connection-lost" && link !== null) release(link);
    },
    /** Capture closed; `resume` once it reopens. */
    standby() {
      standing = true;
      if (link?.status === "ready") send(link, { type: "standby" }).catch(() => undefined);
    },
    resume() {
      if (!standing) return;
      standing = false;
      if (link?.status === "ready") send(link, { type: "resume" }).catch(() => undefined);
    },
    /** Retry front model, or Switch to direct relay; either undoes the other. */
    use(on: boolean) {
      if (on) {
        reason = null;
        setMode("on");
      } else if (mode !== "direct") {
        reason = null; // chosen, so nothing failed is left to show
        setMode("direct");
        if (turn !== null) cut(turn, { kind: "front-model" }, true);
        if (link !== null) release(link);
      }
    },
    /** The preview's Send; a tap on any other preview does nothing. */
    send(id: string) {
      const entry = turn;
      const text = entry?.id === id ? entry.preview : null;
      if (entry === null || text === null) return;
      entry.preview = null;
      admit(entry, text);
    },
    discard(id: string) {
      if (turn?.id === id) turn.preview = null;
    },
    /** Settles once the server let the thread go. */
    end(): Promise<void> {
      if (turn !== null) cut(turn, null, true);
      mode = "direct"; // the conversation is over: nothing is left to reroute
      const last = link;
      if (last === null) return Promise.resolve();
      release(last);
      return last.session.done.catch(() => undefined);
    },
  };
}

export type FrontModel = ReturnType<typeof createFrontModel>;
