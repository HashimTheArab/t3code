import type {
  ConversationPauseReason,
  ConversationStandbyReason,
  ConversationState,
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
        | "muted"
        | "hearing"
        | "transcribing"
        | "speaking"
        | "request"
        | "editing"
        | "background"
        | "send-unknown"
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
    case "muted":
    case "transcribing":
      return { kind: status.kind };
    // Only after speech is confirmed: a gate onset alone never shows.
    case "capturing":
      return { kind: "hearing" };
  }
  if (state.speech.speaking) return { kind: "speaking" };
  for (const reason of ["request", "editing", "background", "send-unknown"] as const) {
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
  | { readonly kind: "sending" | "unknown" | "sent" | "queued" }
  | { readonly kind: "unsent"; readonly reason: SpokenRecoveryReason };

export function spokenItemDelivery(item: SpokenSendItem): SpokenDelivery {
  if (item.status === "unsent")
    return { kind: "unsent", reason: item.reason ?? { kind: "failed" } };
  return { kind: item.status === "unknown" ? "unknown" : "sending" };
}

/** The newest voice message, and the confirmed-send count when the ledger last held it. */
export interface LastSpoken {
  readonly item: SpokenSendItem;
  readonly sentBefore: number;
  readonly seen: ReadonlySet<string>;
}

/** Follows the newest message; once it leaves the ledger, the last view of it is kept. */
export function followLastSpoken(
  previous: LastSpoken | null,
  sends: ReadonlyArray<SpokenSendItem>,
  sentCount: number,
): LastSpoken | null {
  const fresh = sends.filter((item) => !previous?.seen.has(item.id));
  const item = fresh.at(-1) ?? sends.find((held) => held.id === previous?.item.id);
  if (item === undefined) return previous;
  if (item === previous?.item && sentCount === previous.sentBefore) return previous;
  return {
    item,
    sentBefore: sentCount,
    seen:
      fresh.length === 0
        ? previous!.seen
        : new Set([...(previous?.seen ?? []), ...fresh.map((entry) => entry.id)]),
  };
}

/** Null once it left the ledger without a confirmed send: Stop, Dismiss or Move to composer. */
export function lastSpokenDelivery(
  last: LastSpoken | null,
  sends: ReadonlyArray<SpokenSendItem>,
  sentCount: number,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "userMessageId" | "status">>,
): SpokenDelivery | null {
  if (last === null) return null;
  const held = sends.find((item) => item.id === last.item.id);
  if (held) return spokenItemDelivery(held);
  if (sentCount <= last.sentBefore) return null;
  const queued = runs.some(
    (run) => run.userMessageId === last.item.messageId && run.status === "queued",
  );
  return { kind: queued ? "queued" : "sent" };
}
