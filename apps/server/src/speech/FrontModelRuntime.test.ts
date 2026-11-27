// @effect-diagnostics nodeBuiltinImport:off -- a token rotating mid-spawn must land synchronously.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  appendFrontModelExchange,
  AuthSessionId,
  FrontModelEligibility,
  type FrontModelHistory,
  type FrontModelRuntimeSelection,
  type ManagedPolicySummary,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type ServerProvider,
  type ServerSettingsPatch,
  STATE_BLOCK_MAX_CHARS,
  ThreadId,
  type VoiceSessionClientMessage,
  type VoiceSessionEvent,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  CLAUDE_INSTANCE,
  claudeFrames,
  type FakeClaudeCli,
  layerRunnerOverFakeCli,
  makeFakeClaudeCli,
  makeTestClaudeInstance,
  NO_MANAGED_HOOKS,
  readyClaudeSnapshot,
} from "../provider/Drivers/ClaudeFrontModel.testkit.ts";
import {
  CODEX_INSTANCE,
  type FakeCodexAppServer,
  type FakeCodexTurn,
  makeFakeCodexAppServer,
  makeTestCodexInstance,
  readyCodexSnapshot,
} from "../provider/Drivers/CodexFrontModel.testkit.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { anthropicSse, makeFakeModelApi } from "../textGeneration/FakeModelApi.testkit.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { FRONT_MODEL_PROMPT, frontModelTurn } from "./frontModel.ts";
import * as FrontModelRuntime from "./FrontModelRuntime.ts";
import * as ProjectTerms from "./projectTerms.ts";
import * as VoiceEngine from "./VoiceEngine.ts";
import * as VoiceSession from "./VoiceSession.ts";

const alice = AuthSessionId.make("alice");
const ROUTER = ProviderInstanceId.make("router");
const HOST = "https://api.test";
const runtime: FrontModelRuntimeSelection = {
  kind: "textGenerator",
  instanceId: ROUTER,
  model: "claude-haiku-5-5",
};
const generator = {
  kind: "anthropic",
  baseUrl: `${HOST}/v1`,
  apiKey: "sk-secret",
  enabled: true,
} as const;
const configured = {
  textGenerators: { [ROUTER]: generator },
  voiceFrontModelConsent: { [HOST]: true },
} satisfies ServerSettingsPatch;
const MANAGED: ManagedPolicySummary = {
  organization: "Example Corp",
  lockedSettings: [],
  limits: {
    providers: { allowedDrivers: [ProviderDriverKind.make("codex")], lockedInstanceFields: {} },
  },
};

const THREAD = ThreadId.make("thread-a");
const encodeEligibility = Schema.encodeSync(Schema.Array(FrontModelEligibility));
const PROJECT = ProjectId.make("project-a");

/** Where a test thread works: its project's root, and the shell's worktree and branch. */
interface Workspace {
  readonly root: string;
  readonly shell: Ref.Ref<Pick<OrchestrationV2ThreadShell, "worktreePath" | "branch">>;
}

/**
 * Instances, threads and projects are data the engine reads; `instances` holds what the registry
 * has. `onThreadRead(n)` runs at the nth thread read, which each eligibility check makes once.
 * Without a `workspace` the thread's project is gone, so it has no project terms.
 */
const layerData = (
  instances: Ref.Ref<ProviderInstance | undefined>,
  onThreadRead: (read: number) => Effect.Effect<void> = () => Effect.void,
  workspace?: Workspace,
) => {
  let reads = 0;
  return Layer.mergeAll(
    Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      getInstance: (id) =>
        Ref.get(instances).pipe(
          Effect.map((instance) => (instance?.instanceId === id ? instance : undefined)),
        ),
      listInstances: Ref.get(instances).pipe(
        Effect.map((instance) => (instance === undefined ? [] : [instance])),
      ),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: (threadId) =>
        Effect.suspend(() => onThreadRead(++reads)).pipe(
          Effect.andThen(workspace === undefined ? Effect.succeed({}) : Ref.get(workspace.shell)),
          Effect.map((place) =>
            threadId === THREAD || threadId === ThreadId.make("thread-b")
              ? ({ projectId: PROJECT, worktreePath: null, branch: null, ...place } as never)
              : null,
          ),
        ),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: () =>
        Effect.succeed(
          workspace === undefined
            ? Option.none()
            : Option.some({ projectId: PROJECT, workspaceRoot: workspace.root } as never),
        ),
    }),
  );
};

