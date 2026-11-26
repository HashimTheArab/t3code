import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { makeCodexFrontModel } from "./CodexFrontModel.ts";

type Json = Record<string, unknown>;

export interface FakeCodexChild {
  readonly index: number;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: Readonly<Record<string, unknown>> | undefined;
  readonly extendEnv: boolean | undefined;
  readonly requests: Array<{ readonly method: string; readonly params: unknown }>;
  /** Thread ids this process started, in order. */
  readonly threads: Array<string>;
  exited: boolean;
  /** Writes a JSON-RPC frame the way the app-server does. */
  write(frame: Json): void;
  notify(method: string, params: Json): void;
  /** Closes stdout and exits, as a crash does. */
  crash(): void;
}

export interface FakeCodexTurn {
  readonly child: FakeCodexChild;
  readonly threadId: string;
  readonly text: string;
  /** Answers the held `turn/start`; turns answer at once unless `holdTurnStarts`. */
  answer(): void;
  item(type: string, id: string, extra?: Json): void;
  delta(itemId: string, delta: string): void;
  completed(turn?: Json): void;
}

const setPath = (target: Json, path: string, value: unknown) => {
  const keys = path.split(".");
  let current = target;
  for (const key of keys.slice(0, -1)) {
    const next = current[key];
    current = (current[key] = typeof next === "object" && next !== null ? next : {}) as Json;
  }
  current[keys.at(-1)!] = value;
};

const parseFrame = (line: string) => JSON.parse(line) as Json;

/** `-c key=value` pairs in argv, decoded as the TOML the runtime writes. */
const cliOverrides = (args: ReadonlyArray<string>) =>
  args.flatMap((arg, index) => {
    if (args[index - 1] !== "-c") return [];
    const split = arg.indexOf("=");
    return [[arg.slice(0, split), JSON.parse(arg.slice(split + 1))] as const];
  });

/**
 * A `codex app-server` at the process boundary. `config/read` merges the user's config, the
 * argv overrides and a managed layer, in Codex's order; the test writes each turn's frames.
 */
