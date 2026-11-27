// @effect-diagnostics nodeBuiltinImport:off -- the fake CLI speaks the SDK's stdio protocol.
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";

import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  type EventNdjsonLogger,
  ProviderEventLoggers,
} from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import * as ClaudeAdapterV2 from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../ClaudeModelCatalog.ts";
import type { ClaudeCapabilitiesProbe } from "../ClaudeProvider.ts";
import type { ClaudeScopedLimitNames } from "../claudeUsageLimits.ts";
import { makeClaudeFrontModel } from "./ClaudeFrontModel.ts";

export interface FakeClaudeChild {
  readonly index: number;
  readonly options: SpawnOptions;
  readonly controls: Array<{ readonly subtype: string; readonly [key: string]: unknown }>;
  /** Whether the CLI process has exited. */
  exited: boolean;
  write(frame: object): void;
}

export interface FakeClaudeUserFrame {
  readonly child: FakeClaudeChild;
  readonly content: string;
  readonly composed: boolean;
}

/** What `get_hooks_listing` reports when no managed settings configure hooks. */
export const NO_MANAGED_HOOKS = {
  events: [],
  hooks: [],
  eventCatalog: [],
  policy: {
    disabledByPolicy: false,
    managedOnly: false,
    pluginOnly: false,
    allDisabled: true,
    policyHookCount: 0,
  },
};

/**
 * A Claude CLI at the process boundary: it answers control requests, confirms `/clear` the way
 * CLI 2.1.304 does, and hands every other user frame to the test, which writes the reply.
 */
export const makeFakeClaudeCli = Effect.fn("test.makeFakeClaudeCli")(function* () {
  const children: Array<FakeClaudeChild> = [];
  const spawns = yield* Queue.unbounded<FakeClaudeChild>();
  const turns = yield* Queue.unbounded<FakeClaudeUserFrame>();
  const clears: Array<FakeClaudeChild> = [];
  const unanswered = yield* Queue.unbounded<FakeClaudeChild>();
  const exits = yield* Queue.unbounded<FakeClaudeChild>();
  let holding = false;
  const held: Array<() => void> = [];
  const spawn = (options: SpawnOptions): SpawnedProcess => {
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    const emitter = new NodeEvents.EventEmitter();
    if (cli.failSpawns) {
      // A launcher that cannot start the executable reports only "error", never "exit".
      queueMicrotask(() => {
        stdout.end();
        emitter.emit("error", new Error("spawn claude ENOENT"));
      });
      return Object.assign(emitter, {
        stdin,
        stdout,
        killed: false,
        exitCode: null,
        kill: () => false,
      }) as unknown as SpawnedProcess;
    }
    const child: FakeClaudeChild = {
      index: children.length,
      options,
      controls: [],
      exited: false,
      write: (frame) => {
        if (!child.exited) stdout.write(`${JSON.stringify(frame)}\n`);
      },
    };
    children.push(child);
    Queue.offerUnsafe(spawns, child);
    cli.onSpawn?.(child);
    const exit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (child.exited) return;
      Queue.offerUnsafe(exits, child);
      const run = () => {
        if (child.exited) return;
        child.exited = true;
        stdout.end();
        emitter.emit("exit", code, signal);
      };
      if (holding) held.push(run);
      else run();
    };
    const spawned = Object.assign(emitter, {
      stdin,
      stdout,
      get killed() {
        return child.exited;
      },
      get exitCode() {
        return child.exited ? 0 : null;
      },
      kill: () => {
        exit(null, "SIGTERM");
        return true;
      },
    });
    let pending = "";
    stdin.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const frame = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (frame.type === "control_request") {
          child.controls.push(frame.request);
          if (frame.request.subtype === "get_hooks_listing" && cli.hooksListing === null) {
            Queue.offerUnsafe(unanswered, child);
            continue;
          }
          const response =
            frame.request.subtype === "get_hooks_listing"
              ? cli.hooksListing
              : frame.request.subtype === "get_settings"
                ? cli.settings
                : frame.request.subtype === "initialize"
                  ? cli.initialize
                  : {};
          child.write({
            type: "control_response",
            response: { subtype: "success", request_id: frame.request_id, response },
          });
        } else if (frame.type === "user") {
          const content = frame.message.content;
          const composed = frame.client_composed === true;
          if (content === "/clear" && !composed) {
            clears.push(child);
            for (const reply of claudeFrames.cleared()) child.write(reply);
          } else Queue.offerUnsafe(turns, { child, content, composed });
        }
      }
    });
    stdin.on("end", () => exit(0, null));
    return spawned as unknown as SpawnedProcess;
  };
  const cli = {
    spawn,
    children,
    clears,
    /** The answer to `get_hooks_listing`; null leaves it unanswered. */
    hooksListing: NO_MANAGED_HOOKS as object | null,
    /** The answer to `get_settings`: no managed settings by default. */
    settings: { effective: {}, sources: [] } as object,
    /** The answer to `initialize`. */
    initialize: {} as object,
    /** The next CLI left holding an unanswered `get_hooks_listing`. */
    nextUnanswered: Queue.take(unanswered),
    /** Runs as the runner takes each user frame for the CLI, before it is queued. */
    onHandOff: undefined as Effect.Effect<void> | undefined,
    /** Runs as each CLI starts, before the SDK talks to it. */
    onSpawn: undefined as ((child: FakeClaudeChild) => void) | undefined,
    /** From now, starts fail the way a missing executable does. */
    failSpawns: false,
    /** The next CLI started. */
    nextSpawn: Queue.take(spawns),
    /** The next turn the CLI received. */
    nextTurn: Queue.take(turns),
    pendingTurns: Queue.size(turns),
    /** The next CLI asked to exit, even while exits are held. */
    nextExit: Queue.take(exits),
    /** From now, exits wait for `releaseExits`. */
    holdExits: () => {
      holding = true;
    },
    releaseExits: () => {
      holding = false;
      for (const run of held.splice(0)) run();
    },
  };
  return cli;
});
export type FakeClaudeCli = Effect.Success<ReturnType<typeof makeFakeClaudeCli>>;

