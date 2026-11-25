import type { CommandId, MessageId, ThreadId } from "@t3tools/contracts";

import {
  type ConversationThreadView,
  type SpokenAdmission,
  type SpokenSendLedger,
  type SpokenSlot,
  type SpokenSubmit,
  type SpokenSubmitOutcome,
  spokenDispatchMode,
} from "./ledger.ts";
import type { VoiceThreadEvent } from "./events.ts";
import type { Onset } from "./onset.ts";
import { isCancelPhrase, isTranscriptionHallucination } from "./phrases.ts";
import { createSpeechQueue, type SpeechDeps, type SpeechState } from "./speech.ts";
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
// An older environment refuses a held speech slot at once instead of waiting for it.
const BUSY_RETRY_MS = 250;
const BUSY_RETRIES = 8;
const IDLE_STANDBY_MS = 5 * 60_000;
// Unattended capture bounds: overheard speech must not keep feeding the agent.
const PRESENCE_MS = 30 * 60_000;
const PRESENCE_SENDS = 10;
const FRAMES_LOST_MS = 2_000;
const FIRST_FRAME_MS = 10_000; // from a granted source: audio graph startup
const ECHO_TAIL_MS = 300; // half-duplex: output latency and room echo after our audio stops

/** `at`: capture time of `onsetSample` on the controller's clock, not its delivery time. */
export interface StampedOnset extends Onset {
  readonly at: number;
}

/** The microphone side of a conversation; it runs the onset gate over its own frames. */
export interface ConversationCapture {
  /**
   * Each open is a fresh capture whose sample clock may restart; `frame` fires gated or not.
   * Resolves once the microphone is granted, after any permission prompt; rejects if it cannot
   * open, with `VoiceBusyError` while another tab owns voice.
   */
  open(
    listener: {
      onset(onset: StampedOnset): void;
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
  /** Transcribes through the sealed cut; settles once the destination is released. */
  end(): Promise<UtteranceTranscript>;
  /** The user muted: true when it withdrew, before its audio reached the transcriber. */
  mute(): boolean;
  cancel(): void;
}

// "playback" closes only hands-free capture: our audio or its echo tail in half-duplex.
export type ConversationGateReason =
  | "request"
  | "send-unknown"
  | "playback"
  | ConversationSuspension;
/** Capture closes while one holds and reopens when it lifts, with no Resume. */
export type ConversationSuspension = "editing" | "background";
export type UtteranceDropReason = "empty" | "cancel-phrase" | "hallucination" | "too-short";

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
  } | null;
  readonly headphones: boolean; // declared for this conversation: duplex
  readonly speech: SpeechState;
  /** The last utterance's text, set once its single transcription returned, sent or dropped. */
  readonly transcript: { readonly text: string; readonly seq: number } | null;
  readonly notice: {
    readonly kind: "didnt-catch-that" | UtteranceDropReason;
    readonly seq: number;
  } | null;
}

export interface ConversationControllerDeps {
  readonly threadId: ThreadId;
  readonly view: ConversationThreadView;
  readonly capture: ConversationCapture;
  readonly utterances: {
    open(start: UtteranceStart, listener: UtteranceListener): Utterance;
  };
  readonly ledger: SpokenSendLedger;
  /** Sends one spoken message; `admit` is the last check before its frame and gates nothing else. */
  submit(input: SpokenSubmit, admit: () => SpokenAdmission): Promise<SpokenSubmitOutcome>;
  readonly speech: SpeechDeps;
  ids(): { readonly messageId: MessageId; readonly commandId: CommandId };
  now(): number; // monotonic, the clock capture stamps `at` with
  timer(ms: number, run: () => void): () => void; // returns its cancel
  uiLocale(): string;
  onStateChange(state: ConversationState): void;
}

export interface ConversationController {
  updateThread(view: ConversationThreadView): void;
  /** Per applied event, so an open and clear inside one published batch still withdraws. */
  request(open: boolean): void;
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
    /** False while an utterance is open, capture is gated, closed or has no frame yet, or muted. */
    start(): boolean;
    release(): void;
    cancel(): void;
  };
  /** Idempotent; settles once the microphone and the voice session lock are released. */
  end(reason?: ConversationEndReason): Promise<void>;
}

