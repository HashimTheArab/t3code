import type {
  CommandId,
  MessageId,
  OrchestrationV2TurnCapabilities,
  SpokenMessageRefusal,
  ThreadId,
} from "@t3tools/contracts";

export type SpokenDispatchMode = "auto" | "queue";

export interface SpokenSubmit {
  readonly threadId: ThreadId;
  readonly text: string;
  readonly messageId: MessageId;
  readonly commandId: CommandId;
  readonly context: { readonly spoken: true };
  readonly dispatchMode: SpokenDispatchMode;
}

export type SpokenRefusal = SpokenMessageRefusal | "no-spoken-capability";

export type SpokenSubmitOutcome =
  | { readonly kind: "sent" }
  | { readonly kind: "refused"; readonly reason: SpokenRefusal }
  | { readonly kind: "failed"; readonly committed: "no" | "unknown" };

export interface ConversationThreadView {
  readonly running: boolean;
  // The active session's; null in the provider-startup gap.
  readonly turns: Pick<
    OrchestrationV2TurnCapabilities,
    "supportsActiveSteering" | "activeSteeringInterruptsTools"
  > | null;
  readonly followUpBehavior: "queue" | "steer";
  readonly pendingRequest: boolean;
  readonly live: boolean; // a synchronized projection is current
  hasMessage(messageId: MessageId): boolean;
}

/** How speech joins the thread: never a steer that restarts the turn or cancels tools. */
export function spokenDispatchMode(
  view: Pick<ConversationThreadView, "running" | "turns" | "followUpBehavior">,
): SpokenDispatchMode {
  if (!view.running) return "auto";
  return view.turns?.supportsActiveSteering === true &&
    view.turns.activeSteeringInterruptsTools !== true &&
    view.followUpBehavior === "steer"
    ? "auto"
    : "queue";
}

export type SpokenRecoveryReason =
  | { readonly kind: "request" }
  | { readonly kind: "refused"; readonly refusal: SpokenRefusal }
  | { readonly kind: "failed" }
  | { readonly kind: "absent" }
  | { readonly kind: "preceding-unsent" }; // never submitted: the message before it was not sent

export interface SpokenSendItem {
  readonly id: string;
  readonly text: string;
  readonly status: "waiting" | "sending" | "unknown" | "unsent";
  readonly reason: SpokenRecoveryReason | null; // set only when unsent
  readonly messageId: MessageId;
}

/** One utterance's place in its thread's send order, held from its onset until it sends or drops. */
export interface SpokenSlot {
  /** Sends when every earlier send on the thread is settled, unless it was already withdrawn. */
  send(input: {
    readonly text: string;
    readonly messageId: MessageId;
    readonly commandId: CommandId;
    readonly dispatchMode: () => SpokenDispatchMode; // read when the send starts
  }): void;
  drop(): void;
}

/**
 * The only sender of spoken messages in one environment; outlives controllers so an outcome that
 * lands after the route closed is still recorded. Sends on a thread go out one at a time in
 * capture order, and nothing is ever resent.
 */
export interface SpokenSendLedger {
  begin(threadId: ThreadId): SpokenSlot;
  /** A request opened: everything not yet submitted on the thread becomes unsent. */
  withdraw(threadId: ThreadId): void;
  /** Stop or End: forgets everything never submitted; submitted sends keep their recovery. */
  discard(threadId: ThreadId): void;
  items(threadId: ThreadId): ReadonlyArray<SpokenSendItem>;
  hasUnknown(threadId: ThreadId): boolean;
  /** How many sends on the thread were confirmed sent or committed, ever. */
  sent(threadId: ThreadId): number;
  /** Call only with a live projection: one lacking a message proves nothing. */
  confirmSent(threadId: ThreadId, hasMessage: (messageId: MessageId) => boolean): void;
  /** Forgets an unsent or unknown item, releasing the thread without resending. */
  dismiss(id: string): void;
  /** Returns an unsent item's text for the composer, else null. */
  take(id: string): string | null;
  subscribe(listener: () => void): () => void;
}

export interface SpokenSendLedgerDeps {
  submit(input: SpokenSubmit): Promise<SpokenSubmitOutcome>;
  /**
   * `absent` must mean the command can no longer commit. Rejections leave the item unknown: the
   * binding waits for a live session and retries transport failures itself.
   */
  reconcile(input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
  }): Promise<"committed" | "absent">;
}

interface LedgerRecord {
  readonly id: string;
  readonly threadId: ThreadId;
  send: {
    readonly text: string;
    readonly messageId: MessageId;
    readonly commandId: CommandId;
    readonly dispatchMode: () => SpokenDispatchMode;
  } | null; // null while the slot's utterance is still being heard or transcribed
  status: "waiting" | "sending" | "unknown" | "unsent";
  reason: SpokenRecoveryReason | null;
  submitted: boolean;
  seen: boolean; // a live projection showed it while sending
}

