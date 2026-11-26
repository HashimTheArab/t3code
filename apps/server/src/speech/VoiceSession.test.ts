import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  ThreadId,
  type VoiceSessionClientMessage,
  type VoiceSessionEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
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
    /** Stops taking events after `ready` until completed. */
    readonly stall?: Deferred.Deferred<void>;
  } = {},
) {
  const principal = options.principal ?? alice;
  const stall = options.stall;
  const events = yield* Queue.unbounded<VoiceSessionEvent>();
  const fiber = yield* service
    .open(principal, {
      threadId: ThreadId.make(options.thread ?? "thread-a"),
      engine: options.engine ?? "fake",
      history,
    })
    .pipe(
      Stream.runForEach((event) =>
        Queue.offer(events, event).pipe(
          Effect.andThen(stall && event.type === "ready" ? Deferred.await(stall) : Effect.void),
        ),
      ),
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
      service
        .send(principal, sessionId, message)
        .pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "accepted" })),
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
const cancelled = (call: "context" | "interrupt" | "turn") =>
  ({ type: "cancelled", call }) as const;
const english = { transcript: "en", ui: "en" };
const admit = (
  service: Service,
  sessionId: string,
  utteranceId: string,
  transcript: string,
  provisionalAt?: number,
) => service.admit(alice, sessionId, { utteranceId, transcript, language: english, provisionalAt });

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
    // A claim outlives the turns after it: replaying A after B is still refused.
    for (const utteranceId of ["B", "A"]) {
      assert.strictEqual(
        yield* session.refused({ type: "utterance", utteranceId, transcript: "again" }),
        "utterance-claimed",
      );
    }
    yield* fake.emit(verbatim("dA3", "A"));
    yield* session.send({ type: "utterance", utteranceId: "C", transcript: "thanks" });
    yield* fake.emit(verbatim("dC", "C"), end("rC", "C"));
    assert.deepStrictEqual(yield* takeN(session.events, 2), [verbatim("dC", "C"), end("rC", "C")]);
  }).pipe(Effect.scoped),
);

it.effect(
  "a turn is busy until its reply ends or is cut, and an interrupt names the latest reply",
  () =>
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

      // A cut after reply.end still reaches the engine, before the next turn; a busy refusal
      // leaves its id unclaimed.
      yield* fake.emit(end("r1", "u1"));
      yield* session.next;
      yield* session.send({ type: "interrupt", replyId: "r1", heardChars: 4 });
      yield* session.send({ type: "utterance", utteranceId: "u2", transcript: "which ones" });
      assert.strictEqual(
        yield* session.refused({ type: "interrupt", replyId: "r1", heardChars: 0 }),
        "not-current",
      );
      yield* fake.emit(delta("r2", "u2", "The parser"));
      yield* session.next;

      // A barge-in mid-reply frees the turn at once; the cut reply's tail is dropped.
      yield* session.send({ type: "interrupt", replyId: "r2", heardChars: 2 });
      yield* session.send({ type: "utterance", utteranceId: "u3", transcript: "stop" });
      yield* fake.emit(
        delta("r2", "u2", " and the lexer."),
        verbatim("d2", "u2"),
        end("r2", "u2"),
        delta("r3", "u3", "Stopping."),
      );
      assert.deepStrictEqual(yield* session.next, delta("r3", "u3", "Stopping."));
      assert.deepStrictEqual((yield* takeCalls(fake.calls, 6)).slice(1), [
        { type: "turn", utteranceId: "u1", transcript: "status" },
        { type: "interrupt", heardChars: 4 },
        { type: "turn", utteranceId: "u2", transcript: "which ones" },
        { type: "interrupt", heardChars: 2 },
        { type: "turn", utteranceId: "u3", transcript: "stop" },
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
      yield* session.send({ type: "utterance", utteranceId: "B", transcript: "never mind" });
      // One batch, so the engine order holds: the late delegate lands while B's reply still plays.
      yield* fake.emit(
        end("rA", "A"),
        delta("rB", "B", "Okay."),
        end("rB", "B"),
        verbatim("late-B", "B"),
      );
      assert.deepStrictEqual(yield* takeN(session.events, 2), [
        delta("rB", "B", "Okay."),
        end("rB", "B"),
      ]);

      yield* fake.emit(verbatim("late-A", "A"), verbatim("later-B", "B"));
      yield* session.send({ type: "utterance", utteranceId: "C", transcript: "thanks" });
      yield* fake.emit(delta("rC", "C", "Anytime."));
      assert.deepStrictEqual(yield* session.next, delta("rC", "C", "Anytime."));
    }).pipe(Effect.scoped),
);