const layerVoice = <E>(
  settings: Layer.Layer<ServerSettings.ServerSettingsService, E>,
  engines?: Layer.Layer<VoiceEngine.VoiceEngines, never, ServerSettings.ServerSettingsService>,
  data: Layer.Layer<
    | ProviderInstanceRegistry.ProviderInstanceRegistry
    | ProjectionStore.ProjectionStoreV2
    | ProjectStore.ProjectStoreV2
  > = layerData(Ref.makeUnsafe<ProviderInstance | undefined>(undefined)),
  resolver: Partial<SecretResolver.SecretResolver["Service"]> = {},
) =>
  VoiceSession.layer.pipe(
    Layer.provide(
      engines ??
        FrontModelRuntime.layer.pipe(
          Layer.provide(Layer.effect(TextGenerators.TextGenerators, TextGenerators.make)),
          Layer.provide(data),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)(resolver)),
        ),
    ),
    // Merged out, so a test can wait for a derivation the engine started.
    Layer.provideMerge(
      ProjectTerms.layer.pipe(
        Layer.provide(data),
        Layer.provide(VcsProcess.layer),
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(settings),
    Layer.provide(NodeCrypto.layer),
  );

type Api = Effect.Success<ReturnType<typeof makeFakeModelApi>>;
interface Harness {
  readonly api: Api;
  readonly service: VoiceSession.VoiceSessionService["Service"];
  readonly settings: ServerSettings.ServerSettingsService["Service"];
}

/** Runs `test` on the real voice sessions and cascade engine, with the model API faked at fetch. */
const cascade = <A, E, LE>(
  test: (h: Harness) => Effect.Effect<A, E, Scope.Scope>,
  layer: Layer.Layer<VoiceSession.VoiceSessionService | ServerSettings.ServerSettingsService, LE>,
) =>
  Effect.gen(function* () {
    const api = yield* makeFakeModelApi();
    const context = yield* Layer.build(layer);
    const settings = Context.get(context, ServerSettings.ServerSettingsService);
    return yield* test({
      api,
      service: Context.get(context, VoiceSession.VoiceSessionService),
      settings,
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, api.fetch));
  }).pipe(Effect.scoped);

/** `cascade` with the generator configured and its host approved, on test settings. */
const approved = <A, E>(test: (h: Harness) => Effect.Effect<A, E, Scope.Scope>) =>
  cascade(test, layerVoice(ServerSettings.layerTest(configured)));

const open = Effect.fn("test.open")(function* (
  { service }: Pick<Harness, "service">,
  history: FrontModelHistory = [],
  options: {
    readonly runtime?: FrontModelRuntimeSelection;
    readonly threadId?: ThreadId;
    readonly historyDestination?: string; // defaults to where the runtime sends
  } = {},
) {
  const events = yield* Queue.unbounded<VoiceSessionEvent>();
  const selection = options.runtime ?? runtime;
  yield* service
    .open(alice, {
      threadId: options.threadId ?? THREAD,
      engine: "cascade",
      history,
      runtime: selection,
      historyDestination:
        options.historyDestination ??
        (selection.kind === "textGenerator" ? HOST : "https://api.anthropic.com"),
    })
    .pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
  const ready = yield* Queue.take(events);
  assert.strictEqual(ready.type, "ready");
  const sessionId = ready.type === "ready" ? ready.sessionId : "";
  return {
    events,
    next: Queue.take(events),
    send: (message: VoiceSessionClientMessage) => service.send(alice, sessionId, message),
    onset: service.onset(alice, sessionId, 0),
  };
});

/** The first thing a start yields: `ready`, or the refusal's code. */
const startOutcome = (
  { service }: Pick<Harness, "service">,
  selection?: FrontModelRuntimeSelection,
) =>
  service
    .open(alice, {
      threadId: ThreadId.make("thread-a"),
      engine: "cascade",
      history: [],
      ...(selection === undefined ? {} : { runtime: selection }),
    })
    .pipe(
      Stream.runHead,
      Effect.map((event) => Option.getOrUndefined(event)?.type),
      Effect.catch((error) => Effect.succeed(error.code)),
    );

const say = (utteranceId: string, transcript: string) =>
  ({ type: "utterance", utteranceId, transcript }) as const;
const delta = (utteranceId: string, text: string) =>
  ({ type: "reply.delta", replyId: utteranceId, utteranceId, text }) as const;
const replyEnd = (utteranceId: string) =>
  ({ type: "reply.end", replyId: utteranceId, utteranceId }) as const;
const verbatim = (utteranceId: string) =>
  ({ type: "delegate", delegationId: utteranceId, utteranceId, mode: "verbatim" }) as const;
const userMessage = (json: Record<string, unknown>) =>
  (json.messages as ReadonlyArray<{ readonly content: string }>)[0]!.content;

it.effect("deltas reach reply.delta as they arrive, and <send/> is one verbatim delegate", () =>
  approved((h) =>
    Effect.gen(function* () {
      const history = [{ user: "what's it doing", reply: "Running the tests." }];
      const session = yield* open(h, history);
      yield* session.send({ type: "context", stateBlock: "Run: running" });
      yield* session.send(say("u1", "fix the login test"));
      const call = yield* h.api.next;
      assert.deepStrictEqual(call.json.system, [
        { type: "text", text: FRONT_MODEL_PROMPT, cache_control: { type: "ephemeral" } },
      ]);
      assert.strictEqual(
        userMessage(call.json),
        frontModelTurn({ history, stateBlock: "Run: running", transcript: "fix the login test" }),
      );
      call.respond();
      call.send(anthropicSse.text("Sure, I'll pass "));
      assert.deepStrictEqual(yield* session.next, delta("u1", "Sure, I'll pass "));
      call.send(anthropicSse.text("that on. <se"), anthropicSse.text("nd/>"), anthropicSse.stop());
      assert.deepStrictEqual(yield* session.next, delta("u1", "that on. "));
      assert.deepStrictEqual(yield* session.next, verbatim("u1"));
      assert.deepStrictEqual(yield* session.next, replyEnd("u1"));
    }),
  ),
);

it.effect(
  "a cut aborts the request before it returns, and both sides settle what was heard alike",
  () =>
    approved((h) =>
      Effect.gen(function* () {
        const session = yield* open(h);
        yield* session.send(say("u1", "status"));
        const first = yield* h.api.next;
        first.respond();
        first.send(anthropicSse.text("Sure, done. More"));
        yield* session.next;
        yield* session.send({ type: "interrupt", replyId: "u1", heardChars: 5 });
        assert.isTrue(first.signal.aborted);

        // A reply that ended, but whose audio failed after its first clause, reports that too.
        yield* session.send(say("u2", "and the lint"));
        const second = yield* h.api.next;
        second.respond();
        second.send(anthropicSse.text("Lint is clean. Nothing else."), anthropicSse.stop());
        yield* session.next;
        assert.deepStrictEqual(yield* session.next, replyEnd("u2"));
        yield* session.send({ type: "interrupt", replyId: "u2", heardChars: 15 });

        yield* session.send({ type: "context", stateBlock: "Run: idle" });
        yield* session.send(say("u3", "thanks"));
        const third = yield* h.api.next;
        // What the client holds after the same two turns, and what a reopened session sends.
        const client = [
          { user: "status", speech: "Sure, done. More", heardChars: 5 },
          { user: "and the lint", speech: "Lint is clean. Nothing else.", heardChars: 15 },
        ].reduce(appendFrontModelExchange, []);
        assert.deepStrictEqual(client, [
          { user: "status", reply: "Sure, [interrupted]" },
          { user: "and the lint", reply: "Lint is clean. [interrupted]" },
        ]);
        const expected = frontModelTurn({
          history: client,
          stateBlock: "Run: idle",
          transcript: "thanks",
        });
        assert.strictEqual(userMessage(third.json), expected);

        third.respond();
        third.send(anthropicSse.stop());
        yield* session.next;
        yield* session.send({ type: "end" });
        const reopened = yield* open(h, client);
        yield* reopened.send({ type: "context", stateBlock: "Run: idle" });
        yield* reopened.send(say("u3", "thanks"));
        assert.strictEqual(userMessage((yield* h.api.next).json), expected);
      }),
    ),
);

it.effect.each(["failure first", "cut first"] as const)(
  "a stream failure racing a cut settles the next prompt as the client does, before and after a reopen: %s",
  (order) =>
    approved((h) =>
      Effect.gen(function* () {
        const session = yield* open(h);
        yield* session.send(say("u1", "status"));
        const call = yield* h.api.next;
        call.respond();
        call.send(anthropicSse.text("Sure, done. More"));
        yield* session.next;
        const cut = session.send({ type: "interrupt", replyId: "u1", heardChars: 5 });
        if (order === "cut first") {
          yield* cut;
          // The late failure has nowhere to land: the request is already gone.
          assert.isTrue(call.signal.aborted);
        } else {
          call.send(anthropicSse.error("api_error"));
          assert.deepStrictEqual(yield* session.next, {
            type: "error",
            code: "turn-failed",
            utteranceId: "u1",
            reason: "failed",
          });
          // The failed reply can still be settled at what the client played.
          yield* cut;
        }

        yield* session.send({ type: "context", stateBlock: "Run: idle" });
        yield* session.send(say("u2", "thanks"));
        const client = appendFrontModelExchange([], {
          user: "status",
          speech: "Sure, done. More",
          heardChars: 5,
        });
        const expected = frontModelTurn({
          history: client,
          stateBlock: "Run: idle",
          transcript: "thanks",
        });
        const next = yield* h.api.next;
        assert.strictEqual(userMessage(next.json), expected);

        yield* session.send({ type: "end" });
        const reopened = yield* open(h, client);
        yield* reopened.send({ type: "context", stateBlock: "Run: idle" });
        yield* reopened.send(say("u2", "thanks"));
        assert.strictEqual(userMessage((yield* h.api.next).json), expected);
      }),
    ),
);

it.effect("End aborts the request, and a rejected key fails only that turn", () =>
  approved((h) =>
    Effect.gen(function* () {
      const session = yield* open(h);
      yield* session.send(say("u1", "status"));
      const rejected = yield* h.api.next;
      rejected.respond(401);
      assert.deepStrictEqual(yield* session.next, {
        type: "error",
        code: "turn-failed",
        utteranceId: "u1",
        reason: "rejected-key",
      });

      yield* session.send(say("u2", "status"));
      const reply = yield* h.api.next;
      reply.respond();
      reply.send(anthropicSse.text("Sure"));
      yield* session.next;
      yield* session.send({ type: "end" });
      assert.isTrue(reply.signal.aborted);
      assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "ended" });
    }),
  ),
);

it.effect("a cascade opens only with a configured and approved generator", () =>
  Effect.gen(function* () {
    const refusals = [
      [configured, undefined, undefined, "not-configured"],
      [
        configured,
        undefined,
        { ...runtime, instanceId: ProviderInstanceId.make("gone") },
        "not-configured",
      ],
      [{ textGenerators: { [ROUTER]: generator } }, undefined, runtime, "consent-required"],
      [
        { ...configured, voiceFrontModelConsent: { [HOST]: false } },
        undefined,
        runtime,
        "consent-required",
      ],
    ] as const;
    for (const [settings, policy, selection, code] of refusals) {
      yield* cascade(
        (h) =>
          Effect.gen(function* () {
            assert.strictEqual(yield* startOutcome(h, selection), code);
            assert.strictEqual(yield* Queue.size(h.api.calls), 0);
          }),
        layerVoice(ServerSettings.layerTest(settings, policy)),
      );
    }
  }),
);

