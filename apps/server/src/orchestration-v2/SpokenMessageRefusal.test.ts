import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2RuntimeRequest,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5" };
/** Runs once at the next capability read, as a provider event racing the send. */
let onCapabilities: Effect.Effect<void> = Effect.void;
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () =>
    Effect.suspend(() => {
      const hook = onCapabilities;
      onCapabilities = Effect.void;
      return hook;
    }).pipe(Effect.as(CodexProviderCapabilitiesV2)),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process is started before the worker runs"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "spoken-message-refusal" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
).pipe(Layer.provide(NodeCrypto.layer));

const send = (
  threadId: ThreadId,
  id: string,
  options: { readonly spoken?: boolean; readonly text?: string; readonly queue?: boolean } = {},
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:${threadId}:${id}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${id}`),
      text: options.text ?? id,
      ...(options.spoken ? { context: { version: 1 as const, records: [], spoken: true } } : {}),
      attachments: [],
      ...(options.queue
        ? { dispatchMode: { type: "queue_after_active" as const } }
        : {
            dispatchMode: { type: "start_immediately" as const },
            deliveryIntent: "auto" as const,
          }),
      createdBy: "user",
      creationSource: "web",
    }),
  );

const createThread = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:spoken-refusal"),
      title: "Voice",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );

const request = (id: string, status: OrchestrationV2RuntimeRequest["status"] = "pending") =>
  ({
    id: RuntimeRequestId.make(`request:${id}`),
    nodeId: NodeId.make(`node:${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status,
    responseCapability: { type: "message" },
    createdAt: DateTime.makeUnsafe("2026-11-01T00:00:00Z"),
    resolvedAt: status === "pending" ? null : DateTime.makeUnsafe("2026-11-01T00:00:01Z"),
  }) satisfies OrchestrationV2RuntimeRequest;

/** Opens an approval on the thread, or on a running subagent of it. */
const openApproval = Effect.fn("openApproval")(function* (
  threadId: ThreadId,
  where: "thread" | "child",
  status: OrchestrationV2RuntimeRequest["status"] = "pending",
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  if (where === "thread") {
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:${threadId}:request:${status}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: request(threadId, status),
        },
      ],
    });
    return;
  }
  const childId = ThreadId.make(`${threadId}:child`);
  const parent = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(threadId);
  const child: OrchestrationV2AppThread = {
    ...parent,
    id: childId,
    creationSource: "server",
    lineage: { parentThreadId: threadId, relationshipToParent: "subagent", rootThreadId: threadId },
  };
  const runId = RunId.make(`run:${childId}`);
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:${childId}`),
        type: "thread.created",
        threadId: childId,
        occurredAt: now,
        payload: child,
      },
      {
        id: EventId.make(`event:${runId}`),
        type: "run.created",
        threadId: childId,
        runId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId: childId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${runId}`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "waiting",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        id: EventId.make(`event:${childId}:request`),
        type: "runtime-request.updated",
        threadId: childId,
        occurredAt: now,
        payload: request(childId),
      },
    ],
  });
});

const messageIds = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
      projection.messages.map((message) => message.id),
    ),
  );