it.effect("a failed or defective turn is reported for its utterance and frees the turn", () =>
  Effect.gen(function* () {
    for (const failTurn of ["error", "defect"] as const) {
      const fake = yield* makeFakeVoiceEngine({ failTurn });
      const session = yield* openSession(yield* serviceWith(fake.engine));
      for (const utteranceId of ["u1", "u2"]) {
        yield* session.send({ type: "utterance", utteranceId, transcript: "hello" });
        assert.deepStrictEqual(yield* session.next, {
          type: "error",
          code: "turn-failed",
          utteranceId,
        });
      }
    }
  }).pipe(Effect.scoped),
);

it.effect(
  "context reaches the engine, and cancelling its request or closing the session cancels a stalled update",
  () =>
    Effect.gen(function* () {
      const contextGate = yield* Deferred.make<void>();
      const fake = yield* makeFakeVoiceEngine({ contextGate });
      const session = yield* openSession(yield* serviceWith(fake.engine));
      const context = (stateBlock: string) =>
        session.refused({ type: "context", stateBlock }).pipe(Effect.forkScoped);
      // A cancelled request stops its engine call first, so a stale block never lands after B.
      const stale = yield* context("Thread state: running.");
      assert.deepStrictEqual((yield* takeCalls(fake.calls, 2))[1], {
        type: "context",
        stateBlock: "Thread state: running.",
      });
      yield* Fiber.interrupt(stale);
      assert.deepStrictEqual(yield* Queue.poll(fake.calls), Option.some(cancelled("context")));

      const updating = yield* context("Thread state: idle.");
      assert.deepStrictEqual(yield* Queue.take(fake.calls), {
        type: "context",
        stateBlock: "Thread state: idle.",
      });
      yield* session.send({ type: "end" });
      // Released after teardown, it must not report success for a closed session.
      yield* Deferred.succeed(contextGate, undefined);
      assert.strictEqual(yield* Fiber.join(updating), "unknown-session");
    }).pipe(Effect.scoped),
);

it.effect("a cut keeps the turn busy until the engine applied it, and a lost cut closes", () =>
  Effect.gen(function* () {
    const interruptGate = yield* Deferred.make<void>();
    const fake = yield* makeFakeVoiceEngine({ interruptGate });
    const service = yield* serviceWith(fake.engine);
    // The engine's events fiber stalls at its next clock read, so the cut lands mid reply.end.
    const [clockRead, clockGo] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    const clock = yield* Clock.Clock;
    let stall = false;
    const stalling: Clock.Clock = {
      ...clock,
      currentTimeMillis: Effect.suspend(() => {
        if (!stall) return clock.currentTimeMillis;
        stall = false;
        return Deferred.succeed(clockRead, undefined).pipe(
          Effect.andThen(Deferred.await(clockGo)),
          Effect.andThen(clock.currentTimeMillis),
        );
      }),
    };
    const session = yield* openSession(service).pipe(Effect.provideService(Clock.Clock, stalling));
    yield* session.send({ type: "utterance", utteranceId: "u1", transcript: "status" });
    yield* fake.emit(delta("r1", "u1", "Two tests fail."));
    yield* session.next;
    stall = true;
    yield* fake.emit(end("r1", "u1"));
    yield* Deferred.await(clockRead);
    // The next turn waits for heardChars, so its history holds only heard words.
    const cutting = yield* session
      .send({ type: "interrupt", replyId: "r1", heardChars: 4 })
      .pipe(Effect.forkScoped);
    assert.deepStrictEqual((yield* takeCalls(fake.calls, 3)).slice(1), [
      { type: "turn", utteranceId: "u1", transcript: "status" },
      { type: "interrupt", heardChars: 4 },
    ]);
    yield* Deferred.succeed(clockGo, undefined);
    assert.deepStrictEqual(yield* session.next, end("r1", "u1"));
    assert.strictEqual(
      yield* session.refused({ type: "utterance", utteranceId: "u2", transcript: "which ones" }),
      "turn-busy",
    );
    assert.strictEqual(yield* admit(service, session.sessionId, "u2", "which ones"), "refused");
    assert.strictEqual(
      yield* session.refused({ type: "interrupt", replyId: "r1", heardChars: 9 }),
      "not-current",
    );
    yield* Deferred.succeed(interruptGate, undefined);
    yield* Fiber.join(cutting);
    yield* session.send({ type: "utterance", utteranceId: "u2", transcript: "which ones" });
    assert.deepStrictEqual(yield* Queue.take(fake.calls), {
      type: "turn",
      utteranceId: "u2",
      transcript: "which ones",
    });

    // A cancelled cut leaves the engine's history unknown, so the session closes.
    const stalled = yield* makeFakeVoiceEngine({ interruptGate: yield* Deferred.make<void>() });
    const otherService = yield* serviceWith(stalled.engine);
    const other = yield* openSession(otherService);
    yield* other.send({ type: "utterance", utteranceId: "u1", transcript: "read it" });
    yield* stalled.emit(delta("r1", "u1", "The first"));
    yield* other.next;
    const lost = yield* other
      .send({ type: "interrupt", replyId: "r1", heardChars: 3 })
      .pipe(Effect.forkScoped);
    yield* takeCalls(stalled.calls, 3);
    assert.strictEqual(yield* admit(otherService, other.sessionId, "u2", "the second"), "refused");
    yield* Fiber.interrupt(lost);
    assert.deepStrictEqual(yield* Queue.poll(stalled.calls), Option.some(cancelled("interrupt")));
    assert.deepStrictEqual(yield* other.next, { type: "closed", reason: "engine-closed" });
  }).pipe(Effect.scoped),
);

