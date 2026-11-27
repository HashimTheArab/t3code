import {
  appendFrontModelExchange,
  type FrontModelEligibility,
  type FrontModelHistory,
  type FrontModelRouteKind,
  type FrontModelRuntimeSelection,
  type FrontModelUnavailable,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as Settings,
  type ThreadId,
  VOICE_ENGINE_CASCADE,
  VOICE_REWRITE_MAX_CHARS,
} from "@t3tools/contracts";
import {
  FrontModelError,
  type FrontModelGuard,
  type FrontModelRoute,
} from "@t3tools/provider-core/server/frontModel";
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
import { withDeadline } from "../textGeneration/textGeneratorDrivers.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { createReplyParser, FRONT_MODEL_PROMPT, frontModelTurn } from "./frontModel.ts";
import * as ProjectTerms from "./projectTerms.ts";
import * as VoiceEngine from "./VoiceEngine.ts";

/** What one settings snapshot lets a runtime dispatch to. */
interface FrontModelGrant {
  readonly destination: string; // where the user's words go; consent is recorded per destination
  readonly launch?: string; // what a live runtime was started with; another one reopens it
  readonly route: FrontModelRouteKind;
}

/**
 * A model the voice front can run on. The `cascade` engine owns the rest: consent, history,
 * pre-warm and recycling.
 */
interface FrontModelRuntime<Grant extends FrontModelGrant = FrontModelGrant> {
  readonly kind: FrontModelRuntimeSelection["kind"];
  /**
   * This runtime's eligibility: where `settings` would dispatch, or why not. A spent usage window
   * refuses only a `start`; mid-conversation the model's own rejection ends it. A null thread
   * skips the thread's project check, for listing.
   */
  authorize(
    settings: Settings,
    selection: FrontModelRuntimeSelection,
    context: { readonly threadId: ThreadId | null; readonly start: boolean },
  ): Effect.Effect<Grant | { readonly unavailable: FrontModelUnavailable }>;
  /** Every instance `settings` names for this kind, with the selection to authorize or why none. */
  list(settings: Settings): Effect.Effect<ReadonlyArray<FrontModelCandidate>>;
  /** Closing the scope ends the runtime; `recheck(grant)` guards every send of the user's words. */
  open(
    grant: Grant,
    recheck: (grant: Grant) => FrontModelGuard,
    threadId: ThreadId,
  ): Effect.Effect<FrontModelRuntimeSession<Grant>, FrontModelError, Scope.Scope>;
}

interface FrontModelCandidate {
  readonly instanceId: FrontModelRuntimeSelection["instanceId"];
  readonly selection: FrontModelRuntimeSelection | { readonly unavailable: FrontModelUnavailable };
}

interface FrontModelRuntimeSession<Grant extends FrontModelGrant = FrontModelGrant> {
  /** One reply's text deltas, dispatched with `grant`; ending the stream early aborts it. */
  turn(grant: Grant, message: string): Stream.Stream<string, FrontModelError>;
  prewarm(grant: Grant): Effect.Effect<void, FrontModelError>;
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
  list: (settings) =>
    Effect.forEach(
      Object.keys(settings.textGenerators).map((id) => ProviderInstanceId.make(id)),
      (instanceId) =>
        generators.frontModelChoice(settings, instanceId).pipe(
          Effect.map((choice): FrontModelCandidate => ({
            instanceId,
            selection:
              "model" in choice
                ? { kind: "textGenerator", instanceId, model: choice.model }
                : choice,
          })),
        ),
      { concurrency: "unbounded" },
    ),
  open: (_grant, recheck) =>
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
            stamp.pipe(
              Effect.as(
                grant.stream({ system: FRONT_MODEL_PROMPT, message, guard: recheck(grant) }),
              ),
            ),
          ),
        prewarm: (grant) =>
          recent.pipe(
            Effect.flatMap((skip) =>
              skip
                ? Effect.void
                : grant
                    .prewarm({ system: FRONT_MODEL_PROMPT, guard: recheck(grant) })
                    .pipe(Effect.flatMap((sent) => (sent ? stamp : Effect.void))),
            ),
          ),
      };
    }),
});