interface Current {
  readonly mode: "hands-free" | "held";
  readonly slot: SpokenSlot;
  utterance: Utterance | null;
  stage: "hearing" | "transcribing";
  heard: boolean;
  confirmed: boolean; // by Silero: only its speech-start outweighs a fallback's voiced estimate
  released: boolean; // held only: a sealed hold's text waits for release
  endSample: number | null; // set once an endpoint or cap bounds the audio
  transcript: UtteranceTranscript | null;
  accepted: { readonly promise: Promise<void>; resolve(): void }; // the destination took the stream
  bargeIn: (() => void) | null; // drops the audio its onset came over, even if a segment ended since
}

const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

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
  let sentSeen = ledger.sent(threadId);
  let floorAt = deps.now(); // onsets captured before it never start an utterance
  let cutoff = -Infinity; // the last utterance's end sample
  let armed = true;
  let lastFrame = 0;
  let framed = false; // the open capture delivered a frame
  let lastPresence = 0;
  let sends = 0; // hands-free sends since the last presence
  let stopIdle: (() => void) | null = null;
  let stopPresence: (() => void) | null = null;
  let stopFrames: (() => void) | null = null;
  let notice: ConversationState["notice"] = null;
  const suspended = new Set<ConversationSuspension>();
  let transcript: ConversationState["transcript"] = null;
  let lastState = "";
  const speech = createSpeechQueue({
    ...deps.speech,
    uiLocale: deps.uiLocale,
    timer: deps.timer,
    onChange: () => sync(),
  });

  const gateReasons = (): ConversationGateReason[] => [
    ...(requestOpen ? (["request"] as const) : []),
    ...(ledger.hasUnknown(threadId) ? (["send-unknown"] as const) : []),
    ...suspended,
  ];
  const show = (kind: NonNullable<ConversationState["notice"]>["kind"]) => {
    notice = { kind, seq: (notice?.seq ?? 0) + 1 };
  };
  const ended = () => phase.kind === "ended";
  const held = () =>
    phase.kind === "paused" &&
    (phase.reason === "connection-lost" || phase.reason === "transcription-lost");
  // Read at the instant before a send's frame. Stop, a lost connection and an edit already
  // withdrew what was not admitted; the binding refuses on its live connection and edit.
  const blocked = (): SpokenAdmission => (ended() ? "withdrawn" : requestOpen ? "request" : null);
  const listening = () => session !== null && !muted && gateReasons().length === 0;
  const echoGated = () => !headphones && (speech.playing || echoTail !== null);
  const handsFree = () => listening() && phase.kind === "open" && !echoGated();
  // A first frame proves the capture can take a hold's start and release.
  const holdable = () =>
    listening() &&
    framed &&
    current === null &&
    (phase.kind === "open" || (phase.kind === "paused" && phase.reason === "stopped"));
  // Nothing runs, plays, waits or is queued.
  const idle = () =>
    session !== null &&
    current === null &&
    !view.running &&
    !speech.playing &&
    !requestOpen &&
    ledger.items(threadId).every((item) => item.status === "unsent");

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
      },
      headphones,
      speech: speech.state(),
      transcript,
      notice,
    };
    const snapshot = JSON.stringify(state);
    if (snapshot === lastState) return;
    lastState = snapshot;
    deps.onStateChange(state);
  }

  function sync() {
    if (ended()) return;
    // Nothing plays over an open utterance, confirmed or not, so a reply never cuts one short.
    speech.hold(current !== null);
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
        if (open) floorAt = deps.now();
        // Audio Silero never confirmed as speech is noise: sealing it would transcribe it.
        else if (current?.stage === "hearing" && !current.heard) close(current, true);
        else if (current?.stage === "hearing") finish(current, { at: deps.now() });
      }
      if (open && current === null && !armed) {
        armed = true;
        capture.rearm();
      }
    }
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
    floorAt = deps.now();
    if (session) capture.cut();
  }

  function close(entry: Current, cancel: boolean, didntCatch = false) {
    if (current !== entry) return;
    current = null;
    if (cancel) entry.utterance?.cancel();
    release(); // before the ledger's change can re-arm
    if (didntCatch) show("didnt-catch-that");
    entry.slot.drop();
    sync();
  }

  function abandon(entry: Current, cancel: boolean, didntCatch: boolean) {
    if (current !== entry) return;
    if (entry.endSample !== null) cutoff = Math.max(cutoff, entry.endSample);
    close(entry, cancel, didntCatch);
  }

  const failed = (entry: Current) => abandon(entry, false, entry.heard);

  function finish(entry: Current, cut: UtteranceCut) {
    if (entry.stage !== "hearing" || entry.utterance === null) return;
    entry.stage = "transcribing";
    if ("sample" in cut) entry.endSample = cut.sample;
    entry.utterance.seal(cut);
    emit();
    // The destination transcribes only a stream it accepted, after any busy retries.
    void entry.accepted.promise.then(() => {
      if (current === entry) transcribe(entry);
    });
  }

  function transcribe(entry: Current) {
    entry.utterance!.end().then(
      (transcript) => {
        if (current !== entry) return;
        cutoff = Math.max(cutoff, transcript.endSample);
        entry.transcript = transcript;
        if (entry.mode === "held" && !entry.released) return emit();
        handOff(entry, transcript);
      },
      () => failed(entry),
    );
  }

  function handOff(entry: Current, result: UtteranceTranscript) {
    current = null;
    release();
    const text = result.text.trim().replace(/^\/+/, "").trim();
    transcript = { text, seq: (transcript?.seq ?? 0) + 1 };
    const reason: UtteranceDropReason | null = !hasWords(text)
      ? "empty"
      : isCancelPhrase(text)
        ? "cancel-phrase"
        : entry.mode === "hands-free" &&
            isTranscriptionHallucination(text, {
              transcript: result.language,
              ui: deps.uiLocale(),
            })
          ? "hallucination"
          : null;
    if (reason) {
      entry.slot.drop();
      show(reason);
    } else {
      const ids = deps.ids();
      entry.slot.send({
        text,
        ...ids,
        submit: (admit) =>
          deps.submit(
            {
              threadId,
              text,
              ...ids,
              context: { spoken: true },
              dispatchMode: spokenDispatchMode(view),
            },
            () => blocked() ?? admit(),
          ),
      });
      if (entry.mode === "hands-free" && ++sends >= PRESENCE_SENDS) {
        return shut({ kind: "standby", reason: "presence" });
      }
    }
    sync();
  }

  function stream(entry: Current, retries: number) {
    entry.utterance!.stream().then(
      (result) => {
        if (current !== entry) return;
        if (result === "ok") return entry.accepted.resolve();
        if (retries >= BUSY_RETRIES) return abandon(entry, true, true);
        deps.timer(BUSY_RETRY_MS, () => {
          if (current === entry) stream(entry, retries + 1);
        });
      },
      // A failed attempt may still hold the audio it staged and its consent subscription.
      () => abandon(entry, true, entry.heard),
    );
  }

  function begin(mode: Current["mode"], start: UtteranceStart) {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const entry: Current = {
      mode,
      slot: ledger.begin(threadId),
      utterance: null,
      stage: "hearing",
      heard: mode === "held",
      confirmed: false,
      released: false,
      endSample: null,
      transcript: null,
      accepted: { promise, resolve },
      bargeIn: speech.playing ? speech.interruption() : null,
    };
    current = entry;
    // A hold from a closed gate opens it before its audio is asked for.
    sync();
    entry.utterance = deps.utterances.open(start, {
      speechStart(by) {
        if (current !== entry) return;
        entry.heard = true;
        if (by === "server") entry.confirmed = true;
        // Only set in duplex: half-duplex capture is closed while anything plays.
        entry.bargeIn?.();
        emit();
      },
      endpoint({ endSample, voicedMs }) {
        if (current !== entry || mode === "held" || entry.stage !== "hearing") return;
        // Silero's confirmation outlives a fallback that took over after it.
        if (entry.confirmed || voicedMs >= MIN_VOICED_MS) {
          entry.heard = true;
          return finish(entry, { sample: endSample });
        }
        cutoff = Math.max(cutoff, endSample);
        show("too-short");
        close(entry, true);
      },
      noSpeech() {
        if (current !== entry || mode === "held" || entry.stage !== "hearing") return;
        close(entry, true);
      },
      capped({ endSample }) {
        if (current !== entry) return;
        entry.released = true;
        finish(entry, { sample: endSample });
      },
      // Even before speech-start: the capture may have heard speech its stream never confirmed.
      failed: () => abandon(entry, false, true),
    });
    stream(entry, 0);
    sync();
  }

  // Drops the open utterance; audio captured so far never reaches a later one.
  function dropCurrent() {
    if (current) close(current, current.transcript === null);
    else release();
  }

  function touch() {
    lastPresence = deps.now();
    sends = 0;
  }

  const lost = () => shut({ kind: "paused", reason: "microphone-lost" });

  // Settles once capture opened or could not.
  function openMic(): Promise<void> {
    const token = acquireVoiceSession();
    if (token === null) {
      phase = { kind: "paused", reason: "microphone-busy" };
      emit();
      return Promise.resolve();
    }
    session = token;
    phase = { kind: "open" };
    cutoff = -Infinity; // a fresh capture may restart its sample clock
    floorAt = deps.now();
    armed = true;
    touch();
    stopPresence = watch(
      PRESENCE_MS,
      () => lastPresence,
      () => shut({ kind: "standby", reason: "presence" }),
    );
    framed = false;
    gateOpen = handsFree();
    let opened: Promise<void>;
    try {
      opened = capture.open(listener, { gated: !gateOpen });
    } catch (error) {
      opened = Promise.reject(error);
    }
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
    if (!held() || next.kind === "ended") phase = next;
    closeMic();
    dropCurrent();
    emit();
  }

  function setRequest(open: boolean) {
    if (open === requestOpen) return;
    requestOpen = open;
    if (open) ledger.withdraw(threadId);
    sync();
  }

  const listener = {
    onset({ onsetSample, preRollStart, at }: StampedOnset) {
      armed = false;
      if (!handsFree() || current !== null || at <= floorAt || onsetSample < cutoff) return sync();
      begin("hands-free", {
        kind: "onset",
        onsetSample,
        preRollStart: Math.max(preRollStart, cutoff),
        maxMs: HANDS_FREE_CAP_MS,
      });
    },
    frame(at: number) {
      if (session === null) return;
      lastFrame = Math.max(lastFrame, at);
      if (framed) return;
      framed = true;
      stopFrames?.();
      stopFrames = watch(FRAMES_LOST_MS, () => lastFrame, lost);
    },
  };

  function ledgerChanged() {
    for (const total = ledger.sent(threadId); sentSeen < total; sentSeen++) speech.sent();
    sync();
  }

  function tap(run: () => void) {
    if (ended()) return;
    run();
    sync();
  }

  void openMic();
  const unsubscribe = ledger.subscribe(ledgerChanged);
  if (requestOpen) ledger.withdraw(threadId);
  if (view.live) ledger.confirmSent(threadId, view.hasMessage);
  sync();

  return {
    updateThread(next) {
      if (ended()) return;
      view = next;
      // Before confirming: a confirmed send must not pump a follower past a new request.
      setRequest(next.pendingRequest);
      if (next.live) ledger.confirmSent(threadId, next.hasMessage);
      sync();
    },
    request(open) {
      if (!ended()) setRequest(open);
    },
    stop() {
      if (ended()) return;
      // Even with capture closed: a fresh phase also cancels a Resume waiting on teardown.
      if (!held()) phase = { kind: "paused", reason: "stopped" };
      dropCurrent();
      ledger.discard(threadId);
      sync();
    },
    mute(next) {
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
      phase = { kind: "paused", reason };
      dropCurrent();
      if (reason === "connection-lost") ledger.withdraw(threadId, { kind: "connection-lost" });
      sync();
    },
    suspend(reason, on) {
      if (ended() || suspended.has(reason) === on) return;
      if (on) {
        suspended.add(reason);
        dropCurrent();
        if (reason === "editing") ledger.withdraw(threadId, { kind: "editing" });
      } else suspended.delete(reason);
      sync();
    },
    threadEvents(events) {
      if (ended()) return;
      speech.events(events);
      sync();
    },
    speech: {
      stop: () => tap(speech.stop),
      repeat: () => tap(speech.repeat),
      readMore: () => tap(speech.readMore),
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
      const from = phase;
      await closing;
      if (phase === from) await openMic();
    },
    hold: {
      start() {
        touch();
        if (!holdable()) return false;
        speech.stop(); // a deliberate hold interrupts our audio
        begin("held", { kind: "held", at: deps.now(), maxMs: HELD_CAP_MS });
        return true;
      },
      release() {
        const entry = current;
        if (entry?.mode !== "held" || entry.released) return;
        entry.released = true;
        if (entry.transcript) handOff(entry, entry.transcript);
        else finish(entry, { at: deps.now() });
      },
      cancel() {
        if (current?.mode === "held") dropCurrent();
      },
    },
    end(reason = "user") {
      if (ended()) return closing;
      unsubscribe();
      speech.end();
      echoTail?.();
      shut({ kind: "ended", reason });
      ledger.discard(threadId);
      return closing;
    },
  };
}
