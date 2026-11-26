import {
  appendFrontModelExchange,
  type FrontModelHistory,
  type FrontModelRuntimeSelection,
  type FrontModelUnavailable,
  type ServerSettings as Settings,
  type ThreadId,
  VOICE_ENGINE_CASCADE,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import type { FrontModelError } from "../textGeneration/textGeneratorDrivers.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { createReplyParser, FRONT_MODEL_PROMPT, frontModelTurn } from "./frontModel.ts";
import * as VoiceEngine from "./VoiceEngine.ts";

/** What one settings snapshot lets a runtime dispatch to. */
export interface FrontModelGrant {
  readonly destination: string; // where the user's words go; consent is recorded per destination
  readonly label: string;
}

/**
 * A model the voice front can run on. The `cascade` engine owns the rest: consent, history,
 * pre-warm, the standby grace and recycling.
 */
export interface FrontModelRuntime<Grant extends FrontModelGrant = FrontModelGrant> {
  readonly kind: FrontModelRuntimeSelection["kind"];
  /** This runtime's eligibility: where `settings` would dispatch for the thread, or why not. */
  authorize(
    settings: Settings,
    selection: FrontModelRuntimeSelection,
    thread: { readonly threadId: ThreadId },
  ): Effect.Effect<Grant | { readonly unavailable: FrontModelUnavailable }>;
  /** Closing the scope ends the runtime and anything it holds open. */
  open(
    grant: Grant,
    system: string,
  ): Effect.Effect<FrontModelRuntimeSession<Grant>, FrontModelError, Scope.Scope>;
}

export interface FrontModelRuntimeSession<Grant extends FrontModelGrant = FrontModelGrant> {
  /** One reply's text deltas, dispatched with `grant`; ending the stream early aborts it. */
  turn(grant: Grant, message: string): Stream.Stream<string, FrontModelError>;
  prewarm(grant: Grant): Effect.Effect<void, FrontModelError>;
}

/** Runtime turns before it is closed and reopened, so a long conversation never grows one. */
export const FRONT_MODEL_TURNS_PER_RUNTIME = 20;
// Under the 5-minute prompt cache, so a pre-warm after a recent turn would only cost a write.
const PREWARM_SKIP = Duration.minutes(4);
const REWRITE_MAX_CHARS = 4_000;

interface TextGeneratorGrant extends FrontModelGrant {
  readonly endpoint: TextGenerators.FrontModelEndpoint;
  readonly model: string;
}

/** Text generators from settings, over their API keys. */
const textGeneratorRuntime = (
  generators: TextGenerators.TextGenerators["Service"],
): FrontModelRuntime<TextGeneratorGrant> => ({
  kind: "textGenerator",
  authorize: (settings, selection) =>
    generators.frontModel(settings, selection.instanceId).pipe(
      Effect.map((endpoint) =>
        "unavailable" in endpoint
          ? endpoint
          : {
              destination: endpoint.destination,
              label: endpoint.label,
              endpoint,
              model: selection.model,
            },
      ),
    ),
  open: (_grant, system) =>
    Effect.sync(() => {
      let dispatched = Number.NEGATIVE_INFINITY;
      const stamp = Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const recent = now - dispatched < Duration.toMillis(PREWARM_SKIP);
          dispatched = now;
          return recent;
        }),
      );
      return {
        turn: (grant, message) =>
          Stream.unwrap(
            stamp.pipe(Effect.as(grant.endpoint.stream({ model: grant.model, system, message }))),
          ),
        prewarm: (grant) =>
          stamp.pipe(
            Effect.flatMap((recent) =>
              recent ? Effect.void : grant.endpoint.prewarm({ model: grant.model, system }),
            ),
          ),
      };
    }),
});

// Outside a reply, a cut-short answer is just a failure.
const turnFailure = (reason: FrontModelError["reason"]) =>
  reason === "incomplete" ? "failed" : reason;

type Exchange = {
  readonly user: string;
  readonly replyId: string;
  speech: string;
  heardChars?: number;
};

