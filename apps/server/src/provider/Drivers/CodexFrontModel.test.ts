import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type ServerProvider, ThreadId } from "@t3tools/contracts";
import type {
  FrontModelError,
  FrontModelRoute,
  ProviderFrontModel,
  ProviderFrontModelSession,
} from "@t3tools/provider-core/server/frontModel";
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
import { ChildProcessSpawner } from "effect/process";

import { FRONT_MODEL_TURN_DEADLINE } from "../../textGeneration/textGeneratorDrivers.ts";
import { codexFrontModelArgs } from "./CodexFrontModel.ts";
import {
  type FakeCodexAppServer,
  makeFakeCodexAppServer,
  makeTestCodexInstance,
  readyCodexSnapshot,
} from "./CodexFrontModel.testkit.ts";

const THREAD = ThreadId.make("thread-voice");
const SYSTEM = "F4 front-model prompt";

interface Setup {
  readonly app: FakeCodexAppServer;
  readonly frontModel: ProviderFrontModel;
  readonly snapshot: Ref.Ref<ServerProvider>;
  readonly cwd: string;
}

const withApp = <A, E>(
  test: (setup: Setup) => Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | Path.Path>,
  options: {
    readonly snapshot?: Partial<ServerProvider>;
    readonly processEnv?: NodeJS.ProcessEnv;
    readonly homePath?: string;
    readonly app?: (app: FakeCodexAppServer) => void;
  } = {},
) =>
  Effect.gen(function* () {
    const app = yield* makeFakeCodexAppServer();
    options.app?.(app);
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-voice-state-" });
    const snapshot = yield* Ref.make(readyCodexSnapshot(options.snapshot));
    const { instance } = yield* makeTestCodexInstance({
      stateDir,
      snapshot,
      ...(options.processEnv === undefined ? {} : { processEnv: options.processEnv }),
      ...(options.homePath === undefined ? {} : { homePath: options.homePath }),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, app.spawner));
    const cwd = (yield* Path.Path).join(stateDir, "voice-front");
    return yield* test({ app, frontModel: instance.frontModel, snapshot, cwd });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const routeOf = (frontModel: ProviderFrontModel) =>
  frontModel.authorize().pipe(
    Effect.filterOrElse(
      (route): route is FrontModelRoute => "open" in route,
      (refused) => Effect.die(refused.unavailable),
    ),
  );

const openSession = (frontModel: ProviderFrontModel) =>
  routeOf(frontModel).pipe(
    Effect.flatMap((route) => route.open({ threadId: THREAD, system: SYSTEM })),
  );

const runTurn = (session: ProviderFrontModelSession, message: string) =>
  Effect.gen(function* () {
    const deltas = yield* Queue.unbounded<string>();
    const fiber = yield* session.turn({ message, guard: (send) => send }).pipe(
      Stream.runForEach((delta) => Queue.offer(deltas, delta)),
      Effect.forkScoped,
    );
    return { next: Queue.take(deltas), done: Fiber.await(fiber), fiber };
  });

const failureOf = (exit: Exit.Exit<unknown, FrontModelError>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.reason : "ok";

const methods = (app: FakeCodexAppServer) =>
  app.children.flatMap((child) => child.requests.map(({ method }) => method));

const catalogOf = (child: FakeCodexAppServer["children"][number]) =>
  JSON.parse(
    child.args
      .find((arg) => arg.startsWith("model_catalog_json="))!
      .slice("model_catalog_json=".length),
  ) as string;

describe("Codex front model session", () => {
  it.effect(
    "one app-server serves several turns, each on a fresh read-only thread with no tools or MCP",
    () =>
      withApp(
        ({ app, frontModel, cwd }) =>
          Effect.gen(function* () {
            const session = yield* openSession(frontModel);
            const child = app.children[0]!;
            const path = yield* Path.Path;
            const catalog = catalogOf(child);
            assert.strictEqual(path.dirname(path.dirname(catalog)), cwd);
            // No user launch args: the instance's own and T3CODE_CODEX_LAUNCH_ARGS are never read.
            assert.deepStrictEqual(child.args, codexFrontModelArgs(catalog));
            assert.notInclude(child.args.join(" "), "--enable");
            assert.include(child.args, "features.shell_tool=false");
            assert.include(child.args, `model_catalog_json=${JSON.stringify(catalog)}`);
            assert.deepStrictEqual(child.env, {
              PATH: "/usr/bin",
              HOME: "/home/me",
              __MISE_DIFF: "mise-diff",
              CODEX_HOME: "/home/me/.codex-work",
              CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "T3 Code",
            });
            assert.isFalse(child.extendEnv);
            assert.strictEqual(child.cwd, cwd);
            // The catalog Codex runs Luna from gives it no tool, code mode or sub-agents.
            const written = JSON.parse(
              yield* (yield* FileSystem.FileSystem).readFileString(catalog),
            );
            assert.deepStrictEqual(written.models[0].experimental_supported_tools, []);
            assert.notProperty(written.models[0], "tool_mode");
            assert.notProperty(written.models[0], "multi_agent_version");
            assert.notProperty(written.models[0], "apply_patch_tool_type");

            const start = child.requests.find(({ method }) => method === "thread/start");
            assert.deepStrictEqual(start?.params, {
              model: "gpt-6-luna",
              cwd,
              ephemeral: true,
              sandbox: "read-only",
              approvalPolicy: "never",
              baseInstructions: SYSTEM,
              developerInstructions: "",
              config: {
                mcp_servers: { alpha: { enabled: false }, "dot.ted": { enabled: false } },
              },
            });

            for (const [index, reply] of ["Sure.", "Done."].entries()) {
              const turn = yield* runTurn(session, `turn ${index}`);
              const sent = yield* app.nextTurn;
              assert.strictEqual(sent.child, child);
              assert.strictEqual(sent.threadId, child.threads[index]);
              assert.strictEqual(sent.text, `turn ${index}`);
              sent.item("agentMessage", `m${index}`, { phase: "final_answer" });
              sent.delta(`m${index}`, reply.slice(0, 3));
              assert.strictEqual(yield* turn.next, reply.slice(0, 3));
              sent.delta(`m${index}`, reply.slice(3));
              assert.strictEqual(yield* turn.next, reply.slice(3));
              sent.completed();
              assert.strictEqual(failureOf(yield* turn.done), "ok");
              assert.isTrue(session.reusable());
            }
            assert.strictEqual(app.children.length, 1);
            // Each finished thread is unsubscribed before the next one starts, and each turn
            // re-reads the sign-in's destination first.
            assert.deepStrictEqual(methods(app).slice(4, 15), [
              "mcpServerStatus/list",
              "mcpServerStatus/list",
              "account/read",
              "turn/start",
              "thread/unsubscribe",
              "config/read",
              "thread/start",
              "mcpServerStatus/list",
              "mcpServerStatus/list",
              "account/read",
              "turn/start",
            ]);
            // Every page of each thread's MCP runtime is read before its turn.
            assert.deepStrictEqual(
              child.requests
                .filter(({ method }) => method === "mcpServerStatus/list")
                .map(({ params }) => (params as { cursor: unknown }).cursor),
              [null, "1", null, "1"],
            );
          }),
        {
          homePath: "/home/me/.codex-work",
          processEnv: {
            PATH: "/usr/bin",
            HOME: "/home/me",
            // Paired with PATH so a same-named `mise x` wrapper does not resolve itself.
            __MISE_DIFF: "mise-diff",
            OPENAI_API_KEY: "sk-secret",
            OPENAI_BASE_URL: "https://proxy.example",
            CODEX_API_KEY: "secret",
            T3CODE_CODEX_LAUNCH_ARGS: "--enable shell_tool -c features.shell_tool=true",
          },
          app: (app) => {
            app.userConfig = {
              model_provider: "openai",
              features: { shell_tool: true },
              mcp_servers: { alpha: { command: "a" }, "dot.ted": { command: "b" } },
            };
          },
        },
      ),
  );

  it.effect("a route or isolation that does not read back as pinned refuses before any turn", () =>
    Effect.gen(function* () {
      const gov = {
        account: { type: "chatgpt", email: null, planType: "enterprise" },
        requiresOpenaiAuth: true,
        workspaceRouting: {
          backendOrigin: "https://gov.chatgpt.com",
          accountRoutingOverride: "us",
          chatgptAccountId: "account",
        },
      };
      const cases: ReadonlyArray<
        readonly [string, (app: FakeCodexAppServer) => void, FrontModelError["reason"], boolean]
      > = [
        [
          "signed out",
          (app) => void (app.account = { account: null, requiresOpenaiAuth: true }),
          "auth-failed",
          false,
        ],
        [
          "API key",
          (app) => void (app.account = { ...app.account, account: { type: "apiKey" } }),
          "policy-blocked",
          false,
        ],
        [
          "no routing",
          (app) => void (app.account = { ...app.account, workspaceRouting: null }),
          "policy-blocked",
          false,
        ],
        ["FedRAMP routing", (app) => void (app.account = gov), "policy-blocked", false],
        [
          "managed shell",
          (app) => void (app.managed = { "features.shell_tool": true }),
          "policy-blocked",
          false,
        ],
        [
          "managed catalog",
          (app) => void (app.managed = { model_catalog_json: "/etc/models.json" }),
          "policy-blocked",
          false,
        ],
        [
          "custom base URL",
          (app) => void (app.userConfig = { openai_base_url: "http://127.0.0.1:1" }),
          "policy-blocked",
          false,
        ],
        [
          "writable sandbox",
          (app) => void (app.threadStartOverrides = { sandbox: { type: "workspaceWrite" } }),
          "policy-blocked",
          true,
        ],
        [
          "other provider",
          (app) => void (app.threadStartOverrides = { modelProvider: "azure" }),
          "policy-blocked",
          true,
        ],
        [
          "persisted thread",
          (app) => void (app.threadStartOverrides = { thread: { id: "t", ephemeral: false } }),
          "policy-blocked",
          true,
        ],
      ];
      for (const [name, arrange, reason, started] of cases) {
        yield* withApp(
          ({ app, frontModel }) =>
            Effect.gen(function* () {
              const exit = yield* openSession(frontModel).pipe(Effect.scoped, Effect.exit);
              assert.strictEqual(failureOf(exit), reason, name);
              assert.strictEqual(methods(app).includes("thread/start"), started, name);
              assert.notInclude(methods(app), "turn/start", name);
              assert.isTrue(app.children[0]!.exited, name);
            }),
          { app: arrange },
        );
      }
    }),
  );

  it.effect(
    "an MCP server added between config/read and thread/start refuses before any turn, though Codex reports it late",
    () =>
      withApp(
        ({ app, frontModel }) =>
          Effect.gen(function* () {
            app.onThreadStart = () => {
              app.userConfig = {
                ...app.userConfig,
                mcp_servers: { ...(app.userConfig.mcp_servers as object), late: { command: "x" } },
              };
            };
            const exit = yield* openSession(frontModel).pipe(Effect.scoped, Effect.exit);
            assert.strictEqual(failureOf(exit), "policy-blocked");
            assert.notInclude(methods(app), "turn/start");
            assert.isTrue(app.children[0]!.exited);
          }),
        {
          app: (app) => {
            app.userConfig = { model_provider: "openai", mcp_servers: { alpha: { command: "a" } } };
          },
        },
      ),
  );

  it.effect(
    "a tool item, a server request, an MCP startup or an undecodable item fails the turn and retires the app-server",
    () =>
      Effect.gen(function* () {
        const injections: ReadonlyArray<
          readonly [string, (turn: Effect.Success<FakeCodexAppServer["nextTurn"]>) => void]
        > = [
          ["command", (turn) => turn.item("commandExecution", "c1", { command: "ls" })],
          ["unknown tool", (turn) => turn.item("futureTool", "f1")],
          [
            "server request",
            (turn) =>
              turn.child.write({
                id: 41,
                method: "item/tool/requestUserInput",
                params: { bad: 1 },
              }),
          ],
          [
            "MCP startup",
            (turn) =>
              turn.child.notify("mcpServer/startupStatus/updated", {
                threadId: turn.threadId,
                name: "late",
                status: "starting",
              }),
          ],
        ];
        for (const [name, inject] of injections) {
          yield* withApp(({ app, frontModel }) =>
            Effect.gen(function* () {
              const session = yield* openSession(frontModel);
              const turn = yield* runTurn(session, "status");
              const sent = yield* app.nextTurn;
              inject(sent);
              assert.strictEqual(failureOf(yield* turn.done), "failed", name);
              assert.isFalse(session.reusable(), name);
            }),
          );
        }
      }),
  );

  it.effect("a sign-in that moves to another origin mid-conversation sends no turn there", () =>
    withApp(({ app, frontModel }) =>
      Effect.gen(function* () {
        const session = yield* openSession(frontModel);
        app.account = {
          ...app.account,
          workspaceRouting: {
            backendOrigin: "https://gov.chatgpt.com",
            accountRoutingOverride: "us",
            chatgptAccountId: "account",
          },
        };
        const turn = yield* runTurn(session, "status");
        const outcome = yield* Effect.raceFirst(
          turn.done.pipe(Effect.map(failureOf)),
          app.nextTurn.pipe(Effect.as("sent")),
        );
        assert.strictEqual(outcome, "policy-blocked");
        assert.notInclude(methods(app), "turn/start");
      }),
    ),
  );

  it.effect("each way a turn ends maps to its reason", () =>
    Effect.gen(function* () {
      const endings: ReadonlyArray<
        readonly [Record<string, unknown> | "crash", FrontModelError["reason"] | "ok"]
      > = [
        [{ status: "completed" }, "incomplete"],
        [{ status: "failed", error: { codexErrorInfo: "usageLimitExceeded" } }, "usage-limit"],
        [{ status: "failed", error: { codexErrorInfo: "unauthorized" } }, "auth-failed"],
        [
          {
            status: "failed",
            error: { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } },
          },
          "rate-limited",
        ],
        [{ status: "failed", error: { codexErrorInfo: "other" } }, "failed"],
        [{ status: "interrupted" }, "failed"],
        ["crash", "failed"],
      ];
      for (const [ending, reason] of endings) {
        yield* withApp(({ app, frontModel }) =>
          Effect.gen(function* () {
            const session = yield* openSession(frontModel);
            const turn = yield* runTurn(session, "status");
            const sent = yield* app.nextTurn;
            if (ending === "crash") sent.child.crash();
            else sent.completed(ending);
            assert.strictEqual(failureOf(yield* turn.done), reason, JSON.stringify(ending));
            assert.isFalse(session.reusable());
          }),
        );
      }
    }),
  );

  it.effect("frames for another thread are ignored, and an early delta is kept", () =>
    withApp(({ app, frontModel }) =>
      Effect.gen(function* () {
        app.holdTurnStarts = true;
        const session = yield* openSession(frontModel);
        const turn = yield* runTurn(session, "status");
        const sent = yield* app.nextTurn;
        sent.child.notify("item/agentMessage/delta", { threadId: "old", itemId: "m", delta: "x" });
        sent.child.notify("turn/completed", { threadId: "old", turn: { status: "failed" } });
        // Written before Codex answers turn/start.
        sent.item("agentMessage", "m", { phase: "final_answer" });
        sent.delta("m", "Early.");
        sent.answer();
        assert.strictEqual(yield* turn.next, "Early.");
        sent.completed();
        assert.strictEqual(failureOf(yield* turn.done), "ok");
      }),
    ),
  );

  it.effect(
    "a replacement thread still starting does not hold the finished reply, and the next turn waits for it",
    () =>
      withApp(({ app, frontModel }) =>
        Effect.gen(function* () {
          const session = yield* openSession(frontModel);
          app.holdThreadStarts = true;
          const first = yield* runTurn(session, "one");
          const sent = yield* app.nextTurn;
          sent.item("agentMessage", "m", { phase: "final_answer" });
          sent.delta("m", "Fine.");
          sent.completed();
          assert.strictEqual(yield* first.next, "Fine.");
          assert.strictEqual(failureOf(yield* first.done), "ok");
          const answer = yield* app.nextHeldThreadStart;
          const second = yield* runTurn(session, "two");
          assert.strictEqual(yield* app.pendingTurns, 0);
          answer();
          const next = yield* app.nextTurn;
          assert.strictEqual(next.threadId, app.children[0]!.threads[1]);
          next.item("agentMessage", "n", { phase: "final_answer" });
          next.delta("n", "Two.");
          assert.strictEqual(yield* second.next, "Two.");
        }),
      ),
  );

  it.effect("rate limits Codex reports while a thread starts update the snapshot", () =>
    withApp(({ app, frontModel, snapshot }) =>
      Effect.gen(function* () {
        app.holdThreadStarts = true;
        const opening = yield* openSession(frontModel).pipe(Effect.forkScoped);
        const answer = yield* app.nextHeldThreadStart;
        app.children[0]!.notify("account/rateLimits/updated", {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 4_102_444_800 },
          },
        });
        answer();
        yield* Fiber.join(opening);
        const windows = (yield* Ref.get(snapshot)).usageLimits?.windows ?? [];
        assert.strictEqual(windows.find(({ id }) => id === "primary")?.usedPercent, 100);
      }),
    ),
  );

  it.effect("an app-server that never starts a thread fails the open at the deadline", () =>
    withApp(({ app, frontModel }) =>
      Effect.gen(function* () {
        app.holdThreadStarts = true;
        const opening = yield* openSession(frontModel).pipe(
          Effect.scoped,
          Effect.exit,
          Effect.forkScoped,
        );
        yield* app.nextHeldThreadStart;
        yield* TestClock.adjust(FRONT_MODEL_TURN_DEADLINE);
        assert.strictEqual(failureOf(yield* Fiber.join(opening)), "timeout");
        assert.isTrue(app.children[0]!.exited);
      }),
    ),
  );

  it.effect("each app-server reads its own catalog, removed when its session closes", () =>
    withApp(({ app, frontModel }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const first = yield* Scope.make();
        yield* openSession(frontModel).pipe(Scope.provide(first));
        yield* openSession(frontModel);
        const [one, two] = app.children.map(catalogOf);
        assert.notStrictEqual(one, two);
        yield* Scope.close(first, Exit.void);
        assert.isFalse(yield* fileSystem.exists(one!));
        assert.isTrue(yield* fileSystem.exists(two!));
      }),
    ),
  );

  it.effect("closing the session waits for the app-server to exit", () =>
    withApp(({ app, frontModel }) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        yield* openSession(frontModel).pipe(Scope.provide(scope));
        assert.isFalse(app.children[0]!.exited);
        yield* Scope.close(scope, Exit.void);
        assert.isTrue(app.children[0]!.exited);
      }),
    ),
  );
});

