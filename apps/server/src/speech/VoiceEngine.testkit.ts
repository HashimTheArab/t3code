import type { FrontModelHistory, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as VoiceEngine from "./VoiceEngine.ts";

export type FakeVoiceEngineCall =
  | { readonly type: "open"; readonly threadId: ThreadId; readonly history: FrontModelHistory }
  | { readonly type: "turn"; readonly utteranceId: string; readonly transcript: string }
  | { readonly type: "context"; readonly stateBlock: string }
  | { readonly type: "interrupt"; readonly replyId: string; readonly heardChars: number }
  // A gated call that was interrupted before its gate opened.
  | { readonly type: "cancelled"; readonly call: "context" | "interrupt" }
  | { readonly type: "prewarm" }
  | { readonly type: "close" };

export interface FakeVoiceEngineOptions {
  readonly id?: string;
  readonly input?: "transcript" | "realtime-audio";
  /** Each gate stalls that call until the test completes it. */
  readonly openGate?: Deferred.Deferred<void>;
  readonly closeGate?: Deferred.Deferred<void>;
  readonly contextGate?: Deferred.Deferred<void>;
  readonly interruptGate?: Deferred.Deferred<void>;
  readonly turnGate?: Deferred.Deferred<void>;
  readonly failOpen?: boolean;
  readonly failTurn?: "error" | "defect";
  readonly failClose?: boolean;
}

/** A scripted engine at the vendor boundary: the test emits its events and reads its calls. */
export const makeFakeVoiceEngine = Effect.fn("test.makeFakeVoiceEngine")(function* (
  options: FakeVoiceEngineOptions = {},
) {
  const id = options.id ?? "fake";
  const calls = yield* Queue.unbounded<FakeVoiceEngineCall>();
  let latest:
    | Queue.Queue<VoiceEngine.VoiceEngineEvent, VoiceEngine.VoiceEngineError | Cause.Done>
    | undefined;
  const fail = (operation: "open" | "turn") =>
    new VoiceEngine.VoiceEngineError({ engine: id, operation, cause: "scripted failure" });
  const gated = (call: "context" | "interrupt", gate: Deferred.Deferred<void> | undefined) =>
    gate
      ? Deferred.await(gate).pipe(
          Effect.onInterrupt(() => Queue.offer(calls, { type: "cancelled", call })),
        )
      : Effect.void;

  const engine: VoiceEngine.VoiceEngine = {
    id,
    capabilities: { input: options.input ?? "transcript", output: "text", bargeIn: "client" },
    open: Effect.fn("FakeVoiceEngine.open")(function* ({ threadId, history }) {
      yield* Queue.offer(calls, { type: "open", threadId, history });
      if (options.openGate) yield* Deferred.await(options.openGate);
      if (options.failOpen) return yield* fail("open");
      const events = yield* Queue.unbounded<
        VoiceEngine.VoiceEngineEvent,
        VoiceEngine.VoiceEngineError | Cause.Done
      >();
      latest = events;
      yield* Effect.addFinalizer(() =>
        Queue.offer(calls, { type: "close" }).pipe(
          Effect.andThen(options.closeGate ? Deferred.await(options.closeGate) : Effect.void),
          Effect.andThen(options.failClose ? Effect.die("scripted close failure") : Effect.void),
        ),
      );
      return {
        turn: (input) =>
          Queue.offer(calls, { type: "turn", ...input }).pipe(
            Effect.andThen(options.turnGate ? Deferred.await(options.turnGate) : Effect.void),
            Effect.andThen(
              options.failTurn === "error"
                ? Effect.fail(fail("turn"))
                : options.failTurn === "defect"
                  ? Effect.die("scripted turn defect")
                  : Effect.void,
            ),
          ),
        context: (stateBlock) =>
          Queue.offer(calls, { type: "context", stateBlock }).pipe(
            Effect.andThen(gated("context", options.contextGate)),
          ),
        interrupt: (input) =>
          Queue.offer(calls, { type: "interrupt", ...input }).pipe(
            Effect.andThen(gated("interrupt", options.interruptGate)),
          ),
        prewarm: Queue.offer(calls, { type: "prewarm" }).pipe(Effect.asVoid),
        events: Stream.fromQueue(events),
      };
    }),
  };

  const session = Effect.suspend(() =>
    latest === undefined
      ? Effect.die("no fake voice engine session is open")
      : Effect.succeed(latest),
  );
  return {
    engine,
    calls,
    /** Emits into the most recently opened session. */
    emit: (...events: ReadonlyArray<VoiceEngine.VoiceEngineEvent>) =>
      session.pipe(
        Effect.flatMap((queue) => Queue.offerAll(queue, events)),
        Effect.asVoid,
      ),
    /** Ends that session's events, as an engine that hung up. */
    hangUp: session.pipe(Effect.flatMap(Queue.end), Effect.asVoid),
    /** Kills that session's events with a defect, as an adapter that threw. */
    crash: session.pipe(
      Effect.flatMap((queue) => Queue.failCause(queue, Cause.die("scripted events defect"))),
      Effect.asVoid,
    ),
  };
});

export const layerEngines = (...engines: ReadonlyArray<VoiceEngine.VoiceEngine>) =>
  Layer.succeed(
    VoiceEngine.VoiceEngines,
    new Map(engines.map((engine) => [engine.id, engine] as const)),
  );