// Reported as the move, not the missing consent, so the client drops the old host's history.
it.effect(
  "a base URL moved to an unapproved host closes the session as moved, before anything is sent",
  () =>
    approved((h) =>
      Effect.gen(function* () {
        const session = yield* open(h);
        yield* h.settings.updateSettings({
          textGenerators: {
            [ROUTER]: { ...generator, baseUrl: "https://other.test/v1", enabled: true },
          },
        });
        yield* session.send(say("u1", "status"));
        assert.deepStrictEqual(yield* session.next, {
          type: "closed",
          reason: "destination-changed",
        });
        assert.strictEqual(yield* Queue.size(h.api.calls), 0);
      }),
    ),
);

it.effect(
  "a base URL moved to another approved host closes the session, and that host hears nothing",
  () =>
    cascade(
      (h) =>
        Effect.gen(function* () {
          const session = yield* open(h);
          yield* h.settings.updateSettings({
            textGenerators: {
              [ROUTER]: { ...generator, baseUrl: "https://other.test/v1", enabled: true },
            },
          });
          yield* session.send(say("u1", "status"));
          assert.deepStrictEqual(yield* session.next, {
            type: "closed",
            reason: "destination-changed",
          });
          assert.strictEqual(yield* Queue.size(h.api.calls), 0);
        }),
      layerVoice(
        ServerSettings.layerTest({
          ...configured,
          voiceFrontModelConsent: { [HOST]: true, "https://other.test": true },
        }),
      ),
    ),
);

it.effect("a history from another host is refused at open, and an empty one is not", () =>
  approved((h) =>
    Effect.gen(function* () {
      const history = [{ user: "what's it doing", reply: "Running the tests." }];
      const refused = (historyDestination?: string) =>
        h.service
          .open(alice, {
            threadId: THREAD,
            engine: "cascade",
            history,
            runtime,
            ...(historyDestination === undefined ? {} : { historyDestination }),
          })
          .pipe(
            Stream.runHead,
            Effect.flip,
            Effect.map(({ code }) => code),
          );
      assert.strictEqual(yield* refused("https://other.test"), "destination-changed");
      assert.strictEqual(yield* refused(), "destination-changed");
      const fresh = yield* open(h, [], { historyDestination: "https://other.test" });
      assert.strictEqual(yield* Queue.size(fresh.events), 0);
      assert.strictEqual(yield* Queue.size(h.api.calls), 0);
    }),
  ),
);

it.effect(
  "eligibility lists each generator on its chosen model and destination, with no key in it",
  () =>
    approved((h) =>
      Effect.gen(function* () {
        const listed = yield* h.service.frontModels.pipe(Effect.forkScoped);
        const models = yield* h.api.next;
        assert.strictEqual(models.url.pathname, "/v1/models");
        models.respond();
        models.send(
          JSON.stringify({
            data: [
              { id: "claude-embed-1", display_name: "Embed" },
              { id: "claude-opus-5", display_name: "Opus" },
              { id: "claude-haiku-5-5", display_name: "Haiku" },
            ],
            has_more: false,
          }),
        );
        models.end();
        const rows = yield* Fiber.join(listed);
        assert.deepStrictEqual(rows, [
          {
            kind: "textGenerator",
            instanceId: ROUTER,
            status: {
              eligible: true,
              selection: { kind: "textGenerator", instanceId: ROUTER, model: "claude-haiku-5-5" },
              route: "key",
              destination: HOST,
            },
          },
        ]);
        const encoded = JSON.stringify(encodeEligibility(rows));
        assert.notInclude(encoded, "sk-secret");
      }),
    ),
);

it.effect(
  "a generator whose model list is slow answers as checking, and the next ask gets that same list",
  () =>
    approved((h) =>
      Effect.gen(function* () {
        const listed = yield* h.service.frontModels.pipe(Effect.forkScoped);
        const models = yield* h.api.next;
        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(yield* Fiber.join(listed), [
          {
            kind: "textGenerator",
            instanceId: ROUTER,
            status: { eligible: false, unavailable: "checking" },
          },
        ]);
        models.respond();
        models.send(
          JSON.stringify({
            data: [{ id: "claude-haiku-5-5", display_name: "Haiku" }],
            has_more: false,
          }),
        );
        models.end();
        const again = yield* h.service.frontModels;
        assert.deepStrictEqual(again[0]?.status, {
          eligible: true,
          selection: { kind: "textGenerator", instanceId: ROUTER, model: "claude-haiku-5-5" },
          route: "key",
          destination: HOST,
        });
        assert.strictEqual(yield* Queue.size(h.api.calls), 0);
      }),
    ),
);

it.effect("revoking consent closes the session at its next dispatch, sending nothing", () =>
  approved((h) =>
    Effect.gen(function* () {
      const session = yield* open(h);
      yield* session.send(say("u1", "status"));
      const call = yield* h.api.next;
      call.respond();
      call.send(anthropicSse.text("Fine."), anthropicSse.stop());
      yield* session.next;
      yield* session.next;
      yield* h.settings.updateSettings({ voiceFrontModelConsent: { [HOST]: false } });
      yield* session.send(say("u2", "and now"));
      assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "consent-required" });
      assert.strictEqual(yield* Queue.size(h.api.calls), 0);
    }),
  ),
);

it.effect("consent revoked while a request is pending stops its reasoning-shape retry", () =>
  approved((h) =>
    Effect.gen(function* () {
      const session = yield* open(h);
      yield* session.send(say("u1", "status"));
      const first = yield* h.api.next;
      yield* h.settings.updateSettings({ voiceFrontModelConsent: { [HOST]: false } });
      first.respond(400);
      first.send(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "thinking: disabled is not supported" },
        }),
      );
      first.end();
      const outcome = yield* Effect.race(h.api.next.pipe(Effect.as("retried")), session.next);
      assert.deepStrictEqual(outcome, { type: "closed", reason: "consent-required" });
      assert.strictEqual(yield* Queue.size(h.api.calls), 0);
    }),
  ),
);

it.effect(
  "the HTTP hand-off holds the settings until fetch, and a revocation after the turn's check sends nothing",
  () => {
    // Read 1 opens; each turn's own check reads the key, then its hand-off's check reads it again.
    let onRead: (read: number) => Effect.Effect<void> = () => Effect.void;
    let reads = 0;
    const vaulted = {
      ...configured,
      textGenerators: {
        [ROUTER]: {
          ...generator,
          apiKey: { provider: SecretProviderId.make("vault"), reference: "op://k" },
        },
      },
    };
    const order: Array<string> = [];
    return cascade(
      (h) =>
        Effect.gen(function* () {
          const [entered, holding] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
          onRead = (read) =>
            read === 3
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(holding)))
              : Effect.void;
          const session = yield* open(h);
          yield* session.send(say("u1", "status"));
          const first = yield* Effect.race(
            Deferred.await(entered).pipe(Effect.as("checked")),
            h.api.next.pipe(Effect.as("sent")),
          );
          assert.strictEqual(first, "checked", "the hand-off is checked before the POST");
          // Every settings write takes the permit the check holds.
          const writing = yield* h.settings
            .withSettingsSnapshot(() => Effect.sync(() => order.push("write")))
            .pipe(Effect.orDie, Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.succeed(holding, undefined);
          const call = yield* h.api.next;
          yield* Fiber.join(writing);
          assert.deepStrictEqual(order, ["fetch", "write"]);
          call.respond();
          call.send(anthropicSse.text("Fine."), anthropicSse.stop());
          yield* session.next;
          yield* session.next;

          onRead = (read) =>
            read === 4
              ? h.settings
                  .updateSettings({ voiceFrontModelConsent: { [HOST]: false } })
                  .pipe(Effect.orDie, Effect.asVoid)
              : Effect.void;
          yield* session.send(say("u2", "and now"));
          const outcome = yield* Effect.race(h.api.next.pipe(Effect.as("sent")), session.next);
          assert.deepStrictEqual(outcome, { type: "closed", reason: "consent-required" });
          assert.deepStrictEqual(order, ["fetch", "write"]);
        }).pipe(
          Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
            order.push("fetch");
            return h.api.fetch(input, init);
          }),
          // A one-op budget yields at every step, so the request fiber cannot reach fetch unguarded.
          Effect.provideService(References.MaxOpsBeforeYield, 1),
        ),
      layerVoice(ServerSettings.layerTest(vaulted), undefined, undefined, {
        read: () => Effect.suspend(() => onRead(++reads)).pipe(Effect.as(["sk-secret"])),
        label: () => Effect.succeed("Vault"),
      }),
    );
  },
);

