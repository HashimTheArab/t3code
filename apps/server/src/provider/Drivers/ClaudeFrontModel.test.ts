import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type ProviderInstanceEnvironment, ThreadId } from "@t3tools/contracts";
import type {
  FrontModelError,
  FrontModelRoute,
  ProviderFrontModel,
  ProviderFrontModelSession,
} from "@t3tools/provider-core/server/frontModel";
import type { EventNdjsonLogger } from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { ClaudeAgentSdkQueryRunner } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { parseClaudeProbeRoute } from "../ClaudeProvider.ts";
import { mergeClaudeProcessEnvironment } from "./ClaudeHome.ts";
import { claudeFrontModelEnv } from "./ClaudeFrontModel.ts";
import {
  claudeFrames,
  type FakeClaudeCli,
  layerRunnerOverFakeCli,
  makeFakeClaudeCli,
  makeTestClaudeInstance,
  NO_MANAGED_HOOKS,
  readyClaudeSnapshot,
} from "./ClaudeFrontModel.testkit.ts";

const THREAD = ThreadId.make("thread-voice");
const SYSTEM = "F4 front-model prompt";

interface Setup {
  readonly cli: FakeClaudeCli;
  readonly stateDir: string;
  readonly homePath: string;
}

const withCli = <A, E>(
  test: (
    setup: Setup,
  ) => Effect.Effect<
    A,
    E,
    Scope.Scope | FileSystem.FileSystem | Path.Path | ClaudeAgentSdkQueryRunner
  >,
  native?: EventNdjsonLogger,
) =>
  Effect.gen(function* () {
    const cli = yield* makeFakeClaudeCli();
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-voice-state-" });
    const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-voice-home-" });
    return yield* test({ cli, stateDir, homePath }).pipe(
      Effect.provide(layerRunnerOverFakeCli(cli, native)),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const routeOf = (frontModel: ProviderFrontModel) =>
  frontModel.authorize().pipe(
    Effect.filterOrElse(
      (route): route is FrontModelRoute => "open" in route,
      (refused) => Effect.die(refused.unavailable),
    ),
  );

const refusalOf = (frontModel: ProviderFrontModel) =>
  frontModel.authorize().pipe(Effect.map((route) => ("open" in route ? "ok" : route.unavailable)));

const openSession = (route: FrontModelRoute) => route.open({ threadId: THREAD, system: SYSTEM });

/** One turn's deltas into a queue, so the test sees each as it lands. */
const runTurn = (session: ProviderFrontModelSession, message: string) =>
  Effect.gen(function* () {
    const deltas = yield* Queue.unbounded<string>();
    const fiber = yield* session.turn({ message, guard: (send) => send }).pipe(
      Stream.runForEach((delta) => Queue.offer(deltas, delta)),
      Effect.forkScoped,
    );
    return { next: Queue.take(deltas), done: Fiber.await(fiber) };
  });

const failureOf = (exit: Exit.Exit<unknown, FrontModelError>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.reason : "ok";

const writeSettings = (homePath: string, settings: object) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.writeFileString(
      path.join(homePath, "settings.json"),
      JSON.stringify(settings),
    );
  });

const instanceEnv = (entries: Record<string, string>): ProviderInstanceEnvironment =>
  Object.entries(entries).map(([name, value]) => ({ name, value, sensitive: false }));

describe("Claude front model session", () => {
  it.effect(
    "one isolated CLI serves several turns, each delta before the CLI writes the next",
    () =>
      withCli(({ cli, stateDir, homePath }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const { instance } = yield* makeTestClaudeInstance({ stateDir, homePath });
          const session = yield* openSession(yield* routeOf(instance.frontModel));
          for (const message of ["status?", "run the tests", "thanks"]) {
            const reply = yield* runTurn(session, message);
            const turn = yield* cli.nextTurn;
            assert.strictEqual(turn.content, message);
            assert.isTrue(turn.composed, "model-bound text is delivered as written");
            turn.child.write(claudeFrames.text("Sure, "));
            assert.strictEqual(yield* reply.next, "Sure, ");
            turn.child.write(claudeFrames.text("on it."));
            assert.strictEqual(yield* reply.next, "on it.");
            turn.child.write(claudeFrames.result());
            assert.isTrue(Exit.isSuccess(yield* reply.done));
            assert.isTrue(session.reusable());
          }
          assert.strictEqual(cli.children.length, 1);
          // Each clean turn is followed by `/clear`, the only frame sent without `client_composed`.
          assert.strictEqual(cli.clears.length, 3);

          const [child] = cli.children;
          const args = child!.options.args;
          for (const flag of [
            "--setting-sources=",
            "--tools=",
            "--strict-mcp-config",
            "--no-session-persistence",
            "--permission-mode=dontAsk",
            "--include-partial-messages",
            "--model=claude-haiku-5-5",
          ]) {
            assert.include(args, flag);
          }
          assert.isFalse(args.some((arg) => arg.startsWith("--mcp-config")));
          assert.isFalse(args.some((arg) => arg.startsWith("--resume")));
          const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
          assert.deepStrictEqual(settings, { autoMemoryEnabled: false, disableAllHooks: true });
          assert.strictEqual(child!.options.cwd, path.join(stateDir, "voice-front"));
          const init = child!.controls.find((control) => control.subtype === "initialize");
          assert.deepStrictEqual(init?.systemPrompt, [SYSTEM]);
          assert.isUndefined(init?.hooks);
          assert.deepStrictEqual(
            yield* (yield* FileSystem.FileSystem).readDirectory(child!.options.cwd!),
            [],
          );
        }),
      ),
  );

  it.effect(
    "a reply that does not end clean fails its turn, keeps the CLI unreused and sends no /clear",
    () =>
      withCli(({ cli, stateDir, homePath }) =>
        Effect.gen(function* () {
          const { instance } = yield* makeTestClaudeInstance({ stateDir, homePath });
          const route = yield* routeOf(instance.frontModel);
          const endings = [
            [claudeFrames.result({ is_error: true }), "failed"],
            [claudeFrames.result({ api_error_status: 529 }), "rate-limited"],
            [claudeFrames.result({ terminal_reason: "aborted_streaming" }), "failed"],
            [claudeFrames.result({ stop_reason: "refusal" }), "incomplete"],
            [claudeFrames.result({ subtype: "error_during_execution", errors: [] }), "failed"],
          ] as const;
          for (const [result, reason] of endings) {
            const scope = yield* Scope.make();
            const session = yield* openSession(route).pipe(Scope.provide(scope));
            const reply = yield* runTurn(session, "push it");
            const turn = yield* cli.nextTurn;
            turn.child.write(claudeFrames.text("Pushing. <send/>"));
            yield* reply.next;
            turn.child.write(result);
            assert.strictEqual(failureOf(yield* reply.done), reason);
            assert.isFalse(session.reusable());
            yield* Scope.close(scope, Exit.void);
          }
          assert.strictEqual(cli.clears.length, 0);
        }),
      ),
  );

  it.effect(
    "quota and sign-in failures report usage-limit or auth-failed; overage still completes",
    () =>
      withCli(({ cli, stateDir, homePath }) =>
        Effect.gen(function* () {
          const { instance, snapshot } = yield* makeTestClaudeInstance({ stateDir, homePath });
          const route = yield* routeOf(instance.frontModel);
          const session = yield* openSession(route);
          const rejected = {
            status: "rejected",
            rateLimitType: "five_hour",
            utilization: 1,
            resetsAt: 4_102_444_800,
          };

          const blocked = yield* runTurn(session, "one");
          let turn = yield* cli.nextTurn;
          turn.child.write(claudeFrames.rateLimit(rejected));
          turn.child.write(claudeFrames.result({ is_error: true, api_error_status: 429 }));
          assert.strictEqual(failureOf(yield* blocked.done), "usage-limit");
          const windows = (yield* Ref.get(snapshot)).usageLimits?.windows ?? [];
          assert.deepInclude(
            windows.map(({ id, usedPercent }) => ({ id, usedPercent })),
            { id: "five_hour", usedPercent: 100 },
          );

          // The CLI throttles repeated events: the rejection can come only on the assistant frame.
          const fresh = yield* openSession(route);
          const throttled = yield* runTurn(fresh, "two");
          turn = yield* cli.nextTurn;
          turn.child.write(
            claudeFrames.assistant({
              error: "rate_limit",
              api_error_params: {
                rate_limit_info: { status: "rejected", rateLimitType: "five_hour" },
              },
            }),
          );
          turn.child.write(claudeFrames.result({ is_error: true, api_error_status: 429 }));
          assert.strictEqual(failureOf(yield* throttled.done), "usage-limit");

          const overage = yield* openSession(route);
          const spending = yield* runTurn(overage, "three");
          turn = yield* cli.nextTurn;
          turn.child.write(claudeFrames.rateLimit({ ...rejected, overageStatus: "allowed" }));
          turn.child.write(claudeFrames.text("Okay."));
          assert.strictEqual(yield* spending.next, "Okay.");
          turn.child.write(claudeFrames.result());
          assert.isTrue(Exit.isSuccess(yield* spending.done));

          const signedOut = yield* openSession(route);
          const auth = yield* runTurn(signedOut, "four");
          turn = yield* cli.nextTurn;
          turn.child.write(claudeFrames.assistant({ error: "authentication_failed" }));
          turn.child.write(claudeFrames.result({ is_error: true, api_error_status: 401 }));
          assert.strictEqual(failureOf(yield* auth.done), "auth-failed");
        }),
      ),
  );

  it.effect("closing the session returns only after the CLI exited", () =>
    withCli(({ cli, stateDir, homePath }) =>
      Effect.gen(function* () {
        const { instance } = yield* makeTestClaudeInstance({ stateDir, homePath });
        const scope = yield* Scope.make();
        yield* openSession(yield* routeOf(instance.frontModel)).pipe(Scope.provide(scope));
        cli.holdExits();
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        assert.isUndefined(closing.pollUnsafe());
        assert.isFalse(cli.children[0]!.exited);
        cli.releaseExits();
        yield* Fiber.join(closing);
        assert.isTrue(cli.children[0]!.exited);
      }),
    ),
  );

  it.effect(
    "CLAUDE.md, memory, hooks and project settings on disk reach neither the CLI's launch nor its turns, and nothing lands in projects",
    () =>
      withCli(({ cli, stateDir, homePath }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const hook = { hooks: [{ type: "command", command: "echo SENTINEL-HOOK" }] };
          const projects = path.join(homePath, "projects");
          const memory = path.join(projects, "-voice-front", "memory");
          yield* fileSystem.makeDirectory(memory, { recursive: true });
          yield* fileSystem.makeDirectory(path.join(stateDir, ".claude"), { recursive: true });
          yield* fileSystem.writeFileString(path.join(memory, "MEMORY.md"), "SENTINEL-MEMORY");
          yield* fileSystem.writeFileString(path.join(homePath, "CLAUDE.md"), "SENTINEL-HOME");
          yield* fileSystem.writeFileString(path.join(stateDir, "CLAUDE.md"), "SENTINEL-STATE");
          yield* fileSystem.writeFileString(
            path.join(stateDir, ".claude", "settings.json"),
            JSON.stringify({ hooks: { UserPromptSubmit: [hook] } }),
          );
          yield* fileSystem.writeFileString(
            path.join(stateDir, ".mcp.json"),
            JSON.stringify({ mcpServers: { sentinel: { command: "SENTINEL-MCP" } } }),
          );
          yield* writeSettings(homePath, {
            hooks: { UserPromptSubmit: [hook], SessionStart: [hook] },
            enabledPlugins: { "SENTINEL-PLUGIN@market": true },
            env: { CLAUDE_CODE_OAUTH_TOKEN: "oauth", SENTINEL_ENV: "SENTINEL-ENV" },
          });
          const before = yield* fileSystem.readDirectory(projects, { recursive: true });

          const { instance } = yield* makeTestClaudeInstance({ stateDir, homePath });
          const session = yield* openSession(yield* routeOf(instance.frontModel));
          const reply = yield* runTurn(session, "status?");
          const turn = yield* cli.nextTurn;
          turn.child.write(claudeFrames.text("Fine."));
          yield* reply.next;
          turn.child.write(claudeFrames.result());
          yield* reply.done;

          const [child] = cli.children;
          const sent = JSON.stringify([child!.options, child!.controls, turn.content]);
          assert.notInclude(sent, "SENTINEL");
          assert.strictEqual(child!.options.env.CLAUDE_CODE_OAUTH_TOKEN, "oauth");
          const init = child!.controls.find((control) => control.subtype === "initialize");
          assert.isUndefined(init?.hooks);
          assert.deepStrictEqual(init?.systemPrompt, [SYSTEM]);
          assert.deepStrictEqual(
            yield* fileSystem.readDirectory(projects, { recursive: true }),
            before,
          );
        }),
      ),
  );

  it.effect("a managed hook that could read the user's words refuses the session", () =>
    withCli(({ cli, stateDir, homePath }) =>
      Effect.gen(function* () {
        const { instance } = yield* makeTestClaudeInstance({ stateDir, homePath });
        const route = yield* routeOf(instance.frontModel);
        const policy = NO_MANAGED_HOOKS.policy;
        const listings = [
          [{ ...NO_MANAGED_HOOKS, policy: { ...policy, policyHookCount: 1 } }, "policy-blocked"],
          [
            { ...NO_MANAGED_HOOKS, policy: { ...policy, policyUnreadable: true } },
            "policy-blocked",
          ],
          [
            { ...NO_MANAGED_HOOKS, hooks: [{ event: "UserPromptSubmit", source: "pluginHook" }] },
            "policy-blocked",
          ],
          [{ hooks: "unexpected" }, "policy-blocked"],
          [
            {
              ...NO_MANAGED_HOOKS,
              policy: { ...policy, disabledByPolicy: true, policyHookCount: 2 },
            },
            "ok",
          ],
          [NO_MANAGED_HOOKS, "ok"],
        ] as const;
        for (const [listing, outcome] of listings) {
          cli.hooksListing = listing;
          const scope = yield* Scope.make();
          const opened = yield* openSession(route).pipe(Scope.provide(scope), Effect.exit);
          yield* Scope.close(scope, Exit.void);
          assert.strictEqual(failureOf(opened), outcome);
        }
        assert.strictEqual(yield* cli.pendingTurns, 0);
        assert.isTrue(cli.children.every((child) => child.exited));
      }),
    ),
  );

  it.effect("a CLI that never answers the hooks check fails the open and is stopped", () =>
    withCli(({ cli, stateDir, homePath }) =>
      Effect.gen(function* () {
        const { instance } = yield* makeTestClaudeInstance({ stateDir, homePath });
        const route = yield* routeOf(instance.frontModel);
        cli.hooksListing = null;
        const scope = yield* Scope.make();
        const opening = yield* openSession(route).pipe(
          Scope.provide(scope),
          Effect.exit,
          Effect.forkScoped,
        );
        const child = yield* cli.nextUnanswered;
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual(failureOf(yield* Fiber.join(opening)), "failed");
        yield* Scope.close(scope, Exit.void);
        assert.isTrue(child.exited);
        assert.strictEqual(yield* cli.pendingTurns, 0);
      }),
    ),
  );

  it.effect("a CLI that fails to start ends its session without waiting for an exit", () =>
    withCli(({ cli, stateDir, homePath }) =>
      Effect.gen(function* () {
        const { instance } = yield* makeTestClaudeInstance({ stateDir, homePath });
        const route = yield* routeOf(instance.frontModel);
        cli.failSpawns = true;
        const scope = yield* Scope.make();
        const opened = yield* openSession(route).pipe(Scope.provide(scope), Effect.exit);
        yield* Scope.close(scope, Exit.void);
        assert.strictEqual(failureOf(opened), "failed");
      }),
    ),
  );

  it.effect("the user's words and the replies never reach the provider log", () => {
    const logged: Array<unknown> = [];
    const native: EventNdjsonLogger = {
      filePath: "native.ndjson",
      write: (event) => Effect.sync(() => void logged.push(event)),
      close: () => Effect.void,
    };
    return withCli(
      ({ cli, stateDir, homePath }) =>
        Effect.gen(function* () {
          const { instance } = yield* makeTestClaudeInstance({ stateDir, homePath });
          const session = yield* openSession(yield* routeOf(instance.frontModel));
          const reply = yield* runTurn(session, "my secret plan");
          const turn = yield* cli.nextTurn;
          turn.child.write(claudeFrames.text("Noted."));
          yield* reply.next;
          turn.child.write(claudeFrames.result());
          yield* reply.done;
          assert.deepStrictEqual(logged, []);
        }),
      native,
    );
  });
});

