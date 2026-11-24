import type { CommandId, MessageId, ThreadId } from "@t3tools/contracts";

import {
  type ConversationThreadView,
  type SpokenSendLedger,
  type SpokenSlot,
  spokenDispatchMode,
} from "./ledger.ts";
import type { Onset } from "./onset.ts";
import { isCancelPhrase, isTranscriptionHallucination } from "./phrases.ts";

// Silero confirms speech after ~250 ms, so only a fallback endpoint can report less.
const MIN_VOICED_MS = 250;
const HANDS_FREE_CAP_MS = 60_000;
const HELD_CAP_MS = 300_000;
const BUSY_RETRY_MS = 250;
const BUSY_RETRIES = 8;

/** `at`: capture time of `onsetSample` on the controller's clock, not its delivery time. */
export interface StampedOnset extends Onset {
  readonly at: number;
}

/** The microphone side of a conversation; it runs the onset gate over its own frames. */
export interface ConversationCapture {
  open(listener: { onset(onset: StampedOnset): void }, options: { readonly gated: boolean }): void;
  close(): void;
  /** Gated audio never reaches a pre-roll or a transcriber; closing also drops the pre-roll. */
  setGate(open: boolean): void;
  /** Audio captured so far never enters a later pre-roll. */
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
  speechStart(): void;
  text(preview: string): void;
  endpoint(endpoint: { readonly endSample: number; readonly voicedMs: number }): void;
  noSpeech(): void;
  capped(at: { readonly endSample: number }): void; // terminal: `maxMs` reached
  failed(): void; // terminal; the destination is already released
}

/** One utterance's audio on its way to the single transcription destination. */
export interface Utterance {
  stream(): Promise<"ok" | "busy">;
  /** No audio after the cut reaches the text; settles once the destination is released. */
  end(cut: UtteranceCut): Promise<UtteranceTranscript>;
  cancel(): void;
}

export type ConversationGateReason = "request" | "send-unknown";
export type UtteranceDropReason = "empty" | "cancel-phrase" | "hallucination" | "too-short";

export interface ConversationState {
  readonly gate: ReadonlyArray<ConversationGateReason>;
  readonly utterance: {
    readonly mode: "hands-free" | "held";
    readonly phase: "hearing" | "transcribing";
    readonly text: string;
  } | null;
  readonly notice: {
    readonly kind: "didnt-catch-that" | UtteranceDropReason;
    readonly seq: number;
  } | null;
}

export interface ConversationControllerDeps {
  readonly threadId: ThreadId;
  readonly view: ConversationThreadView;
  readonly capture: ConversationCapture;
  readonly utterances: { open(start: UtteranceStart, listener: UtteranceListener): Utterance };
  readonly ledger: SpokenSendLedger;
  ids(): { readonly messageId: MessageId; readonly commandId: CommandId };
  now(): number; // monotonic, the clock capture stamps `at` with
  delay(ms: number): Promise<void>;
  uiLocale(): string;
  onStateChange(state: ConversationState): void;
}

export interface ConversationController {
  updateThread(view: ConversationThreadView): void;
  /** Per applied event, so an open and clear inside one published batch still withdraws. */
  request(open: boolean): void;
  /** Stop: drops everything not yet submitted. */
  discard(): void;
  readonly hold: {
    /** False while an utterance is open or capture is gated. */
    start(): boolean;
    release(): void;
    cancel(): void;
  };
  end(): void;
}

interface Current {
  readonly mode: "hands-free" | "held";
  readonly slot: SpokenSlot;
  utterance: Utterance | null;
  stage: "hearing" | "transcribing";
  heard: boolean;
  preview: string;
  released: boolean; // held only: a sealed hold's text waits for release
  endSample: number | null; // set once an endpoint or cap bounds the audio
  transcript: UtteranceTranscript | null;
}

const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

/**
 * Turns onsets and holds into spoken sends for one thread, one utterance at a time: the next is
 * admitted only once the previous transcript is handed to the ledger or dropped.
 */
