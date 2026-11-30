import { describe, it } from "@effect/vitest";
import {
  type ManagedPolicySummary,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  TextGeneratorConfig,
} from "@t3tools/contracts";
import type { FrontModelError } from "@t3tools/provider-core/server/frontModel";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import { anthropicSse, makeFakeModelApi, openAISse } from "./FakeModelApi.testkit.ts";
import { FRONT_MODEL_TURN_BYTES, FRONT_MODEL_TURN_DEADLINE } from "./textGeneratorDrivers.ts";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { TEXT_GENERATOR_DRIVERS } from "./textGeneratorDrivers.ts";
import * as TextGenerators from "./TextGenerators.ts";

const ID = ProviderInstanceId.make("router");
const decodeTextGeneratorConfig = Schema.decodeUnknownEffect(TextGeneratorConfig);

const layer = (generator: Partial<TextGeneratorConfig>, policy?: ManagedPolicySummary) =>
  Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
    Layer.provideMerge(
      ServerSettings.layerTest(
        {
          textGenerators: {
            [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1", ...generator },
          },
        },
        policy,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
  );

const request = {
  operation: "generateThreadTitle",
  cwd: "/unused",
  prompt: "Name this thread.",
  outputSchema: Schema.Struct({ title: Schema.String }),
  modelSelection: { instanceId: ID, model: "some/model" },
} as const;

it.effect.each([
  {
    kind: "openaiCompatible",
    path: "/v1/chat/completions",
    auth: ["authorization", "Bearer secret"],
    reply: { choices: [{ message: { content: '{"title":"Fix login"}' } }] },
  },
  {
    kind: "anthropic",
    path: "/v1/messages",
    auth: ["x-api-key", "secret"],
    reply: { content: [{ type: "text", text: '{"title":"Fix login"}' }] },
  },
] as const)("$kind generates structured text with its API's request shape", (api) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(api.path);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get(api.auth[0])).toBe(api.auth[1]);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("some/model");
      expect(body.messages).toEqual([{ role: "user", content: "Name this thread." }]);
      return Response.json(api.reply);
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: api.kind, apiKey: "secret" })),
    );
    const run = yield* generators.runner(ID);
    expect(run).toBeDefined();
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
    expect(yield* generators.runner(ProviderInstanceId.make("codex"))).toBeUndefined();

    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 }),
    );
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toMatch(/rejected the API key: Incorrect API key provided$/);
  }),
);

it.effect("HTTP error detail does not split an emoji at the cutoff", () =>
  Effect.gen(function* () {
    const prefix = "a".repeat(299);
    const upstream: typeof fetch = async () =>
      Response.json({ error: { message: `${prefix}🚀` } }, { status: 400 });
    const failure = yield* TEXT_GENERATOR_DRIVERS.openaiCompatible
      .listModels({ baseUrl: "https://api.test/v1", apiKey: "", label: "Test API" })
      .pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, upstream),
        Effect.flip,
      );

    expect(failure.detail).toBe(`Test API returned HTTP 400: ${prefix}`);
  }),
);

it.effect("a turned-off text generator fails instead of calling its API", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ enabled: false, label: "OpenRouter" })),
    );
    const run = yield* generators.runner(ID);
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toBe("OpenRouter is off. Turn it on in Settings → Providers.");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("lists models once per config, following Anthropic pagination, until refreshed", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe("/v1/models");
      return parsed.searchParams.get("after_id") === "claude-b"
        ? Response.json({ data: [{ id: "claude-a" }], has_more: false })
        : Response.json({
            data: [{ id: "claude-b", display_name: "Claude B" }],
            has_more: true,
            last_id: "claude-b",
          });
    });
    const program = Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators;
      const settings = yield* ServerSettings.ServerSettingsService;
      const list = (refresh?: boolean) =>
        generators
          .listModels({ id: ID, ...(refresh ? { refresh } : {}) })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

      expect((yield* list()).models).toEqual([
        { id: "claude-a", name: "claude-a" },
        { id: "claude-b", name: "Claude B" },
      ]);
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(2);

      yield* list(true);
      expect(upstream).toHaveBeenCalledTimes(4);

      yield* settings.updateSettings({
        textGenerators: {
          [ID]: {
            kind: "anthropic",
            baseUrl: "https://api.test/v1",
            apiKey: "rotated",
            enabled: true,
          },
        },
      });
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(6);
    });
    yield* program.pipe(Effect.provide(layer({ kind: "anthropic", apiKey: "secret" })));
  }),
);