describe("Claude front model eligibility", () => {
  it.effect(
    "a managed MCP file, an old CLI, an unreported Haiku or a non-subscription sign-in spawn nothing",
    () =>
      withCli(({ cli, stateDir, homePath }) =>
        Effect.gen(function* () {
          const refusal = (options: Partial<Parameters<typeof makeTestClaudeInstance>[0]>) =>
            makeTestClaudeInstance({ stateDir, homePath, ...options }).pipe(
              Effect.flatMap(({ instance }) => refusalOf(instance.frontModel)),
            );
          const snapshot = (overrides: Parameters<typeof readyClaudeSnapshot>[0]) =>
            Ref.make(readyClaudeSnapshot(overrides));

          assert.strictEqual(yield* refusal({}), "ok");
          assert.strictEqual(
            yield* refusal({ snapshot: yield* snapshot({ version: "2.1.300" }) }),
            "update-required",
          );
          // Haiku stays in the bundled catalog, but this instance's probe never reported it.
          assert.strictEqual(yield* refusal({ probedModels: [] }), "model-missing");
          assert.strictEqual(yield* refusal({ probedModels: undefined }), "model-missing");
          for (const [type, code] of [
            ["apiKey", "claude-api-key"],
            ["bedrock", "cloud-account"],
            // No custom endpoint in this home's settings or process to confirm.
            ["customEndpoint", "endpoint-unconfirmed"],
            [undefined, "not-configured"],
          ] as const) {
            assert.strictEqual(
              yield* refusal({
                snapshot: yield* snapshot({
                  auth: { status: "authenticated", ...(type === undefined ? {} : { type }) },
                }),
              }),
              code,
            );
          }
          assert.strictEqual(yield* refusal({ probe: { apiProvider: "vertex" } }), "cloud-account");
          // Known from the probe's managed settings, before any CLI starts.
          assert.strictEqual(yield* refusal({ probe: { managedReroute: true } }), "policy-blocked");
          const managed = yield* refusal({}).pipe(
            Effect.provideServiceEffect(
              FileSystem.FileSystem,
              Effect.map(FileSystem.FileSystem, (fileSystem) => ({
                ...fileSystem,
                exists: (path: string) =>
                  path.endsWith("managed-mcp.json")
                    ? Effect.succeed(true)
                    : fileSystem.exists(path),
              })),
            ),
          );
          assert.strictEqual(managed, "policy-blocked");
          assert.strictEqual(cli.children.length, 0);
        }),
      ),
  );
});