it.effect("speech onset pre-warms once, and a turn cancels a stalled pre-warm", () =>
  approved((h) =>
    Effect.gen(function* () {
      const session = yield* open(h);
      yield* session.onset;
      const warm = yield* h.api.next;
      assert.strictEqual(warm.json.max_tokens, 0);
      yield* session.send(say("u1", "status"));
      const turn = yield* h.api.next;
      assert.isTrue(warm.signal.aborted);
      assert.isTrue(turn.json.stream);
      turn.respond();
      turn.send(anthropicSse.text("Fine."), anthropicSse.stop());
      yield* session.next;
      yield* session.next;
      // The turn just wrote the prompt cache, so another onset sends nothing.
      yield* session.onset;
      yield* session.send(say("u2", "thanks"));
      assert.isTrue((yield* h.api.next).json.stream);
      assert.strictEqual(yield* Queue.size(h.api.calls), 0);
    }),
  ),
);

const warmBody = (written: number, read: number) =>
  JSON.stringify({
    content: [],
    stop_reason: "max_tokens",
    usage: { input_tokens: 9, cache_creation_input_tokens: written, cache_read_input_tokens: read },
  });
type Call = Effect.Success<Api["next"]>;
const answerWarm = (call: Call, written: number, read: number) => {
  assert.strictEqual(call.json.max_tokens, 0);
  call.respond();
  call.send(warmBody(written, read));
  call.end();
};

it.effect("an onset skipped inside the pre-warm window does not extend it", () =>
  approved((h) =>
    Effect.gen(function* () {
      const session = yield* open(h);
      yield* session.onset;
      answerWarm(yield* h.api.next, 2_100, 0);
      yield* TestClock.adjust("3 minutes");
      // Inside the 4-minute window: nothing is sent, and the window still runs from the warm.
      yield* session.onset;
      yield* TestClock.adjust("61 seconds");
      yield* session.onset;
      yield* session.send(say("u1", "status"));
      const next = yield* h.api.next;
      assert.strictEqual(next.json.max_tokens, 0, "the onset past the window warms again");
    }),
  ),
);

it.effect("a pre-warm the driver skipped does not hold back the next once caching works", () =>
  approved((h) =>
    Effect.gen(function* () {
      // Its own model: what the driver learns about a model lasts for the server's lifetime.
      const selection = { ...runtime, model: "cache/recovers" };
      const session = yield* open(h, [], { runtime: selection });
      yield* session.onset;
      answerWarm(yield* h.api.next, 0, 0);
      yield* TestClock.adjust("5 minutes");
      // The driver now skips this model's pre-warms and sends nothing.
      yield* session.onset;

      const other = yield* open(h, [], { runtime: selection, threadId: ThreadId.make("thread-b") });
      yield* other.send(say("o1", "hi"));
      const turn = yield* h.api.next;
      turn.respond();
      turn.send(
        anthropicSse.start({ cache_creation_input_tokens: 0, cache_read_input_tokens: 2_100 }),
        anthropicSse.text("Hi."),
        anthropicSse.stop(),
      );
      yield* other.next;
      yield* other.next;

      yield* session.onset;
      yield* session.send(say("u1", "status"));
      const next = yield* h.api.next;
      assert.strictEqual(next.json.max_tokens, 0, "caching works again, so the onset warms");
    }),
  ),
);

const SUBSCRIPTION: FrontModelRuntimeSelection = {
  kind: "providerInstance",
  instanceId: CLAUDE_INSTANCE,
};
const ANTHROPIC = "https://api.anthropic.com";

interface Subscription {
  readonly service: VoiceSession.VoiceSessionService["Service"];
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly cli: FakeClaudeCli;
  readonly snapshot: Ref.Ref<ServerProvider>;
  readonly homePath: string;
  /** Retires the instance, closing what it started, and registers a rebuilt one with its config. */
  readonly rebuildInstance: Effect.Effect<void>;
}

