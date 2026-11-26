import {
  type AuthSessionId,
  type ThreadId,
  type VoiceEngineCapabilities,
  type VoiceSessionClientMessage,
  VoiceSessionError,
  type VoiceSessionEvent,
  type VoiceSessionStart,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Metrics from "../observability/Metrics.ts";
import * as VoiceEngine from "./VoiceEngine.ts";

const VOICE_SESSIONS_PER_PRINCIPAL = 2;
/** A standby keeps the engine open this long, so re-arming within it starts warm. */
export const VOICE_ENGINE_GRACE = Duration.minutes(2);

export interface VoiceUtteranceBinding {
  /** Starts the bound utterance's turn; usable once. */
  readonly turn: (transcript: string) => Effect.Effect<void, VoiceSessionError>;
}

export class VoiceSessionService extends Context.Service<
  VoiceSessionService,
  {
    /** `ready` first, `closed` last; a refused start fails before `ready`. */
    readonly open: (
      principal: AuthSessionId,
      start: VoiceSessionStart,
    ) => Stream.Stream<VoiceSessionEvent, VoiceSessionError>;
    readonly send: (
      principal: AuthSessionId,
      sessionId: string,
      message: VoiceSessionClientMessage,
    ) => Effect.Effect<void, VoiceSessionError>;
    /** Holds an announced utterance for one media stream; closing the scope unturned returns it. */
    readonly bind: (
      principal: AuthSessionId,
      input: { readonly sessionId: string; readonly utteranceId: string },
    ) => Effect.Effect<VoiceUtteranceBinding, VoiceSessionError, Scope.Scope>;
  }
>()("t3/speech/VoiceSession/VoiceSessionService") {}

interface Turn {
  readonly utteranceId: string;
  readonly startedAt: number;
  replyId: string | null;
  spoke: boolean;
  ended: boolean;
  outcome: boolean;
  delegated: boolean;
}

interface Session {
  readonly id: string;
  readonly principal: AuthSessionId;
  readonly threadId: ThreadId;
  readonly engineId: string;
  readonly capabilities: VoiceEngineCapabilities;
  readonly scope: Scope.Closeable; // holds the engine; closing it is the only way a session closes
  readonly outer: Scope.Scope; // the stream's: runs the closers and the grace timer
  readonly events: Queue.Queue<VoiceSessionEvent, VoiceSessionError | Cause.Done>;
  readonly closed: Deferred.Deferred<void>; // the engine closed and the entry left the registry
  engine: VoiceEngine.VoiceEngineSession | null;
  closing: boolean;
  readonly used: Set<string>; // every utterance id this session claimed: ids are single-use
  pending: string | null; // announced, or handed back by a bind, and awaiting a transcript
  bound: string | null;
  turn: Turn | null; // the one engine turn in flight, until its reply ended and its outcome came
  grace: { fiber?: Fiber.Fiber<void> } | null;
}

const refuse = (code: VoiceSessionError["code"]) => new VoiceSessionError({ code });

/** A text reply that streamed speech needs the client's playback outcome before the next turn. */
const settled = (session: Session, turn: Turn) =>
  turn.ended && (turn.outcome || !turn.spoke || session.capabilities.output !== "text");

const releaseIfSettled = (session: Session, turn: Turn) => {
  if (session.turn === turn && settled(session, turn)) session.turn = null;
};

const make = Effect.gen(function* () {
  const engines = yield* VoiceEngine.VoiceEngines;
  const random = yield* SecureRandom.SecureRandom;
  const sessions = new Map<string, Session>();

  const find = (principal: AuthSessionId, sessionId: string) => {
    const session = sessions.get(sessionId);
    if (session === undefined || session.principal !== principal || session.closing) return;
    const engine = session.engine;
    return engine === null ? undefined : { session, engine };
  };

  // The check and the insert are one synchronous step, so parallel starts cannot both pass.
  const reserve = (session: Session) =>
    Effect.suspend(() => {
      let held = 0;
      for (const other of sessions.values()) {
        if (other.principal !== session.principal) continue;
        if (other.threadId === session.threadId) return Effect.fail(refuse("thread-busy"));
        held++;
      }
      if (held >= VOICE_SESSIONS_PER_PRINCIPAL) return Effect.fail(refuse("session-limit"));
      sessions.set(session.id, session);
      return Effect.void;
    });

  const close = Effect.fn("VoiceSession.close")(function* (
    session: Session,
    reason: "ended" | "idle" | "engine-closed",
  ) {
    if (session.closing) return yield* Deferred.await(session.closed);
    session.closing = true;
    yield* Effect.uninterruptible(
      Scope.close(session.scope, Exit.void).pipe(
        Effect.andThen(Queue.offer(session.events, { type: "closed", reason })),
        Effect.andThen(Queue.end(session.events)),
      ),
    );
  });

  const record = (
    session: Session,
    timer: Metric.Metric<Duration.Duration, unknown>,
    millis: number,
  ) =>
    Metric.update(
      Metric.withAttributes(timer, Metrics.metricAttributes({ engine: session.engineId })),
      Duration.millis(millis),
    );

  /* Per-event work, covered by the session's span. */
  const onEngineEvent = Effect.fnUntraced(function* (
    session: Session,
    event: VoiceEngine.VoiceEngineEvent,
  ) {
    const turn = session.turn;
    const current =
      turn !== null &&
      !turn.ended &&
      turn.utteranceId === event.utteranceId &&
      (event.type === "delegate" || turn.replyId === null || turn.replyId === event.replyId);
    // At most one delegate per utterance, and only while its own turn is replying.
    if (!current || (event.type === "delegate" && turn.delegated)) {
      return yield* Effect.logInfo("voice engine event dropped", {
        type: event.type,
        utteranceId: event.utteranceId,
      });
    }
    const now = yield* Clock.currentTimeMillis;
    if (event.type === "delegate") {
      turn.delegated = true;
    } else {
      if (event.type === "reply.delta" && !turn.spoke) {
        turn.spoke = true;
        yield* record(session, Metrics.voiceTurnEngineFirstDelta, now - turn.startedAt);
      }
      turn.replyId = event.replyId;
      if (event.type === "reply.end") {
        turn.ended = true;
        yield* record(session, Metrics.voiceTurnEngineReply, now - turn.startedAt);
      }
    }
    yield* Queue.offer(session.events, event);
    releaseIfSettled(session, turn);
  });

  const startSession = Effect.fn("VoiceSession.open")(function* (
    principal: AuthSessionId,
    start: VoiceSessionStart,
    events: Queue.Queue<VoiceSessionEvent, VoiceSessionError | Cause.Done>,
  ) {
    const engine = engines.get(start.engine);
    if (engine === undefined) return yield* refuse("engine-unavailable");
    yield* Effect.annotateCurrentSpan({ engine: engine.id });
    const outer = yield* Effect.scope;
    const session: Session = {
      id: yield* random.uuidV4().pipe(Effect.orDie),
      principal,
      threadId: start.threadId,
      engineId: engine.id,
      capabilities: engine.capabilities,
      scope: yield* Scope.fork(outer),
      outer,
      events,
      closed: yield* Deferred.make<void>(),
      engine: null,
      closing: false,
      used: new Set(),
      pending: null,
      bound: null,
      turn: null,
      grace: null,
    };
    // The first finalizer runs last, so the reservation counts until the engine has closed.
    yield* Effect.acquireRelease(reserve(session), () =>
      Effect.suspend(() => {
        sessions.delete(session.id);
        return Deferred.succeed(session.closed, undefined);
      }),
    ).pipe(Scope.provide(session.scope));
    const opened = yield* engine.open({ threadId: start.threadId, history: start.history }).pipe(
      Scope.provide(session.scope),
      Effect.tapError((cause) => Effect.logWarning("voice engine failed to open", { cause })),
      Effect.mapError(() => refuse("engine-failed")),
    );
    yield* Scope.addFinalizer(
      session.scope,
      Effect.sync(() => {
        session.closing = true;
      }),
    );
    session.engine = opened;
    yield* Queue.offer(events, {
      type: "ready",
      sessionId: session.id,
      capabilities: engine.capabilities,
    });
    yield* opened.events.pipe(
      Stream.runForEach((event) => onEngineEvent(session, event)),
      Effect.catch((cause) => Effect.logWarning("voice engine events failed", { cause })),
      // Forked outside the session scope: closing it from inside would wait on itself.
      Effect.andThen(Effect.forkIn(close(session, "engine-closed"), outer)),
      Effect.forkIn(session.scope),
    );
  });

  const open: VoiceSessionService["Service"]["open"] = (principal, start) =>
    Stream.callback<VoiceSessionEvent, VoiceSessionError>((events) =>
      startSession(principal, start, events),
    );

  const startTurn = (
    session: Session,
    engine: VoiceEngine.VoiceEngineSession,
    utteranceId: string,
    transcript: string,
    now: number,
  ) => {
    if (session.turn !== null) return Effect.fail(refuse("turn-busy"));
    session.turn = {
      utteranceId,
      startedAt: now,
      replyId: null,
      spoke: false,
      ended: false,
      outcome: false,
      delegated: false,
    };
    // In the session scope, so a media stream that hands over its transcript is free at once.
    return engine.turn({ utteranceId, transcript }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("voice engine turn failed", { cause }).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (session.turn?.utteranceId !== utteranceId) return Effect.void;
              session.turn = null;
              return Queue.offer(session.events, {
                type: "error",
                code: "turn-failed",
                utteranceId,
              });
            }),
          ),
        ),
      ),
      Effect.forkIn(session.scope),
      Effect.asVoid,
    );
  };

  const standby = (session: Session) => {
    if (session.grace !== null) return Effect.void;
    const grace: { fiber?: Fiber.Fiber<void> } = {};
    session.grace = grace;
    return Effect.sleep(VOICE_ENGINE_GRACE).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          // A resume that won the race already cleared it.
          if (session.grace !== grace) return Effect.void;
          return close(session, "idle");
        }),
      ),
      Effect.forkIn(session.outer),
      Effect.map((fiber) => {
        grace.fiber = fiber;
      }),
    );
  };

  const send = Effect.fn("VoiceSession.send")(function* (
    principal: AuthSessionId,
    sessionId: string,
    message: VoiceSessionClientMessage,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const found = find(principal, sessionId);
    if (found === undefined) return yield* refuse("unknown-session");
    const { session, engine } = found;
    switch (message.type) {
      case "context":
        return yield* engine.context(message.stateBlock);
      case "utterance": {
        const { utteranceId, transcript } = message;
        if (session.used.has(utteranceId) && session.pending !== utteranceId) {
          return yield* refuse("utterance-claimed");
        }
        session.used.add(utteranceId);
        if (transcript === undefined) {
          session.pending = utteranceId;
          return;
        }
        if (session.pending === utteranceId) session.pending = null;
        return yield* startTurn(session, engine, utteranceId, transcript, now);
      }
      case "interrupt":
      case "played": {
        const turn = session.turn;
        if (
          turn === null ||
          turn.outcome ||
          turn.replyId !== message.replyId ||
          (message.type === "played" && !turn.ended)
        ) {
          return yield* refuse("not-current");
        }
        turn.outcome = true;
        if (message.type === "interrupt") {
          yield* engine.interrupt({ replyId: message.replyId, heardChars: message.heardChars });
        }
        return releaseIfSettled(session, turn);
      }
      case "standby":
        return yield* standby(session);
      case "resume": {
        const grace = session.grace;
        session.grace = null;
        if (grace?.fiber !== undefined) yield* Fiber.interrupt(grace.fiber);
        return;
      }
      case "trace": {
        const samples = [
          [Metrics.voiceTurnTranscript, message.transcriptMs],
          [Metrics.voiceTurnFirstDelta, message.firstDeltaMs],
          [Metrics.voiceTurnFirstClause, message.firstClauseMs],
          [Metrics.voiceTurnFirstAudio, message.firstAudioMs],
        ] as const;
        for (const [timer, millis] of samples) {
          if (millis !== undefined) yield* record(session, timer, millis);
        }
        return;
      }
      case "end":
        return yield* close(session, "ended");
    }
  });

  const bind = Effect.fn("VoiceSession.bind")(function* (
    principal: AuthSessionId,
    input: { readonly sessionId: string; readonly utteranceId: string },
  ) {
    const { utteranceId } = input;
    const found = find(principal, input.sessionId);
    if (found === undefined) return yield* refuse("unknown-session");
    const { session, engine } = found;
    let turned = false;
    let released = false;
    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (session.pending !== utteranceId || session.bound !== null) {
          return Effect.fail(refuse("utterance-claimed"));
        }
        session.pending = null;
        session.bound = utteranceId;
        return Effect.void;
      }),
      () =>
        Effect.sync(() => {
          released = true;
          if (session.bound === utteranceId) session.bound = null;
          // A stream that fell back to batch posts the transcript itself.
          if (!turned && session.pending === null) session.pending = utteranceId;
        }),
    );
    return {
      turn: (transcript: string) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => {
            if (session.closing) return Effect.fail(refuse("unknown-session"));
            if (turned || released) return Effect.fail(refuse("utterance-claimed"));
            turned = true;
            session.bound = null;
            return startTurn(session, engine, utteranceId, transcript, now);
          }),
        ),
    } satisfies VoiceUtteranceBinding;
  });

  return VoiceSessionService.of({ open, send, bind });
});

export const layer = Layer.effect(VoiceSessionService, make);
