// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type ClaudeSettings,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  ProviderDriverKind,
  type ProviderInstanceId,
  ProviderSessionId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import {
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
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { compileClaudeModelSelection } from "../../claudeModelOptions.ts";
import {
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkQueryOptions,
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { withDeadline } from "../../textGeneration/textGeneratorDrivers.ts";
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

/** The first CLI recorded answering `/clear` with no API request; above `client_composed`'s 2.1.248. */
const CLAUDE_FRONT_MODEL_MIN_VERSION = "2.1.304";
const CLEAR_TIMEOUT = Duration.seconds(2);
const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
const FRONT_MODEL_SLUG =
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")] ??
  "claude-haiku-5-5";

// What the CLI needs to start, sign in and reach the network. Nothing here configures Claude.
const PROCESS_VARIABLES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "XDG_RUNTIME_DIR",
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "ProgramData",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_ENTRYPOINT",
] as const;
const CLOUD_SELECTORS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;
const FIXED_VARIABLES = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
  CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
};

const isSet = (value: string | undefined): value is string =>
  value !== undefined && value.trim() !== "";
const selects = (value: string | undefined) =>
  isSet(value) && !/^(0|false|no|off)$/i.test(value.trim());

export interface ClaudeFrontModelRouteEnv {
  readonly kind: "subscription" | "gateway";
  readonly destination: string;
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The one route the front model may take on this instance, with its whole spawn environment;
 * undefined for an API key, a cloud account or an Anthropic URL with a token, which bill
 * elsewhere. Settings `env` blocks win over the process, as they do for the CLI.
 */
export const resolveClaudeFrontModelRoute = Effect.fn("resolveClaudeFrontModelRoute")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  processEnv: NodeJS.ProcessEnv,
) {
  const env = yield* makeClaudeEnvironment(config, processEnv);
  // Credentials come from the user's settings; the base URL also from managed settings. The CLI
  // applies managed settings itself, and the snapshot check refuses a route they would change.
  const userEnv = (yield* readClaudeUserSettings(config, undefined, env))?.env;
  const settingsEnv: Readonly<Record<string, unknown>> = {
    ...(typeof userEnv === "object" && userEnv !== null ? userEnv : {}),
    ...(yield* readClaudeSettingsEnv(config, undefined, env)),
  };
  const read = (name: string) => {
    const value = settingsEnv[name] ?? env[name];
    return typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : undefined;
  };
  if (isSet(read("ANTHROPIC_API_KEY")) || CLOUD_SELECTORS.some((name) => selects(read(name)))) {
    return undefined;
  }
  const base: Record<string, string> = { ...FIXED_VARIABLES };
  for (const name of PROCESS_VARIABLES) {
    const value = env[name];
    if (value !== undefined) base[name] = value;
  }
  const baseUrl = read("ANTHROPIC_BASE_URL")?.trim();
  const token = read("ANTHROPIC_AUTH_TOKEN");
  if (baseUrl !== undefined && customClaudeApiEndpointHost(baseUrl) !== undefined) {
    const headers = read("ANTHROPIC_CUSTOM_HEADERS");
    const gateway: ClaudeFrontModelRouteEnv = {
      kind: "gateway",
      destination: new URL(baseUrl).origin,
      env: {
        ...base,
        ANTHROPIC_BASE_URL: baseUrl,
        ...(isSet(token) ? { ANTHROPIC_AUTH_TOKEN: token } : {}),
        ...(isSet(headers) ? { ANTHROPIC_CUSTOM_HEADERS: headers } : {}),
      },
    };
    return gateway;
  }
  if (isSet(token)) return undefined;
  const oauth = read("CLAUDE_CODE_OAUTH_TOKEN");
  const subscription: ClaudeFrontModelRouteEnv = {
    kind: "subscription",
    destination: ANTHROPIC_ORIGIN,
    env: { ...base, ...(isSet(oauth) ? { CLAUDE_CODE_OAUTH_TOKEN: oauth } : {}) },
  };
  return subscription;
});