it.effect("checks unsaved settings, keeping the saved key behind a redaction marker", () =>
  Effect.gen(function* () {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return String(url).endsWith("/chat/completions")
        ? Response.json({
            model: JSON.parse(String(init?.body)).model,
            choices: [{ finish_reason: "stop", message: { content: "OK" } }],
          })
        : Response.json({ data: [{ id: "model-a" }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "saved-key" })),
    );
    const list = (id: string, config: Partial<TextGeneratorConfig>) =>
      generators
        .listModels({
          id: ProviderInstanceId.make(id),
          config: {
            kind: "openaiCompatible",
            baseUrl: "https://new.test/v1",
            apiKey: "",
            enabled: true,
            ...config,
          },
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    expect((yield* list("draft", { apiKey: "typed-key" })).models).toEqual([
      { id: "model-a", name: "model-a" },
    ]);
    yield* list(ID, { apiKey: SECRET_REDACTED, baseUrl: "https://api.test/v1" });
    // The saved key goes only to the endpoint it was saved for.
    yield* list(ID, { apiKey: SECRET_REDACTED });
    expect(seen).toEqual([
      { url: "https://new.test/v1/models", auth: "Bearer typed-key" },
      { url: "https://api.test/v1/models", auth: "Bearer saved-key" },
      { url: "https://new.test/v1/models", auth: null },
    ]);

    // Listing alone proves nothing about the key on some APIs; a test asks the model itself.
    const tested = yield* generators
      .listModels({ id: ID, test: true, model: "chosen/model" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe("chosen/model");
    expect(seen.at(-1)).toEqual({
      url: "https://api.test/v1/chat/completions",
      auth: "Bearer saved-key",
    });

    // An allow-list names agent drivers only, so no unsaved config may reach an API either.
    const managed = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(
        layer(
          { apiKey: "saved-key" },
          {
            organization: "Example Corp",
            lockedSettings: [],
            limits: {
              providers: {
                allowedDrivers: [ProviderDriverKind.make("codex")],
                lockedInstanceFields: {},
              },
            },
          },
        ),
      ),
    );
    const requestsBefore = seen.length;
    const refused = yield* managed
      .listModels({
        id: ProviderInstanceId.make("draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://new.test/v1",
          apiKey: "k",
          enabled: true,
        },
        test: true,
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);
    expect(refused.detail).toContain("policy");
    expect(seen).toHaveLength(requestsBefore);
  }),
);

describe("front model streaming", () => {
  const SYSTEM = "You are the voice front.";
  const warmup = { system: SYSTEM, guard: <A>(send: Effect.Effect<A>) => send };
  const ask = { ...warmup, message: "The user just said: hi" };
  const MANAGED: ManagedPolicySummary = {
    organization: "Example Corp",
    lockedSettings: [],
    limits: {
      providers: { allowedDrivers: [ProviderDriverKind.make("codex")], lockedInstanceFields: {} },
    },
  };

  type Api = Effect.Success<ReturnType<typeof makeFakeModelApi>>;
  /** Runs `program` against a fake model API at the fetch boundary. */
  const withApi = <A, E>(
    program: (
      api: Effect.Success<ReturnType<typeof makeFakeModelApi>>,
    ) => Effect.Effect<A, E, Scope.Scope>,
  ) =>
    makeFakeModelApi().pipe(
      Effect.flatMap((api) =>
        program(api).pipe(Effect.provideService(FetchHttpClient.Fetch, api.fetch)),
      ),
      Effect.scoped,
    );

  const frontModel = (
    generator: Partial<TextGeneratorConfig>,
    options: {
      readonly policy?: ManagedPolicySummary;
      readonly resolver?: Partial<SecretResolver.SecretResolver["Service"]>;
      readonly model?: string;
    } = {},
  ) =>
    Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators;
      const settings = yield* ServerSettings.ServerSettingsService;
      return {
        generators,
        settings,
        result: yield* generators.frontModel(
          yield* settings.getSettings,
          ID,
          options.model ?? "some/model",
        ),
      };
    }).pipe(
      Effect.provide(
        Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
          Layer.provideMerge(
            ServerSettings.layerTest(
              {
                textGenerators: {
                  [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1", ...generator },
                },
              },
              options.policy,
            ),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)(options.resolver ?? {})),
        ),
      ),
    );
  const endpoint = (generator: Partial<TextGeneratorConfig>, model?: string) =>
    frontModel(generator, model === undefined ? {} : { model }).pipe(
      Effect.flatMap(({ result }) =>
        "unavailable" in result ? Effect.die(result.unavailable) : Effect.succeed(result),
      ),
    );
  /** Runs `stream` into a queue, so a test sees each delta as it lands. */
  const pump = (stream: Stream.Stream<string, FrontModelError>) =>
    Effect.gen(function* () {
      const deltas = yield* Queue.unbounded<string>();
      const fiber = yield* stream.pipe(
        Stream.runForEach((delta) => Queue.offer(deltas, delta)),
        Effect.forkScoped,
      );
      return { next: Queue.take(deltas), done: Fiber.join(fiber) };
    });
  const failure = (stream: Stream.Stream<string, FrontModelError>) =>
    stream.pipe(
      Stream.runDrain,
      Effect.flip,
      Effect.map((error) => error.reason),
    );

  it.effect.each([
    {
      kind: "anthropic",
      auth: ["x-api-key", "sk-secret"],
      first: anthropicSse.text("Sure, "),
      rest: [anthropicSse.thinking("hmm"), anthropicSse.text("done.")],
      end: anthropicSse.ping + anthropicSse.stop(),
    },
    {
      kind: "openaiCompatible",
      auth: ["authorization", "Bearer sk-secret"],
      first: openAISse.text("Sure, "),
      rest: [openAISse.text("done.")],
      end: openAISse.finish() + openAISse.done,
    },
  ] as const)("$kind streams each delta as it arrives, with the key only in its header", (api) =>
    withApi((fake) =>
      Effect.gen(function* () {
        const front = yield* endpoint({ kind: api.kind, apiKey: "sk-secret" });
        expect(front.destination).toBe("https://api.test");
        const reply = yield* pump(front.stream(ask));
        const call = yield* fake.next;
        expect(call.headers.get(api.auth[0])).toBe(api.auth[1]);
        expect(call.url.href + call.body).not.toContain("sk-secret");
        expect(call.json.stream).toBe(true);
        if (api.kind === "anthropic") {
          expect(call.json).toMatchObject({
            max_tokens: 1500,
            thinking: { type: "disabled" },
            output_config: { effort: "low" },
            system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
            messages: [{ role: "user", content: ask.message }],
          });
        } else {
          // Unknown hosts reject reasoning and token parameters.
          expect(Object.keys(call.json).sort()).toEqual(["messages", "model", "stream"]);
          expect(call.json.messages).toEqual([
            { role: "system", content: SYSTEM },
            { role: "user", content: ask.message },
          ]);
        }
        call.respond();
        call.send(api.first);
        expect(yield* reply.next).toBe("Sure, ");
        call.send(...api.rest);
        expect(yield* reply.next).toBe("done.");
        call.send(api.end);
        yield* reply.done;
        // Ending at the stop event releases the connection without waiting for the body to close.
        expect(call.signal.aborted).toBe(true);
      }),
    ),
  );

  it.effect("statuses become typed reasons, and a stalled error body is never read", () =>
    withApi((fake) =>
      Effect.gen(function* () {
        const front = yield* endpoint({ kind: "anthropic", apiKey: "sk-secret" });
        for (const [status, reason] of [
          [401, "rejected-key"],
          [403, "rejected-key"],
          [429, "rate-limited"],
          [529, "rate-limited"],
          [500, "failed"],
        ] as const) {
          const result = yield* failure(front.stream(ask)).pipe(Effect.forkScoped);
          const call = yield* fake.next;
          // The vendor echoes the key in a body that never ends.
          call.respond(status);
          call.send('{"error":{"message":"bad key sk-secret"');
          const got = yield* Fiber.join(result);
          expect([status, got]).toEqual([status, reason]);
          expect(call.signal.aborted).toBe(true);
        }
        const unreachable = yield* failure(front.stream(ask)).pipe(Effect.forkScoped);
        (yield* fake.next).refuse();
        expect(yield* Fiber.join(unreachable)).toBe("unreachable");
      }),
    ),
  );

  it.effect.each([
    {
      case: "Anthropic output limit",
      kind: "anthropic",
      frames: [anthropicSse.text("Sure"), anthropicSse.stop("max_tokens")],
    },
    {
      case: "Anthropic refusal",
      kind: "anthropic",
      frames: [anthropicSse.text("Sure"), anthropicSse.stop("refusal")],
    },
    {
      case: "Anthropic stream with no stop",
      kind: "anthropic",
      frames: [anthropicSse.text("Sure")],
    },
    {
      case: "OpenAI output limit",
      kind: "openaiCompatible",
      frames: [openAISse.text("Sure"), openAISse.finish("length"), openAISse.done],
    },
    {
      case: "OpenAI stop with no [DONE]",
      kind: "openaiCompatible",
      frames: [openAISse.text("Sure"), openAISse.finish()],
    },
    {
      case: "OpenAI refusal with a stop",
      kind: "openaiCompatible",
      frames: [openAISse.refusal("No."), openAISse.finish(), openAISse.done],
    },
  ] as const)("a reply cut short is incomplete: $case", (api) =>
    withApi((fake) =>
      Effect.gen(function* () {
        const front = yield* endpoint({ kind: api.kind, apiKey: "k" });
        const result = yield* failure(front.stream(ask)).pipe(Effect.forkScoped);
        const call = yield* fake.next;
        call.respond();
        call.send(...api.frames);
        call.end();
        expect(yield* Fiber.join(result)).toBe("incomplete");
      }),
    ),
  );

  it.effect("an in-stream error event maps by its type", () =>
    withApi((fake) =>
      Effect.gen(function* () {
        const front = yield* endpoint({ kind: "anthropic", apiKey: "k" });
        for (const [type, reason] of [
          ["overloaded_error", "rate-limited"],
          ["authentication_error", "rejected-key"],
          ["api_error", "failed"],
        ] as const) {
          const result = yield* failure(front.stream(ask)).pipe(Effect.forkScoped);
          const call = yield* fake.next;
          call.respond();
          call.send(anthropicSse.text("Sure"), anthropicSse.error(type, "echo sk-secret"));
          expect(yield* Fiber.join(result)).toBe(reason);
        }
      }),
    ),
  );

  it.effect("the turn deadline and byte budget bound a stalled or endless reply", () =>
    withApi((fake) =>
      Effect.gen(function* () {
        const front = yield* endpoint({ kind: "anthropic", apiKey: "k" });
        // No headers at all.
        const stalled = yield* failure(front.stream(ask)).pipe(Effect.forkScoped);
        const silent = yield* fake.next;
        yield* TestClock.adjust(FRONT_MODEL_TURN_DEADLINE);
        expect(yield* Fiber.join(stalled)).toBe("timeout");
        expect(silent.signal.aborted).toBe(true);

        // Keepalives do not extend a turn.
        const reply = yield* pump(front.stream(ask));
        const pinging = yield* fake.next;
        pinging.respond();
        pinging.send(anthropicSse.text("Sure"));
        expect(yield* reply.next).toBe("Sure");
        yield* TestClock.adjust("29 seconds");
        pinging.send(anthropicSse.ping);
        yield* TestClock.adjust("1 second");
        expect((yield* Effect.flip(reply.done)).reason).toBe("timeout");
        expect(pinging.signal.aborted).toBe(true);

        const endless = yield* failure(front.stream(ask)).pipe(Effect.forkScoped);
        const flood = yield* fake.next;
        flood.respond();
        flood.send(
          anthropicSse.ping.repeat(
            Math.ceil(FRONT_MODEL_TURN_BYTES / anthropicSse.ping.length) + 1,
          ),
        );
        expect(yield* Fiber.join(endless)).toBe("incomplete");
        expect(flood.signal.aborted).toBe(true);
      }),
    ),
  );

  it.effect("a model that rejects a reasoning parameter moves down the ladder, once", () =>
    withApi((fake) =>
      Effect.gen(function* () {
        // Its own model: what the ladder learns lasts for the server's lifetime.
        const front = yield* endpoint({ kind: "anthropic", apiKey: "k" }, "ladder/model");
        const rejection = (message: string) =>
          JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } });
        const result = yield* failure(front.stream(ask)).pipe(Effect.forkScoped);
        const first = yield* fake.next;
        first.respond(400);
        first.send(rejection("thinking.type: disabled is not supported for this model"));
        first.end();
        const second = yield* fake.next;
        // The first attempt is gone before the second starts.
        expect(first.signal.aborted).toBe(true);
        expect(second.json).toMatchObject({ output_config: { effort: "low" } });
        expect(second.json.thinking).toBeUndefined();
        second.respond();
        second.send(anthropicSse.text("Hi"), anthropicSse.stop("max_tokens"));
        expect(yield* Fiber.join(result)).toBe("incomplete");

        // Remembered for the model, and a 400 for another reason keeps the shape.
        const other = yield* failure(front.stream(ask)).pipe(Effect.forkScoped);
        const third = yield* fake.next;
        expect(third.json.thinking).toBeUndefined();
        expect(third.json.output_config).toEqual({ effort: "low" });
        third.respond(400);
        third.send(rejection("messages: text content blocks must be non-empty"));
        third.end();
        expect(yield* Fiber.join(other)).toBe("failed");

        // The pre-warm writes the same cached prefix, with none of the user's words.
        const warming = yield* front.prewarm(warmup).pipe(Effect.forkScoped);
        const warm = yield* fake.next;
        expect(warm.json).toMatchObject({
          max_tokens: 0,
          output_config: { effort: "low" },
          system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
        });
        expect(warm.json.stream).toBeUndefined();
        expect(warm.body).not.toContain(ask.message);
        warm.respond();
        warm.end();
        yield* Fiber.join(warming);
      }),
    ),
  );

  describe("pre-warm cache detection", () => {
    const warm = (
      fake: Api,
      front: TextGenerators.FrontModelEndpoint,
      body: string | { readonly written: number; readonly read: number },
    ) =>
      Effect.gen(function* () {
        const warming = yield* front.prewarm(warmup).pipe(Effect.forkScoped);
        const call = yield* fake.next;
        call.respond();
        call.send(
          typeof body === "string"
            ? body
            : JSON.stringify({
                content: [],
                stop_reason: "max_tokens",
                usage: {
                  input_tokens: 9,
                  cache_creation_input_tokens: body.written,
                  cache_read_input_tokens: body.read,
                },
              }),
        );
        call.end();
        expect(yield* Fiber.join(warming)).toBe(true);
      });
    const nextPrewarm = (fake: Api, front: TextGenerators.FrontModelEndpoint) =>
      Effect.race(
        front.prewarm(warmup).pipe(Effect.as("skipped")),
        fake.next.pipe(Effect.as("sent")),
      );

    it.effect("a prefix below the model's cache minimum stops its pre-warms", () =>
      withApi((fake) =>
        Effect.gen(function* () {
          const cached = yield* endpoint({ kind: "anthropic", apiKey: "k" }, "cache/writes");
          yield* warm(fake, cached, { written: 700, read: 0 });
          yield* warm(fake, cached, { written: 0, read: 700 });

          const uncached = yield* endpoint({ kind: "anthropic", apiKey: "k" }, "cache/too-short");
          yield* warm(fake, uncached, { written: 0, read: 0 });
          expect(yield* nextPrewarm(fake, uncached)).toBe("skipped");
          // A skipped pre-warm reports that it sent nothing.
          expect(yield* uncached.prewarm(warmup)).toBe(false);
        }),
      ),
    );

    it.effect("an unreadable or partial pre-warm body leaves pre-warming on", () =>
      withApi((fake) =>
        Effect.gen(function* () {
          const front = yield* endpoint({ kind: "anthropic", apiKey: "k" }, "cache/unreadable");
          yield* warm(fake, front, "not json");
          yield* warm(fake, front, JSON.stringify({ usage: { cache_creation_input_tokens: 0 } }));
          const call = yield* nextPrewarm(fake, front);
          expect(call).toBe("sent");
        }),
      ),
    );

    it.effect("a reply that reads the cache turns pre-warming back on", () =>
      withApi((fake) =>
        Effect.gen(function* () {
          const front = yield* endpoint({ kind: "anthropic", apiKey: "k" }, "cache/recovers");
          yield* warm(fake, front, { written: 0, read: 0 });
          expect(yield* nextPrewarm(fake, front)).toBe("skipped");

          const reply = yield* pump(front.stream(ask));
          const call = yield* fake.next;
          call.respond();
          call.send(
            anthropicSse.start({ cache_creation_input_tokens: 0, cache_read_input_tokens: 2_100 }),
            anthropicSse.text("Hi"),
            anthropicSse.stop(),
          );
          expect(yield* reply.next).toBe("Hi");
          yield* reply.done;
          expect(yield* nextPrewarm(fake, front)).toBe("sent");
        }),
      ),
    );
  });

  it.effect("only a policy-allowed generator with a usable key is a front model", () =>
    withApi((fake) =>
      Effect.gen(function* () {
        const outcome = (
          generator: Partial<TextGeneratorConfig>,
          options?: Parameters<typeof frontModel>[1],
        ) =>
          frontModel(generator, options).pipe(
            Effect.map(({ result }) => ("unavailable" in result ? result.unavailable : "ok")),
          );
        expect(yield* outcome({ kind: "anthropic", apiKey: "k" }, { policy: MANAGED })).toBe(
          "policy-blocked",
        );
        expect(yield* outcome({ kind: "anthropic", apiKey: "" })).toBe("key-missing");
        expect(yield* outcome({ kind: "anthropic", apiKey: "k", enabled: false })).toBe(
          "not-configured",
        );
        // An unreadable secret never falls back to sending no key.
        expect(
          yield* outcome(
            {
              kind: "openaiCompatible",
              apiKey: { provider: SecretProviderId.make("vault"), reference: "op://Private/KEY" },
            },
            {
              resolver: {
                read: () => Effect.succeed([undefined]),
                label: () => Effect.succeed("Vault"),
              },
            },
          ),
        ).toBe("key-missing");

        // A keyless local endpoint keeps working, without an Authorization header.
        const local = yield* endpoint({ kind: "openaiCompatible", apiKey: "" });
        const reply = yield* pump(local.stream(ask));
        const call = yield* fake.next;
        expect(call.headers.has("authorization")).toBe(false);
        call.respond();
        call.send(openAISse.text("Hi"), openAISse.finish(), openAISse.done);
        expect(yield* reply.next).toBe("Hi");
        yield* reply.done;
      }),
    ),
  );
});

