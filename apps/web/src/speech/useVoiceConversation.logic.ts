import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { SpokenSubmit, SpokenSubmitOutcome } from "@t3tools/client-runtime/voice-conversation";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * The command for one spoken message: the thread's own modes, no model. Resent after a lost
 * socket like a typed send; the server turns a steer that would restart or cut a tool into a queue.
 */
export function spokenTurnInput(
  thread: Pick<ThreadStructure["thread"], "runtimeMode" | "interactionMode">,
  send: SpokenSubmit,
  followUpBehavior: "queue" | "steer",
): StartThreadTurnInput {
  return {
    threadId: send.threadId,
    commandId: send.commandId,
    message: {
      messageId: send.messageId,
      role: "user",
      text: send.text,
      attachments: [],
      context: {
        version: 1,
        spoken: true,
        ...(send.spokenHeard === undefined ? {} : { spokenHeard: send.spokenHeard }),
        records: [],
      },
    },
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    dispatchMode: followUpBehavior === "queue" ? "queue" : "auto",
  };
}

const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);

// Once the frame left, it may have committed: only the server's refusal proves it did not.
// `false` is speech withdrawn in the lane, whose outcome the ledger ignores.
export function submitOutcome(result: AtomCommandResult<boolean, unknown>): SpokenSubmitOutcome {
  if (result._tag === "Success") {
    return result.value ? { kind: "sent" } : { kind: "unsent", reason: { kind: "failed" } };
  }
  const error = squashAtomCommandFailure(result);
  return isDispatchError(error) && error.refusal !== undefined
    ? { kind: "unsent", reason: { kind: "refused", refusal: error.refusal } }
    : { kind: "uncertain" };
}
