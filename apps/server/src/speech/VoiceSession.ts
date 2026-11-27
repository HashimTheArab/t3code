import {
  type AuthSessionId,
  type FrontModelEligibility,
  SPEECH_SAMPLE_RATE,
  SPOKEN_HEARD_MAX_CHARS,
  type SpeechStreamTurn,
  type ThreadId,
  type VoiceSessionClientMessage,
  VoiceSessionError,
  type VoiceSessionEvent,
  type VoiceSessionStart,
} from "@t3tools/contracts";
import { screenTranscript, type TranscriptLanguage } from "@t3tools/shared/voicePhrases";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Metrics from "../observability/Metrics.ts";
import * as VoiceEngine from "./VoiceEngine.ts";

const VOICE_SESSIONS_PER_PRINCIPAL = 2;
/** A standby keeps the engine open this long, so re-arming within it starts warm. */
export const VOICE_ENGINE_GRACE = Duration.minutes(2);
/** Events the client has not taken yet; past this the session closes instead of buffering more. */
export const VOICE_SESSION_BACKLOG = 512;

type CloseReason = Extract<VoiceSessionEvent, { readonly type: "closed" }>["reason"];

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
    /** Every front-model runtime the engines could open now, or why not; no credentials. */
    readonly frontModels: Effect.Effect<ReadonlyArray<FrontModelEligibility>>;
    /** Whether a speech stream may hand transcripts to the session; a check, not a claim. */
    readonly bind: (principal: AuthSessionId, sessionId: string) => Effect.Effect<boolean>;
    /**
     * Screens a bound stream's transcript and starts its turn after a `heard` event. `provisionalAt` is the
     * capture sample of the provisional endpoint that ended it, if one did.
     */
    readonly admit: (
      principal: AuthSessionId,
      sessionId: string,
      input: {
        readonly utteranceId: string;
        readonly transcript: string;
        readonly language: TranscriptLanguage;
        readonly provisionalAt?: number | undefined;
      },
    ) => Effect.Effect<typeof SpeechStreamTurn.Type>;
    /** Speech began on a bound stream at this capture sample: the engine wakes. */
    readonly onset: (
      principal: AuthSessionId,
      sessionId: string,
      captureSample: number,
    ) => Effect.Effect<void>;
  }
>()("t3/speech/VoiceSession/VoiceSessionService") {}

interface Turn {
  readonly utteranceId: string;
  readonly startedAt: number;
  replyId: string | null; // the reply a cut may name; null before its first event and once cut
  phase: "replying" | "cutting" | "ended"; // busy while cutting, so the next turn sees only heard words
  delegated: boolean;
  fiber: Fiber.Fiber<void> | null; // the engine's reply; a cut cancels it before the cut ends
}

interface Session {
  readonly id: string;
  readonly principal: AuthSessionId;
  readonly threadId: ThreadId;
  readonly engineId: string;
  readonly scope: Scope.Closeable; // holds the engine; closing it is the only way a session closes
  readonly outer: Scope.Scope; // the stream's: runs the closers and the grace timer
  readonly events: Queue.Queue<VoiceSessionEvent, VoiceSessionError | Cause.Done>;
  engine: VoiceEngine.VoiceEngineSession | null;
  closing: boolean;
  readonly used: Set<string>; // every utterance id this session claimed: ids are single-use
  turn: Turn | null; // the latest engine turn: busy until its reply.end, and what an interrupt names
  grace: Fiber.Fiber<void> | null;
  warm: Fiber.Fiber<void> | null; // the last onset's pre-warm; the next turn cancels it first
  provisionalAt: number | undefined; // capture sample of the last turn's provisional endpoint
}

