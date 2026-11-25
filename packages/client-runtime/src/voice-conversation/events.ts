import type { OrchestrationV2ThreadProjection, RunId, TurnItemId } from "@t3tools/contracts";
import { orchestrationV2CutShortReplies } from "@t3tools/shared/orchestrationV2Timeline";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { threadKey } from "../state/entities.ts";
import type { ThreadStructure, ThreadStructureTurnItem } from "../state/models.ts";
import { getProjectionArrayReplacementIndex } from "../state/orchestrationV2Projection.ts";
import type { ChildThreadApproval, PendingThreadRequests } from "../state/threadRequests.ts";

export type VoiceThreadEvent =
  | {
      readonly kind: "answer";
      readonly runId: RunId;
      readonly itemId: TurnItemId;
      readonly text: string;
    }
  | {
      readonly kind: "run-ended";
      readonly runId: RunId;
      readonly status: "failed" | "interrupted" | "cancelled";
    }
  | { readonly kind: "screen"; readonly itemId: TurnItemId } // send_to_user: a cue only
  | { readonly kind: "request"; readonly key: string }
  | { readonly kind: "request-cleared"; readonly key: string };

/** One live publication of the thread; `sequence` stays put across a history page. */
export interface ThreadMoment {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly sequence: number;
}

/** The requests that gate capture, as their selectors return them. */
export interface VoiceRequests {
  readonly own: PendingThreadRequests | null;
  readonly children: ReadonlyArray<ChildThreadApproval>;
}

export interface ThreadEventReducer {
  /**
   * What voice says between two consecutive live moments: screen cues, then requests, then runs.
   * A null `previous` is a silent baseline; a null `next` (not live) reconciles requests only.
   */
  update(
    previous: ThreadMoment | null,
    next: ThreadMoment | null,
    requests: VoiceRequests,
  ): ReadonlyArray<VoiceThreadEvent>;
  /** Read when the announcement plays: an approval's card can land after its request. */
  requestSummary(key: string): string | null | undefined;
  /** The request gate: a request of the thread or one of its children is open. */
  pendingRequest(): boolean;
}

type Run = ThreadStructure["runs"][number];
type AssistantItem<View extends ThreadStructure> = Extract<
  View["visibleTurnItems"][number]["item"],
  { readonly type: "assistant_message" }
>;