export const makeFakeCodexAppServer = Effect.fn("test.makeFakeCodexAppServer")(function* () {
  const children: Array<FakeCodexChild> = [];
  const spawns = yield* Queue.unbounded<FakeCodexChild>();
  const turns = yield* Queue.unbounded<FakeCodexTurn>();
  const heldThreadStarts = yield* Queue.unbounded<() => void>();
  let threads = 0;
  const mcpRuntime = new Map<string, ReadonlyArray<{ name: string; runtimeStatus: string }>>();

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") return yield* Effect.die("piped command");
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const encoder = new TextEncoder();
      const child: FakeCodexChild = {
        index: children.length,
        command: command.command,
        args: command.args.map(String),
        cwd: command.options.cwd,
        env: command.options.env,
        extendEnv: command.options.extendEnv,
        requests: [],
        threads: [],
        exited: false,
        write: (frame) => {
          if (!child.exited)
            Queue.offerUnsafe(output, encoder.encode(`${JSON.stringify(frame)}\n`));
        },
        notify: (method, params) => child.write({ method, params }),
        crash: () => {
          if (child.exited) return;
          child.exited = true;
          Queue.endUnsafe(output);
          Deferred.doneUnsafe(exitCode, Effect.succeed(ChildProcessSpawner.ExitCode(0)));
        },
      };
      const exit = Effect.sync(() => child.crash());
      // The real spawner kills the child when its scope closes.
      yield* Effect.addFinalizer(() => exit);
      children.push(child);
      app.onSpawn?.(child);
      Queue.offerUnsafe(spawns, child);

      const respond = (id: unknown, result: unknown) => child.write({ id, result } as Json);
      const handle = (frame: Json) => {
        const id = frame.id;
        const method = String(frame.method ?? "");
        const params = frame.params;
        if (id === undefined || frame.method === undefined) return;
        child.requests.push({ method, params });
        switch (method) {
          case "initialize":
            return respond(id, {
              userAgent: "codex/0.171.0",
              codexHome: "/codex-home",
              platformFamily: "unix",
              platformOs: "macos",
            });
          case "account/read":
            return respond(id, app.account);
          case "config/read": {
            const config: Json = structuredClone(app.userConfig);
            for (const [key, value] of cliOverrides(child.args)) setPath(config, key, value);
            for (const [key, value] of Object.entries(app.managed)) setPath(config, key, value);
            return respond(id, { config, origins: {} });
          }
          case "thread/start": {
            const threadId = `codex-thread-${++threads}`;
            const start = params as Json;
            const answer = () => {
              // Codex starts every configured server the thread's config does not disable.
              const disabled = (start.config as Json | undefined)?.mcp_servers as Json | undefined;
              mcpRuntime.set(
                threadId,
                Object.keys((app.userConfig.mcp_servers as Json) ?? {}).map((name) => ({
                  name,
                  runtimeStatus:
                    (disabled?.[name] as Json | undefined)?.enabled === false
                      ? "disabled"
                      : "starting",
                })),
              );
              child.threads.push(threadId);
              respond(id, {
                thread: { id: threadId, ephemeral: start.ephemeral, turns: [] },
                model: start.model,
                modelProvider: "openai",
                sandbox: { type: "readOnly", networkAccess: false },
                approvalPolicy: start.approvalPolicy,
                approvalsReviewer: "user",
                cwd: start.cwd,
                instructionSources: [],
                ...app.threadStartOverrides,
              });
            };
            app.onThreadStart?.(child);
            if (app.holdThreadStarts) Queue.offerUnsafe(heldThreadStarts, answer);
            else answer();
            return;
          }
          case "mcpServerStatus/list": {
            const { threadId, cursor } = params as Json;
            const servers = mcpRuntime.get(String(threadId)) ?? [];
            // One server per page, so a reader that stops at the first page misses the rest.
            const index = typeof cursor === "string" ? Number(cursor) : 0;
            return respond(id, {
              data: servers.slice(index, index + 1),
              nextCursor: index + 1 < servers.length ? String(index + 1) : null,
            });
          }
          case "thread/unsubscribe": {
            respond(id, { status: "unsubscribed" });
            return child.notify("thread/closed", { threadId: (params as Json).threadId } as Json);
          }
          case "turn/start": {
            const start = params as Json;
            const threadId = String(start.threadId);
            const turnId = `turn-${child.requests.length}`;
            const input = (start.input as ReadonlyArray<Json>)[0];
            const answer = () =>
              respond(id, { turn: { id: turnId, status: "inProgress", items: [] } });
            const on = (extra: Json) => ({ threadId, turnId, ...extra });
            const turn: FakeCodexTurn = {
              child,
              threadId,
              text: String(input?.text),
              answer,
              item: (type, itemId, extra = {}) =>
                child.notify("item/started", on({ item: { type, id: itemId, ...extra } })),
              delta: (itemId, delta) =>
                child.notify("item/agentMessage/delta", on({ itemId, delta })),
              completed: (result = { status: "completed" }) =>
                child.notify("turn/completed", on({ turn: { id: turnId, items: [], ...result } })),
            };
            if (!app.holdTurnStarts) answer();
            // Recorded replays report a server's startup only after the turn is sent.
            for (const { name, runtimeStatus } of mcpRuntime.get(threadId) ?? []) {
              if (runtimeStatus !== "disabled")
                child.notify("mcpServer/startupStatus/updated", {
                  threadId,
                  name,
                  status: "starting",
                });
            }
            Queue.offerUnsafe(turns, turn);
            return;
          }
          default:
            return child.write({ id, error: { code: -32601, message: "unknown" } } as Json);
        }
      };
      let pending = "";
      const decoder = new TextDecoder();
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(800_000_000 + child.index),
        exitCode: Deferred.await(exitCode),
        isRunning: Effect.sync(() => !child.exited),
        kill: () => exit,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            pending += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
            for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
              const line = pending.slice(0, end);
              pending = pending.slice(end + 1);
              if (line.trim() !== "") handle(parseFrame(line));
            }
          }),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  const app = {
    spawner,
    children,
    /** What `account/read` answers. */
    account: {
      account: { type: "chatgpt", email: null, planType: "plus" },
      requiresOpenaiAuth: true,
      workspaceRouting: {
        backendOrigin: "https://chatgpt.com",
        accountRoutingOverride: "NO_CONSTRAINT",
        chatgptAccountId: "account",
      },
    } as Json,
    /** The user's config.toml and project layers, below the argv overrides. */
    userConfig: { model_provider: "openai" } as Json,
    /** A managed layer, which wins over the argv overrides. */
    managed: {} as Record<string, unknown>,
    threadStartOverrides: {} as Json,
    onSpawn: undefined as ((child: FakeCodexChild) => void) | undefined,
    /** Runs as each `thread/start` arrives, before it is answered or held. */
    onThreadStart: undefined as ((child: FakeCodexChild) => void) | undefined,
    holdThreadStarts: false,
    /** The answer of the next held `thread/start`. */
    nextHeldThreadStart: Queue.take(heldThreadStarts),
    holdTurnStarts: false,
    nextSpawn: Queue.take(spawns),
    nextTurn: Queue.take(turns),
    pendingTurns: Queue.size(turns),
  };
  return app;
});
export type FakeCodexAppServer = Effect.Success<ReturnType<typeof makeFakeCodexAppServer>>;

