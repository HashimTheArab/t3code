import {
  appendFrontModelExchange,
  type FrontModelHistory,
  type FrontModelRuntimeSelection,
  type FrontModelUnavailable,
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as Settings,
  type ThreadId,
  VOICE_ENGINE_CASCADE,
  VOICE_REWRITE_MAX_CHARS,
} from "@t3tools/contracts";
import { FrontModelError, type FrontModelRoute } from "@t3tools/provider-core/server/frontModel";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { disallowedDriverReason } from "../policy/managedProviders.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { createReplyParser, FRONT_MODEL_PROMPT, frontModelTurn } from "./frontModel.ts";
import * as VoiceEngine from "./VoiceEngine.ts";

/** What one settings snapshot lets a runtime dispatch to. */
export interface FrontModelGrant {
  readonly destination: string; // where the user's words go; consent is recorded per destination
  readonly label: string;
  readonly launch?: string; // what a live runtime was started with; another one reopens it
}

/**
 * A model the voice front can run on. The `cascade` engine owns the rest: consent, history,
 * pre-warm, the standby grace and recycling.
 */
export interface FrontModelRuntime<Grant extends FrontModelGrant = FrontModelGrant> {
  readonly kind: FrontModelRuntimeSelection["kind"];
  /**
   * This runtime's eligibility: where `settings` would dispatch, or why not. `dispatch: false`
   * checks only what can be revoked, for checks after a reply or on a settings change.
   */
  authorize(
    settings: Settings,
    selection: FrontModelRuntimeSelection,
    context: { readonly threadId: ThreadId; readonly dispatch: boolean },
  ): Effect.Effect<Grant | { readonly unavailable: FrontModelUnavailable }>;
  /**
   * Closing the scope ends the runtime and anything it holds open. `recheck(grant, send)` runs
   * before any request a call retries, and `send` with it, under one settings snapshot; it stops
   * the call once `grant` no longer holds.
   */
  open(
    grant: Grant,
    system: string,
    recheck: (grant: Grant, send?: Effect.Effect<void>) => Effect.Effect<void, FrontModelError>,
    threadId: ThreadId,
  ): Effect.Effect<FrontModelRuntimeSession<Grant>, FrontModelError, Scope.Scope>;
}

export interface FrontModelRuntimeSession<Grant extends FrontModelGrant = FrontModelGrant> {
  /** One reply's text deltas, dispatched with `grant`; ending the stream early aborts it. */
  turn(grant: Grant, message: string): Stream.Stream<string, FrontModelError>;
  /** Whether it sent a request. */
  prewarm(grant: Grant): Effect.Effect<boolean, FrontModelError>;
  /** False once it may still hold an earlier turn; the engine then closes it. */
  reusable?(): boolean;
}

/** Runtime turns before it is closed and reopened, so a long conversation never grows one. */
export const FRONT_MODEL_TURNS_PER_RUNTIME = 20;
// Under the 5-minute prompt cache, so a pre-warm after a recent dispatch would only cost a write.
const PREWARM_SKIP = Duration.minutes(4);

/** Text generators from settings, over their API keys. */
const textGeneratorRuntime = (
  generators: TextGenerators.TextGenerators["Service"],
): FrontModelRuntime<TextGenerators.FrontModelEndpoint> => ({
  kind: "textGenerator",
  authorize: (settings, selection) =>
    selection.kind === "textGenerator"
      ? generators.frontModel(settings, selection.instanceId, selection.model)
      : Effect.succeed({ unavailable: "not-configured" }),
  open: (_grant, system, recheck) =>
    Effect.sync(() => {
      // Only a request that went out keeps the cache warm, so only one moves the window.
      let dispatched = Number.NEGATIVE_INFINITY;
      const stamp = Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          dispatched = now;
        }),
      );
      const recent = Clock.currentTimeMillis.pipe(
        Effect.map((now) => now - dispatched < Duration.toMillis(PREWARM_SKIP)),
      );
      return {
        turn: (grant, message) =>
          Stream.unwrap(
            stamp.pipe(Effect.as(grant.stream({ system, message, recheck: recheck(grant) }))),
          ),
        prewarm: (grant) =>
          recent.pipe(
            Effect.flatMap((skip) =>
              skip
                ? Effect.succeed(false)
                : grant
                    .prewarm({ system, recheck: recheck(grant) })
                    .pipe(Effect.tap((sent) => (sent ? stamp : Effect.void))),
            ),
          ),
      };
    }),
});

interface ProviderInstanceGrant extends FrontModelGrant {
  readonly route: FrontModelRoute;
}