export function createSpokenSendLedger(deps: SpokenSendLedgerDeps): SpokenSendLedger {
  const records = new Map<string, LedgerRecord>();
  const listeners = new Set<() => void>();
  const sentCounts = new Map<ThreadId, number>();
  let nextId = 0;

  const notify = () => {
    for (const listener of listeners) listener();
  };
  const onThread = (threadId: ThreadId) =>
    [...records.values()].filter((record) => record.threadId === threadId);
  const live = (record: LedgerRecord) => records.get(record.id) === record;

  const unsend = (record: LedgerRecord, reason: SpokenRecoveryReason) => {
    record.status = "unsent";
    record.reason = reason;
    for (const other of onThread(record.threadId)) {
      if (other.status === "waiting") {
        other.status = "unsent";
        other.reason = { kind: "preceding-unsent" };
      }
    }
  };

  const release = (record: LedgerRecord) => {
    records.delete(record.id);
    pump(record.threadId);
  };
  const countSent = (threadId: ThreadId) =>
    sentCounts.set(threadId, (sentCounts.get(threadId) ?? 0) + 1);
  const confirm = (record: LedgerRecord) => {
    countSent(record.threadId);
    release(record);
  };

  function pump(threadId: ThreadId) {
    const thread = onThread(threadId);
    if (thread.some((record) => record.status === "sending" || record.status === "unknown")) {
      return;
    }
    const next = thread.find((record) => record.status === "waiting");
    if (next?.send) submit(next, next.send);
  }

  function submit(record: LedgerRecord, send: NonNullable<LedgerRecord["send"]>) {
    record.status = "sending";
    record.submitted = true;
    const input: SpokenSubmit = {
      threadId: record.threadId,
      text: send.text,
      messageId: send.messageId,
      commandId: send.commandId,
      context: { spoken: true },
      dispatchMode: send.dispatchMode(),
    };
    const unknown = () => {
      if (!live(record) || record.status !== "sending") return;
      if (record.seen) {
        confirm(record);
        return notify();
      }
      record.status = "unknown";
      notify();
      deps.reconcile(input).then(
        (result) => {
          if (!live(record) || record.status !== "unknown") return;
          if (result === "committed") confirm(record);
          else unsend(record, { kind: "absent" });
          notify();
        },
        () => undefined,
      );
    };
    deps.submit(input).then((outcome) => {
      if (!live(record) || record.status !== "sending") return;
      if (outcome.kind === "sent") confirm(record);
      else if (outcome.kind === "refused")
        unsend(record, { kind: "refused", refusal: outcome.reason });
      else if (outcome.committed === "no") unsend(record, { kind: "failed" });
      else return unknown();
      notify();
    }, unknown);
  }

  return {
    begin(threadId) {
      const record: LedgerRecord = {
        id: `spoken-${++nextId}`,
        threadId,
        send: null,
        status: "waiting",
        reason: null,
        submitted: false,
        seen: false,
      };
      records.set(record.id, record);
      return {
        send(send) {
          if (!live(record) || record.send !== null) return;
          record.send = send;
          if (record.status === "waiting") pump(threadId);
          notify();
        },
        drop() {
          if (!live(record) || record.send !== null) return;
          release(record);
          notify();
        },
      };
    },
    withdraw(threadId) {
      let changed = false;
      for (const record of onThread(threadId)) {
        if (record.status !== "waiting") continue;
        record.status = "unsent";
        record.reason = { kind: "request" };
        changed = true;
      }
      if (changed) notify();
    },
    discard(threadId) {
      let changed = false;
      for (const record of onThread(threadId)) {
        if (record.submitted) continue;
        records.delete(record.id);
        changed = true;
      }
      if (changed) notify();
    },
    items(threadId) {
      return onThread(threadId).flatMap(({ id, send, status, reason }) =>
        send ? [{ id, text: send.text, status, reason, messageId: send.messageId }] : [],
      );
    },
    hasUnknown(threadId) {
      return onThread(threadId).some((record) => record.status === "unknown");
    },
    sent: (threadId) => sentCounts.get(threadId) ?? 0,
    confirmSent(threadId, hasMessage) {
      let changed = false;
      for (const record of onThread(threadId)) {
        if (!record.send || !hasMessage(record.send.messageId)) continue;
        if (record.status === "unknown") {
          records.delete(record.id);
          countSent(threadId);
          changed = true;
        } else if (record.status === "sending") record.seen = true;
      }
      if (!changed) return;
      pump(threadId);
      notify();
    },
    dismiss(id) {
      const record = records.get(id);
      if (record?.status === "unknown") {
        unsend(record, { kind: "absent" });
        records.delete(id);
        notify();
      } else if (record?.status === "unsent") {
        records.delete(id);
        notify();
      }
    },
    take(id) {
      const record = records.get(id);
      if (record?.status !== "unsent" || !record.send) return null;
      records.delete(id);
      notify();
      return record.send.text;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
