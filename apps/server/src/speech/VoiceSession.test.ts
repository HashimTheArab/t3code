import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  ThreadId,
  type VoiceSessionClientMessage,
  type VoiceSessionEvent,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Metrics from "../observability/Metrics.ts";
import type * as VoiceEngine from "./VoiceEngine.ts";
import {
  type FakeVoiceEngineCall,
  layerEngines,
  makeFakeVoiceEngine,
} from "./VoiceEngine.testkit.ts";
import * as VoiceSession from "./VoiceSession.ts";

const alice = AuthSessionId.make("alice");
const bob = AuthSessionId.make("bob");
const threadA = ThreadId.make("thread-a");
const history = [{ user: "what's it doing", reply: "Running the tests." }];

// Engines and crypto only: the service needs no orchestration, so only the client's ledger sends.
const serviceWith = (...engines: ReadonlyArray<VoiceEngine.VoiceEngine>) =>
  VoiceSession.VoiceSessionService.pipe(
    Effect.provide(
      VoiceSession.layer.pipe(
        Layer.provide(layerEngines(...engines)),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  );

type Service = VoiceSession.VoiceSessionService["Service"];

/** Consumes an opened session's stream into a queue; `ready` is taken already. */
const openSession = Effect.fn("test.openSession")(function* (
  service: Service,
  options: {
    readonly principal?: AuthSessionId;
    readonly thread?: string;
    readonly engine?: string;
  } = {},
) {
  const principal = options.principal ?? alice;
  const events = yield* Queue.unbounded<VoiceSessionEvent>();
  const fiber = yield* service
    .open(principal, {
      threadId: ThreadId.make(options.thread ?? "thread-a"),
      engine: options.engine ?? "fake",
      history,
    })
    .pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
  // A refused start fails the stream before `ready`.
  const ready = yield* Queue.take(events).pipe(
    Effect.raceFirst(Fiber.join(fiber).pipe(Effect.andThen(Effect.die("closed before ready")))),
  );
  assert.strictEqual(ready.type, "ready");
  const sessionId = ready.type === "ready" ? ready.sessionId : "";
  return {
    events,
    fiber,
    sessionId,
    next: Queue.take(events),
    send: (message: VoiceSessionClientMessage) => service.send(principal, sessionId, message),
    refused: (message: VoiceSessionClientMessage) =>
      service.send(principal, sessionId, message).pipe(
        Effect.flip,
        Effect.map((error) => error.code),
      ),
  };
});

const refusedStart = (service: Service, thread: string, principal = alice, engine = "fake") =>
  service.open(principal, { threadId: ThreadId.make(thread), engine, history }).pipe(
    Stream.runDrain,
    Effect.flip,
    Effect.map((error) => error.code),
  );

const takeN = <A>(queue: Queue.Dequeue<A>, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => Queue.take(queue));
const takeCalls = (calls: Queue.Dequeue<FakeVoiceEngineCall>, count: number) => takeN(calls, count);

const delta = (replyId: string, utteranceId: string, text: string) =>
  ({ type: "reply.delta", replyId, utteranceId, text }) as const;
const end = (replyId: string, utteranceId: string) =>
  ({ type: "reply.end", replyId, utteranceId }) as const;
const verbatim = (delegationId: string, utteranceId: string) =>
  ({ type: "delegate", delegationId, utteranceId, mode: "verbatim" }) as const;

it.effect("a turn streams its reply and forwards one delegate for its utterance", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine();
    const session = yield* openSession(yield* serviceWith(fake.engine));
    yield* session.send({ type: "utterance", utteranceId: "u1", transcript: "run the tests" });
    assert.deepStrictEqual(yield* takeCalls(fake.calls, 2), [
      { type: "open", threadId: threadA, history },
      { type: "turn", utteranceId: "u1", transcript: "run the tests" },
    ]);

    yield* fake.emit(
      delta("r1", "u1", "Passing that on."),
      verbatim("d1", "u1"),
      verbatim("d2", "u1"),
      end("r1", "u1"),
    );
    // Events arrive in engine order, so a forwarded second delegate would precede reply.end.
    assert.deepStrictEqual(yield* takeN(session.events, 3), [
      delta("r1", "u1", "Passing that on."),
      verbatim("d1", "u1"),
      end("r1", "u1"),
    ]);
  }).pipe(Effect.scoped),
);