/** A provider instance's own front model; the eligibility predicate other subscription runtimes reuse. */
const providerInstanceRuntime = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadShell">,
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
): FrontModelRuntime<ProviderInstanceGrant> => ({
  kind: "providerInstance",
  authorize: Effect.fn("ProviderInstanceFrontModel.authorize")(function* (
    settings,
    selection,
    { threadId, dispatch },
  ) {
    const instance =
      selection.kind === "providerInstance"
        ? yield* registry.getInstance(selection.instanceId)
        : undefined;
    const frontModel = instance?.frontModel;
    if (instance === undefined || frontModel === undefined) {
      return { unavailable: "not-configured" } as const;
    }
    if (disallowedDriverReason(managedPolicy, instance.driverKind) !== undefined) {
      return { unavailable: "policy-blocked" } as const;
    }
    const thread = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      !instance.enabled ||
      thread === null ||
      !resolveProjectProviderInstanceEnabled(settings, thread.projectId, instance.instanceId)
    ) {
      return { unavailable: "not-configured" } as const;
    }
    if (dispatch) {
      const snapshot = yield* instance.snapshot.getSnapshot;
      if (snapshot.auth.status === "unauthenticated")
        return { unavailable: "auth-failed" } as const;
      // A pending or failed probe pauses with Retry rather than falling back.
      if (snapshot.auth.status !== "authenticated") {
        return { unavailable: "not-configured" } as const;
      }
      if (exhaustedUsageWindow(snapshot, yield* Clock.currentTimeMillis, frontModel.model)) {
        return { unavailable: "usage-limit" } as const;
      }
    }
    const route = yield* frontModel.authorize({ dispatch });
    if ("unavailable" in route) return route;
    return {
      destination: route.destination,
      label: route.label,
      launch: route.launch,
      route,
    } satisfies ProviderInstanceGrant;
  }),
  open: (grant, system, recheck, threadId) =>
    grant.route.open({ threadId, system }).pipe(
      Effect.map((session) => ({
        turn: (turnGrant, message) =>
          session.turn({ message, guard: (send) => recheck(turnGrant, send) }),
        // A live process is the warm state; opening it was the warm-up.
        prewarm: () => Effect.succeed(false),
        reusable: session.reusable,
      })),
    ),
});

const accountLoss = (reason: FrontModelError["reason"]) =>
  reason === "usage-limit" || reason === "auth-failed" ? reason : undefined;

type Exchange = {
  readonly user: string;
  readonly replyId: string;
  speech: string;
  heardChars?: number;
};