/** The real voice sessions, cascade engine, Claude front model, SDK and runner, over a fake CLI. */
const subscription = <A, E>(
  test: (h: Subscription) => Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | Path.Path>,
  options: {
    readonly settings?: ServerSettingsPatch;
    readonly policy?: ManagedPolicySummary;
    readonly snapshot?: Partial<ServerProvider>;
    readonly before?: (
      homePath: string,
    ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>;
    readonly cli?: (cli: FakeClaudeCli) => void;
    readonly onThreadRead?: (
      read: number,
      settings: ServerSettings.ServerSettingsService["Service"],
    ) => Effect.Effect<void>;
    readonly managedMcp?: boolean;
    /** Runs as the front model checks for managed MCP config, inside its authorization. */
    readonly duringAuthorize?: (snapshot: Ref.Ref<ServerProvider>) => Effect.Effect<void>;
    readonly workspace?: Workspace;
  } = {},
) =>
  Effect.gen(function* () {
    const cli = yield* makeFakeClaudeCli();
    options.cli?.(cli);
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-voice-state-" });
    const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-voice-home-" });
    if (options.before) yield* options.before(homePath);
    const runners = yield* Layer.build(layerRunnerOverFakeCli(cli));
    const snapshot = yield* Ref.make(readyClaudeSnapshot(options.snapshot));
    const scope = yield* Effect.scope;
    // Each instance lives in its own scope, as the registry keeps it.
    const build = Effect.gen(function* () {
      const instanceScope = yield* Scope.fork(scope);
      const { instance } = yield* makeTestClaudeInstance({ stateDir, homePath, snapshot }).pipe(
        Effect.provideService(
          ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
          Context.get(runners, ClaudeAdapterV2.ClaudeAgentSdkQueryRunner),
        ),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          exists: (path: string) =>
            !path.endsWith("managed-mcp.json")
              ? fileSystem.exists(path)
              : (options.duringAuthorize?.(snapshot) ?? Effect.void).pipe(
                  Effect.andThen(
                    options.managedMcp ? Effect.succeed(true) : fileSystem.exists(path),
                  ),
                ),
        }),
        Scope.provide(instanceScope),
      );
      return { instance, scope: instanceScope };
    });
    let current = yield* build;
    const instances = yield* Ref.make<ProviderInstance | undefined>(current.instance);
    let settings: ServerSettings.ServerSettingsService["Service"] | undefined;
    const context = yield* Layer.build(
      layerVoice(
        ServerSettings.layerTest(
          { voiceFrontModelConsent: { [ANTHROPIC]: true }, ...options.settings } as never,
          options.policy,
        ),
        undefined,
        layerData(
          instances,
          (read) =>
            options.onThreadRead && settings ? options.onThreadRead(read, settings) : Effect.void,
          options.workspace,
        ),
      ),
    );
    settings = Context.get(context, ServerSettings.ServerSettingsService);
    return yield* test({
      service: Context.get(context, VoiceSession.VoiceSessionService),
      settings,
      cli,
      snapshot,
      homePath,
      rebuildInstance: Effect.gen(function* () {
        yield* Scope.close(current.scope, Exit.void);
        current = yield* build;
        yield* Ref.set(instances, current.instance);
      }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const openSubscription = (h: Subscription, history: FrontModelHistory = []) =>
  open(h, history, { runtime: SUBSCRIPTION });

/** Answers the CLI's turn with `text` and a clean result. */
const answer = (
  turn: Effect.Success<FakeClaudeCli["nextTurn"]>,
  ...texts: ReadonlyArray<string>
) => {
  for (const text of texts) turn.child.write(claudeFrames.text(text));
  turn.child.write(claudeFrames.result());
};

describe("warm Claude front model", () => {
  it.effect(
    "one CLI serves several turns: deltas stream, <send/> is one delegate, history rides along",
    () =>
      subscription((h) =>
        Effect.gen(function* () {
          const session = yield* openSubscription(h);
          yield* session.send({ type: "context", stateBlock: "Run: running" });
          yield* session.send(say("u1", "fix the login test"));
          const first = yield* h.cli.nextTurn;
          assert.strictEqual(
            first.content,
            frontModelTurn({
              history: [],
              stateBlock: "Run: running",
              transcript: "fix the login test",
            }),
          );
          first.child.write(claudeFrames.text("Sure, I'll pass "));
          assert.deepStrictEqual(yield* session.next, delta("u1", "Sure, I'll pass "));
          first.child.write(claudeFrames.text("that on. <send/>"));
          assert.deepStrictEqual(yield* session.next, delta("u1", "that on. "));
          first.child.write(claudeFrames.result());
          assert.deepStrictEqual(yield* session.next, verbatim("u1"));
          assert.deepStrictEqual(yield* session.next, replyEnd("u1"));

          yield* session.send(say("u2", "and the lint"));
          const second = yield* h.cli.nextTurn;
          assert.strictEqual(second.child, first.child);
          assert.include(second.content, "fix the login test");
          answer(second, "Clean.");
          yield* session.next;
          assert.deepStrictEqual(yield* session.next, replyEnd("u2"));
          assert.strictEqual(h.cli.children.length, 1);
          assert.strictEqual(h.cli.clears.length, 2);
        }),
      ),
  );

  it.effect(
    "recycling every 20 turns keeps the history, and a cut during it waits for the exit",
    () =>
      subscription((h) =>
        Effect.gen(function* () {
          const session = yield* openSubscription(h);
          const turns = FrontModelRuntime.FRONT_MODEL_TURNS_PER_RUNTIME;
          for (let index = 1; index <= turns; index++) {
            yield* session.send(say(`u${index}`, `turn ${index}`));
            const turn = yield* h.cli.nextTurn;
            if (index === turns) h.cli.holdExits();
            answer(turn, "Okay.");
            assert.deepStrictEqual(yield* session.next, delta(`u${index}`, "Okay."));
            if (index < turns) assert.deepStrictEqual(yield* session.next, replyEnd(`u${index}`));
          }
          // The 20th turn closes its CLI before reply.end; a cut lands while the CLI is exiting.
          const exiting = yield* Effect.race(h.cli.nextExit, session.next.pipe(Effect.as(null)));
          assert.strictEqual(exiting, h.cli.children[0], "retired before reply.end, with no cut");
          const cut = yield* session
            .send({ type: "interrupt", replyId: `u${turns}`, heardChars: 5 })
            .pipe(Effect.forkScoped);
          const busy = yield* session.send(say("u21", "turn 21")).pipe(Effect.flip);
          assert.strictEqual(busy.code, "turn-busy");
          assert.isUndefined(cut.pollUnsafe());
          assert.strictEqual(h.cli.children.length, 1, "no replacement starts before the exit");
          h.cli.releaseExits();
          yield* Fiber.join(cut);
          assert.isTrue(h.cli.children[0]!.exited);
          assert.strictEqual(h.cli.children.length, 1);

          yield* session.send(say("u22", "turn 22"));
          const next = yield* h.cli.nextTurn;
          assert.strictEqual(next.child, h.cli.children[1]);
          assert.include(next.content, '{"user":"turn 19","you":"Okay."}');
          assert.include(next.content, '"user":"turn 20"');
          answer(next, "Done.");
          yield* session.next;
          yield* session.next;
          yield* session.send({ type: "end" });
          assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "ended" });
          assert.isTrue(h.cli.children.every((child) => child.exited));
        }),
      ),
  );

  it.effect("a cut mid-reply closes the CLI, and the next onset pre-warms a fresh one", () =>
    subscription((h) =>
      Effect.gen(function* () {
        const session = yield* openSubscription(h);
        // Opening the session started the CLI, so the first turn is warm.
        const first = yield* h.cli.nextSpawn;
        yield* session.send(say("u1", "status"));
        const turn = yield* h.cli.nextTurn;
        assert.strictEqual(turn.child, first);
        turn.child.write(claudeFrames.text("Sure, done. More"));
        yield* session.next;
        yield* session.send({ type: "interrupt", replyId: "u1", heardChars: 5 });
        assert.isTrue(turn.child.exited, "the cut applied after the CLI exited");
        assert.strictEqual(h.cli.children.length, 1);

        yield* session.onset;
        const warmed = yield* h.cli.nextSpawn;
        assert.isFalse(warmed.exited);
        yield* session.send(say("u2", "thanks"));
        const next = yield* h.cli.nextTurn;
        assert.strictEqual(next.child, warmed);
        assert.include(next.content, "Sure, [interrupted]");
        assert.strictEqual(h.cli.children.length, 2);
      }),
    ),
  );

  it.effect("End while a turn stalls, and the standby grace, close the CLI before closed", () =>
    subscription((h) =>
      Effect.gen(function* () {
        const session = yield* openSubscription(h);
        yield* session.send(say("u1", "status"));
        const stalled = yield* h.cli.nextTurn;
        h.cli.holdExits();
        const ending = yield* session.send({ type: "end" }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        assert.isUndefined(ending.pollUnsafe());
        h.cli.releaseExits();
        yield* Fiber.join(ending);
        assert.isTrue(stalled.child.exited);
        assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "ended" });

        const idle = yield* openSubscription(h);
        const warm = h.cli.children.at(-1)!;
        yield* idle.send({ type: "standby" });
        yield* TestClock.adjust(VoiceSession.VOICE_ENGINE_GRACE);
        assert.deepStrictEqual(yield* idle.next, { type: "closed", reason: "idle" });
        assert.isTrue(warm.exited);
      }),
    ),
  );

  it.effect("revoking consent between turns refuses the next turn before its CLI hears it", () =>
    subscription((h) =>
      Effect.gen(function* () {
        const session = yield* openSubscription(h);
        const child = yield* h.cli.nextSpawn;
        yield* h.settings.updateSettings({ voiceFrontModelConsent: { [ANTHROPIC]: false } });
        yield* session.send(say("u1", "push it"));
        assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "consent-required" });
        assert.isTrue(child.exited);
        assert.strictEqual(yield* h.cli.pendingTurns, 0);
      }),
    ),
  );

  it.effect(
    "an instance off for the project, outside the allow-list, signed out, unchecked, out of quota or under managed hooks is refused",
    () =>
      Effect.gen(function* () {
        const exhausted = {
          usageLimits: {
            checkedAt: "2026-11-26T00:00:00.000Z",
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                resetsAt: "2099-01-01T00:00:00.000Z",
              },
            ],
          },
        } as Partial<ServerProvider>;
        const refusals = [
          [
            {
              settings: {
                projectSettingsOverrides: {
                  [PROJECT]: { providerInstances: { [CLAUDE_INSTANCE]: { enabled: false } } },
                },
              } as ServerSettingsPatch,
            },
            "project-disabled",
          ],
          [{ policy: MANAGED }, "policy-blocked"],
          [{ snapshot: { auth: { status: "unauthenticated" } } }, "auth-failed"],
          [{ snapshot: { auth: { status: "unknown" } } }, "checking"],
          [{ snapshot: exhausted }, "usage-limit"],
          // Managed MCP config needs the user to act; a spent window must not turn it into a fallback.
          [{ snapshot: exhausted, managedMcp: true }, "policy-blocked"],
          [
            {
              cli: (cli: FakeClaudeCli) => {
                cli.hooksListing = {
                  ...NO_MANAGED_HOOKS,
                  policy: { ...NO_MANAGED_HOOKS.policy, policyHookCount: 1 },
                };
              },
            },
            "policy-blocked",
          ],
        ] as const;
        for (const [options, code] of refusals) {
          yield* subscription(
            (h) =>
              Effect.gen(function* () {
                assert.strictEqual(yield* startOutcome(h, SUBSCRIPTION), code);
                // A managed hook is only known once the CLI is up; it never hears a turn.
                assert.isTrue(h.cli.children.every((child) => child.exited));
                assert.strictEqual(yield* h.cli.pendingTurns, 0);
                if (code !== "policy-blocked") assert.strictEqual(h.cli.children.length, 0);
              }),
            options as Parameters<typeof subscription>[1],
          );
        }
      }),
  );

  it.effect("a window spent while the route is checked refuses the start before any spawn", () =>
    subscription(
      (h) =>
        Effect.gen(function* () {
          assert.strictEqual(yield* startOutcome(h, SUBSCRIPTION), "usage-limit");
          assert.strictEqual(h.cli.children.length, 0);
        }),
      {
        duringAuthorize: (snapshot) =>
          Ref.update(snapshot, (current) => ({
            ...current,
            usageLimits: {
              checkedAt: "2026-11-26T00:00:00.000Z",
              windows: [
                {
                  id: "five_hour",
                  kind: "session" as const,
                  label: "Session",
                  usedPercent: 100,
                  resetsAt: "2099-01-01T00:00:00.000Z",
                },
              ],
            },
          })),
      },
    ),
  );

  it.effect(
    "eligibility lists the Claude instance, and a spent window says so before any start",
    () =>
      Effect.gen(function* () {
        const listed = (snapshot: Partial<ServerProvider>) =>
          subscription((h) => h.service.frontModels, { snapshot });
        assert.deepStrictEqual(yield* listed({}), [
          {
            kind: "providerInstance",
            instanceId: CLAUDE_INSTANCE,
            status: {
              eligible: true,
              selection: SUBSCRIPTION,
              route: "subscription",
              destination: ANTHROPIC,
            },
          },
        ]);
        const spent = yield* listed({
          usageLimits: {
            checkedAt: "2026-11-26T00:00:00.000Z",
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                resetsAt: "2099-01-01T00:00:00.000Z",
              },
            ],
          },
        } as Partial<ServerProvider>);
        assert.deepStrictEqual(
          spent.map(({ status }) => status),
          [{ eligible: false, unavailable: "usage-limit" }],
        );
      }),
  );

  it.effect("another model's spent allowance does not stop Haiku", () =>
    subscription(
      (h) =>
        Effect.gen(function* () {
          assert.strictEqual(yield* startOutcome(h, SUBSCRIPTION), "ready");
        }),
      {
        snapshot: {
          usageLimits: {
            checkedAt: "2026-11-26T00:00:00.000Z",
            windows: [
              { id: "five_hour", kind: "session", label: "Session", usedPercent: 20 },
              {
                id: "seven_day_sonnet",
                kind: "weekly",
                label: "Weekly · Sonnet",
                usedPercent: 100,
                resetsAt: "2099-01-01T00:00:00.000Z",
              },
            ],
          },
        },
      },
    ),
  );

  it.effect("a usage limit mid-conversation closes with its reason and hands nothing on", () =>
    subscription((h) =>
      Effect.gen(function* () {
        const session = yield* openSubscription(h);
        yield* session.send(say("u1", "push it"));
        const turn = yield* h.cli.nextTurn;
        turn.child.write(
          claudeFrames.rateLimit({
            status: "rejected",
            rateLimitType: "five_hour",
            utilization: 1,
          }),
        );
        turn.child.write(claudeFrames.text("Pushing. <send/>"));
        assert.deepStrictEqual(yield* session.next, delta("u1", "Pushing. "));
        turn.child.write(claudeFrames.result({ is_error: true, api_error_status: 429 }));
        assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "usage-limit" });
        assert.isTrue(turn.child.exited);
      }),
    ),
  );

  it.effect(
    "a window spent mid-conversation while extra usage serves does not stop the next turn",
    () =>
      subscription(
        (h) =>
          Effect.gen(function* () {
            const session = yield* openSubscription(h);
            yield* session.send(say("u1", "push it"));
            const turn = yield* h.cli.nextTurn;
            turn.child.write(
              claudeFrames.rateLimit({
                status: "rejected",
                rateLimitType: "five_hour",
                utilization: 1,
                resetsAt: 4_102_444_800,
                overageStatus: "allowed",
              }),
            );
            answer(turn, "Pushing. <send/>");
            assert.deepStrictEqual(yield* session.next, delta("u1", "Pushing. "));
            assert.deepStrictEqual(yield* session.next, verbatim("u1"));
            assert.deepStrictEqual(yield* session.next, replyEnd("u1"));
            const windows = (yield* Ref.get(h.snapshot)).usageLimits?.windows ?? [];
            assert.strictEqual(windows.find(({ id }) => id === "five_hour")?.usedPercent, 100);

            yield* session.send(say("u2", "and the lint"));
            const next = yield* h.cli.nextTurn;
            answer(next, "Clean.");
            assert.deepStrictEqual(yield* session.next, delta("u2", "Clean."));
            assert.deepStrictEqual(yield* session.next, replyEnd("u2"));
          }),
        {
          snapshot: {
            usageLimits: {
              checkedAt: "2026-11-26T00:00:00.000Z",
              windows: [
                // What the probe reports for an account with extra usage on.
                { id: "monthly_spend", kind: "monthly", label: "Monthly spend", usedPercent: 40 },
              ],
            },
          },
        },
      ),
  );

  it.effect(
    "a sign-in rotated after the turn's check fails only that turn, sending nothing",
    () => {
      const writeToken = (homePath: string, token: string) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fileSystem
            .writeFileString(
              path.join(homePath, "settings.json"),
              JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: token } }),
            )
            .pipe(Effect.orDie);
        });
      let rotate: (() => void) | undefined;
      return subscription(
        (h) =>
          Effect.gen(function* () {
            const session = yield* openSubscription(h);
            const first = yield* h.cli.nextSpawn;
            yield* writeToken(h.homePath, "second-token");
            const path = (yield* Path.Path).join(h.homePath, "settings.json");
            // The CLI for the second token starts, then the token rotates again before the hand-off.
            rotate = () =>
              NodeFS.writeFileSync(
                path,
                JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: "third-token" } }),
              );
            yield* session.send(say("u1", "status"));
            const second = yield* h.cli.nextSpawn;
            assert.isTrue(first.exited);
            assert.strictEqual(second.options.env.CLAUDE_CODE_OAUTH_TOKEN, "second-token");
            assert.deepStrictEqual(yield* session.next, {
              type: "error",
              code: "turn-failed",
              utteranceId: "u1",
              reason: "failed",
            });
            assert.strictEqual(yield* h.cli.pendingTurns, 0);
            assert.isTrue(second.exited);

            yield* session.send(say("u2", "status"));
            const turn = yield* h.cli.nextTurn;
            assert.strictEqual(turn.child.options.env.CLAUDE_CODE_OAUTH_TOKEN, "third-token");
          }),
        {
          before: (homePath) => writeToken(homePath, "first-token"),
          cli: (cli) => {
            cli.onSpawn = () => {
              const run = rotate;
              rotate = undefined;
              run?.();
            };
          },
        },
      );
    },
  );

  it.effect("a rebuilt instance replaces the CLI its predecessor closed", () =>
    subscription((h) =>
      Effect.gen(function* () {
        const session = yield* openSubscription(h);
        yield* session.send(say("u1", "status"));
        const first = yield* h.cli.nextTurn;
        answer(first, "Fine.");
        yield* session.next;
        yield* session.next;

        yield* h.rebuildInstance;
        assert.isTrue(first.child.exited);
        yield* session.send(say("u2", "and now"));
        const second = yield* h.cli.nextTurn;
        assert.notStrictEqual(second.child, first.child);
        answer(second, "Done.");
        assert.deepStrictEqual(yield* session.next, delta("u2", "Done."));
        assert.deepStrictEqual(yield* session.next, replyEnd("u2"));
      }),
    ),
  );

  it.effect("consent revoked after the turn's check stops the hand-off itself", () =>
    subscription(
      (h) =>
        Effect.gen(function* () {
          const session = yield* openSubscription(h);
          const child = yield* h.cli.nextSpawn;
          yield* session.send(say("u1", "push it"));
          assert.deepStrictEqual(yield* session.next, {
            type: "closed",
            reason: "consent-required",
          });
          assert.isTrue(child.exited);
          assert.strictEqual(yield* h.cli.pendingTurns, 0);
        }),
      {
        // Read 2 is the turn's own check; the guard before the hand-off is read 3.
        onThreadRead: (read, settings) =>
          read === 2
            ? settings
                .updateSettings({ voiceFrontModelConsent: { [ANTHROPIC]: false } })
                .pipe(Effect.orDie, Effect.asVoid)
            : Effect.void,
      },
    ),
  );

  it.effect("a revocation during the hand-off's check lands after the CLI has the words", () => {
    let holding: Deferred.Deferred<void> | undefined;
    const entered = Deferred.makeUnsafe<void>();
    return subscription(
      (h) =>
        Effect.gen(function* () {
          const session = yield* openSubscription(h);
          holding = Deferred.makeUnsafe<void>();
          // Consent as each frame is queued, after letting a waiting revocation run if it can.
          const consentAtHandOff: Array<boolean | undefined> = [];
          h.cli.onHandOff = Effect.yieldNow.pipe(
            Effect.andThen(h.settings.getSettings),
            Effect.map((settings) => {
              consentAtHandOff.push(settings.voiceFrontModelConsent[ANTHROPIC]);
            }),
            Effect.orDie,
          );
          yield* session.send(say("u1", "push it"));
          yield* Deferred.await(entered);
          const revoking = yield* h.settings
            .updateSettings({ voiceFrontModelConsent: { [ANTHROPIC]: false } })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          // The check holds the settings, so the revocation waits for the hand-off.
          assert.isTrue((yield* h.settings.getSettings).voiceFrontModelConsent[ANTHROPIC]);
          yield* Deferred.succeed(holding, undefined);
          const turn = yield* h.cli.nextTurn;
          assert.strictEqual(turn.content.includes("push it"), true);
          assert.deepStrictEqual(consentAtHandOff, [true]);
          yield* Fiber.join(revoking);
          answer(turn, "Pushing.");
          yield* session.next;
          yield* session.next;
          yield* session.send(say("u2", "and the rest"));
          assert.deepStrictEqual(yield* session.next, {
            type: "closed",
            reason: "consent-required",
          });
        }),
      {
        onThreadRead: (read) =>
          read === 3 && holding !== undefined
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(holding)))
            : Effect.void,
      },
    );
  });

  it.effect("a revocation during a pre-warm's check closes the CLI it kept warm", () =>
    subscription(
      (h) =>
        Effect.gen(function* () {
          const session = yield* openSubscription(h);
          const child = yield* h.cli.nextSpawn;
          yield* session.onset;
          assert.deepStrictEqual(yield* session.next, {
            type: "closed",
            reason: "consent-required",
          });
          assert.isTrue(child.exited);
          assert.strictEqual(h.cli.children.length, 1);
          assert.strictEqual(yield* h.cli.pendingTurns, 0);
        }),
      {
        // Read 2 is the pre-warm's own check.
        onThreadRead: (read, settings) =>
          read === 2
            ? settings
                .updateSettings({ voiceFrontModelConsent: { [ANTHROPIC]: false } })
                .pipe(Effect.orDie, Effect.asVoid)
            : Effect.void,
      },
    ),
  );

  it.effect("a pre-warm after a revocation starts no CLI and sends nothing", () =>
    subscription((h) =>
      Effect.gen(function* () {
        const session = yield* openSubscription(h);
        yield* session.send(say("u1", "status"));
        const turn = yield* h.cli.nextTurn;
        turn.child.write(claudeFrames.text("Sure, done. More"));
        yield* session.next;
        // The cut closes the CLI, so a pre-warm would have to start one.
        yield* session.send({ type: "interrupt", replyId: "u1", heardChars: 5 });
        yield* h.settings.updateSettings({ voiceFrontModelConsent: { [ANTHROPIC]: false } });
        yield* session.onset;
        assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "consent-required" });
        assert.strictEqual(h.cli.children.length, 1);
        assert.strictEqual(yield* h.cli.pendingTurns, 0);
      }),
    ),
  );
});