export const CODEX_INSTANCE = ProviderInstanceId.make("codex");

/** A ready Codex snapshot on a ChatGPT sign-in that lists Luna. */
export const readyCodexSnapshot = (overrides: Partial<ServerProvider> = {}): ServerProvider =>
  ({
    instanceId: CODEX_INSTANCE,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "0.171.0",
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt" },
    checkedAt: "2026-11-26T00:00:00.000Z",
    models: [{ slug: "gpt-6-luna", name: "GPT-6 Luna", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...overrides,
  }) as ServerProvider;

/** A Codex provider instance whose only live part is its front model; the snapshot is data. */
export const makeTestCodexInstance = Effect.fn("test.makeTestCodexInstance")(function* (input: {
  readonly stateDir: string;
  readonly homePath?: string;
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly snapshot?: Ref.Ref<ServerProvider>;
}) {
  const snapshot = input.snapshot ?? (yield* Ref.make(readyCodexSnapshot()));
  const managed = {
    getSnapshot: Ref.get(snapshot),
    applyUsageLimits: (update: { readonly windows?: ReadonlyArray<ServerProviderUsageWindow> }) =>
      Ref.update(snapshot, (current) => {
        const windows = new Map(
          (current.usageLimits?.windows ?? []).map((window) => [window.id, window]),
        );
        for (const window of update.windows ?? []) windows.set(window.id, window);
        return {
          ...current,
          usageLimits: { ...current.usageLimits, windows: [...windows.values()] },
        } as ServerProvider;
      }),
  };
  const frontModel = yield* makeCodexFrontModel({
    displayName: "Codex",
    binaryPath: "/opt/codex/bin/codex",
    homePath: input.homePath ?? "",
    processEnv: input.processEnv ?? { PATH: "/usr/bin" },
    stateDir: input.stateDir,
    snapshot: managed,
  });
  const driverKind = ProviderDriverKind.make("codex");
  return {
    snapshot,
    instance: {
      instanceId: CODEX_INSTANCE,
      driverKind,
      continuationIdentity: { driverKind, continuationKey: "codex:test" },
      displayName: "Codex",
      enabled: true,
      snapshot: managed as unknown as ProviderInstance["snapshot"],
      orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
      textGeneration: {} as ProviderInstance["textGeneration"],
      frontModel,
    } satisfies ProviderInstance,
  };
});
