import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  appendFrontModelExchange,
  AuthSessionId,
  type FrontModelHistory,
  type FrontModelRuntimeSelection,
  type ManagedPolicySummary,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettingsPatch,
  ThreadId,
  type VoiceSessionClientMessage,
  type VoiceSessionEvent,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import { anthropicSse, makeFakeModelApi } from "../textGeneration/FakeModelApi.testkit.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { FRONT_MODEL_PROMPT, frontModelTurn } from "./frontModel.ts";
import * as FrontModelRuntime from "./FrontModelRuntime.ts";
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

const layerVoice = <E>(
  settings: Layer.Layer<ServerSettings.ServerSettingsService, E>,
  engines?: Layer.Layer<VoiceEngine.VoiceEngines, never, ServerSettings.ServerSettingsService>,
) =>
  VoiceSession.layer.pipe(
    Layer.provide(
      engines ??
        FrontModelRuntime.layer.pipe(
          Layer.provide(Layer.effect(TextGenerators.TextGenerators, TextGenerators.make)),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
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
  options: { readonly runtime?: FrontModelRuntimeSelection; readonly threadId?: ThreadId } = {},
) {
  const events = yield* Queue.unbounded<VoiceSessionEvent>();
  yield* service
    .open(alice, {
      threadId: options.threadId ?? ThreadId.make("thread-a"),
      engine: "cascade",
      history,
      runtime: options.runtime ?? runtime,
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

const refusedStart = ({ service }: Harness, selection?: FrontModelRuntimeSelection) =>
  service
    .open(alice, {
      threadId: ThreadId.make("thread-a"),
      engine: "cascade",
      history: [],
      ...(selection === undefined ? {} : { runtime: selection }),
    })
    .pipe(
      Stream.runDrain,
      Effect.flip,
      Effect.map((error) => error.code),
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

it.effect("a cascade opens only with a configured, allowed and approved generator", () =>
  Effect.gen(function* () {
    const refusals = [
      [configured, undefined, undefined, "not-configured"],
      [
        configured,
        undefined,
        { ...runtime, instanceId: ProviderInstanceId.make("gone") },
        "not-configured",
      ],
      [
        { textGenerators: { [ROUTER]: { ...generator, enabled: false } } },
        undefined,
        runtime,
        "not-configured",
      ],
      [configured, MANAGED, runtime, "policy-blocked"],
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
            assert.strictEqual(yield* refusedStart(h, selection), code);
            assert.strictEqual(yield* Queue.size(h.api.calls), 0);
          }),
        layerVoice(ServerSettings.layerTest(settings, policy)),
      );
    }
  }),
);

it.effect("a base URL moved to an unapproved host closes the session before anything is sent", () =>
  approved((h) =>
    Effect.gen(function* () {
      const session = yield* open(h);
      yield* h.settings.updateSettings({
        textGenerators: {
          [ROUTER]: { ...generator, baseUrl: "https://other.test/v1", enabled: true },
        },
      });
      yield* session.send(say("u1", "status"));
      assert.deepStrictEqual(yield* session.next, { type: "closed", reason: "consent-required" });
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

it.effect("the runtime is recycled after its turn count, keeping the history", () =>
  Effect.gen(function* () {
    const opened: Array<string> = [];
    const messages: Array<string> = [];
    // Stands in for a runtime process, as F6 and F6b plug theirs in.
    const scripted: FrontModelRuntime.FrontModelRuntime = {
      kind: "textGenerator",
      authorize: () => Effect.succeed({ destination: HOST, label: "Scripted" }),
      open: () =>
        Effect.acquireRelease(
          Effect.sync(() => opened.push("open")),
          () => Effect.sync(() => opened.push("close")),
        ).pipe(
          Effect.as({
            turn: (_grant, message) => {
              messages.push(message);
              return Stream.make("Okay.");
            },
            prewarm: () => Effect.succeed(false),
          }),
        ),
    };
    const engines = Layer.effect(
      VoiceEngine.VoiceEngines,
      ServerSettings.ServerSettingsService.pipe(
        Effect.map((settings) => {
          const engine = FrontModelRuntime.makeCascadeEngine([scripted], settings);
          return new Map([[engine.id, engine]]);
        }),
      ),
    );
    yield* cascade(
      (h) =>
        Effect.gen(function* () {
          const session = yield* open(h);
          const turns = FrontModelRuntime.FRONT_MODEL_TURNS_PER_RUNTIME + 1;
          for (let index = 1; index <= turns; index++) {
            yield* session.send(say(`u${index}`, `turn ${index}`));
            assert.deepStrictEqual(yield* session.next, delta(`u${index}`, "Okay."));
            // reply.end comes after the recycle, so the next utterance never overlaps it.
            assert.deepStrictEqual(yield* session.next, replyEnd(`u${index}`));
          }
          assert.deepStrictEqual(opened, ["open", "close", "open"]);
          assert.include(messages.at(-1), '{"user":"turn 20","you":"Okay."}');
        }),
      layerVoice(ServerSettings.layerTest(configured), engines),
    );
  }),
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