const PROXY = "http://127.0.0.1:8317";
const endpointSnapshot = () =>
  Ref.make(
    readyClaudeSnapshot({
      auth: { status: "authenticated", type: "customEndpoint", endpoint: PROXY },
    }),
  );

describe("Claude front model on a custom endpoint", () => {
  it.effect(
    "is offered at the endpoint's origin, and its CLI gets only the base URL and token as credentials",
    () =>
      withCli(({ cli, stateDir, homePath }) =>
        Effect.gen(function* () {
          yield* writeSettings(homePath, {
            env: { ANTHROPIC_BASE_URL: `${PROXY}/`, ANTHROPIC_AUTH_TOKEN: "proxy-token" },
          });
          const { instance } = yield* makeTestClaudeInstance({
            stateDir,
            homePath,
            snapshot: yield* endpointSnapshot(),
            processEnv: {
              PATH: "/usr/bin",
              ANTHROPIC_API_KEY: "sk-ant",
              CLAUDE_CODE_OAUTH_TOKEN: "host-oauth",
              CLAUDE_CODE_USE_VERTEX: "1",
            },
            probe: { baseUrl: `${PROXY}/` },
          });
          const route = yield* routeOf(instance.frontModel);
          assert.strictEqual(route.route, "endpoint");
          assert.strictEqual(route.destination, PROXY);
          yield* openSession(route);
          const env = (yield* cli.nextSpawn).options.env;
          assert.strictEqual(env.ANTHROPIC_BASE_URL, `${PROXY}/`);
          assert.strictEqual(env.ANTHROPIC_AUTH_TOKEN, "proxy-token");
          const credentials = Object.keys(env).filter((name) =>
            /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH)/.test(name),
          );
          assert.deepStrictEqual(credentials.toSorted(), [
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
          ]);
        }),
      ),
  );

  it.effect("is refused unless the instance's own probe ran on this exact URL, with a token", () =>
    withCli(({ cli, stateDir, homePath }) =>
      Effect.gen(function* () {
        const refusal = (
          settingsEnv: Record<string, string>,
          probe: Parameters<typeof makeTestClaudeInstance>[0]["probe"],
          processEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" },
        ) =>
          Effect.gen(function* () {
            yield* writeSettings(homePath, { env: settingsEnv });
            const { instance } = yield* makeTestClaudeInstance({
              stateDir,
              homePath,
              snapshot: yield* endpointSnapshot(),
              processEnv,
              probe,
            });
            return yield* refusalOf(instance.frontModel);
          });
        const proxy = { ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_AUTH_TOKEN: "t" };
        assert.strictEqual(yield* refusal(proxy, { baseUrl: PROXY }), "ok");
        // A cached probe for another URL never vouches for this one.
        assert.strictEqual(
          yield* refusal(proxy, { baseUrl: "http://127.0.0.1:9999" }),
          "endpoint-unconfirmed",
        );
        assert.strictEqual(
          yield* refusal({ ANTHROPIC_BASE_URL: PROXY }, { baseUrl: PROXY }),
          "endpoint-token-missing",
        );

        // Settings override the process URL B with A; a settings reply that failed records no
        // URL, so once the override is gone, B is not blessed by that probe.
        const processB = { PATH: "/usr/bin", ANTHROPIC_BASE_URL: "http://b.test" };
        const failedReply = parseClaudeProbeRoute(undefined, processB);
        assert.isUndefined(failedReply.baseUrl);
        assert.strictEqual(
          yield* refusal({ ANTHROPIC_AUTH_TOKEN: "t" }, failedReply, processB),
          "endpoint-unconfirmed",
        );
        assert.strictEqual(
          parseClaudeProbeRoute({ effective: "unreadable" }, processB).baseUrl,
          undefined,
        );
        // A readable reply names the override, and only it.
        const overridden = parseClaudeProbeRoute(
          { effective: { env: { ANTHROPIC_BASE_URL: PROXY } } },
          processB,
        );
        assert.strictEqual(overridden.baseUrl, PROXY);
        assert.strictEqual(
          yield* refusal({ ANTHROPIC_AUTH_TOKEN: "t" }, overridden, processB),
          "endpoint-unconfirmed",
        );
        // A readable reply with no override confirms the spawn's URL.
        assert.strictEqual(
          yield* refusal(
            { ANTHROPIC_AUTH_TOKEN: "t" },
            parseClaudeProbeRoute({ effective: {} }, processB),
            processB,
          ),
          "ok",
        );
        assert.strictEqual(cli.children.length, 0);
      }),
    ),
  );

  it("the probe flags only managed settings that move traffic beyond the endpoint it checks", () => {
    const spawn = { ANTHROPIC_BASE_URL: "http://b.test" };
    const reroute = (source: string, settings: unknown) =>
      parseClaudeProbeRoute({ effective: {}, sources: [{ source, settings }] }, spawn)
        .managedReroute;
    assert.isTrue(reroute("policySettings", { apiKeyHelper: "/bin/key" }));
    assert.isTrue(reroute("managed", { env: { HTTPS_PROXY: "http://proxy.test" } }));
    // The base URL is compared with the launch's own endpoint apart from this flag.
    assert.isFalse(reroute("managed", { env: { ANTHROPIC_BASE_URL: "http://a.test" } }));
    assert.isFalse(reroute("project", { apiKeyHelper: "/bin/key" }));
  });

  it.effect(
    "managed settings that move the route, or a key the launch never gave, refuse before any turn",
    () =>
      withCli(({ cli, stateDir, homePath }) =>
        Effect.gen(function* () {
          yield* writeSettings(homePath, {
            env: { ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_AUTH_TOKEN: "proxy-token" },
          });
          const { instance } = yield* makeTestClaudeInstance({
            stateDir,
            homePath,
            snapshot: yield* endpointSnapshot(),
            probe: { baseUrl: PROXY },
          });
          const route = yield* routeOf(instance.frontModel);
          const cases = [
            [
              { effective: { env: { ANTHROPIC_UNIX_SOCKET: "/tmp/model.sock" } } },
              {},
              "policy-blocked",
            ],
            [
              { effective: { env: { ANTHROPIC_BASE_URL: "https://other.test" } } },
              {},
              "policy-blocked",
            ],
            [{ effective: { env: { ANTHROPIC_API_KEY: "sk-managed" } } }, {}, "policy-blocked"],
            [{ effective: { apiKeyHelper: "/usr/bin/key" } }, {}, "policy-blocked"],
            [{ effective: "unreadable" }, {}, "policy-blocked"],
            [
              { effective: {} },
              { account: { apiKeySource: "ANTHROPIC_API_KEY" } },
              "policy-blocked",
            ],
            [{ effective: {} }, { account: { apiProvider: "vertex" } }, "policy-blocked"],
            // A managed pin of the same endpoint and token is the launch itself.
            [
              {
                effective: {
                  env: { ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_AUTH_TOKEN: "proxy-token" },
                },
              },
              { account: { apiProvider: "firstParty" } },
              "ok",
            ],
          ] as const;
          for (const [settings, initialize, outcome] of cases) {
            cli.settings = settings;
            cli.initialize = initialize;
            const scope = yield* Scope.make();
            const opened = yield* openSession(route).pipe(Scope.provide(scope), Effect.exit);
            yield* Scope.close(scope, Exit.void);
            assert.strictEqual(failureOf(opened), outcome, JSON.stringify(settings));
          }
          assert.strictEqual(yield* cli.pendingTurns, 0);
          assert.isTrue(cli.children.every((child) => child.exited));
        }),
      ),
  );
});