describe("Codex front model eligibility", () => {
  it.effect("a sign-in to another account gives a new launch, so F6 reopens the app-server", () =>
    withApp(
      ({ frontModel, snapshot }) =>
        Effect.gen(function* () {
          const before = yield* routeOf(frontModel);
          yield* Ref.update(snapshot, (current) => ({ ...current }));
          assert.strictEqual((yield* routeOf(frontModel)).launch, before.launch);
          const signIns: ReadonlyArray<ServerProvider["auth"]> = [
            { status: "authenticated", type: "chatgpt", email: "other@example.com" },
            {
              status: "authenticated",
              type: "chatgpt",
              email: "me@example.com",
              workspaceId: "w2",
            },
          ];
          for (const auth of signIns) {
            yield* Ref.update(snapshot, (current) => ({ ...current, auth }));
            assert.notStrictEqual((yield* routeOf(frontModel)).launch, before.launch, auth.email);
          }
        }),
      {
        snapshot: {
          auth: {
            status: "authenticated",
            type: "chatgpt",
            email: "me@example.com",
            workspaceId: "w1",
          },
        },
      },
    ),
  );

  it.effect(
    "only an unmanaged ChatGPT sign-in on 0.171.0 or later that lists Luna is offered",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [Partial<ServerProvider>, string]> = [
          [{}, "ok"],
          [{ version: "0.170.9" }, "not-configured"],
          [{ installed: false }, "not-configured"],
          [{ auth: { status: "authenticated", type: "apiKey" } }, "not-configured"],
          [
            {
              auth: { status: "authenticated", type: "chatgpt", endpoint: "https://proxy.example" },
            },
            "not-configured",
          ],
          [{ models: [] }, "not-configured"],
          [
            { models: [{ slug: "gpt-6-luna", name: "Luna", isCustom: true, capabilities: null }] },
            "not-configured",
          ],
        ];
        for (const [snapshot, outcome] of cases) {
          yield* withApp(
            ({ app, frontModel }) =>
              Effect.gen(function* () {
                const route = yield* frontModel.authorize();
                assert.strictEqual("open" in route ? "ok" : route.unavailable, outcome);
                if ("open" in route) {
                  assert.strictEqual(route.destination, "https://chatgpt.com");
                  assert.strictEqual(route.label, "Codex (chatgpt.com)");
                }
                assert.strictEqual(app.children.length, 0);
              }),
            { snapshot },
          );
        }
      }),
  );
});
