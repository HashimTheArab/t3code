import type { CommandId, MessageId, SpokenMessageRefusal, ThreadId } from "@t3tools/contracts";

import type { ThreadStateInput } from "./stateBlock.ts";

export interface SpokenSubmit {
  readonly threadId: ThreadId;
  readonly text: string;
  readonly messageId: MessageId;
  readonly commandId: CommandId;
  readonly spokenHeard?: string; // what the user said, when the front model rewrote it
}

export type SpokenRefusal = SpokenMessageRefusal | "no-spoken-capability";

export type SpokenRecoveryReason =
  | { readonly kind: "request" | "connection-lost" | "editing" }
  | { readonly kind: "refused"; readonly refusal: SpokenRefusal }
  | { readonly kind: "failed" }
  | { readonly kind: "preceding-unsent" } // never submitted: the message before it was not sent
  | { readonly kind: "front-model" }; // the front model failed or was cut before it passed it on

/** `unsent`: nothing was sent, or the server refused it; `uncertain`: it may have committed. */
export type SpokenSubmitOutcome =
  | { readonly kind: "sent" }
  | { readonly kind: "unsent"; readonly reason: SpokenRecoveryReason }
  | { readonly kind: "uncertain" };

export interface ConversationThreadView {
  readonly running: boolean;
  readonly pendingRequest: boolean;
  /** What the front model is told about the thread; only a front-model conversation reads it. */
  readonly state?: ThreadStateInput;
}

export interface SpokenSendItem {
  readonly id: string;
  readonly text: string;
  /** `uncertain`: it may be on the thread, so it is only ever dismissed. */
  readonly status: "waiting" | "sending" | "unsent" | "uncertain";
  readonly reason: SpokenRecoveryReason | null; // set only when unsent
  readonly messageId: MessageId;
  readonly heard?: string; // what the user said, when the sent text is a rewrite of it
}

/** The newest item handed to the ledger on a thread, until Stop or End. */
export interface SpokenLatest {
  readonly id: string;
  readonly text: string;
  readonly messageId: MessageId;
  readonly sent: boolean; // confirmed while still the newest
  readonly heard?: string;
}

/** A send on `threadId` was confirmed, or settled unsent or uncertain. */
export type SpokenSettlement = {
  readonly kind: "sent" | "unsent" | "uncertain";
  readonly threadId: ThreadId;
};
/** A front-model item on `threadId` became unsent or uncertain, so its spoken reply misled. */
export type SpokenCorrection = {
  readonly kind: "unsent" | "uncertain";
  readonly threadId: ThreadId;
};

/**
 * The only sender of spoken messages in one environment; outlives controllers so an outcome that
 * lands after the route closed is still recorded. A thread's items go out one at a time, in order.
 */
export interface SpokenSendLedger {
  /** Sends once every earlier item on the thread settled; `withheld` adds it unsent instead. */
  send(
    threadId: ThreadId,
    input: {
      readonly text: string;
      readonly messageId: MessageId;
      /** Calls `ready()` right before the frame is written; false means it was withdrawn: send nothing. */
      readonly submit: (ready: () => boolean) => Promise<SpokenSubmitOutcome>;
      readonly withheld?: SpokenRecoveryReason;
      readonly heard?: string;
      readonly origin?: "front-model";
    },
  ): void;
  /** Every item on the thread whose frame has not left becomes unsent with `reason`. */
  withdraw(threadId: ThreadId, reason?: SpokenRecoveryReason): void;
  /** Stop or End: forgets what never reached the server; the rest keep their outcome. */
  discard(threadId: ThreadId): void;
  /** The same array until the ledger next notifies. */
  items(threadId: ThreadId): ReadonlyArray<SpokenSendItem>;
  /** The same object until it changes; a send that settles behind a newer one leaves it. */
  latest(threadId: ThreadId): SpokenLatest | null;
  /** Forgets an unsent or uncertain item. */
  dismiss(id: string): void;
  /** Returns an unsent item's text for the composer, else null. */
  take(id: string): string | null;
  /** `settled` is set when the change was a sending item's outcome. */
  subscribe(
    listener: (settled: SpokenSettlement | null, corrected: SpokenCorrection | null) => void,
  ): () => void;
}

interface LedgerRecord {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly messageId: MessageId;
  readonly submit: (ready: () => boolean) => Promise<SpokenSubmitOutcome>;
  readonly heard: string | undefined;
  readonly origin: "front-model" | undefined;
  status: SpokenSendItem["status"];
  reason: SpokenRecoveryReason | null;
  left: boolean; // its frame may have been written
}

