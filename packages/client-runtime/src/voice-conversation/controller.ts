import type { CommandId, MessageId, ThreadId, VoiceShortcutAction } from "@t3tools/contracts";
import { isStopPhrase, screenTranscript, type TranscriptDrop } from "@t3tools/shared/voicePhrases";
import * as Schema from "effect/Schema";

import {
  type ConversationEngine,
  createFrontModel,
  type FrontModel,
  type FrontModelState,
} from "./frontModel.ts";
import type {
  ConversationThreadView,
  SpokenRecoveryReason,
  SpokenSendLedger,
  SpokenSettlement,
  SpokenSubmit,
  SpokenSubmitOutcome,
} from "./ledger.ts";
import type { VoiceThreadEvent } from "./events.ts";
import type { Onset } from "./onset.ts";
import { createSpeechQueue, type SpeechDeps, type SpeechState } from "./speech.ts";
import { VoiceTranscriptionError } from "../voice-input/transcription.ts";
import {
  acquireVoiceSession,
  releaseVoiceSession,
  isVoiceBusyError,
  type VoiceSession,
} from "../voice-input/controller.ts";

// Silero confirms speech after ~250 ms, so only a fallback endpoint can report less.
const MIN_VOICED_MS = 250;
const HANDS_FREE_CAP_MS = 60_000;
const HELD_CAP_MS = 300_000;
const IDLE_STANDBY_MS = 5 * 60_000;
// Unattended capture bounds: overheard speech must not keep feeding the agent.
const PRESENCE_MS = 30 * 60_000;
const FRAMES_LOST_MS = 2_000;
const FIRST_FRAME_MS = 10_000; // from a granted source: audio graph startup
const ECHO_TAIL_MS = 300; // half-duplex: output latency and room echo after our audio stops
// Voiced audio that turns talking over a rendered reply into an interruption; less only ducks it.
const TALK_OVER_STOP_MS = 600;

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);
const isTranscriptionBusy = (error: unknown) =>
  isVoiceTranscriptionError(error) && error.code === "busy";

/** The microphone side of a conversation; it runs the onset gate over its own frames. */
export interface ConversationCapture {
  /**
   * Each open is a fresh capture whose sample clock may restart; `frame` fires gated or not.
   * Resolves once the microphone is granted, after any permission prompt; rejects, never throws,
   * if it cannot open, with `VoiceBusyError` while another tab owns voice.
   */
  open(
    listener: {
      /** Only from audio after the last gate change or cut, so it never predates either. */
      onset(onset: Onset): void;
      /** `at`: capture time of the frame's end, so a backlog of late frames proves nothing. */
      frame(at: number): void;
    },
    options: { readonly gated: boolean },
  ): Promise<void>;
  /** Settles once the microphone is released. */
  close(): Promise<void>;
  /** Gated audio never reaches a pre-roll or a transcriber; closing also drops the pre-roll. */
  setGate(open: boolean): void;
  /** Audio captured so far never enters a later pre-roll; ends the capture pause an utterance's end began. */
  cut(): void;
  rearm(): void;
}

export type UtteranceStart =
  | {
      readonly kind: "onset";
      readonly onsetSample: number;
      readonly preRollStart: number;
      readonly maxMs: number;
    }
  // Endpointing off; audio starts at the capture's sample for `at`.
  | { readonly kind: "held"; readonly at: number; readonly maxMs: number };

/** Where audio stops: an endpoint's sample, or the capture's sample for a time. */
export type UtteranceCut = { readonly sample: number } | { readonly at: number };

export interface UtteranceTranscript {
  readonly text: string;
  readonly endSample: number;
  readonly language: string; // BCP 47 of the transcript (English when translated), or "auto"
}

export interface UtteranceListener {
  /** Speech confirmed by the server's Silero, or by the fallback endpoint's sustained onset. */
  speechStart(by: "server" | "fallback"): void;
  /** Voiced audio so far, counted in the capture's samples; reported as it grows. */
  voiced(ms: number): void;
  endpoint(endpoint: {
    readonly endSample: number;
    readonly voicedMs: number;
    readonly source: "server" | "fallback";
  }): void;
  noSpeech(): void;
  capped(at: { readonly endSample: number }): void; // terminal: `maxMs` reached
  failed(): void; // terminal; the destination is already released
}

