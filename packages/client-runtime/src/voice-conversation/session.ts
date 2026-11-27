import {
  type VoiceSessionClientMessage,
  VoiceSessionError,
  type VoiceSessionStart,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { requestInSession, runStreamInSession } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { ConversationEngine } from "./frontModel.ts";

const isVoiceSessionError = Schema.is(VoiceSessionError);

/** Runs RPC work in the thread's environment; aborting `signal` interrupts it. */
export type EnvironmentRunner = <A, E>(
  effect: Effect.Effect<A, E, EnvironmentSupervisor.EnvironmentSupervisor>,
  signal?: AbortSignal,
) => Promise<A>;

/**
 * The voice session RPC as a conversation's engine. Each open runs on the connection `session`
 * names then, and stays on it, so a reconnect never carries a voice session over. A server on
 * that connection that cannot keep a conversation on one host is refused `engine-unavailable`
 * before anything is sent.
 */
export function createSessionEngine(input: {
  readonly session: () => RpcSession;
  readonly start: Omit<VoiceSessionStart, "history">;
  readonly run: EnvironmentRunner;
  readonly log: (message: string, detail: Readonly<Record<string, unknown>>) => void;
  readonly onSend?: (message: VoiceSessionClientMessage) => void;
}): ConversationEngine {
  const { run } = input;
  return {
    log: input.log,
    open(history, on, historyDestination) {
      const session = input.session();
      const abort = new AbortController();
      let sessionId: string | null = null;
      let ended = false;
      const events = session.initialConfig.pipe(
        Effect.flatMap((config) =>
          config.environment.capabilities.voiceFrontModels === true
            ? runStreamInSession(session, WS_METHODS.voiceSessionOpen, {
                ...input.start,
                history,
                ...(historyDestination === undefined ? {} : { historyDestination }),
              }).pipe(
                Stream.runForEach((event) =>
                  Effect.sync(() => {
                    if (event.type === "ready") sessionId = event.sessionId;
                    on(event);
                  }),
                ),
              )
            : Effect.fail(new VoiceSessionError({ code: "engine-unavailable" })),
        ),
        Effect.exit,
      );
      // Deferred so the caller holds this handle before the first event arrives.
      const done = Promise.resolve()
        .then(() => (abort.signal.aborted ? Exit.void : run(events, abort.signal)))
        .then(
          (exit) => {
            if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return;
            const refusal = Cause.squash(exit.cause);
            throw isVoiceSessionError(refusal) ? refusal : new Error(String(refusal));
          },
          (error: unknown) => {
            if (!abort.signal.aborted) throw error;
          },
        );
      const send = (message: VoiceSessionClientMessage): Promise<void> => {
        if (sessionId === null) return Promise.reject(new Error("voice session not ready"));
        input.onSend?.(message);
        return run(requestInSession(session, WS_METHODS.voiceSessionSend, { sessionId, message }));
      };
      return {
        done,
        send,
        end() {
          if (ended) return;
          ended = true;
          // The server answers `end` with `closed`; a start still in flight is abandoned.
          if (sessionId === null) abort.abort();
          else send({ type: "end" }).catch(() => abort.abort());
        },
      };
    },
  };
}