it.effect("utterance ids are single-use, and only the replying turn's delegate is forwarded", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine();
    const session = yield* openSession(yield* serviceWith(fake.engine));
    yield* session.send({ type: "utterance", utteranceId: "A", transcript: "fix the build" });
    yield* fake.emit(delta("rA", "A", "Sure."));
    assert.deepStrictEqual(yield* session.next, delta("rA", "A", "Sure."));

    yield* fake.emit(verbatim("dB", "B"), verbatim("dA", "A"), end("rA", "A"));
    assert.deepStrictEqual(yield* takeN(session.events, 2), [verbatim("dA", "A"), end("rA", "A")]);

    assert.strictEqual(
      yield* session.refused({ type: "utterance", utteranceId: "A", transcript: "fix the build" }),
      "utterance-claimed",
    );
    yield* session.send({ type: "utterance", utteranceId: "B", transcript: "and lint it" });
    yield* fake.emit(verbatim("dA2", "A"), verbatim("dB2", "B"), end("rB", "B"));
    assert.deepStrictEqual(yield* takeN(session.events, 2), [verbatim("dB2", "B"), end("rB", "B")]);
    assert.strictEqual(
      yield* session.refused({ type: "utterance", utteranceId: "B", transcript: "and lint it" }),
      "utterance-claimed",
    );
  }).pipe(Effect.scoped),
);

it.effect("a turn is busy until its reply ends, and an interrupt names the latest reply", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine();
    const session = yield* openSession(yield* serviceWith(fake.engine));
    yield* session.send({ type: "utterance", utteranceId: "u1", transcript: "status" });
    yield* fake.emit(delta("r1", "u1", "Two tests fail."));
    yield* session.next;
    assert.strictEqual(
      yield* session.refused({ type: "utterance", utteranceId: "u2", transcript: "which ones" }),
      "turn-busy",
    );

    // A cut after reply.end still reaches the engine, before the next turn.
    yield* fake.emit(end("r1", "u1"));
    yield* session.next;
    yield* session.send({ type: "interrupt", replyId: "r1", heardChars: 4 });
    yield* session.send({ type: "utterance", utteranceId: "u3", transcript: "which ones" });
    assert.strictEqual(
      yield* session.refused({ type: "interrupt", replyId: "r1", heardChars: 0 }),
      "not-current",
    );
    yield* fake.emit(delta("r3", "u3", "The parser"));
    yield* session.next;
    yield* session.send({ type: "interrupt", replyId: "r3", heardChars: 2 });
    assert.deepStrictEqual((yield* takeCalls(fake.calls, 5)).slice(1), [
      { type: "turn", utteranceId: "u1", transcript: "status" },
      { type: "interrupt", replyId: "r1", heardChars: 4 },
      { type: "turn", utteranceId: "u3", transcript: "which ones" },
      { type: "interrupt", replyId: "r3", heardChars: 2 },
    ]);
  }).pipe(Effect.scoped),
);

it.effect(
  "a delegate after its turn's reply ended is dropped, even one naming the latest utterance",
  () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeVoiceEngine();
      const session = yield* openSession(yield* serviceWith(fake.engine));
      // A is cut, then B is answered in full; a late delegation then arrives before anyone speaks.
      yield* session.send({ type: "utterance", utteranceId: "A", transcript: "deploy it" });
      yield* fake.emit(delta("rA", "A", "Let me"));
      yield* session.next;
      yield* session.send({ type: "interrupt", replyId: "rA", heardChars: 3 });
      yield* fake.emit(end("rA", "A"));
      yield* session.next;
      yield* session.send({ type: "utterance", utteranceId: "B", transcript: "never mind" });
      // One batch, so the engine order holds: the late delegate lands while B's reply still plays.
      yield* fake.emit(delta("rB", "B", "Okay."), end("rB", "B"), verbatim("late-B", "B"));
      yield* takeN(session.events, 2);

      yield* fake.emit(verbatim("late-A", "A"), verbatim("later-B", "B"));
      yield* session.send({ type: "utterance", utteranceId: "C", transcript: "thanks" });
      yield* fake.emit(delta("rC", "C", "Anytime."));
      assert.deepStrictEqual(yield* session.next, delta("rC", "C", "Anytime."));
    }).pipe(Effect.scoped),
);