const CODEX_SUBSCRIPTION: FrontModelRuntimeSelection = {
  kind: "providerInstance",
  instanceId: CODEX_INSTANCE,
};
const CHATGPT = "https://chatgpt.com";

interface CodexSubscription {
  readonly service: VoiceSession.VoiceSessionService["Service"];
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly app: FakeCodexAppServer;
  readonly snapshot: Ref.Ref<ServerProvider>;
}

/** The real voice sessions, cascade engine, Codex front model and app-server client, over a fake app-server. */
const codexSubscription = <A, E>(
  test: (h: CodexSubscription) => Effect.Effect<A, E, Scope.Scope>,
  options: {
    readonly settings?: ServerSettingsPatch;
    readonly snapshot?: Partial<ServerProvider>;
    /** Registers the instance as another driver with no front model of its own. */
    readonly otherDriver?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const app = yield* makeFakeCodexAppServer();
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-voice-state-" });
    const snapshot = yield* Ref.make(readyCodexSnapshot(options.snapshot));
    const { instance } = yield* makeTestCodexInstance({ stateDir, snapshot }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, app.spawner),
    );
    const context = yield* Layer.build(
      layerVoice(
        ServerSettings.layerTest({
          voiceFrontModelConsent: { [CHATGPT]: true },
          ...options.settings,
        } as never),
        undefined,
        layerData(
          yield* Ref.make<ProviderInstance | undefined>(
            options.otherDriver
              ? (({ frontModel: _, ...rest }) => ({
                  ...rest,
                  driverKind: ProviderDriverKind.make("grok"),
                }))(instance)
              : instance,
          ),
        ),
      ),
    );
    return yield* test({
      service: Context.get(context, VoiceSession.VoiceSessionService),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
      app,
      snapshot,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

/** Answers Codex's turn with one final-answer message. */
const finalAnswer = (turn: FakeCodexTurn, id: string, ...texts: ReadonlyArray<string>) => {
  turn.item("agentMessage", id, { phase: "final_answer" });
  for (const text of texts) turn.delta(id, text);
  turn.completed();
};

describe("warm Codex front model", () => {
  it.effect(
    "only the final answer is spoken and parsed; commentary never reaches speech, <send/> or history",
    () =>
      codexSubscription((h) =>
        Effect.gen(function* () {
          const session = yield* open(h, [], { runtime: CODEX_SUBSCRIPTION });
          yield* session.send(say("u1", "tell it to rerun the tests"));
          const first = yield* h.app.nextTurn;
          first.item("agentMessage", "c1", { phase: "commentary" });
          first.delta("c1", "Need ensure exact quoted request passed <send/>");
          first.delta("c1", " zzq;; junk");
          first.item("reasoning", "r1");
          first.item("agentMessage", "f1", { phase: "final_answer" });
          first.delta("f1", "Passing that on. <send/>");
          first.completed();
          assert.deepStrictEqual(yield* session.next, delta("u1", "Passing that on. "));
          assert.deepStrictEqual(yield* session.next, verbatim("u1"));
          assert.deepStrictEqual(yield* session.next, replyEnd("u1"));

          // A turn with only commentary says and sends nothing.
          yield* session.send(say("u2", "and the lint"));
          const second = yield* h.app.nextTurn;
          assert.include(second.text, "Passing that on.");
          assert.notInclude(second.text, "Need ensure");
          assert.notInclude(second.text, "junk");
          second.item("agentMessage", "c2", { phase: "commentary" });
          second.delta("c2", "Thinking <send/>");
          second.completed();
          assert.deepStrictEqual(yield* session.next, { ...replyEnd("u2"), problem: "incomplete" });

          yield* session.send(say("u3", "thanks"));
          const third = yield* h.app.nextTurn;
          assert.notInclude(third.text, "Thinking");
          // A reply cut short is not reused, as on Claude.
          assert.strictEqual(third.child, h.app.children[1]);
        }),
      ),
  );

  it.effect(
    "a held turn/start answer does not hold the settings, and the next turn is refused",
    () =>
      codexSubscription((h) =>
        Effect.gen(function* () {
          const session = yield* open(h, [], { runtime: CODEX_SUBSCRIPTION });
          h.app.holdTurnStarts = true;
          yield* session.send(say("u1", "push it"));
          const turn = yield* h.app.nextTurn;
          yield* h.settings.updateSettings({ voiceFrontModelConsent: { [CHATGPT]: false } });
          turn.answer();
          finalAnswer(turn, "m", "Pushing.");
          yield* session.next;
          yield* session.next;
          yield* session.send(say("u2", "and the rest"));
          assert.deepStrictEqual(yield* session.next, {
            type: "closed",
            reason: "consent-required",
          });
          assert.strictEqual(yield* h.app.pendingTurns, 0);
        }),
      ),
  );

  it.effect("an instance of a driver with no front model starts nothing", () =>
    codexSubscription(
      (h) =>
        Effect.gen(function* () {
          assert.strictEqual(yield* startOutcome(h, CODEX_SUBSCRIPTION), "not-configured");
          assert.strictEqual(h.app.children.length, 0);
        }),
      { otherDriver: true },
    ),
  );
});

const TERMS_HEADING = "Project terms:";
const branch = (name: string) => name as OrchestrationV2ThreadShell["branch"];
const typedWords = {
  projectSettingsOverrides: {
    [PROJECT]: { speechProjectCustomWords: [{ term: "Phonon", aliases: [] }] },
  },
} satisfies ServerSettingsPatch;

/** Two git workspaces the thread can work in; `alpha` is the project root. */
const workspaces = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const vcs = yield* VcsProcess.VcsProcess;
  const make = Effect.fnUntraced(function* (name: string) {
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: `t3-voice-${name}-` });
    yield* vcs.run({ operation: "test.git", command: "git", cwd: root, args: ["init", "--quiet"] });
    yield* fileSystem.writeFileString(
      `${root}/${name}Module.ts`,
      `export const ${name}Helper = 1;\n`,
    );
    return root;
  });
  const alpha = yield* make("alpha");
  const beta = yield* make("beta");
  const shell = yield* Ref.make<Pick<OrchestrationV2ThreadShell, "worktreePath" | "branch">>({
    worktreePath: null,
    branch: branch("trunk-one"),
  });
  return { alpha, beta, workspace: { root: alpha, shell } satisfies Workspace };
}).pipe(Effect.provide(VcsProcess.layer));