/** One utterance's audio on its way to the single transcription destination. */
export interface Utterance {
  stream(): Promise<"ok" | "busy">;
  /** Stops capture at the cut at once, even before the destination accepted; idempotent. */
  seal(cut: UtteranceCut): void;
  /**
   * Transcribes through the sealed cut; settles once the destination is released.
   * Rejects with a `busy` `VoiceTranscriptionError` when the transcriber's slot stayed taken.
   */
  end(): Promise<UtteranceTranscript>;
  /** The user muted: true when it withdrew, before its audio reached the transcriber. */
  mute(): boolean;
  cancel(): void;
}

// "playback" closes only hands-free capture: our audio or its echo tail in half-duplex.
// "front-model": it failed, until Retry or Switch to direct relay; "preview": a rewrite awaits a tap.
export type ConversationGateReason =
  | "request"
  | "playback"
  | "front-model"
  | "preview"
  | ConversationSuspension;
/** Capture closes while one holds and reopens when it lifts, with no Resume. */
export type ConversationSuspension = "editing" | "background";
export type UtteranceDropReason = TranscriptDrop | "too-short";

export type ConversationStandbyReason = "idle" | "presence";
export type ConversationPauseReason =
  | "stopped"
  | "microphone-lost"
  | "microphone-busy"
  | ConversationHeldPause;
/** Outranks Stop, a lost microphone and standby until an explicit `resume`. */
export type ConversationHeldPause = "connection-lost" | "transcription-lost";
export type ConversationEndReason = "user" | "replaced" | "left" | "consent";

export type ConversationStatus =
  | { readonly kind: "listening" | "muted" | "capturing" | "transcribing" | "sending" }
  // A Talk press waits for the microphone and its start cue before the hold opens.
  | { readonly kind: "opening" }
  | { readonly kind: "standby"; readonly reason: ConversationStandbyReason }
  | { readonly kind: "paused"; readonly reason: ConversationPauseReason }
  | { readonly kind: "ended"; readonly reason: ConversationEndReason };

export interface ConversationState {
  readonly status: ConversationStatus;
  readonly gate: ReadonlyArray<ConversationGateReason>;
  readonly utterance: {
    readonly mode: "hands-free" | "held";
    readonly phase: "hearing" | "transcribing";
    readonly text: string;
    readonly toggled?: true; // a Talk press opened it: the next press or Send ends it
  } | null;
  readonly headphones: boolean; // declared for this conversation: duplex
  readonly speech: SpeechState;
  /** The last utterance's text, set once its single transcription returned, sent or dropped. */
  readonly transcript: { readonly text: string; readonly seq: number } | null;
  readonly notice: {
    readonly kind: "didnt-catch-that" | "transcription-busy" | "talk-refused" | UtteranceDropReason;
    readonly seq: number;
  } | null;
  readonly frontModel: FrontModelState | null; // null without an engine
}

export interface ConversationControllerDeps {
  readonly threadId: ThreadId;
  readonly view: ConversationThreadView;
  readonly capture: ConversationCapture;
  readonly utterances: {
    open(start: UtteranceStart, listener: UtteranceListener): Utterance;
  };
  readonly ledger: SpokenSendLedger;
  /** `ready()` runs right before the frame is written; false sends nothing. */
  submit(input: SpokenSubmit, ready: () => boolean): Promise<SpokenSubmitOutcome>;
  readonly speech: SpeechDeps;
  /** Hand-offs go to this front model instead of straight to the ledger; null is direct relay. */
  readonly engine?: ConversationEngine | null;
  ids(): { readonly messageId: MessageId; readonly commandId: CommandId };
  now(): number; // monotonic, the clock capture stamps `at` with
  timer(ms: number, run: () => void): () => void; // returns its cancel
  uiLocale(): string;
  onStateChange(state: ConversationState): void;
}

/** `request`: a request is pending, so the caller reveals it; `stop-agent` only asks for focus. */
export type ConversationPressOutcome = "done" | "refused" | "request" | "stop-agent";