it.effect("a failed turn is reported for its utterance and the session stays open", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine({ failTurn: true });
    const session = yield* openSession(yield* serviceWith(fake.engine));
    yield* session.send({ type: "utterance", utteranceId: "u1", transcript: "hello" });
    assert.deepStrictEqual(yield* session.next, {
      type: "error",
      code: "turn-failed",
      utteranceId: "u1",
    });
    yield* session.send({ type: "utterance", utteranceId: "u2", transcript: "hello?" });
    assert.deepStrictEqual(yield* session.next, {
      type: "error",
      code: "turn-failed",
      utteranceId: "u2",
    });
  }).pipe(Effect.scoped),
);

it.effect("context updates reach the engine", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine();
    const session = yield* openSession(yield* serviceWith(fake.engine));
    yield* session.send({ type: "context", stateBlock: "Thread state: running." });
    assert.deepStrictEqual((yield* takeCalls(fake.calls, 2))[1], {
      type: "context",
      stateBlock: "Thread state: running.",
    });
  }).pipe(Effect.scoped),
);

it.effect("End and a cancelled stream close the engine at once", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine();
    const service = yield* serviceWith(fake.engine);
    const ended = yield* openSession(service);
    yield* ended.send({ type: "end" });
    assert.deepStrictEqual(yield* takeCalls(fake.calls, 2), [
      { type: "open", threadId: threadA, history },
      { type: "close" },
    ]);
    assert.deepStrictEqual(yield* ended.next, { type: "closed", reason: "ended" });
    yield* Fiber.join(ended.fiber);
    assert.strictEqual(yield* ended.refused({ type: "resume" }), "unknown-session");

    const cancelled = yield* openSession(service);
    yield* Queue.take(fake.calls);
    yield* Fiber.interrupt(cancelled.fiber);
    assert.deepStrictEqual(yield* Queue.take(fake.calls), { type: "close" });
    assert.strictEqual(yield* cancelled.refused({ type: "resume" }), "unknown-session");
  }).pipe(Effect.scoped),
);

it.effect("an engine that hangs up closes the session", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine();
    const session = yield* openSession(yield* serviceWith(fake.engine));
    yield* fake.hangUp;
    assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "engine-closed" });
    yield* Fiber.join(session.fiber);
  }).pipe(Effect.scoped),
);

it.effect(
  "only the client's standby starts the idle grace; resume within it keeps the engine",
  () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeVoiceEngine();
      const session = yield* openSession(yield* serviceWith(fake.engine));
      yield* Queue.take(fake.calls);
      // The controller sends no standby while a run is active, however long it lasts.
      yield* TestClock.adjust("30 minutes");
      yield* session.send({ type: "standby" });
      yield* TestClock.adjust("119 seconds");
      yield* session.send({ type: "resume" });
      yield* TestClock.adjust("10 minutes");
      yield* session.send({ type: "context", stateBlock: "still open" });
      assert.deepStrictEqual(yield* Queue.take(fake.calls), {
        type: "context",
        stateBlock: "still open",
      });

      yield* session.send({ type: "standby" });
      yield* TestClock.adjust(VoiceSession.VOICE_ENGINE_GRACE);
      assert.deepStrictEqual(yield* Queue.take(fake.calls), { type: "close" });
      assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "idle" });
      // Re-arming after the grace opens a new session with the client's history.
      assert.strictEqual(yield* session.refused({ type: "resume" }), "unknown-session");
    }).pipe(Effect.scoped),
);