it.layer(layerTest)("spoken messages and pending requests", (it) => {
  it.effect.each(["thread", "child"] as const)(
    "refuses a spoken send while the %s asks the user, recording only the refusal",
    (where) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:spoken-refused:${where}`);
        yield* createThread(threadId);
        // The client has not seen this request; the server reads it under the thread lock.
        yield* openApproval(threadId, where);

        const refused = yield* send(threadId, "spoken", { spoken: true }).pipe(Effect.flip);
        assert.equal(refused._tag, "OrchestratorSpokenMessageRefusedError");
        assert.deepInclude(refused, { reason: "request-pending" });
        assert.deepEqual(yield* messageIds(threadId), []);

        // A typed message there behaves as it does today.
        yield* send(threadId, "typed");
        assert.deepEqual(yield* messageIds(threadId), [
          MessageId.make(`message:${threadId}:typed`),
        ]);

        if (where === "thread") {
          // A resend whose refusal was lost stays refused once the request is answered.
          yield* openApproval(threadId, where, "resolved");
          const resent = yield* send(threadId, "spoken", { spoken: true }).pipe(Effect.flip);
          assert.equal(resent._tag, "OrchestratorSpokenMessageRefusedError");
          assert.notInclude(
            yield* messageIds(threadId),
            MessageId.make(`message:${threadId}:spoken`),
          );
          yield* send(threadId, "spoken-fresh", { spoken: true });
          assert.include(
            yield* messageIds(threadId),
            MessageId.make(`message:${threadId}:spoken-fresh`),
          );
        }
      }),
  );

  it.effect("a refused spoken send leaves a queued run that a lagging run end left waiting", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:spoken-refused-queue");
      yield* createThread(threadId);
      yield* send(threadId, "active");
      yield* send(threadId, "queued", { queue: true });
      // The run ended but the run-end reaction has not started the queue yet.
      const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:spoken-refused-queue:ended"),
        type: "run.updated",
        threadId,
        runId: active.id,
        occurredAt: now,
        payload: { ...active, status: "completed", startedAt: now, completedAt: now },
      });
      yield* openApproval(threadId, "child");

      const refused = yield* send(threadId, "spoken", { spoken: true }).pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorSpokenMessageRefusedError");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.notInclude(
        projection.messages.map((message) => message.id),
        MessageId.make(`message:${threadId}:spoken`),
      );
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["completed", "queued"],
      );
    }),
  );

  it.effect("accepts a spoken send when a request opens after its admission check", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:spoken-request-mid-send");
      yield* createThread(threadId);
      yield* send(threadId, "active");
      yield* send(threadId, "queued", { queue: true });
      const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:spoken-request-mid-send:ended"),
        type: "run.updated",
        threadId,
        runId: active.id,
        occurredAt: now,
        payload: { ...active, status: "completed", startedAt: now, completedAt: now },
      });
      const services = yield* Effect.context<
        EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2
      >();
      // The child's approval commits without the thread lock, after the admission read.
      onCapabilities = openApproval(threadId, "child").pipe(
        Effect.provideContext(services),
        Effect.orDie,
      );

      yield* send(threadId, "spoken", { spoken: true, queue: true });
      assert.isTrue(yield* projections.hasRequestNeedingUser(threadId));
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.include(
        projection.messages.map((message) => message.id),
        MessageId.make(`message:${threadId}:spoken`),
      );
      assert.notEqual(projection.runs[1]!.status, "queued");

      // The receipt replays before the guard, so a resend of the accepted send is not refused.
      yield* openApproval(threadId, "thread");
      const fresh = yield* send(threadId, "spoken-again", { spoken: true }).pipe(Effect.flip);
      assert.equal(fresh._tag, "OrchestratorSpokenMessageRefusedError");
      yield* send(threadId, "spoken", { spoken: true, queue: true });
      assert.lengthOf(
        (yield* messageIds(threadId)).filter(
          (id) => id === MessageId.make(`message:${threadId}:spoken`),
        ),
        1,
      );
    }),
  );

  it.effect("requeues an accepted spoken steer, but refuses a client resend of it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:spoken-recovery");
      yield* createThread(threadId);
      yield* send(threadId, "active");
      const started = yield* orchestrator.getThreadProjection(threadId);
      const run = started.runs[0]!;
      const turnStart = started.turnItems[0]!;
      const steerId = MessageId.make(`message:${threadId}:steer`);
      const now = yield* DateTime.now;
      // A spoken steer the turn ended without reading.
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:spoken-recovery:message"),
            type: "message.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...started.messages[0]!,
              id: steerId,
              text: "fix the popover",
              context: { version: 1, records: [], spoken: true },
            },
          },
          {
            id: EventId.make("event:spoken-recovery:steer"),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...turnStart,
              id: TurnItemId.make("turn-item:spoken-recovery:steer"),
              ordinal: turnStart.ordinal + 1,
              status: "pending",
              completedAt: null,
              ...(turnStart.type === "user_message"
                ? { messageId: steerId, inputIntent: "steer" as const, text: "fix the popover" }
                : {}),
            },
          },
        ],
      });
      yield* projections.apply({
        id: EventId.make("event:spoken-recovery:ended"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      yield* openApproval(threadId, "thread");
      const followUps = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
        projection.runs.filter((candidate) => candidate.userMessageId === steerId),
      );

      const forged = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:spoken-recovery:client-resend"),
          threadId,
          messageId: steerId,
          text: "fix the popover",
          context: { version: 1, records: [], spoken: true },
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.flip);
      assert.equal(forged._tag, "OrchestratorSpokenMessageRefusedError");
      assert.lengthOf(yield* followUps, 0);

      // A typed send runs the unread-steer recovery, which the pending request does not stop.
      yield* send(threadId, "typed");
      assert.lengthOf(yield* followUps, 1);
    }),
  );
});
