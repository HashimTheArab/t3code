import type { RunId, TurnItemId } from "@t3tools/contracts";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { threadKey } from "../state/entities.ts";
import type { ThreadStructure, ThreadStructureTurnItem } from "../state/models.ts";
import { getProjectionArrayReplacementIndex } from "../state/orchestrationV2Projection.ts";
import { derivePendingThreadRequests, type ChildThreadApproval } from "../state/threadRequests.ts";
import type { AppliedThreadEvent } from "../state/threadState.ts";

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

export interface ThreadEventReducer {
  /** Each applied event, from `observeThreadEvents`: the only path that speaks or ends a run. */
  event(applied: AppliedThreadEvent): ReadonlyArray<VoiceThreadEvent>;
  /**
   * A published view and its state's sequence, for requests the events have not covered: the
   * view at the start and a snapshot after a reconnect. Views that are not live are ignored.
   */
  view(
    view: ThreadStructure,
    source: { readonly live: boolean; readonly sequence: number },
  ): ReadonlyArray<VoiceThreadEvent>;
  childApprovals(approvals: ReadonlyArray<ChildThreadApproval>): ReadonlyArray<VoiceThreadEvent>;
  /**
   * The latest short summary of a pending request, or undefined once it cleared. Read when the
   * announcement plays: an approval's card lands after the request that opened the gate.
   */
  requestSummary(key: string): string | null | undefined;
}

type Run = ThreadStructure["runs"][number];
type Attempt = ThreadStructure["attempts"][number];
type AssistantItem<View extends ThreadStructure> = Extract<
  View["visibleTurnItems"][number]["item"],
  { readonly type: "assistant_message" }
>;

const ACTIVE: ReadonlySet<Run["status"]> = new Set(["preparing", "starting", "running", "waiting"]);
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

/**
 * Entries of `next` that `previous` did not hold at the same index, newest first. Scans from the
 * tail and stops at the first kept entry, which is exact for one event's replace or append.
 */
function changed<T>(previous: ReadonlyArray<T>, next: ReadonlyArray<T>): T[] {
  if (previous === next) return [];
  const replaced = getProjectionArrayReplacementIndex(previous, next);
  if (replaced !== undefined) return [next[replaced]!];
  const entries: T[] = [];
  for (let index = next.length - 1; index >= 0 && previous[index] !== next[index]; index -= 1) {
    entries.push(next[index]!);
  }
  return entries;
}

/**
 * The run's answers as a folded timeline keeps them: every final_answer reply, the last reply of
 * a superseded attempt that finished before it was superseded, and the run's last completed
 * non-async top-level reply. Oldest first.
 */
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
  const picked = new Set<ThreadStructureTurnItem>();
  for (const item of items) {
    if (item.type === "assistant_message" && item.phase === "final_answer") picked.add(item);
  }
  for (const [attempt, item] of supersededLastOutputs(view, runId, items)) {
    if (
      item.type === "assistant_message" &&
      item.phase === undefined &&
      item.status === "completed" &&
      item.completedAt !== null &&
      attempt.completedAt !== null &&
      item.completedAt.epochMilliseconds < attempt.completedAt.epochMilliseconds
    )
      picked.add(item);
  }
  const terminal = items.findLast(
    (item) =>
      item.type === "assistant_message" && item.status === "completed" && item.delivery !== "async",
  );
  if (terminal !== undefined) picked.add(terminal);
  return items.filter((item) => picked.has(item)) as Array<AssistantItem<View>>;
}

