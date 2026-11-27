import { assert, it } from "@effect/vitest";
import { type ServerConfig, ThreadId, VoiceSessionError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";

import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createSessionEngine } from "./session.ts";

it.effect(
  "a connection to a server that keeps no conversation on one host sends nothing and is refused as needing an update",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      // Voice sessions, but no destination support: a server from before it, as after a reconnect.
      const session = {
        client: new Proxy({}, { get: (_target, method: string) => () => calls.push(method) }),
        initialConfig: Effect.succeed({
          environment: { capabilities: { voiceSessions: true } },
        } as unknown as ServerConfig),
      } as unknown as RpcSession;
      const runPromise = yield* FiberSet.makeRuntimePromise<EnvironmentSupervisor>();
      const engine = createSessionEngine({
        session: () => session,
        start: { threadId: ThreadId.make("thread"), engine: "cascade" },
        run: (effect) => runPromise(effect),
        log: () => {},
      });
      const link = engine.open([{ user: "earlier", reply: "words" }], () => {}, "https://a.test");

      const refusal = yield* Effect.promise(() =>
        link.done.then(
          () => null,
          (error) => error,
        ),
      );
      assert.deepStrictEqual(refusal, new VoiceSessionError({ code: "engine-unavailable" }));
      assert.deepStrictEqual(calls, []);
    }).pipe(
      // Nothing reaches the supervisor on a refused start.
      Effect.provideService(EnvironmentSupervisor, {} as EnvironmentSupervisor["Service"]),
      Effect.scoped,
    ),
);