/** A provider instance's own front model; the eligibility predicate other subscription runtimes reuse. */
const providerInstanceRuntime = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadShell">,
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
): FrontModelRuntime<FrontModelRoute> => ({
  kind: "providerInstance",
  authorize: Effect.fn("ProviderInstanceFrontModel.authorize")(function* (
    settings,
    selection,
    { threadId, start },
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
    if (!instance.enabled) return { unavailable: "not-configured" } as const;
    if (threadId !== null) {
      const thread = yield* projections
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (thread === null) return { unavailable: "not-configured" } as const;
      if (!resolveProjectProviderInstanceEnabled(settings, thread.projectId, instance.instanceId))
        return { unavailable: "project-disabled" } as const;
    }
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (snapshot.auth.status === "unauthenticated") return { unavailable: "auth-failed" } as const;
    // A pending or failed probe pauses with Retry rather than falling back.
    if (snapshot.auth.status !== "authenticated") return { unavailable: "checking" } as const;
    const route = yield* frontModel.authorize();
    if (!("open" in route) || !start) return route;
    // After the route, so a refusal the user must act on is not hidden by a direct-relay fallback.
    // Read again: the route's own checks can take long enough for a turn to spend the window.
    const current = yield* instance.snapshot.getSnapshot;
    return exhaustedUsageWindow(current, yield* Clock.currentTimeMillis, frontModel.model)
      ? ({ unavailable: "usage-limit" } as const)
      : route;
  }),
  list: () =>
    registry.listInstances.pipe(
      Effect.map((instances) =>
        instances.flatMap((instance): ReadonlyArray<FrontModelCandidate> =>
          instance.frontModel === undefined
            ? []
            : [
                {
                  instanceId: instance.instanceId,
                  selection: { kind: "providerInstance", instanceId: instance.instanceId },
                },
              ],
        ),
      ),
    ),
  open: (grant, recheck, threadId) =>
    grant.open({ threadId, system: FRONT_MODEL_PROMPT }).pipe(
      Effect.map((session) => ({
        turn: (turnGrant, message) =>
          session.turn({ message, guard: recheck(turnGrant) }).pipe(withDeadline),
        // A live process is the warm state; the check closes one a revocation during its start left.
        prewarm: (warmGrant) => recheck(warmGrant)(Effect.void),
        reusable: session.reusable,
      })),
    ),
});

const isAccountLoss = (
  reason: FrontModelError["reason"],
): reason is "usage-limit" | "auth-failed" | "policy-blocked" =>
  reason === "usage-limit" || reason === "auth-failed" || reason === "policy-blocked";

type Exchange = { readonly user: string; speech: string; heardChars?: number };

/** `runtime`'s instances under `settings`, each checked the way a start checks it. */
const eligibility = (runtime: FrontModelRuntime, settings: Settings) =>
  runtime.list(settings).pipe(
    Effect.flatMap((candidates) =>
      Effect.forEach(
        candidates,
        Effect.fnUntraced(function* ({
          instanceId,
          selection,
        }): Effect.fn.Return<FrontModelEligibility> {
          const row = { kind: runtime.kind, instanceId };
          if ("unavailable" in selection) {
            return { ...row, status: { eligible: false, unavailable: selection.unavailable } };
          }
          const grant = yield* runtime.authorize(settings, selection, {
            threadId: null,
            start: true,
          });
          if ("unavailable" in grant) {
            return { ...row, status: { eligible: false, unavailable: grant.unavailable } };
          }
          return {
            ...row,
            status: {
              eligible: true,
              selection,
              route: grant.route,
              destination: grant.destination,
            },
          };
        }),
        { concurrency: "unbounded" },
      ),
    ),
  );

/**
 * The `cascade` engine: the front model's prompt and parser over one runtime. Every dispatch
 * re-checks a fresh settings snapshot, so nothing goes to a host after its consent is revoked.
 */