it.effect(
  "a principal holds at most two sessions, one per thread, until each engine has closed",
  () =>
    Effect.gen(function* () {
      const openGate = yield* Deferred.make<void>();
      const closeGate = yield* Deferred.make<void>();
      const fake = yield* makeFakeVoiceEngine({ openGate, closeGate });
      const broken = yield* makeFakeVoiceEngine({ id: "broken", failOpen: true });
      const service = yield* serviceWith(fake.engine, broken.engine);

      assert.strictEqual(
        yield* refusedStart(service, "thread-a", alice, "missing"),
        "engine-unavailable",
      );
      assert.strictEqual(
        yield* refusedStart(service, "thread-a", alice, "broken"),
        "engine-failed",
      );

      // Sessions count from the start of their open, and a failed open frees its place.
      const openingA = yield* openSession(service, { thread: "thread-a" }).pipe(Effect.forkScoped);
      yield* Queue.take(fake.calls);
      const openingB = yield* openSession(service, { thread: "thread-b" }).pipe(Effect.forkScoped);
      yield* Queue.take(fake.calls);
      assert.strictEqual(yield* refusedStart(service, "thread-c"), "session-limit");
      assert.strictEqual(yield* refusedStart(service, "thread-a"), "thread-busy");
      yield* Deferred.succeed(openGate, undefined);
      const a = yield* Fiber.join(openingA);
      const b = yield* Fiber.join(openingB);
      assert.strictEqual(
        yield* service.send(bob, a.sessionId, { type: "end" }).pipe(
          Effect.flip,
          Effect.map((error) => error.code),
        ),
        "unknown-session",
      );

      // A close stalled in the engine still holds the reservation.
      const ending = yield* a.send({ type: "end" }).pipe(Effect.forkScoped);
      assert.deepStrictEqual(yield* Queue.take(fake.calls), { type: "close" });
      assert.strictEqual(yield* refusedStart(service, "thread-a"), "thread-busy");
      assert.strictEqual(yield* refusedStart(service, "thread-c"), "session-limit");
      yield* Deferred.succeed(closeGate, undefined);
      yield* Fiber.join(ending);
      const reopened = yield* openSession(service, { thread: "thread-c" });
      yield* reopened.send({ type: "context", stateBlock: "" });
      yield* b.send({ type: "context", stateBlock: "" });
    }).pipe(Effect.scoped),
);

it.effect("trace samples and engine stages land in the voice turn timers", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine();
    const session = yield* openSession(yield* serviceWith(fake.engine));
    yield* session.send({ type: "utterance", utteranceId: "u1", transcript: "status" });
    yield* takeCalls(fake.calls, 2);
    yield* TestClock.adjust("300 millis");
    yield* fake.emit(delta("r1", "u1", "All green."));
    yield* session.next;
    yield* TestClock.adjust("200 millis");
    yield* fake.emit(end("r1", "u1"));
    yield* session.next;
    yield* session.send({
      type: "trace",
      utteranceId: "u1",
      transcriptMs: 120,
      firstDeltaMs: 450,
      firstClauseMs: 600,
      firstAudioMs: 700,
    });

    const sum = (timer: typeof Metrics.voiceTurnTranscript) =>
      Metric.value(Metric.withAttributes(timer, { engine: "fake" })).pipe(
        Effect.map((state) => state.sum),
      );
    assert.deepStrictEqual(
      yield* Effect.all([
        sum(Metrics.voiceTurnTranscript),
        sum(Metrics.voiceTurnFirstDelta),
        sum(Metrics.voiceTurnFirstClause),
        sum(Metrics.voiceTurnFirstAudio),
        sum(Metrics.voiceTurnEngineFirstDelta),
        sum(Metrics.voiceTurnEngineReply),
      ]),
      [120, 450, 600, 700, 300, 500],
    );
  }).pipe(Effect.scoped, Effect.provideService(Metric.MetricRegistry, new Map())),
);
