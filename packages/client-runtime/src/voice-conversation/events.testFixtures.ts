import {
  EventId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { applyOrchestrationV2ProjectionEvent } from "../state/orchestrationV2Projection.ts";
import { v2Now, v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import type { AppliedThreadEvent } from "../state/threadState.ts";

type TurnItemOf<Type extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { readonly type: Type }
>;
type ReplyOptions = {
  readonly phase?: TurnItemOf<"assistant_message">["phase"];
  readonly status?: "running" | "completed";
  readonly delivery?: "async";
  readonly nodeId?: NodeId;
  readonly omitText?: boolean;
};

/** Builds one thread's domain events with increasing ordinals and timestamps. */
export function fixtureThread() {
  let clock = 0;
  let ordinal = 0;
  const runs = new Map<string, OrchestrationV2Run>();
  const replies = new Map<string, TurnItemOf<"assistant_message">>();
  const tick = () => DateTime.add(v2Now, { seconds: ++clock });
  const event = <Event extends OrchestrationV2DomainEvent>(
    type: Event["type"],
    payload: Event["payload"],
  ) =>
    ({
      id: EventId.make(`event-${clock}-${type}`),
      type,
      threadId: v2ThreadId,
      occurredAt: tick(),
      payload,
    }) as OrchestrationV2DomainEvent;
  const base = (id: string, runId: string | null, nodeId: NodeId | null = null) => {
    const now = tick();
    return {
      id: TurnItemId.make(id),
      threadId: v2ThreadId,
      runId: runId === null ? null : RunId.make(runId),
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ++ordinal,
      title: null,
      startedAt: now,
      updatedAt: now,
    };
  };
  const userMessage = (
    runId: string,
    text: string,
    inputIntent: TurnItemOf<"user_message">["inputIntent"],
  ): OrchestrationV2DomainEvent => {
    const item = base(`${runId}:user:${text}`, runId);
    return event("turn-item.updated", {
      ...item,
      status: "completed",
      completedAt: item.startedAt,
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`${runId}:user:${text}`),
      inputIntent,
      text,
      attachments: [],
    });
  };

  return {
    /** A run in `status`; the first call for a run also adds its prompt. */
    run(
      id: string,
      status: OrchestrationV2Run["status"],
      prompt = "Do it",
    ): OrchestrationV2DomainEvent[] {
      const known = runs.get(id);
      const now = tick();
      const run: OrchestrationV2Run = {
        id: RunId.make(id),
        threadId: v2ThreadId,
        ordinal: known?.ordinal ?? runs.size + 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: v2Projection.thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`${id}:user:${prompt}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: known?.requestedAt ?? now,
        startedAt: known?.startedAt ?? now,
        completedAt: ["preparing", "queued", "starting", "running", "waiting"].includes(status)
          ? null
          : now,
        checkpointId: null,
        contextHandoffId: null,
      };
      runs.set(id, run);
      return known === undefined
        ? [event("run.created", run), userMessage(id, prompt, "turn_start")]
        : [event("run.updated", run)];
    },
    steer(runId: string, text: string): OrchestrationV2DomainEvent[] {
      return [userMessage(runId, text, "steer")];
    },
    /** A reply's message and item; calling again with the same key updates that reply. */
    reply(runId: string, key: string, text: string, options: ReplyOptions = {}) {
      const known = replies.get(key);
      const item = base(key, runId, options.nodeId ?? null);
      const status = options.status ?? "completed";
      const messageId = MessageId.make(`message:${key}`);
      const reply: TurnItemOf<"assistant_message"> = {
        ...item,
        ordinal: known?.ordinal ?? item.ordinal,
        startedAt: known?.startedAt ?? item.startedAt,
        status,
        completedAt: status === "completed" ? item.updatedAt : null,
        type: "assistant_message",
        ...(options.phase === undefined ? {} : { phase: options.phase }),
        ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
        messageId,
        text: options.omitText === true ? "" : text,
        ...(options.omitText === true ? { textOmitted: true as const } : {}),
        streaming: status === "running",
      };
      replies.set(key, reply);
      return [
        event("message.updated", {
          createdBy: "agent",
          creationSource: "provider",
          id: messageId,
          threadId: v2ThreadId,
          runId: RunId.make(runId),
          nodeId: reply.nodeId,
          role: "assistant",
          text,
          attachments: [],
          streaming: status === "running",
          createdAt: reply.startedAt!,
          updatedAt: reply.updatedAt,
        }),
        event("turn-item.updated", reply),
      ];
    },
    tool(runId: string, key: string, toolName: string, output: unknown) {
      const item = base(key, runId);
      return [
        event("turn-item.updated", {
          ...item,
          status: "completed",
          completedAt: item.updatedAt,
          type: "dynamic_tool",
          toolName,
          input: {},
          output,
        }),
      ];
    },
    approval(runId: string, key: string, status: OrchestrationV2RuntimeRequest["status"]) {
      const nodeId = NodeId.make(`${key}:node`);
      const now = tick();
      const request: OrchestrationV2RuntimeRequest = {
        id: RuntimeRequestId.make(key),
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command",
        status,
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: status === "pending" ? null : now,
      };
      const events = [event("runtime-request.updated", request)];
      if (status !== "pending") return events;
      const item = base(`${key}:card`, runId, nodeId);
      return [
        ...events,
        event("turn-item.updated", {
          ...item,
          status: "waiting",
          completedAt: null,
          type: "approval_request",
          requestId: request.id,
          requestKind: "command",
          prompt: "rm -rf build",
          reason: "Clean the build folder",
        }),
      ];
    },
    question(runId: string, key: string, status: OrchestrationV2RuntimeRequest["status"]) {
      const nodeId = NodeId.make(`${key}:node`);
      const now = tick();
      const request: OrchestrationV2RuntimeRequest = {
        id: RuntimeRequestId.make(key),
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status,
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: status === "pending" ? null : now,
      };
      const item = base(`${key}:card`, runId, nodeId);
      return [
        event("turn-item.updated", {
          ...item,
          id: TurnItemId.make(`${key}:card`),
          status: status === "pending" ? "waiting" : "completed",
          completedAt: null,
          type: "user_input_request",
          requestId: request.id,
          questions: [{ id: "q", header: "Scope", question: "Which scope?", options: [] }],
        }),
        event("runtime-request.updated", request),
      ];
    },
    secret(runId: string, key: string, secretStatus: TurnItemOf<"secret_request">["secretStatus"]) {
      const item = base(key, runId);
      return [
        event("turn-item.updated", {
          ...item,
          id: TurnItemId.make(key),
          status: secretStatus === "pending" ? "waiting" : "completed",
          completedAt: null,
          type: "secret_request",
          // oxlint-disable-next-line t3code/no-untranslated-copy -- an agent's words in a fixture
          label: "GitHub token",
          reason: "To open the pull request",
          secretStatus,
        }),
      ];
    },
    /** An attempt and its root node; items reach it through `nodeId`. */
    attempt(runId: string, key: string, status: OrchestrationV2RunAttempt["status"]) {
      const rootNodeId = NodeId.make(`${key}:root`);
      const now = tick();
      const node: OrchestrationV2ExecutionNode = {
        id: rootNodeId,
        threadId: v2ThreadId,
        runId: RunId.make(runId),
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: true,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const attempt: OrchestrationV2RunAttempt = {
        id: RunAttemptId.make(key),
        runId: RunId.make(runId),
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: ProviderThreadId.make("provider-thread"),
        providerTurnId: null,
        reason: "initial",
        status,
        startedAt: now,
        completedAt: status === "pending" || status === "running" ? null : now,
      };
      return {
        rootNodeId,
        events: [event("node.updated", node), event("run-attempt.updated", attempt)],
      };
    },
  };
}

/** Applies events with the client's own reducer, as `observeThreadEvents` reports them. */
export function applyFixtureEvents(
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
  from: OrchestrationV2ThreadProjection = v2Projection,
  options: { readonly firstSequence?: number; readonly live?: boolean } = {},
): {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly applied: AppliedThreadEvent[];
} {
  let projection = from;
  let sequence = options.firstSequence ?? 1;
  const applied: AppliedThreadEvent[] = [];
  for (const event of events) {
    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    const at = sequence++;
    if (next === null || next === projection) continue;
    applied.push({
      previous: projection,
      projection: next,
      sequence: at,
      live: options.live ?? true,
    });
    projection = next;
  }
  return { projection, applied };
}

export interface VoiceAnswerFixture {
  readonly name: string;
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  /** What each run's turn keeps visible once it folds, oldest first. */
  readonly answers: ReadonlyArray<{ readonly runId: RunId; readonly texts: ReadonlyArray<string> }>;
}

function answerFixture(
  name: string,
  build: (thread: ReturnType<typeof fixtureThread>) => OrchestrationV2DomainEvent[][],
  answers: Record<string, ReadonlyArray<string>>,
): VoiceAnswerFixture {
  return {
    name,
    events: build(fixtureThread()).flat(),
    answers: Object.entries(answers).map(([runId, texts]) => ({ runId: RunId.make(runId), texts })),
  };
}

/** Shared by the voice reducer and both timelines, so all three pick the same answers. */
export const VOICE_ANSWER_FIXTURES: ReadonlyArray<VoiceAnswerFixture> = [
  answerFixture(
    "phase-tagged final answer after commentary",
    (t) => [
      t.run("run-1", "running"),
      t.reply("run-1", "commentary", "Looking at the tests.", { phase: "commentary" }),
      t.tool("run-1", "search", "rg", { matches: 3 }),
      t.reply("run-1", "final", "All tests pass.", { phase: "final_answer" }),
      t.run("run-1", "completed"),
    ],
    { "run-1": ["All tests pass."] },
  ),
  answerFixture(
    "untagged provider: the last completed reply",
    (t) => [
      t.run("run-1", "running"),
      t.reply("run-1", "first", "Let me check."),
      t.tool("run-1", "search", "rg", { matches: 3 }),
      t.reply("run-1", "last", "Found it in main.ts."),
      t.run("run-1", "completed"),
    ],
    { "run-1": ["Found it in main.ts."] },
  ),
  answerFixture(
    "Claude reply re-published as the final answer",
    (t) => [
      t.run("run-1", "running"),
      t.tool("run-1", "read", "Read", { ok: true }),
      t.reply("run-1", "answer", "Done."),
      t.reply("run-1", "answer", "Done.", { phase: "final_answer" }),
      t.run("run-1", "completed"),
    ],
    { "run-1": ["Done."] },
  ),
  answerFixture(
    "Claude answers, then reads a steer and answers it",
    (t) => [
      t.run("run-1", "running"),
      t.tool("run-1", "read", "Read", { ok: true }),
      t.reply("run-1", "answer", "The build is green."),
      t.reply("run-1", "answer", "The build is green.", { phase: "final_answer" }),
      t.steer("run-1", "Also check lint"),
      t.tool("run-1", "lint", "Bash", { ok: true }),
      t.reply("run-1", "steer-answer", "Lint is clean too."),
      t.run("run-1", "completed"),
    ],
    { "run-1": ["The build is green.", "Lint is clean too."] },
  ),
  answerFixture(
    "an unread steer requeued as its own run",
    (t) => [
      t.run("run-1", "running"),
      t.tool("run-1", "read", "Read", { ok: true }),
      t.reply("run-1", "answer", "First done."),
      t.run("run-1", "completed"),
      t.run("run-2", "running", "And the second thing"),
      t.tool("run-2", "read", "Read", { ok: true }),
      t.reply("run-2", "answer-2", "Second done."),
      t.run("run-2", "completed"),
    ],
    { "run-1": ["First done."], "run-2": ["Second done."] },
  ),
];