const ENDED: ReadonlySet<Run["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const SUMMARY_MAX = 80;

const isSteer = (item: ThreadStructureTurnItem) =>
  item.type === "user_message" &&
  (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer");

/** The run's answers as a folded timeline keeps them, oldest first. */
export function runAnswerItems<View extends ThreadStructure>(
  view: View,
  runId: RunId,
): Array<AssistantItem<View>> {
  const items: ThreadStructureTurnItem[] = [];
  for (let index = view.visibleTurnItems.length - 1; index >= 0; index -= 1) {
    const row = view.visibleTurnItems[index]!;
    if (row.item.runId !== runId || row.sourceThreadId !== view.thread.id) continue;
    if (row.item.type === "user_message" && !isSteer(row.item)) break; // the run's prompt
    if (row.item.parentItemId === null) items.push(row.item);
  }
  items.reverse();
  const picked = new Set<ThreadStructureTurnItem>(
    orchestrationV2CutShortReplies({ items, attempts: view.attempts, nodes: view.nodes }),
  );
  for (const item of items) {
    if (item.type === "assistant_message" && item.phase === "final_answer") picked.add(item);
  }
  const terminal = items.findLast(
    (item) =>
      item.type === "assistant_message" && item.status === "completed" && item.delivery !== "async",
  );
  if (terminal !== undefined) picked.add(terminal);
  return items.filter((item) => picked.has(item)) as Array<AssistantItem<View>>;
}

function summarize(text: string | undefined): string | null {
  const flat = text?.replace(/\s+/gu, " ").trim();
  if (!flat) return null;
  const chars = Array.from(flat);
  if (chars.length <= SUMMARY_MAX) return flat;
  const cut = chars.slice(0, SUMMARY_MAX).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space > SUMMARY_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** What voice says when a request needs the user; `summary` is the agent's own words. */
export function requestAnnouncement(
  summary: string | null,
  resolve: MFunctionType = mFallback,
): string {
  return summary === null
    ? resolve(msg("The agent needs you on screen."))
    : resolve(msg("The agent needs you on screen: {summary}", { summary }));
}

type Item = OrchestrationV2ThreadProjection["turnItems"][number];

// A send_to_user call whose message reached the screen.
const isScreened = (item: Item | undefined) =>
  item?.type === "dynamic_tool" &&
  item.status === "completed" &&
  sentMessageFromToolItem(item) !== undefined;

// Items an update replaced or appended, each with what `previous` held at its index.
function changedItems(previous: ReadonlyArray<Item>, next: ReadonlyArray<Item>) {
  if (previous === next) return [];
  const replaced = getProjectionArrayReplacementIndex(previous, next);
  const indices =
    replaced === undefined ? next.keys() : ([replaced] as ReadonlyArray<number>).values();
  const changed: Array<readonly [Item | undefined, Item]> = [];
  for (const index of indices) {
    const item = next[index]!;
    const before = previous[index];
    if (before !== item) changed.push([before?.id === item.id ? before : undefined, item]);
  }
  return changed;
}

/**
 * Turns a live thread's consecutive projections into what a voice conversation says. A run is
 * spoken only when it ends between two live moments, so catch-up and history stay silent.
 */
export function createThreadEventReducer(): ThreadEventReducer {
  let secrets = new Map<string, string | null>();
  let sources: VoiceRequests | null = null;
  let secretsChanged = false;
  let announced = new Map<string, string | null>();

  function setSecret(item: Item) {
    if (item.type !== "secret_request") return;
    const key = `secret:${item.id}`;
    if (item.secretStatus === "pending") {
      if (secrets.has(key)) return;
      secrets.set(key, summarize(item.label));
    } else if (!secrets.delete(key)) return;
    secretsChanged = true;
  }

  function diffRequests(requests: VoiceRequests): VoiceThreadEvent[] {
    if (
      !secretsChanged &&
      sources?.own === requests.own &&
      sources.children === requests.children
    ) {
      return [];
    }
    sources = requests;
    secretsChanged = false;
    const next = new Map<string, string | null>([
      ...(requests.own?.approvals ?? []).map(
        (approval) =>
          [`request:${approval.requestId}`, summarize(approval.reason ?? approval.detail)] as const,
      ),
      ...(requests.own?.userInputs ?? []).map(
        (input) => [`request:${input.requestId}`, summarize(input.questions[0]?.question)] as const,
      ),
      ...secrets,
      ...requests.children.map(
        ({ thread, title, approval }) =>
          [`child:${threadKey(thread)}:${approval.requestId}`, summarize(title)] as const,
      ),
    ]);
    const events: VoiceThreadEvent[] = [];
    for (const key of announced.keys()) {
      if (!next.has(key)) events.push({ kind: "request-cleared", key });
    }
    for (const key of next.keys()) {
      if (!announced.has(key)) events.push({ kind: "request", key });
    }
    announced = next;
    return events;
  }

  function answers(view: OrchestrationV2ThreadProjection, runId: RunId): VoiceThreadEvent[] {
    return runAnswerItems(view, runId).flatMap((item) => {
      // The projection restored deduped bodies; one still marked has no text to read.
      if (item.textOmitted === true || item.text.trim() === "") return [];
      return [{ kind: "answer" as const, runId, itemId: item.id, text: item.text }];
    });
  }

  return {
    update(previous, next, requests) {
      if (next === null) return diffRequests(requests);
      if (previous === null) {
        secrets = new Map();
        for (const item of next.projection.turnItems) setSecret(item);
        secretsChanged = true;
        return diffRequests(requests);
      }
      const before = previous.projection;
      const after = next.projection;
      if (before === after) return diffRequests(requests);
      // A history page or metadata patch applied no events, so nothing in it is new.
      const live = next.sequence !== previous.sequence;
      const runs = new Map(before.runs.map((run) => [run.id, run]));
      let lastOrdinal = 0;
      for (const run of before.runs) lastOrdinal = Math.max(lastOrdinal, run.ordinal);
      // Not ended in `previous`: open there, or newer than every run it held.
      const inPlay = (runId: RunId | null) => {
        if (runId === null) return false;
        const old = runs.get(runId);
        if (old !== undefined) return !ENDED.has(old.status);
        const run = after.runs.find((entry) => entry.id === runId);
        return run !== undefined && run.ordinal > lastOrdinal;
      };

      const screens: VoiceThreadEvent[] = [];
      // Only a run in play adds or changes these items, so an idle thread scans nothing.
      if (
        before.runs !== after.runs ||
        secrets.size > 0 ||
        before.runs.some((run) => !ENDED.has(run.status))
      ) {
        for (const [old, item] of changedItems(before.turnItems, after.turnItems)) {
          setSecret(item);
          if (live && isScreened(item) && !isScreened(old) && inPlay(item.runId)) {
            screens.push({ kind: "screen", itemId: item.id });
          }
        }
      }

      const ended: VoiceThreadEvent[] = [];
      if (live && before.runs !== after.runs) {
        for (const run of after.runs) {
          if (!inPlay(run.id)) continue;
          if (run.status === "completed") ended.push(...answers(after, run.id));
          else if (
            // A queued message removed before it started is not a stopped run.
            run.startedAt !== null &&
            (run.status === "failed" || run.status === "interrupted" || run.status === "cancelled")
          ) {
            ended.push({ kind: "run-ended", runId: run.id, status: run.status });
          }
        }
      }
      return [...screens, ...diffRequests(requests), ...ended];
    },
    requestSummary: (key) => announced.get(key),
    pendingRequest: () => announced.size > 0,
  };
}
