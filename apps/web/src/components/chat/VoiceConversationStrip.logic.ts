import type {
  ConversationPauseReason,
  ConversationStandbyReason,
  ConversationState,
  SpokenLatest,
  SpokenRecoveryReason,
  SpokenSendItem,
} from "@t3tools/client-runtime/voice-conversation";
import type { OrchestrationV2Run } from "@t3tools/contracts";

export type VoiceStripPhase =
  | { readonly kind: "paused"; readonly reason: ConversationPauseReason }
  | { readonly kind: "standby"; readonly reason: ConversationStandbyReason }
  | {
      readonly kind:
        | "ended"
        | "opening"
        | "muted"
        | "hearing"
        | "transcribing"
        | "speaking"
        | "request"
        | "preview"
        | "front-model"
        | "editing"
        | "background"
        | "sending"
        | "working"
        | "listening";
    };

/** The one state the strip names: the open utterance, then our audio, then what gates capture. */
export function voiceStripPhase(state: ConversationState, working: boolean): VoiceStripPhase {
  const { status } = state;
  switch (status.kind) {
    case "paused":
    case "standby":
      return status;
    case "ended":
    case "opening":
    case "muted":
    case "transcribing":
      return { kind: status.kind };
    // Only after speech is confirmed: a gate onset alone never shows.
    case "capturing":
      return { kind: "hearing" };
  }
  // Half-duplex capture stays closed through cues and the echo tail, not just a spoken reply.
  if (state.speech.speaking || state.gate.includes("playback")) return { kind: "speaking" };
  for (const reason of ["request", "preview", "front-model", "editing", "background"] as const) {
    if (state.gate.includes(reason)) return { kind: reason };
  }
  if (status.kind === "sending") return { kind: "sending" };
  return { kind: working ? "working" : "listening" };
}

/** Capture cannot hear the room, so a screen reader speaking now is never sent. */
export function voiceCaptureClosed(state: ConversationState | null): boolean {
  if (state === null) return true;
  const { kind } = state.status;
  return kind === "muted" || kind === "standby" || kind === "paused" || kind === "ended";
}

export type SpokenDelivery =
  | { readonly kind: "sending" | "uncertain" | "sent" | "queued" }
  | { readonly kind: "unsent"; readonly reason: SpokenRecoveryReason };

export function spokenItemDelivery(item: SpokenSendItem): SpokenDelivery {
  if (item.status === "unsent")
    return { kind: "unsent", reason: item.reason ?? { kind: "failed" } };
  return { kind: item.status === "uncertain" ? "uncertain" : "sending" };
}

/** Null once it left the ledger without a confirmed send: Stop, Dismiss or Move to composer. */
export function lastSpokenDelivery(
  latest: SpokenLatest | null,
  sends: ReadonlyArray<SpokenSendItem>,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "userMessageId" | "status">>,
): SpokenDelivery | null {
  if (latest === null) return null;
  const held = sends.find((item) => item.id === latest.id);
  if (held) return spokenItemDelivery(held);
  if (!latest.sent) return null;
  const queued = runs.some(
    (run) => run.userMessageId === latest.messageId && run.status === "queued",
  );
  return { kind: queued ? "queued" : "sent" };
}
