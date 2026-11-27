import {
  type FrontModelUnavailable,
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ProviderInstanceId,
  type ServerSettings as Settings,
  TextGenerationError,
  type TextGeneratorConfig,
  TextGeneratorError,
  type TextGeneratorModel,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import type { FrontModelError } from "@t3tools/provider-core/server/frontModel";
import {
  type FrontModelRequest,
  TEXT_GENERATOR_DRIVERS,
  type TextGeneratorConnection,
  TextGeneratorRequestError,
} from "./textGeneratorDrivers.ts";

/** A text generator model a voice front model may stream from, holding the key it was granted with. */
export interface FrontModelEndpoint {
  readonly destination: string; // the origin the user's words go to
  readonly route: "key";
  readonly stream: (
    request: Omit<FrontModelRequest, "model"> & { readonly message: string },
  ) => Stream.Stream<string, FrontModelError>;
  /** False when it sent nothing. */
  readonly prewarm: (
    request: Omit<FrontModelRequest, "model">,
  ) => Effect.Effect<boolean, FrontModelError>;
}

/** Text generators configured in settings: model APIs that generate text but cannot run agents. */
export class TextGenerators extends Context.Service<
  TextGenerators,
  {
    /** The runner for a text generator id, or undefined when the id names no text generator. */
    readonly runner: (
      id: ProviderInstanceId,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined>;
    readonly listModels: (
      input: ListTextGeneratorModelsInput,
    ) => Effect.Effect<ListTextGeneratorModelsResult, TextGeneratorError>;
    /** What `settings` would let a voice front model stream from for `id`'s `model`, or why not. */
    readonly frontModel: (
      settings: Settings,
      id: ProviderInstanceId,
      model: string,
    ) => Effect.Effect<FrontModelEndpoint | { readonly unavailable: FrontModelUnavailable }>;
    /** The model a voice front model would run on for `id` under `settings`, or why none. */
    readonly frontModelChoice: (
      settings: Settings,
      id: ProviderInstanceId,
    ) => Effect.Effect<
      { readonly model: string } | { readonly unavailable: FrontModelUnavailable }
    >;
  }
>()("t3/textGeneration/TextGenerators") {}

// Fast models answer within a second. Model lists name no capabilities, so names that cannot chat
// are skipped.
const QUICK_MODEL = /haiku|mini|flash|nano/i;
const NOT_CHAT = /transcribe|whisper|tts|embed|moderation|image|dall-e|realtime/i;
// How long eligibility waits on a model list before saying `checking`, so one unreachable API
// never holds every other runtime's answer.
const FRONT_MODEL_LIST_WAIT = Duration.seconds(5);

interface CachedModels {
  readonly config: TextGeneratorConfig;
  readonly models: ReadonlyArray<TextGeneratorModel>;
}

/** The generator's name for messages: its label, else the host it reaches. */
const generatorLabel = (config: TextGeneratorConfig) => {
  if (config.label) return config.label;
  try {
    return new URL(config.baseUrl).host;
  } catch {
    return "The model API";
  }
};

/** @public */
export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const modelCache = yield* Ref.make(new Map<ProviderInstanceId, CachedModels>());
  const serviceScope = yield* Effect.scope;
  // Lists eligibility stopped waiting on; a later ask joins one still loading rather than ask again.
  const listing = yield* Ref.make(
    new Map<
      ProviderInstanceId,
      {
        readonly config: TextGeneratorConfig;
        readonly fiber: Fiber.Fiber<ReadonlyArray<TextGeneratorModel>>;
      }
    >(),
  );
  // Settings already drop saved generators under an allow-list; this stops unsaved ones too.
  const allowListed =
    settingsService.managedPolicy?.limits?.providers?.allowedDrivers !== undefined;

  const readConfig = Effect.fn("TextGenerators.readConfig")(function* (id: ProviderInstanceId) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        () =>
          new TextGeneratorRequestError({ detail: "Couldn't read this environment's settings." }),
      ),
    );
    return textGeneratorForSelection(settings, id);
  });

  const connect = Effect.fn("TextGenerators.connect")(function* (config: TextGeneratorConfig) {
    const label = generatorLabel(config);
    const apiKey = yield* requireSettingsSecret(secrets, config.apiKey).pipe(
      Effect.mapError((cause) => new TextGeneratorRequestError({ detail: cause.message, cause })),
    );
    return { baseUrl: config.baseUrl, apiKey, label } satisfies TextGeneratorConnection;
  });

  const runnerFor =
    (config: TextGeneratorConfig): TextGenerationOperations.Runner =>
    (request) => {
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      const label = generatorLabel(config);
      return connect(config).pipe(
        Effect.flatMap((connection) =>
          driver.generate(connection, request.modelSelection.model, request.prompt),
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError(
          (error) =>
            new TextGenerationError({
              operation: request.operation,
              detail: error.detail,
              cause: error,
            }),
        ),
        Effect.flatMap((text) => TextGenerationOperations.decodeJsonReply(request, label, text)),
      );
    };

  const runner = Effect.fn("TextGenerators.runner")(function* (id: ProviderInstanceId) {
    const config = yield* readConfig(id).pipe(Effect.orElseSucceed(() => undefined));
    if (config === undefined) return undefined;
    const label = generatorLabel(config);
    if (!config.enabled) {
      return ((request) =>
        Effect.fail(
          new TextGenerationError({
            operation: request.operation,
            detail: `${label} is off. Turn it on in Settings → Providers.`,
          }),
        )) satisfies TextGenerationOperations.Runner;
    }
    return TextGenerationOperations.withoutInvestigation(label, runnerFor(config));
  });

  // Keyed on the whole config so a changed URL or key never serves another API's list.
  const modelsFor = Effect.fn("TextGenerators.modelsFor")(function* (
    id: ProviderInstanceId,
    config: TextGeneratorConfig,
    refresh = false,
  ) {
    const cached = (yield* Ref.get(modelCache)).get(id);
    if (!refresh && cached !== undefined && Equal.equals(cached.config, config)) {
      return cached.models;
    }
    const connection = yield* connect(config);
    const models = yield* TEXT_GENERATOR_DRIVERS[config.kind]
      .listModels(connection)
      .pipe(Effect.provideService(HttpClient.HttpClient, http));
    yield* Ref.update(modelCache, (current) => new Map(current).set(id, { config, models }));
    return models;
  });

  const listModels = Effect.fn("TextGenerators.listModels")(
    function* (input: ListTextGeneratorModelsInput) {
      if (allowListed) {
        return yield* new TextGeneratorRequestError({
          detail: "Your organization's provider policy turns off text generators.",
        });
      }
      const saved = yield* readConfig(input.id);
      const config =
        input.config === undefined
          ? saved
          : input.config.apiKey === SECRET_REDACTED
            ? // The saved key goes only to the endpoint it was saved for.
              {
                ...input.config,
                apiKey: saved?.baseUrl === input.config.baseUrl ? saved.apiKey : "",
              }
            : input.config;
      if (config === undefined) {
        return yield* new TextGeneratorRequestError({
          detail: "That text generator no longer exists.",
        });
      }
      // Checking unsaved settings, or testing, must reach the API rather than trust the cache.
      if (input.test !== true) {
        const refresh = input.config !== undefined || input.refresh === true;
        return { models: yield* modelsFor(input.id, config, refresh) };
      }
      const connection = yield* connect(config);
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      const models = yield* driver
        .listModels(connection)
        .pipe(Effect.provideService(HttpClient.HttpClient, http));
      // An explicit test sends one tiny request: some APIs list models without checking the key.
      const model =
        input.model ??
        (models.find((candidate) => QUICK_MODEL.test(candidate.id)) ?? models[0])?.id;
      if (model === undefined) {
        return yield* new TextGeneratorRequestError({
          detail: `${connection.label} lists no models to test with.`,
        });
      }
      yield* driver
        .generate(connection, model, "Reply with OK.")
        .pipe(Effect.provideService(HttpClient.HttpClient, http));
      return { models, testedModel: model };
    },
    Effect.mapError((error) => new TextGeneratorError({ detail: error.detail })),
  );

  // A generator a voice front model may use under `settings`, with its key, or why not.
  const frontModelConfig = Effect.fn("TextGenerators.frontModelConfig")(function* (
    settings: Settings,
    id: ProviderInstanceId,
  ) {
    // Before the lookup: effective settings already dropped every generator under an allow-list.
    if (allowListed) return { unavailable: "policy-blocked" } as const;
    const config = textGeneratorForSelection(settings, id);
    if (config === undefined || !config.enabled) return { unavailable: "not-configured" } as const;
    const destination = URL.parse(config.baseUrl)?.origin;
    if (destination === undefined) return { unavailable: "not-configured" } as const;
    // An unreadable secret never falls back to no key; only a keyless OpenAI-compatible host may
    // have none.
    const apiKey = yield* requireSettingsSecret(secrets, config.apiKey).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (apiKey === undefined || (apiKey === "" && config.kind === "anthropic")) {
      return { unavailable: "key-missing" } as const;
    }
    return { config, destination, apiKey };
  });

  const frontModel = Effect.fn("TextGenerators.frontModel")(function* (
    settings: Settings,
    id: ProviderInstanceId,
    model: string,
  ) {
    const resolved = yield* frontModelConfig(settings, id);
    if ("unavailable" in resolved) return { unavailable: resolved.unavailable };
    const { config, destination, apiKey } = resolved;
    const connection = {
      baseUrl: config.baseUrl,
      apiKey,
      label: generatorLabel(config),
    } satisfies TextGeneratorConnection;
    const driver = TEXT_GENERATOR_DRIVERS[config.kind];
    return {
      destination,
      route: "key",
      stream: (request) =>
        driver
          .stream(connection, { ...request, model })
          .pipe(Stream.provideService(HttpClient.HttpClient, http)),
      prewarm: (request) =>
        driver
          .prewarm(connection, { ...request, model })
          .pipe(Effect.provideService(HttpClient.HttpClient, http)),
    } satisfies FrontModelEndpoint;
  });

  // The same snapshot's config picks the model `frontModel` then checks, so a concurrent edit can
  // never pair one endpoint's model with another's origin.
  const frontModelChoice = Effect.fn("TextGenerators.frontModelChoice")(function* (
    settings: Settings,
    id: ProviderInstanceId,
  ) {
    const resolved = yield* frontModelConfig(settings, id);
    if ("unavailable" in resolved) return { unavailable: resolved.unavailable };
    const pending = (yield* Ref.get(listing)).get(id);
    const fetching =
      pending !== undefined &&
      Equal.equals(pending.config, resolved.config) &&
      pending.fiber.pollUnsafe() === undefined
        ? pending.fiber
        : yield* modelsFor(id, resolved.config).pipe(
            Effect.orElseSucceed(() => []),
            Effect.forkIn(serviceScope),
            Effect.tap((fiber) =>
              Ref.update(listing, (current) =>
                new Map(current).set(id, { config: resolved.config, fiber }),
              ),
            ),
          );
    const listed = yield* Fiber.join(fetching).pipe(Effect.timeoutOption(FRONT_MODEL_LIST_WAIT));
    if (Option.isNone(listed)) return { unavailable: "checking" } as const;
    const models = listed.value;
    const chat = models.map(({ id: model }) => model).filter((model) => !NOT_CHAT.test(model));
    const model = chat.find((candidate) => QUICK_MODEL.test(candidate)) ?? chat[0];
    return model === undefined ? ({ unavailable: "model-missing" } as const) : { model };
  });

  return TextGenerators.of({ runner, listModels, frontModel, frontModelChoice });
});

export const layer = Layer.effect(TextGenerators, make).pipe(
  Layer.provide([SecretResolverLayer.layer, FetchHttpClient.layer]),
);
