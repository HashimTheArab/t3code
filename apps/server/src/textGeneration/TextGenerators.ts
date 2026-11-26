import {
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
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import {
  type FrontModelError,
  TEXT_GENERATOR_DRIVERS,
  type TextGeneratorConnection,
  TextGeneratorRequestError,
  type ThinkingShape,
} from "./textGeneratorDrivers.ts";

/** A text generator a voice front model may stream from, holding the key it was granted with. */
export interface FrontModelEndpoint {
  readonly destination: string; // the origin the user's words go to
  readonly label: string;
  readonly stream: (request: {
    readonly model: string;
    readonly system: string;
    readonly message: string;
  }) => Stream.Stream<string, FrontModelError>;
  readonly prewarm: (request: {
    readonly model: string;
    readonly system: string;
  }) => Effect.Effect<void, FrontModelError>;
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
    /** What `settings` would let a voice front model stream from for `id`, or why not. */
    readonly frontModel: (
      settings: Settings,
      id: ProviderInstanceId,
    ) => Effect.Effect<
      FrontModelEndpoint | { readonly unavailable: "not-configured" | "policy-blocked" }
    >;
  }
>()("t3/textGeneration/TextGenerators") {}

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

const originOf = (baseUrl: string) => {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return undefined;
  }
};

/** @public */
export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const modelCache = yield* Ref.make(new Map<ProviderInstanceId, CachedModels>());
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
      const fresh = input.config !== undefined || input.test === true;
      const cached = (yield* Ref.get(modelCache)).get(input.id);
      // Keyed on the whole config so a changed URL or key never serves another API's list.
      if (
        !fresh &&
        input.refresh !== true &&
        cached !== undefined &&
        Equal.equals(cached.config, config)
      ) {
        return { models: cached.models };
      }
      const connection = yield* connect(config);
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      const models = yield* driver
        .listModels(connection)
        .pipe(Effect.provideService(HttpClient.HttpClient, http));
      if (input.test === true) {
        // An explicit test sends one tiny request: some APIs list models without checking the key.
        const model =
          input.model ??
          (models.find((candidate) => /haiku|mini|flash|nano/i.test(candidate.id)) ?? models[0])
            ?.id;
        if (model === undefined) {
          return yield* new TextGeneratorRequestError({
            detail: `${connection.label} lists no models to test with.`,
          });
        }
        yield* driver
          .generate(connection, model, "Reply with OK.")
          .pipe(Effect.provideService(HttpClient.HttpClient, http));
        return { models, testedModel: model };
      }
      yield* Ref.update(modelCache, (current) =>
        new Map(current).set(input.id, { config, models }),
      );
      return { models };
    },
    Effect.mapError((error) => new TextGeneratorError({ detail: error.detail })),
  );

  const shapes = new Map<string, ThinkingShape>();
  const shapeFor = (id: ProviderInstanceId, model: string) => {
    const key = JSON.stringify([id, model]);
    const known = shapes.get(key);
    if (known !== undefined) return known;
    const shape = { current: 0 };
    shapes.set(key, shape);
    return shape;
  };

  const frontModel = Effect.fn("TextGenerators.frontModel")(function* (
    settings: Settings,
    id: ProviderInstanceId,
  ) {
    // Before the lookup: effective settings already dropped every generator under an allow-list.
    if (allowListed) return { unavailable: "policy-blocked" } as const;
    const config = textGeneratorForSelection(settings, id);
    if (config === undefined || !config.enabled) return { unavailable: "not-configured" } as const;
    const destination = originOf(config.baseUrl);
    if (destination === undefined) return { unavailable: "not-configured" } as const;
    // An unreadable secret never falls back to no key; only a keyless OpenAI-compatible host may
    // have none.
    const apiKey = yield* requireSettingsSecret(secrets, config.apiKey).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (apiKey === undefined || (apiKey === "" && config.kind === "anthropic")) {
      return { unavailable: "not-configured" } as const;
    }
    const label = generatorLabel(config);
    const connection = { baseUrl: config.baseUrl, apiKey, label } satisfies TextGeneratorConnection;
    const driver = TEXT_GENERATOR_DRIVERS[config.kind];
    return {
      destination,
      label,
      stream: (request) =>
        driver
          .stream(connection, request, shapeFor(id, request.model))
          .pipe(Stream.provideService(HttpClient.HttpClient, http)),
      prewarm: (request) =>
        driver
          .prewarm(connection, request, shapeFor(id, request.model))
          .pipe(Effect.provideService(HttpClient.HttpClient, http)),
    } satisfies FrontModelEndpoint;
  });

  return TextGenerators.of({ runner, listModels, frontModel });
});

export const layer = Layer.effect(TextGenerators, make).pipe(
  Layer.provide([SecretResolverLayer.layer, FetchHttpClient.layer]),
);