// An item belongs to the attempt whose root its execution node chain reaches, as the timelines resolve it.
function supersededLastOutputs(
  view: ThreadStructure,
  runId: RunId,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): Map<Attempt, ThreadStructureTurnItem> {
  const outputs = new Map<Attempt, ThreadStructureTurnItem>();
  const byRoot = new Map<string, Attempt>();
  for (const attempt of view.attempts) {
    if (attempt.runId === runId && attempt.status === "superseded") {
      byRoot.set(attempt.rootNodeId, attempt);
    }
  }
  if (byRoot.size === 0) return outputs;
  const nodes = new Map<string, ThreadStructure["nodes"][number]>(
    view.nodes.map((node) => [node.id, node]),
  );
  for (const item of items) {
    if (
      item.type === "user_message" ||
      item.type === "notification" ||
      item.type === "system_notice"
    )
      continue;
    const visited = new Set<string>();
    for (let nodeId: string | null = item.nodeId; nodeId !== null && !visited.has(nodeId);) {
      visited.add(nodeId);
      const node = nodes.get(nodeId);
      const attempt = byRoot.get(nodeId) ?? (node && byRoot.get(node.rootNodeId));
      if (attempt !== undefined) {
        outputs.set(attempt, item);
        break;
      }
      nodeId = node?.parentNodeId ?? null;
    }
  }
  return outputs;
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

const isRequestItem = (item: ThreadStructureTurnItem) =>
  item.type === "approval_request" ||
  item.type === "user_input_request" ||
  item.type === "secret_request";

/**
 * Turns one thread's updates into what a voice conversation says. A run is spoken only when an
 * applied event completes it after live data showed it active; requests are diffed by key.
 */
export function createThreadEventReducer(): ThreadEventReducer {
  const active = new Set<RunId>();
  const ended = new Set<RunId>();
  const screened = new Set<TurnItemId>();
  const secrets = new Map<TurnItemId, string | null>();
  let scannedRuns: ReadonlyArray<Run> | null = null;
  let own = new Map<string, string | null>();
  let children = new Map<string, string | null>();
  let announced = new Map<string, string | null>();
  let covered = -Infinity; // the last sequence whose requests are known

  // Runs a snapshot or history page brought in: active ones count only from live data.
  function scanRuns(runs: ReadonlyArray<Run>, live: boolean) {
    if (runs === scannedRuns) return;
    for (const run of runs) {
      if (ended.has(run.id)) continue;
      if (ACTIVE.has(run.status)) {
        if (live) active.add(run.id);
      } else if (ENDED.has(run.status) && active.delete(run.id)) ended.add(run.id);
    }
  }

  function endedRuns(previous: ThreadStructure, next: ThreadStructure, live: boolean): Run[] {
    scanRuns(previous.runs, live);
    scannedRuns = next.runs;
    const finished: Run[] = [];
    for (const run of changed(previous.runs, next.runs).reverse()) {
      if (ended.has(run.id)) continue;
      if (ACTIVE.has(run.status)) {
        if (live) active.add(run.id);
      } else if (ENDED.has(run.status) && active.delete(run.id)) {
        ended.add(run.id);
        finished.push(run);
      }
    }
    return finished;
  }

  function setOwnRequests(view: ThreadStructure) {
    const pending = derivePendingThreadRequests(view);
    own = new Map<string, string | null>([
      ...pending.approvals.map(
        (approval) =>
          [`request:${approval.requestId}`, summarize(approval.reason ?? approval.detail)] as const,
      ),
      ...pending.userInputs.map(
        (input) => [`request:${input.requestId}`, summarize(input.questions[0]?.question)] as const,
      ),
      ...[...secrets].map(([id, label]) => [`secret:${id}`, label] as const),
    ]);
  }

  function trackSecret(item: ThreadStructureTurnItem) {
    if (item.type !== "secret_request") return;
    if (item.secretStatus === "pending") secrets.set(item.id, summarize(item.label));
    else secrets.delete(item.id);
  }

  function diffRequests(): VoiceThreadEvent[] {
    const next = new Map([...own, ...children]);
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

  function answers(view: AppliedThreadEvent["projection"], runId: RunId): VoiceThreadEvent[] {
    return runAnswerItems(view, runId).flatMap((item) => {
      // The projection restored deduped bodies; one still marked has no text to read.
      if (item.textOmitted === true || item.text.trim() === "") return [];
      return [{ kind: "answer" as const, runId, itemId: item.id, text: item.text }];
    });
  }

  return {
    event({ previous, projection, sequence, live }) {
      covered = Math.max(covered, sequence);
      const events: VoiceThreadEvent[] = [];
      const items = changed(previous.turnItems, projection.turnItems).reverse();
      for (const item of items) {
        trackSecret(item);
        if (
          item.type === "dynamic_tool" &&
          item.status === "completed" &&
          !screened.has(item.id) &&
          (live || (item.runId !== null && active.has(item.runId))) &&
          sentMessageFromToolItem(item) !== undefined
        ) {
          screened.add(item.id);
          events.push({ kind: "screen", itemId: item.id });
        }
      }
      if (previous.runtimeRequests !== projection.runtimeRequests || items.some(isRequestItem)) {
        setOwnRequests(projection);
        events.push(...diffRequests());
      }
      for (const run of endedRuns(previous, projection, live)) {
        const { status } = run;
        if (status === "completed") events.push(...answers(projection, run.id));
        else if (status === "failed" || status === "interrupted" || status === "cancelled") {
          events.push({ kind: "run-ended", runId: run.id, status });
        }
      }
      return events;
    },
    view(view, { live, sequence }) {
      if (!live || sequence <= covered) return [];
      covered = sequence;
      secrets.clear();
      for (const item of view.turnItems) trackSecret(item);
      setOwnRequests(view);
      return diffRequests();
    },
    childApprovals(approvals) {
      children = new Map(
        approvals.map(
          ({ thread, title, approval }) =>
            [`child:${threadKey(thread)}:${approval.requestId}`, summarize(title)] as const,
        ),
      );
      return diffRequests();
    },
    requestSummary: (key) => announced.get(key),
  };
}