const makeCascadeEngine = (
  runtimes: ReadonlyArray<FrontModelRuntime>,
  settings: ServerSettings.ServerSettingsService["Service"],
  projectTerms: ProjectTerms.ProjectTerms["Service"],
): VoiceEngine.VoiceEngine => ({
  id: VOICE_ENGINE_CASCADE,
  capabilities: { input: "transcript", output: "text", bargeIn: "client" },
  frontModels: settings.getSettings.pipe(
    Effect.flatMap((snapshot) =>
      Effect.forEach(runtimes, (runtime) => eligibility(runtime, snapshot), {
        concurrency: "unbounded",
      }),
    ),
    Effect.map((lists) => lists.flat()),
    Effect.catchCause((cause) =>
      Effect.logWarning("front model eligibility failed", { cause }).pipe(Effect.as([])),
    ),
  ),
  open: Effect.fn("CascadeEngine.open")(function* ({
    threadId,
    history,
    historyDestination,
    runtime: selection,
  }) {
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
      if (isAccountLoss(reason)) return error(operation, { unavailable: reason });
      return error(operation, { failure: reason === "incomplete" ? "failed" : reason });
    };
    const runtime =
      selection === undefined ? undefined : runtimes.find(({ kind }) => kind === selection.kind);
    if (selection === undefined || runtime === undefined) {
      return yield* error("open", { unavailable: "not-configured" });
    }
    let origin: string | undefined; // set once the session opened
    const check = (snapshot: Settings, start = false) =>
      runtime
        .authorize(snapshot, selection, { threadId, start })
        .pipe(
          Effect.map((grant): FrontModelGrant | FrontModelUnavailable =>
            "unavailable" in grant
              ? grant.unavailable
              : origin !== undefined && grant.destination !== origin
                ? "destination-changed"
                : snapshot.voiceFrontModelConsent[grant.destination] !== true
                  ? "consent-required"
                  : grant,
          ),
        );
    // The project's names go only where their own grant, read in the same snapshot, allows.
    const fresh = Effect.fnUntraced(function* (operation: "open" | "turn") {
      const snapshot = yield* settings.getSettings.pipe(
        Effect.mapError(() => error(operation, { failure: "failed" })),
      );
      const grant = yield* check(snapshot, operation === "open");
      if (typeof grant === "string") return grant;
      const vocabulary =
        snapshot.voiceFrontModelProjectTerms[grant.destination] === true
          ? yield* projectTerms.terms(threadId)
          : null;
      return { grant, vocabulary };
    });

    const start = yield* fresh("open");
    if (typeof start === "string") return yield* error("open", { unavailable: start });
    const opened = start.grant;
    // One conversation, its history included, only ever reaches one destination.
    origin = opened.destination;
    if (history.length > 0 && historyDestination !== origin) {
      return yield* error("open", { unavailable: "destination-changed" });
    }
    const engineScope = yield* Effect.scope;
    const events = yield* Queue.unbounded<
      VoiceEngine.VoiceEngineEvent,
      VoiceEngine.VoiceEngineError | Cause.Done
    >();
    // The one close path: the session closes with `code`, which cancels any turn in flight.
    const lose = (code: FrontModelUnavailable) =>
      Queue.fail(events, error("events", { unavailable: code })).pipe(Effect.asVoid);
    // Under one snapshot, so a revocation lands either before the check or after `send`. A new
    // launch (a rotated sign-in) fails only this turn; the next one reopens on it.
    const recheck =
      (grant: FrontModelGrant): FrontModelGuard =>
      (send) =>
        settings
          .withSettingsSnapshot((snapshot) =>
            check(snapshot).pipe(
              Effect.flatMap((now) =>
                typeof now === "string"
                  ? lose(now).pipe(Effect.andThen(Effect.interrupt))
                  : now.launch === grant.launch
                    ? send
                    : Effect.fail(new FrontModelError({ reason: "failed" })),
              ),
            ),
          )
          .pipe(Effect.mapError(() => new FrontModelError({ reason: "failed" })));

    let live: {
      readonly session: FrontModelRuntimeSession;
      readonly scope: Scope.Closeable;
      readonly launch: string | undefined;
      // The project its turns named; a runtime never carries one workspace's names into another.
      readonly workspace: string | null;
      turns: number;
    } | null = null;
    const close = (closing: NonNullable<typeof live>) =>
      Effect.suspend(() => {
        if (live === closing) live = null;
        return Scope.close(closing.scope, Exit.void);
      });
    const ensure = (grant: FrontModelGrant, workspace: string | null) =>
      Effect.suspend(() => {
        const current = live;
        // A session its instance retired is no longer reusable, though its launch is unchanged.
        if (
          current !== null &&
          current.launch === grant.launch &&
          current.workspace === workspace &&
          current.session.reusable?.() !== false
        )
          return Effect.succeed(current);
        return (current === null ? Effect.void : close(current)).pipe(
          Effect.andThen(
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const scope = yield* Scope.fork(engineScope);
                const session = yield* restore(
                  runtime.open(grant, recheck, threadId).pipe(Scope.provide(scope)),
                ).pipe(
                  Effect.onExit((exit) =>
                    Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, Exit.void),
                  ),
                );
                live = { session, scope, launch: grant.launch, workspace, turns: 0 };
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
    yield* ensure(opened, start.vocabulary?.workspace ?? null).pipe(
      Effect.mapError(({ reason }) => failed("open", reason)),
    );
    // Null once the instance can no longer run it; the session then closes with why.
    const ensureLive = (grant: FrontModelGrant, workspace: string | null) =>
      ensure(grant, workspace).pipe(
        Effect.catchTags({
          FrontModelError: ({ reason }) =>
            isAccountLoss(reason)
              ? lose(reason).pipe(Effect.as(null))
              : Effect.fail(failed("turn", reason)),
        }),
      );

    let committed: FrontModelHistory = history;
    let last: Exchange | null = null;
    let stateBlock = "";

    const reply = Effect.fnUntraced(function* (utteranceId: string, transcript: string) {
      // The cut, if any, landed before this turn, so `last` already holds what was heard.
      if (last !== null) committed = appendFrontModelExchange(committed, last);
      const exchange: Exchange = { user: transcript, speech: "" };
      last = exchange;
      const current = yield* fresh("turn");
      if (typeof current === "string") return yield* lose(current).pipe(Effect.as(null));
      const { grant, vocabulary } = current;
      const runner = yield* ensureLive(grant, vocabulary?.workspace ?? null);
      if (runner === null) return null;
      runner.turns++;
      const parser = createReplyParser();
      const message = frontModelTurn({
        history: committed,
        stateBlock,
        transcript,
        projectTerms: vocabulary?.terms ?? [],
      });
      const finish = yield* runner.session.turn(grant, message).pipe(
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
            if (isAccountLoss(reason)) return lose(reason).pipe(Effect.as("lost" as const));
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
        yield* Queue.offer(events, {
          type: "delegate",
          delegationId: utteranceId,
          utteranceId,
          ...send,
        });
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
      // The session lets through only a cut of the current reply, which `last` holds.
      interrupt: (heardChars) =>
        Effect.sync(() => {
          if (last !== null) last.heardChars = heardChars;
        }),
      prewarm: Effect.gen(function* () {
        const current = yield* fresh("turn");
        if (typeof current === "string") return yield* lose(current);
        const runner = yield* ensureLive(current.grant, current.vocabulary?.workspace ?? null);
        if (runner !== null) yield* runner.session.prewarm(current.grant);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logInfo("front model prewarm failed", {
            reason: cause._tag === "FrontModelError" ? cause.reason : cause.failure,
          }),
        ),
      ),
      events: Stream.fromQueue(events),
      destination: opened.destination,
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
      yield* ProjectTerms.ProjectTerms,
    );
    return new Map([[cascade.id, cascade]]);
  }),
);