export function createConversationController(
  deps: ConversationControllerDeps,
): ConversationController {
  const { threadId, capture, ledger } = deps;
  let view = deps.view;
  let requestOpen = view.pendingRequest;
  let current: Current | null = null;
  // A replacement controller starts closed behind an earlier controller's unknown send.
  let captureOpen = !requestOpen && !ledger.hasUnknown(threadId);
  let floorAt = deps.now(); // onsets captured before it never start an utterance
  let cutoff = -Infinity; // the last utterance's end sample
  let armed = true;
  let ended = false;
  let notice: ConversationState["notice"] = null;
  let lastState = "";

  const gateReasons = (): ConversationGateReason[] => [
    ...(requestOpen ? (["request"] as const) : []),
    ...(ledger.hasUnknown(threadId) ? (["send-unknown"] as const) : []),
  ];
  const show = (kind: NonNullable<ConversationState["notice"]>["kind"]) => {
    notice = { kind, seq: (notice?.seq ?? 0) + 1 };
  };

  function emit() {
    const shown = current && (current.mode === "held" || current.heard) ? current : null;
    const state: ConversationState = {
      gate: ended ? [] : gateReasons(),
      utterance: shown && {
        mode: shown.mode,
        phase: shown.stage,
        text: shown.transcript?.text ?? shown.preview,
      },
      notice,
    };
    const snapshot = JSON.stringify(state);
    if (snapshot === lastState) return;
    lastState = snapshot;
    deps.onStateChange(state);
  }

  function sync() {
    if (ended) return;
    const open = gateReasons().length === 0;
    if (open !== captureOpen) {
      captureOpen = open;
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
    emit();
  }

  function close(entry: Current, cancel: boolean, didntCatch = false) {
    if (current !== entry) return;
    current = null;
    if (cancel) entry.utterance?.cancel();
    if (didntCatch) show("didnt-catch-that");
    entry.slot.drop();
    sync();
  }

  // Without an end sample, none of the audio so far may reach the next utterance.
  function abandon(entry: Current, cancel: boolean, didntCatch: boolean) {
    if (current !== entry) return;
    if (entry.endSample === null) {
      floorAt = deps.now();
      capture.cut();
    } else cutoff = Math.max(cutoff, entry.endSample);
    close(entry, cancel, didntCatch);
  }

  const failed = (entry: Current) => abandon(entry, false, entry.heard);

  function finish(entry: Current, cut: UtteranceCut) {
    if (entry.stage !== "hearing" || entry.utterance === null) return;
    entry.stage = "transcribing";
    if ("sample" in cut) entry.endSample = cut.sample;
    emit();
    entry.utterance.end(cut).then(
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

  function handOff(entry: Current, transcript: UtteranceTranscript) {
    current = null;
    const text = transcript.text.trim().replace(/^\/+/, "").trim();
    const reason: UtteranceDropReason | null = !hasWords(text)
      ? "empty"
      : isCancelPhrase(text)
        ? "cancel-phrase"
        : entry.mode === "hands-free" &&
            isTranscriptionHallucination(text, {
              transcript: transcript.language,
              ui: deps.uiLocale(),
            })
          ? "hallucination"
          : null;
    if (reason) {
      entry.slot.drop();
      show(reason);
    } else {
      entry.slot.send({ text, ...deps.ids(), dispatchMode: () => spokenDispatchMode(view) });
    }
    sync();
  }

  function stream(entry: Current, retries: number) {
    entry.utterance!.stream().then(
      (result) => {
        if (current !== entry || result === "ok") return;
        if (retries >= BUSY_RETRIES) return abandon(entry, true, true);
        deps.delay(BUSY_RETRY_MS).then(() => {
          if (current === entry) stream(entry, retries + 1);
        });
      },
      () => failed(entry),
    );
  }

  function begin(mode: Current["mode"], start: UtteranceStart) {
    const entry: Current = {
      mode,
      slot: ledger.begin(threadId),
      utterance: null,
      stage: "hearing",
      heard: mode === "held",
      preview: "",
      released: false,
      endSample: null,
      transcript: null,
    };
    current = entry;
    entry.utterance = deps.utterances.open(start, {
      speechStart() {
        if (current !== entry) return;
        entry.heard = true;
        emit();
      },
      text(preview) {
        if (current !== entry) return;
        entry.preview = preview;
        emit();
      },
      endpoint({ endSample, voicedMs }) {
        if (current !== entry || mode === "held" || entry.stage !== "hearing") return;
        if (voicedMs >= MIN_VOICED_MS) {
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
      failed: () => failed(entry),
    });
    stream(entry, 0);
    sync();
  }

  // Drops the open utterance; audio captured so far never reaches a later one.
  function dropCurrent() {
    const entry = current;
    floorAt = deps.now();
    capture.cut();
    if (entry) close(entry, entry.transcript === null);
  }

  function setRequest(open: boolean) {
    if (open === requestOpen) return;
    requestOpen = open;
    if (open) ledger.withdraw(threadId);
    sync();
  }

  const admitting = () => !ended && current === null && gateReasons().length === 0;

  capture.open(
    {
      onset({ onsetSample, preRollStart, at }) {
        armed = false;
        if (!admitting() || at <= floorAt || onsetSample < cutoff) return sync();
        begin("hands-free", {
          kind: "onset",
          onsetSample,
          preRollStart: Math.max(preRollStart, cutoff),
          maxMs: HANDS_FREE_CAP_MS,
        });
      },
    },
    { gated: !captureOpen },
  );
  const unsubscribe = ledger.subscribe(sync);
  if (requestOpen) ledger.withdraw(threadId);
  if (view.live) ledger.confirmSent(threadId, view.hasMessage);
  sync();

  return {
    updateThread(next) {
      if (ended) return;
      view = next;
      // Before confirming: a confirmed send must not pump a follower past a new request.
      setRequest(next.pendingRequest);
      if (next.live) ledger.confirmSent(threadId, next.hasMessage);
      sync();
    },
    request(open) {
      if (!ended) setRequest(open);
    },
    discard() {
      if (ended) return;
      dropCurrent();
      ledger.discard(threadId);
      sync();
    },
    hold: {
      start() {
        if (!admitting()) return false;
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
    end() {
      if (ended) return;
      ended = true;
      unsubscribe();
      dropCurrent();
      ledger.discard(threadId);
      capture.close();
      emit();
    },
  };
}
