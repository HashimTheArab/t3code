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

import type { ClaudeAgentSdkQueryRunner } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { mergeClaudeProcessEnvironment } from "./ClaudeHome.ts";
import { resolveClaudeFrontModelRoute } from "./ClaudeFrontModel.ts";
import {
  claudeFrames,
  type FakeClaudeCli,
  layerRunnerOverFakeCli,
  makeFakeClaudeCli,
  makeTestClaudeInstance,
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
  frontModel.authorize({ dispatch: true }).pipe(
    Effect.filterOrElse(
      (route): route is FrontModelRoute => "open" in route,
      (refused) => Effect.die(refused.unavailable),
    ),
  );

const refusalOf = (frontModel: ProviderFrontModel) =>
  frontModel
    .authorize({ dispatch: true })
    .pipe(Effect.map((route) => ("open" in route ? "ok" : route.unavailable)));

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

const failureOf = (exit: Exit.Exit<void, FrontModelError>) =>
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
          const session = yield* openSession(yield* routeOf(instance.frontModel));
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
          const fresh = yield* openSession(yield* routeOf(instance.frontModel));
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

          const overage = yield* openSession(yield* routeOf(instance.frontModel));
          const spending = yield* runTurn(overage, "three");
          turn = yield* cli.nextTurn;
          turn.child.write(claudeFrames.rateLimit({ ...rejected, overageStatus: "allowed" }));
          turn.child.write(claudeFrames.text("Okay."));
          assert.strictEqual(yield* spending.next, "Okay.");
          turn.child.write(claudeFrames.result());
          assert.isTrue(Exit.isSuccess(yield* spending.done));

          const signedOut = yield* openSession(yield* routeOf(instance.frontModel));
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
    "a managed MCP file, an old CLI, an unreported Haiku or a mismatched sign-in spawn nothing",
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
            "not-configured",
          );
          // Haiku stays in the bundled catalog, but this instance's probe never reported it.
          assert.strictEqual(yield* refusal({ probedModels: [] }), "not-configured");
          assert.strictEqual(yield* refusal({ probedModels: undefined }), "not-configured");
          assert.strictEqual(
            yield* refusal({
              snapshot: yield* snapshot({ auth: { status: "authenticated", type: "apiKey" } }),
            }),
            "not-configured",
          );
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

describe("Claude front model route", () => {
  const route = (
    homePath: string,
    host: NodeJS.ProcessEnv,
    instance: Record<string, string> = {},
  ) =>
    mergeClaudeProcessEnvironment({ homePath }, instanceEnv(instance), host).pipe(
      Effect.flatMap((env) => resolveClaudeFrontModelRoute({ homePath }, env)),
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
    "a settings-only gateway is passed explicitly, and nothing else the hosts carried",
    () =>
      withHome((homePath) =>
        Effect.gen(function* () {
          yield* writeSettings(homePath, {
            env: {
              ANTHROPIC_BASE_URL: "https://gateway.test/v1",
              ANTHROPIC_AUTH_TOKEN: "gateway-token",
              CLAUDE_CODE_PLUGIN_DIRS: "/plugins/settings",
            },
          });
          const gateway = yield* route(
            homePath,
            {
              PATH: "/usr/bin",
              CLAUDE_CODE_PLUGIN_DIRS: "/plugins/host",
              NODE_OPTIONS: "--require x",
            },
            { CLAUDE_CODE_PLUGIN_DIRS: "/plugins/instance", MY_TOOL_TOKEN: "t" },
          );
          assert.strictEqual(gateway?.kind, "gateway");
          assert.strictEqual(gateway?.destination, "https://gateway.test");
          assert.strictEqual(gateway?.env.ANTHROPIC_BASE_URL, "https://gateway.test/v1");
          assert.strictEqual(gateway?.env.ANTHROPIC_AUTH_TOKEN, "gateway-token");
          assert.strictEqual(gateway?.env.CLAUDE_CONFIG_DIR, homePath);
          for (const name of ["CLAUDE_CODE_PLUGIN_DIRS", "NODE_OPTIONS", "MY_TOOL_TOKEN"]) {
            assert.notProperty(gateway?.env ?? {}, name);
          }
        }),
      ),
  );

  it.effect("a subscription route carries no key, token or base URL, and homes stay apart", () =>
    withHome((homePath) =>
      Effect.gen(function* () {
        const subscription = yield* route(homePath, {
          PATH: "/usr/bin",
          ANTHROPIC_BASE_URL: "https://api.anthropic.com",
        });
        assert.strictEqual(subscription?.kind, "subscription");
        assert.strictEqual(subscription?.destination, "https://api.anthropic.com");
        for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
          assert.notProperty(subscription?.env ?? {}, name);
        }
        const other = yield* route(`${homePath}/other`, { PATH: "/usr/bin" });
        assert.notStrictEqual(other?.env.CLAUDE_CONFIG_DIR, subscription?.env.CLAUDE_CONFIG_DIR);
      }),
    ),
  );

  it.effect(
    "an API key or cloud selector next to a gateway, or a token for Anthropic, is refused",
    () =>
      withHome((homePath) =>
        Effect.gen(function* () {
          const host = { PATH: "/usr/bin" };
          assert.isUndefined(yield* route(homePath, host, { ANTHROPIC_API_KEY: "sk-ant" }));
          yield* writeSettings(homePath, { env: { ANTHROPIC_BASE_URL: "https://gateway.test" } });
          assert.isDefined(yield* route(homePath, host));
          assert.isUndefined(yield* route(homePath, { ...host, ANTHROPIC_API_KEY: "sk-ant" }));
          assert.isUndefined(yield* route(homePath, host, { CLAUDE_CODE_USE_BEDROCK: "1" }));
          yield* writeSettings(homePath, {
            env: { ANTHROPIC_BASE_URL: "https://gateway.test", CLAUDE_CODE_USE_VERTEX: 1 },
          });
          assert.isUndefined(yield* route(homePath, host));
          yield* writeSettings(homePath, {});
          assert.isUndefined(
            yield* route(homePath, {
              ...host,
              ANTHROPIC_BASE_URL: "https://api.anthropic.com",
              ANTHROPIC_AUTH_TOKEN: "bearer",
            }),
          );
        }),
      ),
  );
});