let uuid = 0;
const nextUuid = () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`;

/** SDK frames as the CLI writes them. */
export const claudeFrames = {
  text: (text: string) => ({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    parent_tool_use_id: null,
    uuid: nextUuid(),
    session_id: "fake",
  }),
  result: (overrides: Record<string, unknown> = {}) => ({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    stop_reason: "end_turn",
    terminal_reason: "completed",
    num_turns: 1,
    duration_ms: 1,
    duration_api_ms: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
    uuid: nextUuid(),
    session_id: "fake",
    ...overrides,
  }),
  rateLimit: (info: Record<string, unknown>) => ({
    type: "rate_limit_event",
    rate_limit_info: info,
    uuid: nextUuid(),
    session_id: "fake",
  }),
  assistant: (extra: Record<string, unknown> = {}) => ({
    type: "assistant",
    message: {
      id: "msg",
      type: "message",
      role: "assistant",
      model: "claude-haiku-5-5",
      content: [{ type: "text", text: "" }],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    parent_tool_use_id: null,
    uuid: nextUuid(),
    session_id: "fake",
    ...extra,
  }),
  // Claude CLI 2.1.304 answers /clear with these frames and makes no API request.
  cleared: () => [
    {
      type: "conversation_reset",
      trigger: "clear",
      new_conversation_id: nextUuid(),
      uuid: nextUuid(),
      session_id: "fake",
    },
    { type: "system", subtype: "init", uuid: nextUuid(), session_id: "fake" },
    claudeFrames.result({ num_turns: 0 }),
  ],
};

/** The real query runner, with the CLI process replaced by `cli`. */
export const layerRunnerOverFakeCli = (cli: FakeClaudeCli, native?: EventNdjsonLogger) =>
  Layer.effect(
    ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
    Effect.map(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, (runner) => ({
      ...runner,
      open: (input) =>
        runner
          .open({
            ...input,
            options: { ...input.options, spawnClaudeCodeProcess: cli.spawn },
          })
          .pipe(
            Effect.map((session) => ({
              ...session,
              offer: (message, onQueued) =>
                Effect.andThen(cli.onHandOff ?? Effect.void, session.offer(message, onQueued)),
            })),
          ),
    })),
  ).pipe(
    Layer.provide(ClaudeAdapterV2.layerQueryRunner),
    Layer.provide(PortScanner.layerTest),
    Layer.provide(Layer.succeed(ProviderEventLoggers, { native, canonical: undefined })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

export const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");

/** A ready Claude snapshot on a subscription, Haiku reported by the probe. */
export const readyClaudeSnapshot = (overrides: Partial<ServerProvider> = {}): ServerProvider =>
  ({
    instanceId: CLAUDE_INSTANCE,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.332",
    status: "ready",
    auth: { status: "authenticated", type: "max" },
    checkedAt: "2026-11-26T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  }) as ServerProvider;

export const HAIKU_REPORTED = [
  { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "" },
];

/**
 * A Claude provider instance whose only live part is its front model. The snapshot is a data
 * double: usage updates merge windows by id, as the managed snapshot does.
 */
export const makeTestClaudeInstance = Effect.fn("test.makeTestClaudeInstance")(function* (input: {
  readonly stateDir: string;
  readonly homePath: string;
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly snapshot?: Ref.Ref<ServerProvider>;
  readonly probedModels?: ReadonlyArray<(typeof HAIKU_REPORTED)[number]> | undefined;
  /** The rest of the probe; the Haiku models above are added unless `probedModels` says otherwise. */
  readonly probe?: Partial<ClaudeCapabilitiesProbe> | undefined;
  readonly enabled?: boolean;
}) {
  const snapshot = input.snapshot ?? (yield* Ref.make(readyClaudeSnapshot()));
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
  const frontModel = yield* makeClaudeFrontModel({
    instanceId: CLAUDE_INSTANCE,
    config: { binaryPath: "/opt/claude/cli.js", homePath: input.homePath },
    processEnv: input.processEnv ?? { PATH: "/usr/bin" },
    stateDir: input.stateDir,
    snapshot: managed,
    modelCatalog: Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
    probe: Effect.succeed({
      email: undefined,
      subscriptionType: undefined,
      tokenSource: undefined,
      apiKeySource: undefined,
      apiProvider: undefined,
      slashCommands: [],
      models: "probedModels" in input ? (input.probedModels as never) : (HAIKU_REPORTED as never),
      baseUrl: null,
      ...input.probe,
    }),
    scopedLimitNames: yield* Ref.make<ClaudeScopedLimitNames>({ overageIncluded: undefined }),
  });
  const driverKind = ProviderDriverKind.make("claudeAgent");
  return {
    snapshot,
    instance: {
      instanceId: CLAUDE_INSTANCE,
      driverKind,
      continuationIdentity: { driverKind, continuationKey: "claude:test" },
      displayName: "Claude",
      enabled: input.enabled ?? true,
      snapshot: managed as unknown as ProviderInstance["snapshot"],
      orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
      textGeneration: {} as ProviderInstance["textGeneration"],
      frontModel,
    } satisfies ProviderInstance,
  };
});