describe("Claude front model spawn environment", () => {
  const spawnEnv = (
    homePath: string,
    host: NodeJS.ProcessEnv,
    instance: Record<string, string> = {},
  ) =>
    mergeClaudeProcessEnvironment({ homePath, enabled: true }, instanceEnv(instance), host).pipe(
      Effect.flatMap((env) => claudeFrontModelEnv({ homePath }, env)),
      Effect.filterOrElse(
        (env) => env !== undefined,
        () => Effect.die("refused"),
      ),
    );
  const withHome = <A, E>(
    test: (
      homePath: string,
    ) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      const homePath = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-voice-route-",
      });
      return yield* test(homePath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

  it.effect(
    "a settings sign-in token is passed explicitly, and nothing else settings or hosts carried",
    () =>
      withHome((homePath) =>
        Effect.gen(function* () {
          yield* writeSettings(homePath, {
            env: {
              CLAUDE_CODE_OAUTH_TOKEN: "settings-oauth",
              ANTHROPIC_BASE_URL: "https://gateway.test/v1",
              ANTHROPIC_AUTH_TOKEN: "gateway-token",
              CLAUDE_CODE_PLUGIN_DIRS: "/plugins/settings",
            },
          });
          const env = yield* spawnEnv(
            homePath,
            {
              PATH: "/usr/bin",
              ANTHROPIC_API_KEY: "sk-ant",
              ANTHROPIC_BASE_URL: "https://api.anthropic.com",
              CLAUDE_CODE_USE_BEDROCK: "1",
              CLAUDE_CODE_PLUGIN_DIRS: "/plugins/host",
              NODE_OPTIONS: "--require x",
            },
            { CLAUDE_CODE_PLUGIN_DIRS: "/plugins/instance", MY_TOOL_TOKEN: "t" },
          );
          assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, "settings-oauth");
          assert.strictEqual(env.CLAUDE_CONFIG_DIR, homePath);
          assert.strictEqual(env.PATH, "/usr/bin");
          for (const name of [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_PLUGIN_DIRS",
            "NODE_OPTIONS",
            "MY_TOOL_TOKEN",
          ]) {
            assert.notProperty(env, name);
          }
        }),
      ),
  );

  it.effect(
    "the config folder reaches the CLI exactly as the probe got it, and a relative one is refused",
    () =>
      withHome((homePath) =>
        Effect.gen(function* () {
          yield* writeSettings(homePath, { env: { CLAUDE_CODE_OAUTH_TOKEN: "settings-oauth" } });
          const inherited = (configDir: string, storeDir = "/keychain/identity") =>
            mergeClaudeProcessEnvironment({ homePath: "", enabled: true }, undefined, {
              PATH: "/usr/bin",
              CLAUDE_CONFIG_DIR: configDir,
              CLAUDE_SECURESTORAGE_CONFIG_DIR: storeDir,
            }).pipe(Effect.flatMap((env) => claudeFrontModelEnv({ homePath: "" }, env)));
          // Claude hashes this exact string, trailing slash included, to pick its Keychain entry.
          const env = yield* inherited(`${homePath}/`);
          assert.strictEqual(env?.CLAUDE_CONFIG_DIR, `${homePath}/`);
          assert.strictEqual(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/keychain/identity");
          assert.strictEqual(env?.CLAUDE_CODE_OAUTH_TOKEN, "settings-oauth");
          assert.isUndefined(yield* inherited("claude-home"));
          // The file-backed credential store lives there too, so a relative one is refused as well.
          assert.isUndefined(yield* inherited(homePath, "claude-store"));
          // Empty means Claude's default Keychain entry, not a folder.
          assert.strictEqual((yield* inherited(homePath, ""))?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "");
        }),
      ),
  );

  it.effect("homes stay apart, and a host sign-in token is kept without a settings one", () =>
    withHome((homePath) =>
      Effect.gen(function* () {
        const env = yield* spawnEnv(homePath, {
          PATH: "/usr/bin",
          CLAUDE_CODE_OAUTH_TOKEN: "host-oauth",
        });
        assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, "host-oauth");
        const other = yield* spawnEnv(`${homePath}/other`, { PATH: "/usr/bin" });
        assert.notStrictEqual(other.CLAUDE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR);
        assert.notProperty(other, "CLAUDE_CODE_OAUTH_TOKEN");
      }),
    ),
  );
});