/**
 * The `cascade` engine: the front model's prompt and parser over one runtime. Every dispatch
 * re-checks a fresh settings snapshot, and a session stays on the destination it opened with.
 */
export const makeCascadeEngine = (
  runtimes: ReadonlyArray<FrontModelRuntime>,
  settings: ServerSettings.ServerSettingsService["Service"],
): VoiceEngine.VoiceEngine => ({
  id: VOICE_ENGINE_CASCADE,
  capabilities: { input: "transcript", output: "text", bargeIn: "client" },
  open: Effect.fn("CascadeEngine.open")(function* ({ threadId, history, runtime: selection }) {
    const error = (
      operation: VoiceEngine.VoiceEngineError["operation"],
      detail: Partial<Pick<VoiceEngine.VoiceEngineError, "unavailable" | "failure">>,
    ) =>
      new VoiceEngine.VoiceEngineError({
        engine: VOICE_ENGINE_CASCADE,
        operation,
        cause: detail.unavailable ?? detail.failure,
        ...detail,
      });
    const runtime =
      selection === undefined ? undefined : runtimes.find(({ kind }) => kind === selection.kind);
    if (selection === undefined || runtime === undefined) {
      return yield* error("open", { unavailable: "not-configured" });
    }
    // Subscribed before the first snapshot, so a change between the two is never missed.
    const changes = yield* settings.subscribeChanges;
    let pinned: string | undefined;
    const check = (snapshot: Settings) =>
      runtime
        .authorize(snapshot, selection, { threadId })
        .pipe(
          Effect.map((grant): FrontModelGrant | FrontModelUnavailable =>
            "unavailable" in grant
              ? grant.unavailable
              : snapshot.voiceFrontModelConsent[grant.destination] !== true ||
                  (pinned !== undefined && grant.destination !== pinned)
                ? "consent-required"
                : grant,
          ),
        );
    const fresh = (operation: "open" | "turn") =>
      settings.getSettings.pipe(
        Effect.mapError(() => error(operation, { failure: "failed" })),
        Effect.flatMap(check),
      );

    const opened = yield* fresh("open");
    if (typeof opened === "string") return yield* error("open", { unavailable: opened });
    pinned = opened.destination;
    const engineScope = yield* Effect.scope;
    const events = yield* Queue.unbounded<
      VoiceEngine.VoiceEngineEvent,
      VoiceEngine.VoiceEngineError | Cause.Done
    >();
    // The one close path: the session closes with `code`, which cancels any turn in flight.
    const lose = (code: FrontModelUnavailable) =>
      Queue.fail(events, error("events", { unavailable: code })).pipe(Effect.asVoid);

    let live: {
      readonly session: FrontModelRuntimeSession;
      readonly scope: Scope.Closeable;
      turns: number;
    } | null = null;
    const ensure = (grant: FrontModelGrant) =>
      Effect.suspend(() =>
        live !== null
          ? Effect.succeed(live)
          : Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const scope = yield* Scope.fork(engineScope);
                const session = yield* restore(
                  runtime.open(grant, FRONT_MODEL_PROMPT).pipe(Scope.provide(scope)),
                ).pipe(
                  Effect.onExit((exit) =>
                    Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, Exit.void),
                  ),
                );
                live = { session, scope, turns: 0 };
                return live;
              }),
            ),
      );
    const recycle = Effect.suspend(() => {
      const recycled = live;
      if (recycled === null || recycled.turns < FRONT_MODEL_TURNS_PER_RUNTIME) return Effect.void;
      live = null;
      return Scope.close(recycled.scope, Exit.void);
    });
    yield* ensure(opened).pipe(
      Effect.mapError(({ reason }) => error("open", { failure: turnFailure(reason) })),
    );

    let committed: FrontModelHistory = history;
    let last: Exchange | null = null;
    let stateBlock = "";

    yield* changes.pipe(
      Stream.runForEach((next) =>
        check(next).pipe(
          Effect.flatMap((grant) => (typeof grant === "string" ? lose(grant) : Effect.void)),
        ),
      ),
      Effect.forkIn(engineScope),
    );

    const reply = Effect.fnUntraced(function* (utteranceId: string, transcript: string) {
      // The cut, if any, landed before this turn, so `last` already holds what was heard.
      if (last !== null) committed = appendFrontModelExchange(committed, last);
      const exchange: Exchange = { user: transcript, replyId: utteranceId, speech: "" };
      last = exchange;
      const grant = yield* fresh("turn");
      if (typeof grant === "string") return yield* lose(grant).pipe(Effect.as(null));
      const runner = yield* ensure(grant).pipe(
        Effect.mapError(({ reason }) => error("turn", { failure: turnFailure(reason) })),
      );
      runner.turns++;
      const parser = createReplyParser();
      const finish = yield* runner.session
        .turn(grant, frontModelTurn({ history: committed, stateBlock, transcript }))
        .pipe(
          Stream.runForEach((delta) => {
            const text = parser.push(delta);
            if (text === "") return Effect.void;
            exchange.speech += text;
            return Queue.offer(events, {
              type: "reply.delta",
              replyId: utteranceId,
              utteranceId,
              text,
            });
          }),
          Effect.as("complete" as const),
          Effect.catchTags({
            FrontModelError: ({ reason }) =>
              reason === "incomplete"
                ? Effect.succeed("incomplete" as const)
                : Effect.fail(error("turn", { failure: reason })),
          }),
        );
      const settled = parser.end(finish);
      // The wire cannot carry a longer rewrite.
      const send =
        settled.send?.mode === "rewrite" && settled.send.text.length > REWRITE_MAX_CHARS
          ? null
          : settled.send;
      const problem = send === null && settled.send !== null ? "malformed" : settled.problem;
      if (send !== null) {
        // Under the settings write lock: a revocation that committed first wins, one after it
        // finds the delegate already sent.
        const sent = yield* settings
          .withSettingsSnapshot((snapshot) =>
            check(snapshot).pipe(
              Effect.flatMap((current) =>
                typeof current === "string"
                  ? lose(current).pipe(Effect.as(false))
                  : Queue.offer(events, {
                      type: "delegate",
                      delegationId: utteranceId,
                      utteranceId,
                      ...send,
                    }).pipe(Effect.as(true)),
              ),
            ),
          )
          .pipe(Effect.mapError(() => error("turn", { failure: "failed" })));
        if (!sent) return null;
      }
      return {
        type: "reply.end",
        replyId: utteranceId,
        utteranceId,
        ...(problem === null ? {} : { problem }),
      } satisfies VoiceEngine.VoiceEngineEvent;
    });

    const session: VoiceEngine.VoiceEngineSession = {
      // Recycling finishes before reply.end frees the next turn, and before a cut's cancel returns.
      turn: ({ utteranceId, transcript }) =>
        reply(utteranceId, transcript).pipe(
          Effect.ensuring(recycle),
          Effect.flatMap((end) => (end === null ? Effect.void : Queue.offer(events, end))),
          Effect.asVoid,
        ),
      context: (block) =>
        Effect.sync(() => {
          stateBlock = block;
        }),
      interrupt: ({ replyId, heardChars }) =>
        Effect.sync(() => {
          if (last?.replyId === replyId) last.heardChars = heardChars;
        }),
      prewarm: Effect.gen(function* () {
        const grant = yield* fresh("turn");
        if (typeof grant === "string") return yield* lose(grant);
        const { session } = yield* ensure(grant);
        yield* session.prewarm(grant);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logInfo("front model prewarm failed", {
            reason: cause._tag === "FrontModelError" ? cause.reason : cause.failure,
          }),
        ),
      ),
      events: Stream.fromQueue(events),
    };
    return session;
  }),
});

/** The production voice engines: `cascade` over every front-model runtime. */
export const layer = Layer.effect(
  VoiceEngine.VoiceEngines,
  Effect.gen(function* () {
    const generators = yield* TextGenerators.TextGenerators;
    const settings = yield* ServerSettings.ServerSettingsService;
    const cascade = makeCascadeEngine([textGeneratorRuntime(generators)], settings);
    return new Map([[cascade.id, cascade]]);
  }),
);