it.effect("a turn that fails while its cut is applying stays busy until the cut lands", () =>
  Effect.gen(function* () {
    const [turnGate, interruptGate] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    const fake = yield* makeFakeVoiceEngine({ turnGate, interruptGate, failTurn: "error" });
    const service = yield* serviceWith(fake.engine);
    const session = yield* openSession(service);
    yield* session.send({ type: "utterance", utteranceId: "u1", transcript: "read it" });
    yield* fake.emit(delta("r1", "u1", "The first"));
    yield* session.next;
    const cutting = yield* session
      .send({ type: "interrupt", replyId: "r1", heardChars: 3 })
      .pipe(Effect.forkScoped);
    yield* takeCalls(fake.calls, 3);
    yield* Deferred.succeed(turnGate, undefined);
    assert.deepStrictEqual(yield* session.next, {
      type: "error",
      code: "turn-failed",
      utteranceId: "u1",
    });
    assert.strictEqual(yield* admit(service, session.sessionId, "u2", "the second"), "refused");
    yield* Deferred.succeed(interruptGate, undefined);
    yield* Fiber.join(cutting);
    assert.strictEqual(yield* admit(service, session.sessionId, "u2", "the second"), "started");
  }).pipe(Effect.scoped),
);

it.effect(
  "a cut cancels the engine's reply before the next turn may start, and that is no failed turn",
  () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeVoiceEngine({ turnGate: yield* Deferred.make<void>() });
      const service = yield* serviceWith(fake.engine);
      const session = yield* openSession(service);
      yield* session.send({ type: "utterance", utteranceId: "u1", transcript: "read it" });
      yield* fake.emit(delta("r1", "u1", "The first"));
      yield* session.next;
      // A turn already woke the engine.
      yield* service.onset(alice, session.sessionId, 0);
      yield* session.send({ type: "interrupt", replyId: "r1", heardChars: 3 });
      assert.deepStrictEqual((yield* takeCalls(fake.calls, 4)).slice(1), [
        { type: "turn", utteranceId: "u1", transcript: "read it" },
        { type: "interrupt", heardChars: 3 },
        cancelled("turn"),
      ]);
      yield* session.send({ type: "utterance", utteranceId: "u2", transcript: "the second" });
      yield* fake.emit(delta("r2", "u2", "Sure."));
      assert.deepStrictEqual(yield* session.next, delta("r2", "u2", "Sure."));
    }).pipe(Effect.scoped),
);

