import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  EnvironmentAuthorizationError,
  MessageId,
  OrchestrationV2DispatchCommandError,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { spokenTurnInput, submitOutcome } from "./useVoiceConversation.logic";

const send = {
  threadId: ThreadId.make("thread-voice"),
  text: "run the tests",
  messageId: MessageId.make("message-voice"),
  commandId: CommandId.make("command-voice"),
};

const failure = (error: unknown) => AsyncResult.failure(Cause.fail(error));
const dispatchError = (refusal?: "request-pending") =>
  new OrchestrationV2DispatchCommandError({
    commandId: send.commandId,
    commandType: "message.dispatch",
    message: "Failed to dispatch orchestration V2 command",
    ...(refusal === undefined ? {} : { refusal }),
  });

describe("spoken sends", () => {
  it.each([
    ["queue", "queue"],
    ["steer", "auto"],
  ] as const)(
    "carry the thread's modes, the spoken context and no model, resend on, and the %s preference",
    (preference, dispatchMode) => {
      expect(
        spokenTurnInput(
          { runtimeMode: "approval-required", interactionMode: "plan" },
          send,
          preference,
        ),
      ).toStrictEqual({
        threadId: send.threadId,
        commandId: send.commandId,
        message: {
          messageId: send.messageId,
          role: "user",
          text: "run the tests",
          attachments: [],
          context: { version: 1, spoken: true, records: [] },
        },
        runtimeMode: "approval-required",
        interactionMode: "plan",
        dispatchMode,
      });
    },
  );

  it.each([
    ["sent", AsyncResult.success(null), { kind: "sent" }],
    [
      "a request at hand-off",
      AsyncResult.success({ kind: "request" } as const),
      { kind: "unsent", reason: { kind: "request" } },
    ],
    [
      "a server without spoken messages",
      AsyncResult.success({ kind: "refused", refusal: "no-spoken-capability" } as const),
      { kind: "unsent", reason: { kind: "refused", refusal: "no-spoken-capability" } },
    ],
    [
      "the server's spoken refusal",
      failure(dispatchError("request-pending")),
      { kind: "unsent", reason: { kind: "refused", refusal: "request-pending" } },
    ],
    // Each can follow a commit, so the send may be on the thread.
    ["a rejected dispatch", failure(dispatchError()), { kind: "uncertain" }],
    [
      "a refused authorization",
      failure(
        new EnvironmentAuthorizationError({
          message: "Not allowed",
          requiredScope: AuthOrchestrationOperateScope,
        }),
      ),
      { kind: "uncertain" },
    ],
    [
      "the resend giving up",
      failure(
        new EnvironmentRpcUnavailableError({ environmentId: "environment-1", message: "Offline" }),
      ),
      { kind: "uncertain" },
    ],
    ["a defect", AsyncResult.failure(Cause.die(new Error("boom"))), { kind: "uncertain" }],
  ] as const)("classify %s", (_label, result, outcome) => {
    expect(submitOutcome(result as Parameters<typeof submitOutcome>[0])).toEqual(outcome);
  });
});
