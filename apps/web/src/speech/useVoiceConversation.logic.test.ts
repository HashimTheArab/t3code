import {
  CommandId,
  MessageId,
  OrchestrationV2DispatchCommandError,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { spokenTurnInput, submitOutcome } from "./useVoiceConversation.logic";

const send = {
  threadId: ThreadId.make("thread-voice"),
  text: "run the tests",
  messageId: MessageId.make("message-voice"),
  commandId: CommandId.make("command-voice"),
  context: { spoken: true },
  dispatchMode: "queue",
} as const;

class SpokenSendNotAdmittedError extends Schema.TaggedError<SpokenSendNotAdmittedError>()(
  "SpokenSendNotAdmittedError",
  { reason: Schema.String },
) {}

const failure = (error: unknown) => AsyncResult.failure(Cause.fail(error));
const refusal = new OrchestrationV2DispatchCommandError({
  commandId: send.commandId,
  commandType: "message.dispatch",
  message: "A request is pending.",
  refusal: "request-pending",
});

describe("spoken sends", () => {
  it("carry the thread's own modes, the spoken context and no model, and are never resent", () => {
    expect(
      spokenTurnInput({ runtimeMode: "approval-required", interactionMode: "plan" }, send),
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
      dispatchMode: "queue",
      resendAfterSocketLoss: false,
    });
  });

  it.each([
    ["sent", AsyncResult.success({ sequence: 1 }), true, null, { kind: "sent" }],
    [
      "a lost socket after admission",
      failure(new Error("socket closed")),
      true,
      null,
      { kind: "failed", committed: "unknown" },
    ],
    [
      "the server's spoken refusal",
      failure(refusal),
      true,
      null,
      { kind: "refused", reason: "request-pending" },
    ],
    [
      "a session replaced before the frame",
      failure(new SpokenSendNotAdmittedError({ reason: "session-replaced" })),
      false,
      null,
      { kind: "failed", committed: "no", cause: "connection-lost" },
    ],
    [
      "a server without spoken messages",
      failure(new SpokenSendNotAdmittedError({ reason: "no-spoken-capability" })),
      false,
      null,
      { kind: "refused", reason: "no-spoken-capability" },
    ],
    [
      "an edit open at the frame",
      failure(new SpokenSendNotAdmittedError({ reason: "withdrawn" })),
      false,
      "editing",
      { kind: "failed", committed: "no", cause: "editing" },
    ],
  ] as const)("classify %s by admission", (_label, result, admitted, refused, outcome) => {
    expect(submitOutcome(result, admitted, refused)).toEqual(outcome);
  });
});