export function createSpokenSendLedger(): SpokenSendLedger {
  const records = new Map<string, LedgerRecord>();
  type Listener = (settled: SpokenSettlement | null, corrected: SpokenCorrection | null) => void;
  const listeners = new Set<Listener>();
  const latest = new Map<ThreadId, SpokenLatest>();
  let nextId = 0;

  const snapshots = new Map<ThreadId, ReadonlyArray<SpokenSendItem>>(); // until the next notify
  // `failed`: the records this change made unsent or uncertain.
  const notify = (settled: SpokenSettlement | null, failed: ReadonlyArray<LedgerRecord> = []) => {
    snapshots.clear();
    const voiced = failed.filter((record) => record.origin === "front-model");
    const corrected: SpokenCorrection | null =
      voiced.length === 0
        ? null
        : {
            kind: voiced.some((record) => record.status === "uncertain") ? "uncertain" : "unsent",
            threadId: voiced[0]!.threadId,
          };
    for (const listener of listeners) listener(settled, corrected);
  };
  const onThread = (threadId: ThreadId) =>
    [...records.values()].filter((record) => record.threadId === threadId);
  const live = (record: LedgerRecord) => records.get(record.id) === record;
  // A sending item can still wait behind another command on the thread before its frame leaves.
  const withdrawable = (record: LedgerRecord) =>
    record.status === "waiting" || (record.status === "sending" && !record.left);
  // Only a refusal reached the server; every other unsent item never left this client.
  const neverLeft = (record: LedgerRecord) =>
    withdrawable(record) || (record.status === "unsent" && record.reason?.kind !== "refused");

  function pump(threadId: ThreadId) {
    const thread = onThread(threadId);
    if (thread.some((record) => record.status === "sending")) return;
    const next = thread.find((record) => record.status === "waiting");
    if (next) submit(next);
  }

  function submit(record: LedgerRecord) {
    record.status = "sending";
    const settle = (outcome: SpokenSubmitOutcome) => {
      if (!live(record) || record.status !== "sending") return;
      if (outcome.kind === "sent") {
        const newest = latest.get(record.threadId);
        if (newest?.id === record.id) latest.set(record.threadId, { ...newest, sent: true });
        records.delete(record.id);
        pump(record.threadId);
        return notify({ kind: "sent", threadId: record.threadId });
      }
      if (outcome.kind === "unsent") {
        record.status = "unsent";
        record.reason = outcome.reason;
      } else record.status = "uncertain";
      const waiting = onThread(record.threadId).filter((other) => other.status === "waiting");
      for (const other of waiting) {
        other.status = "unsent";
        other.reason = { kind: "preceding-unsent" };
      }
      notify({ kind: outcome.kind, threadId: record.threadId }, [record, ...waiting]);
    };
    const ready = () => {
      if (!live(record) || record.status !== "sending") return false;
      record.left = true;
      return true;
    };
    record.submit(ready).then(settle, () => settle({ kind: "uncertain" }));
  }

  return {
    send(threadId, input) {
      const record: LedgerRecord = {
        id: `spoken-${++nextId}`,
        threadId,
        text: input.text,
        messageId: input.messageId,
        submit: input.submit,
        heard: input.heard,
        origin: input.origin,
        status: input.withheld ? "unsent" : "waiting",
        reason: input.withheld ?? null,
        left: false,
      };
      records.set(record.id, record);
      latest.set(threadId, {
        id: record.id,
        text: record.text,
        messageId: record.messageId,
        sent: false,
        ...(record.heard === undefined ? {} : { heard: record.heard }),
      });
      pump(threadId);
      notify(null, record.status === "unsent" ? [record] : []);
    },
    withdraw(threadId, reason = { kind: "request" }) {
      const withdrawn = onThread(threadId).filter(withdrawable);
      for (const record of withdrawn) {
        record.status = "unsent";
        record.reason = reason;
      }
      if (withdrawn.length > 0) notify(null, withdrawn);
    },
    discard(threadId) {
      const discarded = onThread(threadId).filter(neverLeft);
      for (const record of discarded) records.delete(record.id);
      if (latest.delete(threadId) || discarded.length > 0) notify(null);
    },
    items(threadId) {
      let items = snapshots.get(threadId);
      if (items === undefined) {
        items = onThread(threadId).map(({ id, text, status, reason, messageId, heard }) => ({
          id,
          text,
          status,
          reason,
          messageId,
          ...(heard === undefined ? {} : { heard }),
        }));
        snapshots.set(threadId, items);
      }
      return items;
    },
    latest: (threadId) => latest.get(threadId) ?? null,
    dismiss(id) {
      const record = records.get(id);
      if (record?.status !== "unsent" && record?.status !== "uncertain") return;
      records.delete(id);
      notify(null);
    },
    take(id) {
      const record = records.get(id);
      if (record?.status !== "unsent") return null;
      records.delete(id);
      notify(null);
      return record.text;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