export interface ConversationController {
  updateThread(view: ConversationThreadView): void;
  /**
   * The Stop tap, or a run reported stopped from any device: drops everything not yet submitted;
   * hands-free waits for `resume`, holds still work.
   */
  stop(): void;
  /** Gates capture without releasing the microphone. */
  mute(muted: boolean): void;
  /** Drops the open utterance and gates capture; connection loss also withdraws unsent speech. */
  pause(reason: ConversationHeldPause): void;
  /**
   * Drops the open utterance, never sealing it, and gates capture until lifted; an edit also
   * withdraws unsent speech.
   */
  suspend(reason: ConversationSuspension, on: boolean): void;
  /** The voice reducer's events: replies, cues and request announcements. */
  threadEvents(events: ReadonlyArray<VoiceThreadEvent>): void;
  /** Taps: none of them dispatches a command. */
  readonly speech: {
    stop(): void;
    repeat(): void;
    readMore(): void;
    voiceOff(off: boolean): void;
  };
  /**
   * Declares that our audio cannot reach the microphone, so capture stays open while it plays and
   * confirmed speech stops it. Web and desktop only: browsers report no output route, so the
   * adapter clears it on devicechange.
   */
  headphones(on: boolean): void;
  /** A tap, key or hold. Visibility is neither presence nor absence. */
  presence(): void;
  /** Leaves standby or a pause; settles once capture reopened or could not. */
  resume(): Promise<void>;
  readonly hold: {
    /**
     * False while an utterance is open, a Talk press opens one, capture is gated, closed or has
     * no frame yet, or muted. Release and cancel never touch a Talk press's hold.
     */
    start(): boolean;
    release(): void;
    cancel(): void;
  };
  /**
   * A global shortcut, which has no key-up: Talk opens a hold the next press ends. Every press is
   * presence; `hidden` plays boundary cues; `linkPending`: a link card the request gate omits.
   */
  press(
    action: VoiceShortcutAction,
    options: { readonly hidden: boolean; readonly linkPending?: boolean },
  ): ConversationPressOutcome;
  /** The strip's Cancel for an opening microphone or a Talk hold; sends nothing. */
  cancelTalk(): void;
  /** Idempotent; settles once the microphone and the voice session lock are released. */
  end(reason?: ConversationEndReason): Promise<void>;
  /** Without an engine, each does nothing. */
  readonly frontModel: {
    /** Retry front model (`true`) or Switch to direct relay. */
    use(on: boolean): void;
    /** The preview's Send and Discard, by its `id`. */
    send(id: string): void;
    discard(id: string): void;
  };
}

interface Current {
  readonly mode: "hands-free" | "held";
  readonly toggled: boolean; // a Talk press's hold: whatever seals it also releases it
  withheld: SpokenRecoveryReason | null; // joins the ledger unsent: a request, a failed send or a reroute meanwhile
  utterance: Utterance | null;
  stage: "hearing" | "transcribing";
  sealedAt: number; // where capture ended, or a sealed hold was released
  heard: boolean;
  released: boolean; // held only: a sealed hold's text waits for release
  transcript: UtteranceTranscript | null;
  streamed: Promise<boolean>; // the destination took the stream, in one attempt
  bargeIn: (() => void) | null; // drops the audio its onset came over, even if a segment ended since
  ducking: boolean; // ducked a rendered sound, and not yet decided to stop or restore
  voicedMs: number;
}

type Phase = { readonly kind: "open" } | Extract<ConversationStatus, { readonly reason: unknown }>;

let active: ConversationController | null = null;
let starting: Promise<unknown> = Promise.resolve();

/**
 * Starts the client's only conversation; a previous one ends before this one opens capture.
 * Resolves null, opening nothing, when `signal` aborted meanwhile.
 */
export function startConversation(
  deps: ConversationControllerDeps,
  signal?: AbortSignal,
): Promise<ConversationController | null> {
  const started = starting.then(async () => {
    await active?.end("replaced");
    if (signal?.aborted) return null;
    active = createConversation(deps);
    return active;
  });
  starting = started.catch(() => undefined);
  return started;
}

export function resetConversationGlobalsForTests(): void {
  active = null;
  starting = Promise.resolve();
}

/**
 * Turns onsets and holds into spoken sends for one thread, one utterance at a time: the next is
 * admitted only once the previous transcript is handed to the ledger or dropped.
 */
