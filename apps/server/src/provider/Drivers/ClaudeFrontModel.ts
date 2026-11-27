import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type ClaudeSettings,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  ProviderDriverKind,
  type ProviderInstanceId,
  type FrontModelUnavailable,
  ProviderSessionId,
  type ThreadId,
  FRONT_MODEL_SUBSCRIPTION_ORIGINS,
} from "@t3tools/contracts";
import {
  pickFrontModelProcessEnv,
  FrontModelError,
  type FrontModelRoute,
  type ProviderFrontModel,
  type ProviderFrontModelSession,
} from "@t3tools/provider-core/server/frontModel";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { compileClaudeModelSelection } from "../../claudeModelOptions.ts";
import {
  ClaudeAgentSdkQueryRunner,
  ClaudeManagedHooksError,
  ClaudeManagedRouteError,
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import {
  claudeOverageAllowed,
  claudeRateLimitEventToUpdate,
  type ClaudeScopedLimitNames,
  isClaudeBlockedAssistantRateLimit,
} from "../claudeUsageLimits.ts";
import type { ClaudeModelCatalog } from "../ClaudeModelCatalog.ts";
import type { ClaudeCapabilitiesProbe } from "../ClaudeProvider.ts";
import { resolveClaudeSdkExecutablePath } from "./ClaudeExecutable.ts";
import { hasClaudeManagedMcpConfig, makeClaudeEnvironment } from "./ClaudeHome.ts";
import {
  customClaudeApiEndpointHost,
  readClaudeSettingsEnv,
  readClaudeUserSettings,
} from "./ClaudeSkills.ts";

// `/clear` with no API request since 2.1.304; `get_hooks_listing` in the protocol of SDK 0.3.321,
// which ships CLI 2.1.321.
const CLAUDE_FRONT_MODEL_MIN_VERSION = "2.1.321";
const CLEAR_TIMEOUT = Duration.seconds(2);
const ANTHROPIC_ORIGIN = FRONT_MODEL_SUBSCRIPTION_ORIGINS.claudeAgent;
const FRONT_MODEL_SLUG =
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")] ??
  "claude-haiku-5-5";

const CLAUDE_PROCESS_VARIABLES = [
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_ENTRYPOINT",
] as const;
const FIXED_VARIABLES = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
  CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
};

/**
 * The front model's whole spawn environment: process values only, plus a sign-in token from the
 * user's settings `env`, which `settingSources: []` would otherwise drop. `endpoint` replaces the
 * sign-in with exactly a base URL and its token. Undefined for a relative config or
 * credential-store folder, which the neutral cwd would resolve apart from the probe's.
 */
export const claudeFrontModelEnv = Effect.fn("claudeFrontModelEnv")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  processEnv: NodeJS.ProcessEnv,
  endpoint?: { readonly baseUrl: string; readonly token: string },
) {
  const path = yield* Path.Path;
  const env = yield* makeClaudeEnvironment(config, processEnv);
  // Passed as the probe got it: Claude keys its macOS Keychain entry on this exact string.
  for (const dir of [env.CLAUDE_CONFIG_DIR, env.CLAUDE_SECURESTORAGE_CONFIG_DIR]) {
    if (dir?.trim() && !path.isAbsolute(dir)) return undefined;
  }
  const spawn: Record<string, string> = {
    ...FIXED_VARIABLES,
    ...pickFrontModelProcessEnv(env, CLAUDE_PROCESS_VARIABLES),
  };
  if (endpoint !== undefined) {
    spawn.ANTHROPIC_BASE_URL = endpoint.baseUrl;
    spawn.ANTHROPIC_AUTH_TOKEN = endpoint.token;
    return spawn;
  }
  const userEnv = (yield* readClaudeUserSettings(config, undefined, env))?.env;
  const oauth =
    (typeof userEnv === "object" && userEnv !== null && "CLAUDE_CODE_OAUTH_TOKEN" in userEnv
      ? userEnv.CLAUDE_CODE_OAUTH_TOKEN
      : undefined) ?? env.CLAUDE_CODE_OAUTH_TOKEN;
  if (typeof oauth === "string" && oauth.trim() !== "") spawn.CLAUDE_CODE_OAUTH_TOKEN = oauth;
  return spawn;
});

/**
 * The custom endpoint the CLI would launch on, as the provider resolves it: settings `env` (user
 * and managed) over the process. Undefined when it is not a custom endpoint.
 */