// Every op yields, and one side starts `lag` yields after the other, so the calls interleave at each step.
it.effect("a bound transcript and a client utterance racing for one id start one turn", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine();
    const service = yield* serviceWith(fake.engine);
    const after = <A, E>(yields: number, effect: Effect.Effect<A, E>) =>
      Effect.forEach(Array.from({ length: Math.max(0, yields) }), () => Effect.yieldNow).pipe(
        Effect.andThen(effect),
      );
    const started = [];
    for (let lag = -4; lag <= 4; lag++) {
      const session = yield* openSession(service, { thread: `thread-${lag}` });
      const [admitted, sent] = yield* Effect.all(
        [
          after(-lag, admit(service, session.sessionId, "u1", "status")),
          after(
            lag,
            session.send({ type: "utterance", utteranceId: "u1", transcript: "status" }),
          ).pipe(Effect.isSuccess),
        ],
        { concurrency: "unbounded" },
      );
      started.push([admitted === "started", sent].filter(Boolean).length);
      yield* session.send({ type: "end" });
    }
    assert.deepStrictEqual(started, Array<number>(9).fill(1));
  }).pipe(Effect.scoped, Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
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

it.effect("an engine that hangs up or crashes closes the session and frees its thread", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine();
    const service = yield* serviceWith(fake.engine);
    for (const leave of [fake.hangUp, fake.crash]) {
      const session = yield* openSession(service);
      yield* leave;
      assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "engine-closed" });
      yield* Fiber.join(session.fiber);
    }
  }).pipe(Effect.scoped),
);

it.effect("an engine whose cleanup fails still ends the session's stream", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine({ failClose: true });
    const service = yield* serviceWith(fake.engine);
    const session = yield* openSession(service);
    yield* session.send({ type: "end" });
    assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "ended" });
    yield* Fiber.join(session.fiber);
    yield* openSession(service);
  }).pipe(Effect.scoped),
);

it.effect("a client that stops taking events closes the session at the backlog limit", () =>
  Effect.gen(function* () {
    const stall = yield* Deferred.make<void>();
    const fake = yield* makeFakeVoiceEngine();
    const session = yield* openSession(yield* serviceWith(fake.engine), { stall });
    yield* session.send({ type: "utterance", utteranceId: "u1", transcript: "read it all" });
    const deltas = Array.from({ length: VoiceSession.VOICE_SESSION_BACKLOG + 1 }, (_, index) =>
      delta("r1", "u1", `word ${index}`),
    );
    yield* fake.emit(...deltas);
    assert.deepStrictEqual(yield* takeCalls(fake.calls, 3), [
      { type: "open", threadId: threadA, history },
      { type: "turn", utteranceId: "u1", transcript: "read it all" },
      { type: "close" },
    ]);

    yield* Deferred.succeed(stall, undefined);
    const delivered = yield* takeN(session.events, VoiceSession.VOICE_SESSION_BACKLOG + 1);
    assert.deepStrictEqual(delivered, [
      ...deltas.slice(0, VoiceSession.VOICE_SESSION_BACKLOG),
      { type: "closed", reason: "backlog" },
    ]);
    yield* Fiber.join(session.fiber);
  }).pipe(Effect.scoped),
);