function createConversation(deps: ConversationControllerDeps): ConversationController {
  const { threadId, capture, ledger } = deps;
  let view = deps.view;
  let requestOpen = view.pendingRequest;
  let current: Current | null = null;
  let phase: Phase = { kind: "open" };
  let session: VoiceSession | null = null; // held exactly while capture is open
  let closing = Promise.resolve();
  let gateOpen = false;
  let muted = false;
  let headphones = false;
  let wasPlaying = false;
  let echoTail: (() => void) | null = null; // half-duplex capture stays closed until it fires
  let lastFrame = 0;
  let framed = false; // the open capture delivered a frame
  let lastPresence = 0;
  let stopIdle: (() => void) | null = null;
  let stopPresence: (() => void) | null = null;
  let stopFrames: (() => void) | null = null;
  let notice: ConversationState["notice"] = null;
  const suspended = new Set<ConversationSuspension>();
  let transcript: ConversationState["transcript"] = null;
  let lastState = "";
  // A Talk press waiting for capture; `reopen`: it reopened capture from standby; `cue`: its start
  // tone waits for the first frame, so speech after it is captured.
  let arming: { readonly from: Phase; readonly reopen: boolean; cue: boolean } | null = null;
  const speech = createSpeechQueue({
    ...deps.speech,
    uiLocale: deps.uiLocale,
    timer: deps.timer,
    onChange: () => sync(),
  });
  const frontModel: FrontModel | null = deps.engine
    ? createFrontModel({
        threadId,
        engine: deps.engine,
        ledger,
        speech,
        translate: deps.speech.translate,
        view: () => view,
        submit: deps.submit,
        ids: deps.ids,
        now: deps.now,
        timer: deps.timer,
        capturing: () => session !== null && !held(),
        ducked: () => current !== null && (!current.heard || current.ducking),
        // Speech under way when the destination changed is offered back, never sent elsewhere.
        rerouted: () => {
          if (current) current.withheld ??= { kind: "front-model" };
        },
        changed: () => sync(),
      })
    : null;

  const gateReasons = (): ConversationGateReason[] => [
    ...(requestOpen ? (["request"] as const) : []),
    ...suspended,
    ...(frontModel?.gate() ?? []),
  ];
  const show = (kind: NonNullable<ConversationState["notice"]>["kind"]) => {
    notice = { kind, seq: (notice?.seq ?? 0) + 1 };
  };
  const ended = () => phase.kind === "ended";
  const held = () =>
    phase.kind === "paused" &&
    (phase.reason === "connection-lost" || phase.reason === "transcription-lost");
  const listening = () => session !== null && !muted && gateReasons().length === 0;
  const echoGated = () => !headphones && (speech.playing || echoTail !== null);
  const handsFree = () => listening() && phase.kind === "open" && !echoGated() && arming === null;
  // A Talk press waits for the first frame itself.
  const armable = () =>
    listening() &&
    current === null &&
    arming === null &&
    (phase.kind === "open" || (phase.kind === "paused" && phase.reason === "stopped"));
  // A first frame proves the capture can take a hold's start and release.
  const holdable = () => armable() && framed;
  // Nothing runs, plays, waits or is queued.
  const idle = () =>
    session !== null &&
    current === null &&
    arming === null &&
    !frontModel?.busy() &&
    !view.running &&
    !speech.playing &&
    !requestOpen &&
    ledger.items(threadId).every((item) => item.status === "unsent" || item.status === "uncertain");

  // Fires once `ms` passed since `since()`, with one timer however often `since` moves.
  function watch(ms: number, since: () => number, fire: () => void): () => void {
    let cancel = () => {};
    const arm = () => {
      const left = since() + ms - deps.now();
      if (left <= 0) return fire();
      cancel = deps.timer(left, arm);
    };
    arm();
    return () => cancel();
  }

  function status(shown: Current | null): ConversationStatus {
    if (arming !== null) return { kind: "opening" };
    if (phase.kind !== "open") return phase;
    if (muted) return { kind: "muted" };
    if (shown) return { kind: shown.stage === "hearing" ? "capturing" : "transcribing" };
    const sending = ledger
      .items(threadId)
      .some((item) => item.status === "waiting" || item.status === "sending");
    return { kind: sending ? "sending" : "listening" };
  }

  function emit() {
    const shown =
      current && (current.mode === "held" || current.heard || current.stage === "transcribing")
        ? current
        : null;
    const state: ConversationState = {
      status: status(shown),
      gate: ended()
        ? []
        : [
            ...gateReasons(),
            ...(echoGated() && current?.mode !== "held" ? (["playback"] as const) : []),
          ],
      utterance: shown && {
        mode: shown.mode,
        phase: shown.stage,
        text: shown.transcript?.text ?? "",
        ...(shown.toggled ? { toggled: true as const } : {}),
      },
      headphones,
      speech: speech.state(),
      transcript,
      notice,
      frontModel: frontModel?.state() ?? null,
    };
    const snapshot = JSON.stringify(state);
    if (snapshot === lastState) return;
    lastState = snapshot;
    deps.onStateChange(state);
  }

  function sync() {
    if (ended()) return;
    frontModel?.step(); // first, so a preview it raises closes the gate below
    // Nothing plays over an open utterance, confirmed or not, so a reply never cuts one short;
    // talk-over lets only the ducked reply go on.
    speech.hold(current === null ? arming !== null : current.ducking ? "reply" : true);
    if (speech.playing !== wasPlaying) {
      wasPlaying = speech.playing;
      echoTail?.();
      echoTail = wasPlaying
        ? null
        : deps.timer(ECHO_TAIL_MS, () => {
            echoTail = null;
            sync();
          });
    }
    if (session) {
      const open = listening() && (current?.mode === "held" || handsFree());
      if (open !== gateOpen) {
        gateOpen = open;
        capture.setGate(open);
        // Audio Silero never confirmed as speech is noise: sealing it would transcribe it.
        if (!open && current?.stage === "hearing") {
          if (current.heard) finish(current, { at: deps.now() });
          else close(current, true);
        }
      }
      if (open && current === null) capture.rearm();
    }
    if (startArmed()) return;
    const isIdle = idle();
    if (isIdle && !stopIdle) {
      stopIdle = deps.timer(IDLE_STANDBY_MS, () => {
        stopIdle = null;
        shut({ kind: "standby", reason: "idle" });
      });
    } else if (!isIdle && stopIdle) {
      stopIdle();
      stopIdle = null;
    }
    emit();
  }

  // Capture paused at the utterance's end; the cut resumes it with nothing from before.
  function release() {
    if (session) capture.cut();
  }

  function close(
    entry: Current,
    cancel: boolean,
    notice: boolean | "transcription-busy" | "too-short" = false,
  ) {
    if (current !== entry) return;
    current = null;
    if (cancel) entry.utterance?.cancel();
    release(); // before the ledger's change can re-arm
    // Talk over a reply that goes on, never interrupting it, says nothing.
    const shown = entry.ducking && speech.state().speaking ? false : notice;
    restore(entry);
    if (shown) show(shown === true ? "didnt-catch-that" : shown);
    sync();
  }

  // Stops the audio the utterance came over; a duck it began is lifted for what plays next.
  function interrupt(entry: Current) {
    // First: dropping a playing first clause would otherwise release its held delegate.
    frontModel?.barge();
    entry.bargeIn?.();
    entry.bargeIn = null;
    restore(entry);
  }

  function restore(entry: Current) {
    if (!entry.ducking) return;
    entry.ducking = false;
    speech.duck(false);
  }

  function talked(entry: Current, voicedMs: number) {
    entry.voicedMs = Math.max(entry.voicedMs, voicedMs);
    if (!entry.ducking || entry.voicedMs < TALK_OVER_STOP_MS) return false;
    interrupt(entry);
    return true;
  }

  function finish(entry: Current, cut: UtteranceCut) {
    if (entry.stage !== "hearing" || entry.utterance === null) return;
    if (entry.toggled) entry.released = true;
    entry.stage = "transcribing";
    entry.sealedAt = deps.now();
    entry.utterance.seal(cut);
    emit();
    // The destination transcribes only a stream it accepted.
    void entry.streamed.then((accepted) => {
      if (accepted && current === entry) transcribe(entry);
    });
  }

  function transcribe(entry: Current) {
    entry.utterance!.end().then(
      (transcript) => {
        if (current !== entry) return;
        entry.transcript = transcript;
        if (entry.mode === "held" && !entry.released) return emit();
        handOff(entry, transcript);
      },
      (error) =>
        close(entry, false, isTranscriptionBusy(error) ? "transcription-busy" : entry.heard),
    );
  }

  function handOff(entry: Current, result: UtteranceTranscript) {
    current = null;
    release();
    // Short talk over a rendered reply that goes on sends nothing; only a bare stop stops it.
    if (entry.ducking) {
      if (speech.state().speaking && !isStopPhrase(result.text)) {
        restore(entry);
        return sync();
      }
      interrupt(entry);
    }
    const { text, drop: reason } = screenTranscript(
      result.text,
      entry.mode === "hands-free" ? { transcript: result.language, ui: deps.uiLocale() } : null,
    );
    transcript = { text, seq: (transcript?.seq ?? 0) + 1 };
    if (reason) show(reason);
    // Speech latched as withheld never reaches the front model, which could still send it.
    else if (frontModel?.engaged() && entry.withheld === null)
      frontModel.utterance(text, entry.sealedAt);
    else {
      const ids = deps.ids();
      ledger.send(threadId, {
        text,
        messageId: ids.messageId,
        submit: (ready) => deps.submit({ threadId, text, ...ids }, ready),
        ...(entry.withheld === null ? {} : { withheld: entry.withheld }),
      });
    }
    sync();
  }

  // The server waits for its speech slot, so a busy one fails the utterance.
  function stream(entry: Current): Promise<boolean> {
    return entry.utterance!.stream().then(
      (result) => {
        if (result === "ok") return true;
        close(entry, true, true);
        return false;
      },
      // A failed attempt may still hold the audio it staged and its consent subscription.
      () => {
        close(entry, true, entry.heard);
        return false;
      },
    );
  }

  function begin(mode: Current["mode"], start: UtteranceStart, toggled = false) {
    const entry: Current = {
      mode,
      toggled,
      withheld: null,
      utterance: null,
      stage: "hearing",
      sealedAt: 0,
      heard: mode === "held",
      released: false,
      transcript: null,
      streamed: Promise.resolve(false),
      bargeIn: speech.playing ? speech.interruption() : null,
      ducking: false,
      voicedMs: 0,
    };
    current = entry;
    // A hold from a closed gate opens it before its audio is asked for.
    sync();
    // Over our audio only in duplex: half-duplex capture is closed while anything plays.
    const confirm = () => {
      entry.heard = true;
      if (entry.ducking) return;
      // Only rendered audio heard now ducks; a device voice, or a sound gone since the onset, stops.
      if (entry.bargeIn === null || !speech.rendering) return interrupt(entry);
      entry.ducking = true;
      speech.duck(true);
      talked(entry, 0);
    };
    entry.utterance = deps.utterances.open(start, {
      speechStart() {
        if (current !== entry) return;
        confirm();
        emit();
      },
      voiced(ms) {
        if (current === entry && talked(entry, ms)) emit();
      },
      endpoint({ endSample, voicedMs, source }) {
        if (current !== entry || mode === "held" || entry.stage !== "hearing") return;
        // The fallback's count includes pre-roll noise; `voiced` counted its speech.
        if (source === "server") talked(entry, voicedMs);
        if (voicedMs >= MIN_VOICED_MS) {
          // A fallback can end speech it never confirmed, over our audio too.
          if (!entry.heard && entry.bargeIn !== null) confirm();
          entry.heard = true;
          return finish(entry, { sample: endSample });
        }
        close(entry, true, "too-short");
      },
      noSpeech() {
        if (current !== entry || mode === "held" || entry.stage !== "hearing") return;
        close(entry, true);
      },
      capped({ endSample }) {
        if (current !== entry) return;
        entry.released = true;
        // A forgotten second press must not send minutes of audio on its own.
        if (entry.toggled) entry.withheld ??= { kind: "capped" };
        finish(entry, { sample: endSample });
      },
      // Even before speech-start: the capture may have heard speech its stream never confirmed.
      failed: () => close(entry, false, true),
    });
    entry.streamed = stream(entry);
    sync();
  }

  // Drops the open utterance; audio captured so far never reaches a later one.
  function dropCurrent() {
    if (current) close(current, current.transcript === null);
    else release();
  }

  function touch() {
    lastPresence = deps.now();
  }

  // The Talk press's hold opens once capture framed and nothing we play can reach it.
  function startArmed(): boolean {
    if (arming === null || session === null || !framed || current !== null) return false;
    if (!listening()) {
      disarm(true);
      return false;
    }
    if (arming.cue) {
      arming.cue = false;
      speech.boundary("talk-start");
    }
    if (speech.playing || echoGated()) return false;
    arming = null;
    begin("held", { kind: "held", at: deps.now(), maxMs: HELD_CAP_MS }, true);
    return true;
  }

  // `restore`: a press reopened capture from standby, so it closes back to that standby.
  function disarm(restore: boolean) {
    const armed = arming;
    if (armed === null) return;
    arming = null;
    if (!restore || !armed.reopen) return;
    if (session !== null) shut(armed.from);
    else phase = { ...armed.from }; // a fresh phase: the reopen still awaiting teardown opens nothing
  }

  function releaseHold(entry: Current) {
    entry.released = true;
    if (entry.transcript) {
      entry.sealedAt = deps.now();
      handOff(entry, entry.transcript);
    } else finish(entry, { at: deps.now() });
  }

  function talk(hidden: boolean, linkPending: boolean): ConversationPressOutcome {
    const entry = current;
    if (entry?.toggled && !entry.released) {
      releaseHold(entry);
      if (hidden) speech.boundary("talk-end"); // after the seal, outside the utterance
      sync();
      return "done";
    }
    if (arming !== null) {
      disarm(true);
      sync();
      return "done";
    }
    if (requestOpen || linkPending) return "request";
    const reopen = session === null && phase.kind === "standby";
    if (!(reopen ? !muted && gateReasons().length === 0 : armable())) {
      show("talk-refused");
      // Over an open utterance a tone would be recorded; the strip's notice says it instead.
      if (hidden && current === null) speech.boundary("error");
      sync();
      return "refused";
    }
    barge(speech.stop)();
    arming = { from: phase, reopen, cue: hidden };
    if (reopen) void reopenMic();
    sync();
    return "done";
  }

  const lost = () => shut({ kind: "paused", reason: "microphone-lost" });

  // Settles once capture opened or could not.
  function openMic(): Promise<void> {
    const token = acquireVoiceSession();
    if (token === null) {
      disarm(false);
      phase = { kind: "paused", reason: "microphone-busy" };
      emit();
      return Promise.resolve();
    }
    session = token;
    phase = { kind: "open" };
    frontModel?.resume();
    touch();
    stopPresence = watch(
      PRESENCE_MS,
      () => lastPresence,
      () => shut({ kind: "standby", reason: "presence" }),
    );
    framed = false;
    gateOpen = handsFree();
    const opened = capture.open(listener, { gated: !gateOpen });
    sync();
    // A permission prompt can take any time; frames are due only once it is answered.
    return opened.then(
      () => {
        if (session === token && !framed && !stopFrames) {
          stopFrames = deps.timer(FIRST_FRAME_MS, lost);
        }
      },
      (error: unknown) => {
        if (session !== token) return;
        if (isVoiceBusyError(error)) shut({ kind: "paused", reason: "microphone-busy" });
        else lost();
      },
    );
  }

  function detach(): VoiceSession | null {
    const token = session;
    session = null;
    gateOpen = false;
    for (const stop of [stopIdle, stopPresence, stopFrames]) stop?.();
    stopIdle = stopPresence = stopFrames = null;
    return token;
  }

  // Releases the microphone, then the lock; a dictation start meanwhile waits for it.
  function closeMic(): Promise<void> {
    const token = detach();
    if (token === null) return closing;
    token.abandoned = true;
    closing = capture
      .close()
      .catch(() => undefined)
      .then(() => releaseVoiceSession(token));
    return closing;
  }

  // Standby, a lost microphone or End: closes capture and sends nothing still open.
  function shut(next: Phase) {
    disarm(false);
    if (!held() || next.kind === "ended") phase = next;
    frontModel?.standby();
    closeMic();
    dropCurrent();
    emit();
  }

  // Unsent speech is offered back, with one correction for the waiting sends and the awaited turn.
  function withdraw(
    reason: Extract<SpokenRecoveryReason, { kind: "request" | "connection-lost" | "editing" }>,
  ) {
    const corrected = ledger.withdraw(threadId, reason);
    frontModel?.abandon(reason, corrected);
  }

  function setRequest(open: boolean) {
    if (open === requestOpen) return;
    requestOpen = open;
    if (open) {
      disarm(true);
      withdraw({ kind: "request" });
      if (current) current.withheld ??= { kind: "request" };
    }
    sync();
  }

  const listener = {
    onset({ onsetSample, preRollStart }: Onset) {
      if (!handsFree() || current !== null) return sync();
      begin("hands-free", { kind: "onset", onsetSample, preRollStart, maxMs: HANDS_FREE_CAP_MS });
    },
    frame(at: number) {
      if (session === null) return;
      lastFrame = Math.max(lastFrame, at);
      if (framed) return;
      framed = true;
      stopFrames?.();
      stopFrames = watch(FRAMES_LOST_MS, () => lastFrame, lost);
      if (arming !== null) sync();
    },
  };

  // The open utterance and the front model's awaited one can follow a send that failed meanwhile;
  // waiting ones the ledger marked.
  function ledgerChanged(settled: SpokenSettlement | null) {
    if (settled?.threadId === threadId) {
      if (settled.kind === "sent") speech.sent();
      else {
        if (current) current.withheld ??= { kind: "preceding-unsent" };
        frontModel?.preceded(settled.corrected);
      }
    }
    sync();
  }

  // Stop audio, Repeat, Read more and a hold also end the front model's reply.
  function barge(run: () => void) {
    return () => {
      frontModel?.barge();
      run();
    };
  }

  function tap(run: () => void) {
    if (ended()) return;
    run();
    sync();
  }

  async function reopenMic() {
    const from = phase;
    await closing;
    if (phase === from) await openMic();
  }

  void openMic();
  const unsubscribe = ledger.subscribe(ledgerChanged);
  if (requestOpen) ledger.withdraw(threadId);
  sync();

  return {
    updateThread(next) {
      if (ended()) return;
      view = next;
      setRequest(next.pendingRequest);
      sync();
    },
    stop() {
      if (ended()) return;
      disarm(false);
      // Even with capture closed: a fresh phase also cancels a Resume waiting on teardown.
      if (!held()) phase = { kind: "paused", reason: "stopped" };
      dropCurrent();
      frontModel?.abandon(null);
      ledger.discard(threadId);
      sync();
    },
    mute(next) {
      if (next) disarm(true);
      muted = next;
      // Mute has the last word over audio not yet with the transcriber, even after its end.
      const entry = current;
      if (next && entry?.utterance) {
        if (entry.stage === "hearing") close(entry, true);
        else if (entry.utterance.mute()) close(entry, false);
      }
      sync();
    },
    pause(reason) {
      if (ended()) return;
      // The host usually drops with the connection; Resume must still wait for the new session.
      if (phase.kind === "paused" && phase.reason === "connection-lost") return;
      disarm(false);
      phase = { kind: "paused", reason };
      dropCurrent();
      if (reason === "connection-lost") withdraw({ kind: "connection-lost" });
      sync();
    },
    suspend(reason, on) {
      if (ended() || suspended.has(reason) === on) return;
      if (on) {
        disarm(true);
        suspended.add(reason);
        dropCurrent();
        if (reason === "editing") withdraw({ kind: "editing" });
      } else suspended.delete(reason);
      sync();
    },
    threadEvents(events) {
      if (ended()) return;
      speech.events(events);
      sync();
    },
    speech: {
      stop: () => tap(barge(speech.stop)),
      repeat: () => tap(barge(speech.repeat)),
      readMore: () => tap(barge(speech.readMore)),
      voiceOff: (off) => tap(() => speech.voiceOff(off)),
    },
    headphones(on) {
      if (ended()) return;
      headphones = on;
      sync();
    },
    presence: touch,
    async resume() {
      if (ended()) return;
      touch();
      if (phase.kind === "open") return;
      if (session) {
        phase = { kind: "open" }; // stopped with capture still open
        return sync();
      }
      await reopenMic();
    },
    hold: {
      start() {
        touch();
        if (!holdable()) return false;
        barge(speech.stop)(); // a deliberate hold interrupts our audio
        begin("held", { kind: "held", at: deps.now(), maxMs: HELD_CAP_MS });
        return true;
      },
      release() {
        const entry = current;
        if (entry?.mode !== "held" || entry.released || entry.toggled) return;
        releaseHold(entry);
      },
      cancel() {
        if (current?.mode === "held" && !current.toggled) dropCurrent();
      },
    },
    press(action, { hidden, linkPending = false }) {
      if (ended()) return "refused";
      touch();
      if (action === "stopAgent") return "stop-agent";
      if (action === "stopAudio") {
        tap(barge(speech.stop));
        return "done";
      }
      return talk(hidden, linkPending);
    },
    cancelTalk() {
      if (ended()) return;
      if (arming !== null) disarm(true);
      else if (current?.toggled) dropCurrent();
      sync();
    },
    end(reason = "user") {
      if (ended()) return closing;
      unsubscribe();
      const released = frontModel?.end();
      speech.end();
      echoTail?.();
      shut({ kind: "ended", reason });
      ledger.discard(threadId);
      // A replacing conversation opens only once the server also let the thread go.
      closing = Promise.all([closing, released]).then(() => undefined);
      return closing;
    },
    frontModel: {
      use: (on) => tap(() => frontModel?.use(on)),
      send: (id) => tap(() => frontModel?.send(id)),
      discard: (id) => tap(() => frontModel?.discard(id)),
    },
  };
}
