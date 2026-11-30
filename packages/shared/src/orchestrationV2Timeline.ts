import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts";

type TimelineRun = Pick<OrchestrationV2Run, "id" | "status"> &
  Partial<Pick<OrchestrationV2Run, "startedAt">>;
type TimelineRunAttempt = Pick<OrchestrationV2RunAttempt, "runId" | "rootNodeId" | "status">;
type TimelineTurnItem = Pick<OrchestrationV2TurnItem, "type" | "runId" | "nodeId"> & {
  readonly status?: OrchestrationV2TurnItem["status"];
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent;
};

function isOrchestrationV2SupersededInterrupt(input: {
  readonly item: TimelineTurnItem;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): boolean {
  const { item } = input;
  if (item.type !== "run_interrupt_result" || item.runId === null || item.nodeId === null) {
    return false;
  }

  const isSuperseded = input.attempts.some(
    (attempt) =>
      attempt.runId === item.runId &&
      attempt.rootNodeId === item.nodeId &&
      attempt.status === "superseded",
  );
  if (!isSuperseded) {
    return false;
  }

  // Show paired stop-then-steer results; hide legacy plain-steer results without matching requests.
  const hasMatchingRequest = input.items.some(
    (candidate) =>
      candidate.type === "run_interrupt_request" &&
      candidate.status !== "cancelled" &&
      candidate.runId === item.runId,
  );
  return !hasMatchingRequest;
}

// A run that started received its queued input, even if recovery cancelled it later.
export function isOrchestrationV2HeldRun(run: TimelineRun): boolean {
  return run.status === "queued" || (run.status === "cancelled" && run.startedAt == null);
}

export function isOrchestrationV2TurnItemVisible(input: {
  readonly item: TimelineTurnItem;
  readonly runs: ReadonlyArray<TimelineRun>;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): boolean {
  const { item } = input;
  if (
    item.runId !== null &&
    input.runs.some((run) => run.id === item.runId && run.status === "rolled_back")
  ) {
    return false;
  }

  // A steer can return to the queue before delivery. Keep its retained item out
  // of conversation history until its run starts; cancelled undelivered inputs stay hidden.
  if (
    item.type === "user_message" &&
    item.inputIntent === "queued_turn" &&
    item.runId !== null &&
    input.runs.some((run) => run.id === item.runId && isOrchestrationV2HeldRun(run))
  ) {
    return false;
  }

  return !isOrchestrationV2SupersededInterrupt({
    item,
    attempts: input.attempts,
    items: input.items,
  });
}

export function createOrchestrationV2TurnItemVisibility(input: {
  readonly runs: ReadonlyArray<TimelineRun>;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): (item: TimelineTurnItem) => boolean {
  const statuses = new Map<TimelineRun["id"], TimelineRun["status"]>();
  for (const run of input.runs) {
    if (run.status === "rolled_back" || isOrchestrationV2HeldRun(run))
      statuses.set(run.id, run.status);
    else statuses.delete(run.id);
  }
  const supersededRoots = new Map<
    TimelineRunAttempt["runId"],
    Set<TimelineRunAttempt["rootNodeId"]>
  >();
  for (const attempt of input.attempts) {
    if (attempt.status !== "superseded") continue;
    let roots = supersededRoots.get(attempt.runId);
    if (roots === undefined) supersededRoots.set(attempt.runId, (roots = new Set()));
    roots.add(attempt.rootNodeId);
  }
  if (statuses.size === 0 && supersededRoots.size === 0) return () => true;
  const interruptRuns = new Set<TimelineTurnItem["runId"]>();
  if (supersededRoots.size > 0) {
    for (const item of input.items) {
      if (item.type === "run_interrupt_request" && item.status !== "cancelled") {
        interruptRuns.add(item.runId);
      }
    }
  }
  return (item) => {
    const status = item.runId === null ? undefined : statuses.get(item.runId);
    if (status === "rolled_back") return false;
    if (
      (status === "queued" || status === "cancelled") &&
      item.type === "user_message" &&
      item.inputIntent === "queued_turn"
    )
      return false;
    return !(
      item.type === "run_interrupt_result" &&
      item.runId !== null &&
      item.nodeId !== null &&
      supersededRoots.get(item.runId)?.has(item.nodeId) === true &&
      !interruptRuns.has(item.runId)
    );
  };
}

/**
 * Top-level replies the timelines keep from superseded attempts: an attempt's last output when it
 * is an untagged reply that finished before a steer restarted the attempt.
 */
export function orchestrationV2CutShortReplies<
  Item extends Pick<
    OrchestrationV2TurnItem,
    "type" | "runId" | "nodeId" | "parentItemId" | "status" | "completedAt"
  > & { readonly phase?: string | undefined },
>(input: {
  readonly items: ReadonlyArray<Item>;
  readonly attempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "runId" | "rootNodeId" | "status" | "completedAt">
  >;
  readonly nodes: ReadonlyArray<
    Pick<OrchestrationV2ExecutionNode, "id" | "parentNodeId" | "rootNodeId">
  >;
}): ReadonlySet<Item> {
  const byRoot = new Map<string, (typeof input.attempts)[number]>();
  for (const attempt of input.attempts) {
    if (attempt.status === "superseded") byRoot.set(attempt.rootNodeId, attempt);
  }
  const replies = new Set<Item>();
  if (byRoot.size === 0) return replies;
  const nodes = new Map(input.nodes.map((node) => [node.id as string, node]));
  const outputs = new Map<(typeof input.attempts)[number], Item>();
  for (const item of input.items) {
    if (
      item.parentItemId !== null ||
      item.type === "user_message" ||
      item.type === "notification" ||
      item.type === "system_notice"
    )
      continue;
    const visited = new Set<string>();
    // An item belongs to the attempt whose root its execution node chain reaches.
    for (let nodeId: string | null = item.nodeId; nodeId !== null && !visited.has(nodeId);) {
      visited.add(nodeId);
      const node = nodes.get(nodeId);
      const attempt = byRoot.get(nodeId) ?? (node && byRoot.get(node.rootNodeId));
      if (attempt !== undefined) {
        if (attempt.runId === item.runId) outputs.set(attempt, item);
        break;
      }
      nodeId = node?.parentNodeId ?? null;
    }
  }
  for (const [attempt, item] of outputs) {
    if (
      item.type === "assistant_message" &&
      item.phase === undefined &&
      item.status === "completed" &&
      item.completedAt !== null &&
      attempt.completedAt !== null &&
      item.completedAt.epochMilliseconds < attempt.completedAt.epochMilliseconds
    )
      replies.add(item);
  }
  return replies;
}