it.effect("the backlog counts only events the client would get, turn failures included", () =>
  Effect.gen(function* () {
    const full = Array.from({ length: VoiceSession.VOICE_SESSION_BACKLOG }, (_, index) =>
      delta("r1", "u1", `word ${index}`),
    );
    const stall = yield* Deferred.make<void>();
    const fake = yield* makeFakeVoiceEngine();
    const session = yield* openSession(yield* serviceWith(fake.engine), { stall });
    yield* session.send({ type: "utterance", utteranceId: "u1", transcript: "read it all" });
    // The hang-up after the dropped delegate shows how the session ended.
    yield* fake.emit(...full, verbatim("late", "other"));
    yield* fake.hangUp;
    assert.deepStrictEqual((yield* takeCalls(fake.calls, 3))[2], { type: "close" });
    yield* Deferred.succeed(stall, undefined);
    assert.deepStrictEqual(yield* takeN(session.events, full.length + 1), [
      ...full,
      { type: "closed", reason: "engine-closed" },
    ]);

    const failing = yield* makeFakeVoiceEngine({ failTurn: "error" });
    const stalled = yield* openSession(yield* serviceWith(failing.engine), {
      stall: yield* Deferred.make<void>(),
    });
    yield* Queue.take(failing.calls);
    for (let index = 0; index <= VoiceSession.VOICE_SESSION_BACKLOG; index++) {
      yield* stalled.send({ type: "utterance", utteranceId: `u${index}`, transcript: "hello" });
      yield* Queue.take(failing.calls);
    }
    assert.strictEqual(
      yield* stalled.refused({ type: "utterance", utteranceId: "next", transcript: "hello" }),
      "unknown-session",
    );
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

it.effect(
  "a stream binds only to its principal's transcript session, and admit screens and claims",
  () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeVoiceEngine();
      const realtime = yield* makeFakeVoiceEngine({ id: "realtime", input: "realtime-audio" });
      const service = yield* serviceWith(fake.engine, realtime.engine);
      const session = yield* openSession(service);
      const audio = yield* openSession(service, { thread: "thread-b", engine: "realtime" });
      assert.isTrue(yield* service.bind(alice, session.sessionId));
      assert.isFalse(yield* service.bind(bob, session.sessionId));
      assert.isFalse(yield* service.bind(alice, "missing"));
      assert.isFalse(yield* service.bind(alice, audio.sessionId));

      for (const transcript of ["cancel", " /Cancel!", "Thanks for watching.", "♪ ♪"]) {
        assert.strictEqual(yield* admit(service, session.sessionId, "u1", transcript), "filtered");
      }
      assert.strictEqual(
        yield* admit(service, session.sessionId, "u1", "//run the tests "),
        "started",
      );
      // `heard` precedes the turn's events, carrying the text the engine got.
      yield* fake.emit(delta("r1", "u1", "Running them."), end("r1", "u1"));
      assert.deepStrictEqual(yield* takeN(session.events, 3), [
        { type: "heard", utteranceId: "u1", transcript: "run the tests" },
        delta("r1", "u1", "Running them."),
        end("r1", "u1"),
      ]);
      assert.deepStrictEqual((yield* takeCalls(fake.calls, 2))[1], {
        type: "turn",
        utteranceId: "u1",
        transcript: "run the tests",
      });
      assert.strictEqual(yield* admit(service, session.sessionId, "u1", "again"), "refused");

      yield* session.send({ type: "end" });
      assert.isFalse(yield* service.bind(alice, session.sessionId));
      assert.strictEqual(yield* admit(service, session.sessionId, "u2", "hello"), "refused");
    }).pipe(Effect.scoped),
);

it.effect("onset wakes the engine and counts speech resumed within 1 s of a provisional cut", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeVoiceEngine();
    const service = yield* serviceWith(fake.engine);
    const session = yield* openSession(service);
    yield* Queue.take(fake.calls);
    const unmerged = Metric.value(
      Metric.withAttributes(Metrics.voiceFalseCutoffs, { merged: "false" }),
    ).pipe(Effect.map((state) => state.count));
    // Capture samples, so a stream that opens later in wall time measures the same gap.
    for (const [index, { onsetAt, counted }] of [
      { onsetAt: 16_000 + 9_600, counted: 1 },
      { onsetAt: 16_000 + 17_000, counted: 1 },
      { onsetAt: 16_000 - 100, counted: 1 },
    ].entries()) {
      yield* admit(service, session.sessionId, `u${index}`, "cancel", 16_000);
      yield* service.onset(alice, session.sessionId, onsetAt);
      assert.strictEqual(yield* unmerged, counted);
    }
    // Each provisional endpoint is measured once, and a standby drops it because the capture clock restarts.
    yield* service.onset(alice, session.sessionId, 16_100);
    yield* admit(service, session.sessionId, "u9", "cancel", 16_000);
    yield* session.send({ type: "standby" });
    yield* service.onset(alice, session.sessionId, 16_100);
    assert.strictEqual(yield* unmerged, 1);
    assert.deepStrictEqual(
      yield* takeCalls(fake.calls, 5),
      Array.from({ length: 5 }, () => ({ type: "prewarm" })),
    );
  }).pipe(Effect.scoped, Effect.provideService(Metric.MetricRegistry, new Map())),
);