const claudeLaunchEndpoint = Effect.fn("claudeLaunchEndpoint")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  processEnv: NodeJS.ProcessEnv,
) {
  const env = yield* makeClaudeEnvironment(config, processEnv);
  const settings = yield* readClaudeSettingsEnv(config, undefined, env);
  const baseUrl = (settings.ANTHROPIC_BASE_URL ?? env.ANTHROPIC_BASE_URL)?.trim();
  const origin = URL.parse(baseUrl ?? "")?.origin;
  if (
    baseUrl === undefined ||
    origin === undefined ||
    customClaudeApiEndpointHost(baseUrl) === undefined
  )
    return undefined;
  // Read as the sign-in token is: `settingSources: []` drops the user's settings, so the launch
  // carries it; a managed one that differs is refused by the CLI's own route check.
  const userEnv = (yield* readClaudeUserSettings(config, undefined, env))?.env;
  const token =
    (typeof userEnv === "object" && userEnv !== null && "ANTHROPIC_AUTH_TOKEN" in userEnv
      ? userEnv.ANTHROPIC_AUTH_TOKEN
      : undefined) ?? env.ANTHROPIC_AUTH_TOKEN;
  return { baseUrl, origin, token: typeof token === "string" ? token.trim() : "" };
});

// Claude Code reports Haiku by alias or full id; either proves this route serves it.
const reportsModel = (reported: ClaudeCapabilitiesProbe["models"], ids: ReadonlyArray<string>) => {
  const wanted = new Set(ids.map((id) => id.toLowerCase()));
  return (reported ?? []).some((info) =>
    [info.value, info.resolvedModel ?? ""].some((id) =>
      wanted.has(
        id
          .replace(/\[[^\]]*\]$/, "")
          .trim()
          .toLowerCase(),
      ),
    ),
  );
};

const isManagedHooksError = Schema.is(ClaudeManagedHooksError);
const isManagedRouteError = Schema.is(ClaudeManagedRouteError);

const AUTH_ERRORS: ReadonlySet<string> = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "verification_required",
  "cloud_credential_error",
]);

/** Why a turn's `result` did not end it clean, given what the turn saw on the way. */
const resultFailure = (
  message: Extract<SDKMessage, { type: "result" }>,
  seen: { readonly blocked: boolean; readonly assistantError: string | undefined },
): FrontModelError["reason"] | undefined => {
  const status = "api_error_status" in message ? message.api_error_status : undefined;
  const terminal = "terminal_reason" in message ? message.terminal_reason : undefined;
  const stop = "stop_reason" in message ? message.stop_reason : undefined;
  const error = seen.assistantError;
  if (seen.blocked || error === "billing_error") return "usage-limit";
  if ((error !== undefined && AUTH_ERRORS.has(error)) || status === 401 || status === 403)
    return "auth-failed";
  if (error === "rate_limit" || error === "overloaded" || status === 429 || status === 529)
    return "rate-limited";
  if (stop === "max_tokens" || stop === "refusal" || error === "max_output_tokens")
    return "incomplete";
  const clean =
    message.subtype === "success" &&
    !message.is_error &&
    status == null &&
    (terminal == null || terminal === "completed") &&
    (stop === "end_turn" || stop === "stop_sequence") &&
    error === undefined;
  return clean ? undefined : "failed";
};

export interface ClaudeFrontModelInput {
  readonly instanceId: ProviderInstanceId;
  readonly config: Pick<ClaudeSettings, "binaryPath" | "homePath">;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly stateDir: string;
  readonly snapshot: Pick<ManagedServerProvider, "getSnapshot" | "applyUsageLimits">;
  readonly modelCatalog: Effect.Effect<ClaudeModelCatalog>;
  /** The last successful probe of this instance, on its own route. */
  readonly probe: Effect.Effect<ClaudeCapabilitiesProbe | undefined>;
  readonly scopedLimitNames: Ref.Ref<ClaudeScopedLimitNames>;
}