/**
 * The `cascade` engine: the front model's prompt and parser over one runtime. Every dispatch
 * re-checks a fresh settings snapshot, so nothing goes to a host after its consent is revoked.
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
    // Outside a reply, a cut-short answer is just a failure.
    const failed = (operation: "open" | "turn", reason: FrontModelError["reason"]) => {
      if (reason === "usage-limit" || reason === "auth-failed") {
        return error(operation, { unavailable: reason });
      }
      return error(operation, { failure: reason === "incomplete" ? "failed" : reason });
    };
    const runtime =
      selection === undefined ? undefined : runtimes.find(({ kind }) => kind === selection.kind);
    if (selection === undefined || runtime === undefined) {
      return yield* error("open", { unavailable: "not-configured" });
    }
    const check = (snapshot: Settings, dispatch: boolean) =>
      runtime
        .authorize(snapshot, selection, { threadId, dispatch })
        .pipe(
          Effect.map((grant): FrontModelGrant | FrontModelUnavailable =>
            "unavailable" in grant
              ? grant.unavailable
              : snapshot.voiceFrontModelConsent[grant.destination] !== true
                ? "consent-required"
                : grant,
          ),
        );
    const fresh = (operation: "open" | "turn") =>
      settings.getSettings.pipe(
        Effect.mapError(() => error(operation, { failure: "failed" })),
        Effect.flatMap((snapshot) => check(snapshot, true)),
      );

    const opened = yield* fresh("open");
    if (typeof opened === "string") return yield* error("open", { unavailable: opened });
    const engineScope = yield* Effect.scope;
    const events = yield* Queue.unbounded<
      VoiceEngine.VoiceEngineEvent,
      VoiceEngine.VoiceEngineError | Cause.Done
    >();
    // The one close path: the session closes with `code`, which cancels any turn in flight.
    const lose = (code: FrontModelUnavailable) =>
      Queue.fail(events, error("events", { unavailable: code })).pipe(Effect.asVoid);
    // Under one snapshot, so a revocation lands either before the check or after `then`.
    const holding = <A>(
      dispatch: boolean,
      grant: FrontModelGrant,
      then: Effect.Effect<A>,
    ): Effect.Effect<A | undefined, FrontModelError> =>
      settings
        .withSettingsSnapshot((snapshot) =>
          check(snapshot, dispatch).pipe(
            Effect.flatMap((now) =>
              typeof now !== "string" && now.destination === grant.destination
                ? then
                : lose(typeof now === "string" ? now : "consent-required").pipe(
                    Effect.as(undefined),
                  ),
            ),
          ),
        )
        .pipe(Effect.mapError(() => new FrontModelError({ reason: "failed" })));
    // A retried request or a hand-off is another dispatch: it passes the same check, for the same host.
    const recheck = (grant: FrontModelGrant, send: Effect.Effect<void> = Effect.void) =>
      holding(true, grant, send.pipe(Effect.as(true))).pipe(
        Effect.flatMap((sent) => (sent === true ? Effect.void : Effect.interrupt)),
      );

    // Revoking consent, the policy or the instance closes the session at once, even between turns.
    const changes = yield* settings.subscribeChanges;
    yield* changes.pipe(
      Stream.runForEach((snapshot) =>
        check(snapshot, false).pipe(
          Effect.flatMap((now) => (typeof now === "string" ? lose(now) : Effect.void)),
        ),
      ),
      Effect.forkIn(engineScope),
    );

    let live: {
      readonly session: FrontModelRuntimeSession;
      readonly scope: Scope.Closeable;
      readonly launch: string | undefined;
      turns: number;
    } | null = null;
    const close = (closing: NonNullable<typeof live>) =>
      Effect.suspend(() => {
        if (live === closing) live = null;
        return Scope.close(closing.scope, Exit.void);
      });
    const ensure = (grant: FrontModelGrant) =>
      Effect.suspend(() => {
        const current = live;
        if (current !== null && current.launch === grant.launch) return Effect.succeed(current);
        return (current === null ? Effect.void : close(current)).pipe(
          Effect.andThen(
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const scope = yield* Scope.fork(engineScope);
                const session = yield* restore(
                  runtime
                    .open(grant, FRONT_MODEL_PROMPT, recheck, threadId)
                    .pipe(Scope.provide(scope)),
                ).pipe(
                  Effect.onExit((exit) =>
                    Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, Exit.void),
                  ),
                );
                live = { session, scope, launch: grant.launch, turns: 0 };
                return live;
              }),
            ),
          ),
        );
      });
    // The turn that used a runtime is its one closer: nothing else runs while a turn is busy.
    const retire = Effect.suspend(() => {
      const current = live;
      if (current === null) return Effect.void;
      const spent =
        current.turns >= FRONT_MODEL_TURNS_PER_RUNTIME || current.session.reusable?.() === false;
      return spent ? close(current) : Effect.void;
    });
    yield* ensure(opened).pipe(Effect.mapError(({ reason }) => failed("open", reason)));

    let committed: FrontModelHistory = history;
    let last: Exchange | null = null;
    let stateBlock = "";

    const reply = Effect.fnUntraced(function* (utteranceId: string, transcript: string) {
      // The cut, if any, landed before this turn, so `last` already holds what was heard.
      if (last !== null) committed = appendFrontModelExchange(committed, last);
      const exchange: Exchange = { user: transcript, replyId: utteranceId, speech: "" };
      last = exchange;
      const grant = yield* fresh("turn");
      if (typeof grant === "string") return yield* lose(grant).pipe(Effect.as(null));
      const runner = yield* ensure(grant).pipe(
        Effect.mapError(({ reason }) => failed("turn", reason)),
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
            FrontModelError: ({ reason }) => {
              const lost = accountLoss(reason);
              if (lost !== undefined) return lose(lost).pipe(Effect.as("lost" as const));
              return reason === "incomplete"
                ? Effect.succeed("incomplete" as const)
                : Effect.fail(failed("turn", reason));
            },
          }),
        );
      if (finish === "lost") return null;
      const settled = parser.end(finish);
      const send =
        settled.send?.mode === "rewrite" && settled.send.text.length > VOICE_REWRITE_MAX_CHARS
          ? null
          : settled.send;
      const problem = send === null && settled.send !== null ? "malformed" : settled.problem;
      if (send !== null) {
        // Consent may have gone while the reply streamed: then nothing is handed on.
        const offered = yield* holding(
          false,
          grant,
          Queue.offer(events, {
            type: "delegate",
            delegationId: utteranceId,
            utteranceId,
            ...send,
          }).pipe(Effect.as(true)),
        ).pipe(Effect.mapError(() => error("turn", { failure: "failed" })));
        if (offered !== true) return null;
      }
      return {
        type: "reply.end",
        replyId: utteranceId,
        utteranceId,
        ...(problem === null ? {} : { problem }),
      } satisfies VoiceEngine.VoiceEngineEvent;
    });

    const session: VoiceEngine.VoiceEngineSession = {
      // A spent runtime closes before reply.end frees the next turn, and before a cut's cancel returns.
      turn: ({ utteranceId, transcript }) =>
        reply(utteranceId, transcript).pipe(
          Effect.ensuring(retire),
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
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const cascade = makeCascadeEngine(
      [
        textGeneratorRuntime(generators),
        providerInstanceRuntime(registry, projections, settings.managedPolicy),
      ],
      settings,
    );
    return new Map([[cascade.id, cascade]]);
  }),
);