/** `approved` over a thread in `workspace`, with the project's names allowed by `patch`. */
const withProject = <A, E>(
  workspace: Workspace,
  patch: ServerSettingsPatch,
  test: (
    h: Harness & { readonly terms: ProjectTerms.ProjectTerms["Service"] },
  ) => Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const api = yield* makeFakeModelApi();
    const context = yield* Layer.build(
      layerVoice(
        ServerSettings.layerTest({ ...configured, ...typedWords, ...patch } as never),
        undefined,
        layerData(Ref.makeUnsafe<ProviderInstance | undefined>(undefined), undefined, workspace),
      ),
    );
    return yield* test({
      api,
      service: Context.get(context, VoiceSession.VoiceSessionService),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
      terms: Context.get(context, ProjectTerms.ProjectTerms),
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, api.fetch));
  });

/** Sends one utterance, answers it, and returns the turn message the model got. */
const turnMessage = Effect.fn("test.turnMessage")(function* (
  h: Pick<Harness, "api">,
  session: Effect.Success<ReturnType<typeof open>>,
  utteranceId: string,
) {
  yield* session.send(say(utteranceId, "how is it going"));
  const call = yield* h.api.next;
  call.respond();
  call.send(anthropicSse.text("Fine."), anthropicSse.stop());
  assert.deepStrictEqual(yield* session.next, delta(utteranceId, "Fine."));
  assert.deepStrictEqual(yield* session.next, replyEnd(utteranceId));
  return userMessage(call.json);
});

