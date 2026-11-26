import type { ThreadId } from "@t3tools/contracts";
import {
  FrontModelError,
  type FrontModelRoute,
  pickFrontModelProcessEnv,
  type ProviderFrontModel,
  type ProviderFrontModelSession,
} from "@t3tools/provider-core/server/frontModel";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as CodexClient from "effect-codex-app-server/client";
import type * as CodexError from "effect-codex-app-server/errors";
import type * as CodexProtocol from "effect-codex-app-server/protocol";

import { makeCodexAppServerSpawnCommand } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { FRONT_MODEL_TURN_DEADLINE } from "../../textGeneration/textGeneratorDrivers.ts";
import { codexAppServerArgs } from "../codexLaunchArgs.ts";
import { buildCodexInitializeParams, codexAppServerEnvironment } from "../CodexProvider.ts";
import {
  type CodexRateLimitSnapshot,
  codexRateLimitsToUpdate,
  mergeCodexRateLimits,
} from "../codexUsageLimits.ts";

// The first CLI the isolation below was probed against.
const CODEX_FRONT_MODEL_MIN_VERSION = "0.171.0";
const FRONT_MODEL_SLUG = "gpt-6-luna";
const CHATGPT_ORIGIN = "https://chatgpt.com";

// What Codex turns off for its own title threads, plus plugins, sleep and the REPL.
const OFF = [
  "features.apps",
  "features.plugins",
  "features.remote_plugin",
  "features.code_mode",
  "features.code_mode_only",
  "features.context_management",
  "features.current_time_reminder",
  "features.deferred_executor",
  "features.enable_fanout",
  "features.goals",
  "features.hooks",
  "features.image_generation",
  "features.memories",
  "features.multi_agent",
  "features.multi_agent_v2",
  "features.request_permissions_tool",
  "features.shell_snapshot",
  "features.shell_tool",
  "features.standalone_web_search",
  "features.token_budget",
  "features.tool_search",
  "features.tool_suggest",
  "features.unified_exec",
  "features.view_image",
  "features.sleep_tool",
  "features.js_repl",
  "features.default_mode_request_user_input",
  "cloud.skills.enabled",
  "skills.include_instructions",
  "include_permissions_instructions",
  "include_apps_instructions",
  "include_collaboration_mode_instructions",
  "include_environment_context",
  "tools.experimental_request_user_input.enabled",
  "tools.update_plan.enabled",
] as const;
// `config/read` does not report these.
const UNREPORTED: ReadonlySet<string> = new Set([
  "tools.experimental_request_user_input.enabled",
  "tools.update_plan.enabled",
]);

const pins = (catalog: string): ReadonlyArray<readonly [string, unknown]> => [
  ["model_provider", "openai"],
  ["chatgpt_base_url", `${CHATGPT_ORIGIN}/backend-api/`],
  ["model_catalog_json", catalog],
  ["web_search", "disabled"],
  ["project_doc_max_bytes", 0],
  ...OFF.map((key) => [key, false] as const),
];

/** The app-server's whole argv after the binary; no user launch args reach it. */
export const codexFrontModelArgs = (catalog: string) => [
  ...codexAppServerArgs(undefined),
  ...pins(catalog).flatMap(([key, value]) => ["-c", `${key}=${JSON.stringify(value)}`]),
];

/**
 * The app-server's only model. Luna's bundled entry turns on code mode and sub-agents, whose
 * tools no config key removes; this one gives it none.
 */