it.effect.each([
  {
    kind: "openaiCompatible",
    generatePath: "/v1/chat/completions",
    modelsSearch: "",
    reply: { choices: [{ message: { content: "OK" } }] },
  },
  {
    kind: "anthropic",
    generatePath: "/v1/messages",
    modelsSearch: "?limit=1000",
    reply: { content: [{ type: "text", text: "OK" }] },
  },
] as const)(
  "$kind keeps endpoints in the pathname when baseUrl ends with empty query or fragment",
  (api) =>
    Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(layer({})));
      for (const baseUrl of [
        "https://api.test/v1?",
        "https://api.test/v1#",
        "https://api.test/v1/?#",
      ]) {
        const seen: Array<{ pathname: string; search: string; hash: string }> = [];
        const upstream = vi.fn<typeof fetch>(async (url, init) => {
          const parsed = new URL(String(url));
          seen.push({ pathname: parsed.pathname, search: parsed.search, hash: parsed.hash });
          return (init?.method ?? "GET") === "GET"
            ? Response.json({ data: [{ id: "some/model" }] })
            : Response.json(api.reply);
        });
        const config = yield* decodeTextGeneratorConfig({
          kind: api.kind,
          baseUrl,
          apiKey: "secret",
          enabled: true,
        });
        yield* generators
          .listModels({ id: ID, config, test: true, model: "some/model" })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
        expect(seen).toEqual([
          { pathname: "/v1/models", search: api.modelsSearch, hash: "" },
          { pathname: api.generatePath, search: "", hash: "" },
        ]);
      }
    }),
);