const ALLOWED = { voiceFrontModelProjectTerms: { [HOST]: true } } satisfies ServerSettingsPatch;

describe("project terms in the front model's turn", () => {
  it.effect(
    "each turn starts a missing derivation and reads only finished ones, across a move and an expiry",
    () =>
      Effect.gen(function* () {
        const { alpha, beta, workspace } = yield* workspaces;
        yield* withProject(workspace, ALLOWED, (h) =>
          Effect.gen(function* () {
            const session = yield* open(h);
            // Opening started the derivation; the first turn does not wait for it.
            const first = yield* turnMessage(h, session, "u1");
            assert.include(first, TERMS_HEADING);
            assert.include(first, "Phonon, trunk-one");
            yield* h.terms.settled(THREAD);
            assert.include(yield* turnMessage(h, session, "u2"), "alphaHelper");

            // The worktree moves: the next turn names nothing from the old one.
            yield* Ref.set(workspace.shell, { worktreePath: beta, branch: branch("trunk-two") });
            const moved = yield* turnMessage(h, session, "u3");
            assert.notInclude(moved, "alpha");
            assert.notInclude(moved, "trunk-one");
            assert.include(moved, "trunk-two");
            yield* h.terms.settled(THREAD);
            assert.include(yield* turnMessage(h, session, "u4"), "betaHelper");

            // A new file shows only once the cached list expires and a turn refreshes it.
            const fileSystem = yield* FileSystem.FileSystem;
            yield* fileSystem.writeFileString(
              `${beta}/gammaModule.ts`,
              "export const gammaHelper = 1;\n",
            );
            assert.notInclude(yield* turnMessage(h, session, "u5"), "gammaHelper");
            yield* TestClock.adjust("6 minutes");
            assert.notInclude(yield* turnMessage(h, session, "u6"), "gammaHelper");
            yield* h.terms.settled(THREAD);
            const refreshed = yield* turnMessage(h, session, "u7");
            assert.include(refreshed, "gammaHelper");
            assert.notInclude(refreshed, alpha);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("consent without the project-terms grant sends no names and derives none", () =>
    Effect.gen(function* () {
      const { workspace } = yield* workspaces;
      yield* withProject(workspace, {}, (h) =>
        Effect.gen(function* () {
          const session = yield* open(h);
          const message = yield* turnMessage(h, session, "u1");
          assert.notInclude(message, TERMS_HEADING);
          assert.notInclude(message, "Phonon");
          yield* h.terms.settled(THREAD);
          assert.notInclude(yield* turnMessage(h, session, "u2"), "alphaHelper");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("the terms fit beside the pushed block, which keeps the state within its cap", () =>
    Effect.gen(function* () {
      const { workspace } = yield* workspaces;
      yield* withProject(workspace, ALLOWED, (h) =>
        Effect.gen(function* () {
          const session = yield* open(h);
          const state = (message: string) =>
            message.slice(message.indexOf("Thread"), message.lastIndexOf("\n\nThe user just said"));
          // A pre-D1 client's block already at the cap leaves no room.
          yield* session.send({ type: "context", stateBlock: `Thread ${"x".repeat(7_993)}` });
          const full = yield* turnMessage(h, session, "u1");
          assert.notInclude(full, TERMS_HEADING);
          assert.strictEqual(state(full).length, STATE_BLOCK_MAX_CHARS);
          yield* session.send({ type: "context", stateBlock: `Thread ${"x".repeat(7_600)}` });
          const tight = yield* turnMessage(h, session, "u2");
          assert.include(tight, "Phonon");
          assert.isAtMost(state(tight).length, STATE_BLOCK_MAX_CHARS);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a warm Claude CLI closes before a turn in another workspace", () =>
    Effect.gen(function* () {
      const { beta, workspace } = yield* workspaces;
      yield* subscription(
        (h) =>
          Effect.gen(function* () {
            const session = yield* openSubscription(h);
            const warm = yield* h.cli.nextSpawn;
            yield* session.send(say("u1", "status"));
            const first = yield* h.cli.nextTurn;
            assert.strictEqual(first.child, warm);
            assert.include(first.content, "trunk-one");
            answer(first, "Fine.");
            yield* session.next;
            yield* session.next;

            // The CLI kept its process, so it would hold the first workspace's names.
            yield* Ref.set(workspace.shell, { worktreePath: beta, branch: branch("trunk-two") });
            yield* session.send(say("u2", "status"));
            const second = yield* h.cli.nextTurn;
            assert.isTrue(warm.exited, "the old CLI exited before the new turn");
            assert.notStrictEqual(second.child, warm);
            assert.notInclude(second.content, "trunk-one");
            assert.include(second.content, "trunk-two");
            assert.strictEqual(h.cli.children.length, 2);
          }),
        {
          settings: { ...typedWords, voiceFrontModelProjectTerms: { [ANTHROPIC]: true } },
          workspace,
        },
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