const lunaCatalog = (system: string) => ({
  models: [
    {
      slug: FRONT_MODEL_SLUG,
      display_name: "GPT-6 Luna",
      base_instructions: system,
      supported_reasoning_levels: [{ effort: "low", description: "Low" }],
      shell_type: "unified_exec",
      visibility: "list",
      supported_in_api: true,
      priority: 0,
      support_verbosity: true,
      default_verbosity: "low",
      default_reasoning_summary: "none",
      truncation_policy: { mode: "tokens", limit: 10_000 },
      experimental_supported_tools: [],
      context_window: 272_000,
      input_modalities: ["text"],
    },
  ],
});

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const at = (value: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>((current, key) => (isRecord(current) ? current[key] : undefined), value);

// Anything else a turn starts (a tool, a sub-agent) means the isolation failed.
const QUIET_ITEMS: ReadonlySet<unknown> = new Set(["userMessage", "agentMessage", "reasoning"]);
type ServerMessage =
  | CodexProtocol.CodexAppServerIncomingNotification
  | CodexProtocol.CodexAppServerIncomingRequest;
const trips = (message: ServerMessage) =>
  "id" in message ||
  message.method === "mcpServer/startupStatus/updated" ||
  (message.method === "item/started" && !QUIET_ITEMS.has(at(message.params, "item.type")));
const RELAYED: ReadonlySet<string> = new Set([
  "item/started",
  "item/agentMessage/delta",
  "turn/completed",
]);
const EXITED: ServerMessage = { method: "" };

/** Why a `turn/completed` did not end clean. */
const turnFailure = (turn: unknown, spoke: boolean): FrontModelError["reason"] | undefined => {
  const status = at(turn, "status");
  if (status === "completed") return spoke ? undefined : "incomplete";
  if (status !== "failed") return "failed";
  const info = at(turn, "error.codexErrorInfo");
  const code = typeof info === "string" ? info : isRecord(info) ? Object.keys(info)[0] : undefined;
  const http = isRecord(info) ? at(Object.values(info)[0], "httpStatusCode") : undefined;
  if (code === "usageLimitExceeded") return "usage-limit";
  if (code === "unauthorized" || http === 401 || http === 403) return "auth-failed";
  if (code === "rateLimitExceeded" || http === 429) return "rate-limited";
  return "failed";
};

export interface CodexFrontModelInput {
  readonly displayName: string | undefined;
  readonly binaryPath: string;
  readonly homePath: string; // resolved; empty for Codex's default home
  readonly processEnv: NodeJS.ProcessEnv;
  readonly stateDir: string;
  readonly snapshot: Pick<ManagedServerProvider, "getSnapshot" | "applyUsageLimits">;
}

/** The app-server's whole environment: process values, the home and the originator. */
const codexFrontModelEnv = (
  input: Pick<CodexFrontModelInput, "homePath" | "processEnv">,
): Readonly<Record<string, string>> => {
  const env = pickFrontModelProcessEnv(input.processEnv);
  for (const [name, value] of Object.entries(codexAppServerEnvironment(undefined))) {
    if (value !== undefined) env[name] = value;
  }
  if (input.homePath !== "") env.CODEX_HOME = input.homePath;
  return env;
};

/** An unmanaged Codex instance's warm, isolated front model on its ChatGPT sign-in. */
export const makeCodexFrontModel = Effect.fn("makeCodexFrontModel")(function* (
  input: CodexFrontModelInput,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Retiring the instance closes this scope, and with it every app-server it started.
  const instanceScope = yield* Effect.scope;
  const cwd = path.join(input.stateDir, "voice-front");
  const env = codexFrontModelEnv(input);
  const failedError = () => new FrontModelError({ reason: "failed" });
  // A route or isolation that does not read back as pinned; Retry cannot fix it.
  const unverified = () => new FrontModelError({ reason: "policy-blocked" });

  const openSession = Effect.fnUntraced(
    function* (system: string) {
      const processScope = yield* Scope.fork(instanceScope);
      yield* Effect.addFinalizer(() => Scope.close(processScope, Exit.void));
      // The app-server's own catalog, removed once it has exited.
      const catalog = yield* fileSystem.makeDirectory(cwd, { recursive: true }).pipe(
        Effect.andThen(fileSystem.makeTempDirectoryScoped({ directory: cwd, prefix: "session-" })),
        Scope.provide(processScope),
        Effect.map((directory) => path.join(directory, "codex-models.json")),
        Effect.tap((file) =>
          encodeJson(lunaCatalog(system)).pipe(
            Effect.flatMap((text) => fileSystem.writeFileString(file, text)),
          ),
        ),
        Effect.mapError(failedError),
      );
      let clean = true;
      let tripped = false;
      const trip = Effect.sync(() => {
        tripped = true;
      });
      yield* Scope.addFinalizer(processScope, trip);
      const frames = yield* Queue.unbounded<ServerMessage>();
      const observe = (message: ServerMessage) =>
        trips(message)
          ? trip.pipe(Effect.andThen(Queue.offer(frames, message)), Effect.asVoid)
          : RELAYED.has(message.method)
            ? Queue.offer(frames, message).pipe(Effect.asVoid)
            : Effect.void;

      const command = yield* makeCodexAppServerSpawnCommand({
        command: input.binaryPath || "codex",
        args: codexFrontModelArgs(catalog),
        cwd,
        env,
        extendEnv: false,
      });
      const handle = yield* spawner
        .spawn(command)
        .pipe(Scope.provide(processScope), Effect.mapError(failedError));
      const client = Context.get(
        yield* Layer.build(
          CodexClient.layerChildProcess(handle, { onServerMessage: observe }),
        ).pipe(Scope.provide(processScope)),
        CodexClient.CodexAppServerClient,
      );
      yield* client.awaitTermination.pipe(
        Effect.ignore,
        Effect.andThen(trip),
        Effect.andThen(Queue.offer(frames, EXITED)),
        Effect.forkIn(processScope),
      );
      // Applied as they arrive, so a window spent during startup or standby is seen at the next check.
      let rateLimits: CodexRateLimitSnapshot | undefined;
      yield* client.handleServerNotification("account/rateLimits/updated", (payload) =>
        Effect.gen(function* () {
          const previous = rateLimits;
          rateLimits = mergeCodexRateLimits(previous, payload.rateLimits);
          const update = codexRateLimitsToUpdate(payload.rateLimits, previous);
          if (update === undefined) return;
          yield* input.snapshot.applyUsageLimits({
            ...update,
            checkedAt: DateTime.formatIso(yield* DateTime.now),
          });
        }),
      );
      const rpc = (method: string, params: unknown) =>
        client.raw.request(method, params).pipe(Effect.mapError(failedError));

      const startThread = Effect.gen(function* () {
        const config = at(yield* rpc("config/read", { cwd }), "config");
        const pinned = pins(catalog).every(
          ([key, value]) => UNREPORTED.has(key) || at(config, key) === value,
        );
        if (!pinned || at(config, "openai_base_url") != null) return yield* unverified();
        const configured = at(config, "mcp_servers");
        const servers = isRecord(configured) ? Object.keys(configured) : [];
        const started = yield* rpc("thread/start", {
          model: FRONT_MODEL_SLUG,
          cwd,
          ephemeral: true,
          sandbox: "read-only",
          approvalPolicy: "never",
          baseInstructions: system,
          developerInstructions: "",
          config: {
            mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])),
          },
        });
        const threadId = at(started, "thread.id");
        const isolated =
          typeof threadId === "string" &&
          at(started, "thread.ephemeral") === true &&
          at(started, "model") === FRONT_MODEL_SLUG &&
          at(started, "modelProvider") === "openai" &&
          at(started, "sandbox.type") === "readOnly" &&
          at(started, "sandbox.networkAccess") !== true &&
          at(started, "approvalPolicy") === "never" &&
          at(started, "cwd") === cwd;
        if (!isolated) return yield* unverified();
        // A server added since that read has already started, and Codex can report it only after
        // a turn is sent; the thread's own MCP runtime must read back all disabled first.
        let cursor: unknown = null;
        do {
          const page = yield* rpc("mcpServerStatus/list", {
            threadId,
            detail: "toolsAndAuthOnly",
            cursor,
          });
          const listed = at(page, "data");
          if (
            !Array.isArray(listed) ||
            listed.some((server) => at(server, "runtimeStatus") !== "disabled")
          )
            return yield* unverified();
          cursor = at(page, "nextCursor") ?? null;
        } while (cursor !== null);
        return threadId;
      });

      yield* client
        .request("initialize", buildCodexInitializeParams())
        .pipe(
          Effect.andThen(client.notify("initialized", undefined)),
          Effect.mapError(failedError),
        );
      // Codex reloads auth in-process, so the destination is read again before every turn.
      const verifyAccount = Effect.gen(function* () {
        const account = yield* rpc("account/read", { refreshWorkspaceMetadata: true });
        if (at(account, "account") == null) {
          return yield* new FrontModelError({ reason: "auth-failed" });
        }
        // The origin this sign-in's requests go to; a workspace or FedRAMP account can route elsewhere.
        const backend = at(account, "workspaceRouting.backendOrigin");
        if (
          at(account, "account.type") !== "chatgpt" ||
          typeof backend !== "string" ||
          URL.parse(backend)?.origin !== CHATGPT_ORIGIN
        ) {
          return yield* unverified();
        }
      });
      yield* verifyAccount;
      let thread = yield* Deferred.make<string, FrontModelError>();
      yield* Deferred.succeed(thread, yield* startThread);

      // Frames of the unsubscribed thread are dropped by id; `thread_unload_delay_secs=0` frees it.
      const rotate = (previous: string) =>
        rpc("thread/unsubscribe", { threadId: previous }).pipe(
          Effect.filterOrFail((answer) => at(answer, "status") === "unsubscribed", failedError),
          Effect.andThen(startThread),
          Effect.tapError(() => trip),
        );

      const turn: ProviderFrontModelSession["turn"] = ({ message, guard }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            // Reused only once this turn ends clean.
            clean = false;
            const threadId = yield* Deferred.await(thread);
            if (tripped) return yield* failedError();
            yield* verifyAccount;
            const turnScope = yield* Effect.scope;
            let handOff:
              | Exit.Exit<Effect.Effect<unknown, CodexError.CodexAppServerError>, unknown>
              | undefined;
            yield* guard(
              client.raw
                .send("turn/start", {
                  threadId,
                  input: [{ type: "text", text: message, text_elements: [] }],
                  effort: "low",
                  summary: "none",
                })
                .pipe(
                  Scope.provide(turnScope),
                  Effect.exit,
                  Effect.map((exit) => {
                    handOff = exit;
                  }),
                ),
            );
            if (handOff === undefined || Exit.isFailure(handOff)) return yield* failedError();
            // Awaited outside the guard, so a slow answer never holds the settings.
            yield* handOff.value.pipe(Effect.mapError(failedError));
            const speaking = new Set<unknown>();
            let done = false;
            const pull: Effect.Effect<string, FrontModelError | Cause.Done> = Effect.gen(
              function* () {
                while (!done) {
                  const frame = yield* Queue.take(frames);
                  if (frame === EXITED || trips(frame)) return yield* failedError();
                  if (at(frame.params, "threadId") !== threadId) continue;
                  if (frame.method === "item/started") {
                    // Commentary and partial answers are working notes: never spoken, parsed or kept.
                    if (
                      at(frame.params, "item.type") === "agentMessage" &&
                      at(frame.params, "item.phase") === "final_answer"
                    )
                      speaking.add(at(frame.params, "item.id"));
                  } else if (frame.method === "item/agentMessage/delta") {
                    const delta = at(frame.params, "delta");
                    if (
                      speaking.has(at(frame.params, "itemId")) &&
                      typeof delta === "string" &&
                      delta !== ""
                    )
                      return delta;
                  } else if (frame.method === "turn/completed") {
                    done = true;
                    const failure = turnFailure(at(frame.params, "turn"), speaking.size > 0);
                    if (failure !== undefined)
                      return yield* new FrontModelError({ reason: failure });
                    clean = true;
                    // The reply settles now; the next turn waits for its thread.
                    thread = yield* Deferred.make<string, FrontModelError>();
                    yield* rotate(threadId).pipe(
                      Effect.exit,
                      Effect.flatMap((exit) => Deferred.done(thread, exit)),
                      Effect.forkIn(processScope),
                    );
                  }
                }
                return yield* Cause.done();
              },
            );
            return Stream.fromEffectRepeat(pull);
          }),
        );

      return { turn, reusable: () => clean && !tripped } satisfies ProviderFrontModelSession;
    },
    (effect) =>
      Effect.timeoutOrElse(effect, {
        duration: FRONT_MODEL_TURN_DEADLINE,
        orElse: () => Effect.fail(new FrontModelError({ reason: "timeout" })),
      }),
  );

  const spawned = [input.binaryPath, ...Object.entries(env).sort().flat()];
  const frontModel: ProviderFrontModel = {
    model: FRONT_MODEL_SLUG,
    authorize: () =>
      input.snapshot.getSnapshot.pipe(
        Effect.map((snapshot) => {
          // API keys and custom endpoints bill an API account, not the subscription.
          const runnable =
            snapshot.installed &&
            snapshot.version !== null &&
            compareSemverVersions(snapshot.version, CODEX_FRONT_MODEL_MIN_VERSION) >= 0 &&
            snapshot.auth.type === "chatgpt" &&
            snapshot.auth.endpoint === undefined &&
            snapshot.models.some(({ slug, isCustom }) => slug === FRONT_MODEL_SLUG && !isCustom);
          if (!runnable) return { unavailable: "not-configured" } as const;
          return {
            destination: CHATGPT_ORIGIN,
            label: `${input.displayName ?? "Codex"} (${new URL(CHATGPT_ORIGIN).host})`,
            // No part can hold NUL, so the key is unambiguous. The sign-in lives in auth.json, not
            // the environment; that file's watch refreshes this snapshot.
            launch: [...spawned, snapshot.auth.email ?? "", snapshot.auth.workspaceId ?? ""].join(
              "\0",
            ),
            open: ({ system }: { readonly threadId: ThreadId; readonly system: string }) =>
              openSession(system),
          } satisfies FrontModelRoute;
        }),
      ),
  };
  return frontModel;
});