/** The isolated query: no setting sources, tools, MCP servers, hooks, memory or persistence. */
const claudeFrontModelOptions = (input: {
  readonly model: string;
  readonly system: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly executable: string;
}): ClaudeAgentSdkQueryOptions => ({
  model: input.model,
  sessionId: input.sessionId,
  cwd: input.cwd,
  env: { ...input.env },
  pathToClaudeCodeExecutable: input.executable,
  systemPrompt: input.system,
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
});

const launchFingerprint = (parts: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");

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

// A subscription route needs a subscription sign-in; a gateway, the snapshot's own endpoint.
const snapshotAgrees = (snapshot: ServerProvider, route: ClaudeFrontModelRouteEnv) =>
  route.kind === "gateway"
    ? snapshot.auth.type === "customEndpoint" && snapshot.auth.endpoint === route.destination
    : snapshot.auth.type !== undefined &&
      !["apiKey", "bedrock", "customEndpoint"].includes(snapshot.auth.type);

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
  readonly displayName: string | undefined;
  readonly config: Pick<ClaudeSettings, "binaryPath" | "homePath">;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly stateDir: string;
  readonly snapshot: Pick<ManagedServerProvider, "getSnapshot" | "applyUsageLimits">;
  readonly modelCatalog: Effect.Effect<ClaudeModelCatalog>;
  /** What the last successful probe of this instance reported, on its own route. */
  readonly probedModels: Effect.Effect<ClaudeCapabilitiesProbe["models"]>;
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

  const runnable = Effect.fnUntraced(function* (route: ClaudeFrontModelRouteEnv) {
    const snapshot = yield* input.snapshot.getSnapshot;
    const { ids } = yield* resolveModel;
    return (
      snapshot.installed &&
      snapshot.version !== null &&
      compareSemverVersions(snapshot.version, CLAUDE_FRONT_MODEL_MIN_VERSION) >= 0 &&
      !(snapshot.updateRequiredModels ?? []).some(({ slug }) => slug === FRONT_MODEL_SLUG) &&
      reportsModel(yield* input.probedModels, ids) &&
      snapshotAgrees(snapshot, route)
    );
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
    routeEnv: ClaudeFrontModelRouteEnv,
    threadId: ThreadId,
    system: string,
  ) {
    yield* fileSystem.makeDirectory(cwd, { recursive: true }).pipe(Effect.mapError(failedError));
    const { apiModelId } = yield* resolveModel;
    const sessionId = yield* runner.allocateSessionId.pipe(Effect.mapError(failedError));
    const executable = yield* resolveClaudeSdkExecutablePath(input.config.binaryPath, routeEnv.env);
    const processScope = yield* Scope.fork(instanceScope);
    yield* Effect.addFinalizer(() => Scope.close(processScope, Exit.void));
    const session = yield* runner
      .open({
        threadId,
        providerSessionId: ProviderSessionId.make(`voice-front-${sessionId}`),
        options: claudeFrontModelOptions({
          model: apiModelId,
          system,
          sessionId,
          cwd,
          env: routeEnv.env,
          executable,
        }),
        privatePayloads: true,
        awaitExit: true,
      })
      .pipe(Effect.mapError(failedError));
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

    let reusable = true;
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
      ).pipe(withDeadline);

    return { turn, reusable: () => reusable } satisfies ProviderFrontModelSession;
  });

  const frontModel: ProviderFrontModel = {
    model: FRONT_MODEL_SLUG,
    authorize: Effect.fn("ClaudeFrontModel.authorize")(
      function* ({ dispatch }) {
        // Claude loads managed-mcp.json in place of all other MCP config and refuses strict mode.
        if (yield* hasClaudeManagedMcpConfig()) return { unavailable: "policy-blocked" } as const;
        const routeEnv = yield* resolveClaudeFrontModelRoute(input.config, input.processEnv);
        if (routeEnv === undefined) return { unavailable: "not-configured" } as const;
        if (dispatch && !(yield* runnable(routeEnv))) {
          return { unavailable: "not-configured" } as const;
        }
        return {
          destination: routeEnv.destination,
          label: `${input.displayName ?? "Claude"} (${new URL(routeEnv.destination).host})`,
          launch: launchFingerprint([input.config.binaryPath, Object.entries(routeEnv.env).sort()]),
          open: ({ threadId, system }) => openSession(routeEnv, threadId, system),
        } satisfies FrontModelRoute;
      },
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
  };
  return frontModel;
});