/** A Claude instance's warm, isolated front model on its own sign-in. */
export const makeClaudeFrontModel = Effect.fn("makeClaudeFrontModel")(function* (
  input: ClaudeFrontModelInput,
) {
  const runner = yield* ClaudeAgentSdkQueryRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Retiring the instance closes this scope, and with it every CLI it started.
  const instanceScope = yield* Effect.scope;
  const cwd = path.join(input.stateDir, "voice-front");
  const failedError = () => new FrontModelError({ reason: "failed" });

  const resolveModel = input.modelCatalog.pipe(
    Effect.map((catalog) => {
      const compiled = compileClaudeModelSelection(
        { instanceId: input.instanceId, model: FRONT_MODEL_SLUG },
        catalog,
      );
      const entry = catalog.models.find(({ model }) => model.slug === FRONT_MODEL_SLUG)?.model;
      return {
        apiModelId: compiled.apiModelId,
        ids: [FRONT_MODEL_SLUG, compiled.apiModelId, ...(entry?.aliases ?? [])],
      };
    }),
  );

  // Why this instance cannot run the front model, or which route it runs on.
  const routeOf: Effect.Effect<
    | { readonly unavailable: FrontModelUnavailable }
    | { readonly route: "subscription" }
    | {
        readonly route: "endpoint";
        readonly endpoint: NonNullable<Effect.Success<ReturnType<typeof claudeLaunchEndpoint>>>;
      },
    never,
    FileSystem.FileSystem | Path.Path
  > = Effect.gen(function* () {
    const snapshot = yield* input.snapshot.getSnapshot;
    const { ids } = yield* resolveModel;
    if (!snapshot.installed) return { unavailable: "not-configured" } as const;
    if (
      snapshot.version === null ||
      compareSemverVersions(snapshot.version, CLAUDE_FRONT_MODEL_MIN_VERSION) < 0 ||
      (snapshot.updateRequiredModels ?? []).some(({ slug }) => slug === FRONT_MODEL_SLUG)
    )
      return { unavailable: "update-required" } as const;
    const probe = yield* input.probe;
    if (!reportsModel(probe?.models, ids)) return { unavailable: "model-missing" } as const;
    const auth = snapshot.auth.type;
    if (auth === "apiKey") return { unavailable: "claude-api-key" } as const;
    if (auth === "bedrock" || (probe?.apiProvider ?? "firstParty") !== "firstParty")
      return { unavailable: "cloud-account" } as const;
    if (auth === undefined) return { unavailable: "not-configured" } as const;
    // The isolated CLI's own check refuses these too; known here, Settings can say so.
    if (probe?.managedReroute === true) return { unavailable: "policy-blocked" } as const;
    if (auth !== "customEndpoint") return { route: "subscription" } as const;
    const endpoint = yield* claudeLaunchEndpoint(input.config, input.processEnv);
    // Only the URL this instance's own probe ran on, so a cached check never vouches for another.
    if (endpoint === undefined || probe?.baseUrl !== endpoint.baseUrl)
      return { unavailable: "endpoint-unconfirmed" } as const;
    if (endpoint.token === "") return { unavailable: "endpoint-token-missing" } as const;
    return { route: "endpoint", endpoint } as const;
  });

  const publishLimits = Effect.fnUntraced(function* (
    info: Parameters<typeof claudeRateLimitEventToUpdate>[0],
  ) {
    const update = claudeRateLimitEventToUpdate(info, yield* Ref.get(input.scopedLimitNames));
    if (update === undefined) return;
    yield* input.snapshot.applyUsageLimits({
      ...update,
      checkedAt: DateTime.formatIso(yield* DateTime.now),
    });
  });

  const openSession = Effect.fnUntraced(function* (
    env: Readonly<Record<string, string>>,
    threadId: ThreadId,
    system: string,
  ) {
    yield* fileSystem.makeDirectory(cwd, { recursive: true }).pipe(Effect.mapError(failedError));
    const { apiModelId } = yield* resolveModel;
    const sessionId = yield* runner.allocateSessionId.pipe(Effect.mapError(failedError));
    const executable = yield* resolveClaudeSdkExecutablePath(input.config.binaryPath, env);
    const processScope = yield* Scope.fork(instanceScope);
    yield* Effect.addFinalizer(() => Scope.close(processScope, Exit.void));
    let reusable = true;
    // Retiring the instance closes this CLI, so it is never reused after.
    yield* Scope.addFinalizer(
      processScope,
      Effect.sync(() => {
        reusable = false;
      }),
    );
    const session = yield* runner
      .open({
        threadId,
        providerSessionId: ProviderSessionId.make(`voice-front-${sessionId}`),
        // Isolated: no setting sources, tools, MCP servers, hooks, memory or persistence.
        options: {
          model: apiModelId,
          sessionId,
          cwd,
          env: { ...env },
          pathToClaudeCodeExecutable: executable,
          systemPrompt: system,
          settingSources: [],
          persistSession: false,
          settings: { autoMemoryEnabled: false, disableAllHooks: true },
          tools: [],
          allowedTools: [],
          permissionMode: "dontAsk",
          // No `mcpServers`: the CLI then starts none, and the runner skips its MCP registration wait.
          strictMcpConfig: true,
          includePartialMessages: true,
          thinking: { type: "disabled" },
          effort: "low",
        },
        privatePayloads: true,
        awaitExit: true,
      })
      .pipe(
        Effect.mapError(({ cause }) =>
          isManagedHooksError(cause) || isManagedRouteError(cause)
            ? new FrontModelError({ reason: "policy-blocked" })
            : failedError(),
        ),
      );
    yield* Scope.addFinalizer(processScope, Effect.ignore(session.close));
    const pull = yield* Stream.toPull(session.messages).pipe(Scope.provide(processScope));
    let buffered: Array<SDKMessage> = [];
    // One cursor for every turn: a process's frames are read in order, once.
    const next: Effect.Effect<SDKMessage, FrontModelError> = Effect.suspend(() => {
      const head = buffered.shift();
      if (head !== undefined) return Effect.succeed(head);
      return pull.pipe(
        Effect.map(([first, ...rest]) => {
          buffered = rest;
          return first;
        }),
        // The CLI exited or its stream failed.
        Effect.catchCause(() => Effect.fail(failedError())),
      );
    });

    const userMessage = (content: string, composed: boolean): SDKUserMessage => ({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: sessionId,
      ...(composed ? { client_composed: true as const } : {}),
    });
    const offer = (message: SDKUserMessage) => Effect.ignore(session.offer(message));

    // True once the CLI confirmed the conversation is empty again.
    const clear = Effect.gen(function* () {
      yield* offer(userMessage("/clear", false));
      let reset = false;
      for (;;) {
        const message = yield* next;
        if (message.type === "conversation_reset") reset = true;
        if (message.type === "result") return reset && message.subtype === "success";
      }
    }).pipe(
      Effect.timeoutOption(CLEAR_TIMEOUT),
      Effect.map((cleared) => Option.getOrElse(cleared, () => false)),
      Effect.orElseSucceed(() => false),
    );

    const turn: ProviderFrontModelSession["turn"] = ({ message, guard }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Reused only once this turn ends clean and its conversation is cleared.
          reusable = false;
          yield* guard(offer(userMessage(message, true)));
          let blocked = false;
          let assistantError: string | undefined;
          let done = false;
          const pullText: Effect.Effect<string, FrontModelError | Cause.Done> = Effect.gen(
            function* () {
              while (!done) {
                const frame = yield* next;
                if (frame.type === "stream_event") {
                  const event = frame.event;
                  if (
                    event.type === "content_block_delta" &&
                    event.delta.type === "text_delta" &&
                    event.delta.text !== ""
                  )
                    return event.delta.text;
                } else if (frame.type === "rate_limit_event") {
                  yield* publishLimits(frame.rate_limit_info);
                  if (
                    frame.rate_limit_info.status === "rejected" &&
                    !claudeOverageAllowed(frame.rate_limit_info)
                  )
                    blocked = true;
                } else if (frame.type === "assistant" && frame.parent_tool_use_id === null) {
                  if (frame.error !== undefined) assistantError ??= frame.error;
                  // The CLI throttles repeated events, so a rejection may arrive only here.
                  if (
                    isClaudeBlockedAssistantRateLimit(frame) &&
                    !claudeOverageAllowed(frame.api_error_params.rate_limit_info)
                  )
                    blocked = true;
                } else if (frame.type === "result") {
                  done = true;
                  const failure = resultFailure(frame, { blocked, assistantError });
                  if (failure !== undefined) return yield* new FrontModelError({ reason: failure });
                  reusable = yield* clear;
                }
              }
              return yield* Cause.done();
            },
          );
          return Stream.fromEffectRepeat(pullText);
        }),
      );

    return { turn, reusable: () => reusable } satisfies ProviderFrontModelSession;
  });

  const frontModel: ProviderFrontModel = {
    model: FRONT_MODEL_SLUG,
    authorize: Effect.fn("ClaudeFrontModel.authorize")(
      function* () {
        // Claude loads managed-mcp.json in place of all other MCP config and refuses strict mode.
        if (yield* hasClaudeManagedMcpConfig()) return { unavailable: "policy-blocked" } as const;
        const route = yield* routeOf;
        if ("unavailable" in route) return route;
        const endpoint = route.route === "endpoint" ? route.endpoint : undefined;
        const env = yield* claudeFrontModelEnv(input.config, input.processEnv, endpoint);
        if (env === undefined) return { unavailable: "not-configured" } as const;
        return {
          route: route.route,
          destination: endpoint?.origin ?? ANTHROPIC_ORIGIN,
          // Neither a path nor an environment value can hold NUL, so this key is unambiguous.
          launch: [input.config.binaryPath, ...Object.entries(env).sort().flat()].join("\0"),
          open: ({ threadId, system }) => openSession(env, threadId, system),
        } satisfies FrontModelRoute;
      },
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
  };
  return frontModel;
});