const refuse = (code: VoiceSessionError["code"]) => new VoiceSessionError({ code });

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

  const teardown = Effect.fn("VoiceSession.close")(function* (
    session: Session,
    reason: CloseReason,
  ) {
    yield* Effect.uninterruptible(
      Scope.close(session.scope, Exit.void).pipe(
        Effect.catchCause((cause) => Effect.logWarning("voice engine failed to close", { cause })),
        Effect.andThen(Queue.offer(session.events, { type: "closed", reason })),
        Effect.andThen(Queue.end(session.events)),
      ),
    );
  });

  /** `detach` is for fibers the session scope owns: teardown waits on them, so it runs outside. */
  const close = (session: Session, reason: CloseReason, detach = false) =>
    Effect.suspend(() => {
      if (session.closing) return Effect.void;
      session.closing = true;
      return detach
        ? Effect.asVoid(Effect.forkIn(teardown(session, reason), session.outer))
        : teardown(session, reason);
    });

  // The request or the session closing cancels the call; a session closing reports it gone.
  const inSession = (session: Session, call: Effect.Effect<void>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.forkIn(call, session.scope).pipe(
        Effect.flatMap((fiber) =>
          restore(Fiber.await(fiber)).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber))),
        ),
      ),
    ).pipe(
      Effect.flatMap((exit) =>
        Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
          ? Effect.fail(refuse("unknown-session"))
          : exit,
      ),
    );

  // Every event but `ready` and `closed`, after its filter; false once the backlog closed the session.
  const enqueue = (session: Session, event: VoiceSessionEvent) =>
    Effect.suspend(() => {
      if (session.closing) return Effect.succeed(false);
      if (Queue.sizeUnsafe(session.events) < VOICE_SESSION_BACKLOG)
        return Queue.offer(session.events, event).pipe(Effect.as(true));
      return Effect.logWarning("voice session backlog full", { engine: session.engineId }).pipe(
        Effect.andThen(close(session, "backlog", true)),
        Effect.as(false),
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
    if (session.closing) return;
    const turn = session.turn;
    const current =
      turn !== null &&
      turn.phase === "replying" &&
      turn.utteranceId === event.utteranceId &&
      (event.type === "delegate" || turn.replyId === null || turn.replyId === event.replyId);
    // At most one delegate per utterance, and only while its own turn is replying.
    if (!current || (event.type === "delegate" && turn.delegated)) {
      return yield* Effect.logInfo("voice engine event dropped", {
        type: event.type,
        utteranceId: event.utteranceId,
      });
    }
    // Updated before anything yields, so an interrupt in between sees this event applied.
    if (event.type === "delegate") {
      turn.delegated = true;
      return yield* enqueue(session, event);
    }
    const first = event.type === "reply.delta" && turn.replyId === null;
    turn.replyId = event.replyId;
    if (event.type === "reply.end") turn.phase = "ended";
    const elapsed = (yield* Clock.currentTimeMillis) - turn.startedAt;
    if (first) yield* record(session, Metrics.voiceTurnEngineFirstDelta, elapsed);
    if (event.type === "reply.end") yield* record(session, Metrics.voiceTurnEngineReply, elapsed);
    yield* enqueue(session, event);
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
      scope: yield* Scope.fork(outer),
      outer,
      events,
      engine: null,
      closing: false,
      used: new Set(),
      turn: null,
      grace: null,
      warm: null,
      provisionalAt: undefined,
    };
    // The first finalizer runs last, so the reservation counts until the engine has closed.
    yield* Effect.acquireRelease(reserve(session), () =>
      Effect.sync(() => sessions.delete(session.id)),
    ).pipe(Scope.provide(session.scope));
    const opened = yield* engine
      .open({
        threadId: start.threadId,
        history: start.history,
        historyDestination: start.historyDestination,
        runtime: start.runtime,
      })
      .pipe(
        Scope.provide(session.scope),
        Effect.tapError((cause) => Effect.logWarning("voice engine failed to open", { cause })),
        Effect.mapError((error) => refuse(error.unavailable ?? "engine-failed")),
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
      ...(opened.destination === undefined ? {} : { destination: opened.destination }),
    });
    yield* opened.events.pipe(
      Stream.runForEach((event) => onEngineEvent(session, event)),
      Effect.as<CloseReason>("engine-closed"),
      // Any failure, defects too, is the engine going away; the session closing skips this.
      Effect.catchCause((cause) =>
        Effect.logWarning("voice engine events failed", { cause }).pipe(
          Effect.as<CloseReason>(
            Option.getOrUndefined(Cause.findErrorOption(cause))?.unavailable ?? "engine-closed",
          ),
        ),
      ),
      Effect.flatMap((reason) => close(session, reason, true)),
      Effect.forkIn(session.scope),
    );
  });

  const open: VoiceSessionService["Service"]["open"] = (principal, start) =>
    Stream.callback<VoiceSessionEvent, VoiceSessionError>((events) =>
      startSession(principal, start, events),
    );

  const busy = ({ turn }: Session) => turn !== null && turn.phase !== "ended";

  // `heard`: the server supplied the transcript, so the client learns it before the turn's events.
  const startTurn = Effect.fnUntraced(function* (
    session: Session,
    engine: VoiceEngine.VoiceEngineSession,
    utteranceId: string,
    transcript: string,
    heard: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (session.used.has(utteranceId)) return yield* refuse("utterance-claimed");
    // Refused before the claim, so a busy refusal neither grows `used` nor burns the id.
    if (busy(session)) return yield* refuse("turn-busy");
    // Claimed before anything can yield, so a racing start for this id or turn is refused.
    session.used.add(utteranceId);
    const turn: Turn = {
      utteranceId,
      startedAt: now,
      replyId: null,
      phase: "replying",
      delegated: false,
      fiber: null,
    };
    session.turn = turn;
    const warm = session.warm;
    session.warm = null;
    if (heard && !(yield* enqueue(session, { type: "heard", utteranceId, transcript })))
      return yield* refuse("unknown-session");
    // Forked, so admission resolves at once and closing the session cancels the call. A stalled
    // pre-warm never delays the turn.
    turn.fiber = yield* (warm === null ? Effect.void : Fiber.interrupt(warm)).pipe(
      Effect.andThen(engine.turn({ utteranceId, transcript })),
      Effect.catchCause((cause) =>
        // A cut cancels the reply; that is not a failed turn.
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("voice engine turn failed", { cause }).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (session.turn?.utteranceId !== utteranceId) return Effect.void;
                  // Ended, not cleared: the client may still cut it at what it played. A cut in
                  // progress keeps it busy until it ends.
                  if (session.turn.phase === "replying") session.turn.phase = "ended";
                  const reason = Option.getOrUndefined(Cause.findErrorOption(cause))?.failure;
                  return enqueue(session, {
                    type: "error",
                    code: "turn-failed",
                    utteranceId,
                    ...(reason === undefined ? {} : { reason }),
                  });
                }),
              ),
            ),
      ),
      Effect.asVoid,
      Effect.forkIn(session.scope),
    );
  });

  const bind: VoiceSessionService["Service"]["bind"] = (principal, sessionId) =>
    Effect.sync(() => {
      const found = find(principal, sessionId);
      return (
        found !== undefined &&
        engines.get(found.session.engineId)?.capabilities.input === "transcript"
      );
    });

  const admit = Effect.fn("VoiceSession.admit")(function* (
    principal: AuthSessionId,
    sessionId: string,
    input: Parameters<VoiceSessionService["Service"]["admit"]>[2],
  ) {
    const found = find(principal, sessionId);
    if (found === undefined) {
      yield* Effect.logInfo("voice transcript refused", { code: "unknown-session" });
      return "refused" as const;
    }
    found.session.provisionalAt = input.provisionalAt;
    const { text, drop } = screenTranscript(input.transcript, input.language);
    if (drop !== null) return "filtered" as const;
    if (text.length > SPOKEN_HEARD_MAX_CHARS) {
      yield* Effect.logInfo("voice transcript refused", { code: "too-long" });
      return "refused" as const;
    }
    return yield* startTurn(found.session, found.engine, input.utteranceId, text, true).pipe(
      Effect.as("started" as const),
      Effect.catchTags({
        VoiceSessionError: ({ code }) =>
          Effect.logInfo("voice transcript refused", { code }).pipe(Effect.as("refused" as const)),
      }),
    );
  });

  // Speech that resumes within 1 s of a provisional endpoint, on the client's capture clock, is a
  // false cutoff the hold did not catch.
  const onset = Effect.fn("VoiceSession.onset")(function* (
    principal: AuthSessionId,
    sessionId: string,
    captureSample: number,
  ) {
    const found = find(principal, sessionId);
    if (found === undefined) return;
    const { session, engine } = found;
    const since = session.provisionalAt === undefined ? -1 : captureSample - session.provisionalAt;
    session.provisionalAt = undefined;
    if (since >= 0 && since <= SPEECH_SAMPLE_RATE)
      yield* Metrics.increment(Metrics.voiceFalseCutoffs, { merged: "false" });
    // A turn already woke the engine, and one pre-warm at a time is enough.
    if (busy(session) || (session.warm !== null && session.warm.pollUnsafe() === undefined)) return;
    session.warm = yield* engine.prewarm.pipe(
      Effect.catchCause((cause) => Effect.logWarning("voice engine prewarm failed", { cause })),
      Effect.forkIn(session.scope, { startImmediately: true }),
    );
  });

  const send = Effect.fn("VoiceSession.send")(function* (
    principal: AuthSessionId,
    sessionId: string,
    message: VoiceSessionClientMessage,
  ) {
    const found = find(principal, sessionId);
    if (found === undefined) return yield* refuse("unknown-session");
    const { session, engine } = found;
    switch (message.type) {
      case "context":
        return yield* inSession(session, engine.context(message.stateBlock));
      case "utterance":
        return yield* startTurn(session, engine, message.utteranceId, message.transcript, false);
      case "interrupt": {
        const turn = session.turn;
        if (turn === null || turn.replyId !== message.replyId) return yield* refuse("not-current");
        // The engine stops the reply before the next turn may start. A cut that fails leaves its
        // history unknown, so the session closes and the client reopens with its own.
        turn.replyId = null;
        turn.phase = "cutting";
        return yield* inSession(
          session,
          engine
            .interrupt(message.heardChars)
            .pipe(Effect.andThen(turn.fiber === null ? Effect.void : Fiber.interrupt(turn.fiber))),
        ).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.sync(() => {
                  turn.phase = "ended";
                })
              : close(session, "engine-closed"),
          ),
        );
      }
      case "standby":
        // A reopened capture restarts its clock.
        session.provisionalAt = undefined;
        if (session.grace !== null) return;
        session.grace = yield* Effect.forkIn(
          Effect.sleep(VOICE_ENGINE_GRACE).pipe(Effect.andThen(close(session, "idle"))),
          session.outer,
        );
        return;
      case "resume": {
        const grace = session.grace;
        session.grace = null;
        if (grace !== null) yield* Fiber.interrupt(grace);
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

  const frontModels = Effect.forEach(
    [...engines.values()],
    (engine) => engine.frontModels ?? Effect.succeed([]),
  ).pipe(Effect.map((lists) => lists.flat()));

  return VoiceSessionService.of({ open, send, bind, admit, onset, frontModels });
});

export const layer = Layer.effect(VoiceSessionService, make);
