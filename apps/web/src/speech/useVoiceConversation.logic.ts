import {
  SpokenSendNotAdmittedError,
  type StartThreadTurnInput,
} from "@t3tools/client-runtime/operations";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  SpokenAdmission,
  SpokenSubmit,
  SpokenSubmitOutcome,
} from "@t3tools/client-runtime/voice-conversation";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** The command for one spoken message: the thread's own modes, no model, never resent. */
export function spokenTurnInput(
  thread: Pick<ThreadStructure["thread"], "runtimeMode" | "interactionMode">,
  send: SpokenSubmit,
): StartThreadTurnInput {
  return {
    threadId: send.threadId,
    commandId: send.commandId,
    message: {
      messageId: send.messageId,
      role: "user",
      text: send.text,
      attachments: [],
      context: { version: 1, spoken: true, records: [] },
    },
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    dispatchMode: send.dispatchMode,
    resendAfterSocketLoss: false,
  };
}

const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);
const isNotAdmitted = Schema.is(SpokenSendNotAdmittedError);
const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

// Before admission nothing was sent, so a failure is unsent with its cause; after it, only a
// refusal proves the command did not commit.
export function submitOutcome(
  result: AtomCommandResult<unknown, unknown>,
  admitted: boolean,
  refusal: SpokenAdmission,
): SpokenSubmitOutcome {
  if (result._tag === "Success") return { kind: "sent" };
  const error = squashAtomCommandFailure(result);
  if (admitted) {
    return isDispatchError(error) && error.refusal !== undefined
      ? { kind: "refused", reason: error.refusal }
      : { kind: "failed", committed: "unknown" };
  }
  if (refusal !== null && refusal !== "withdrawn") {
    return { kind: "failed", committed: "no", cause: refusal };
  }
  const reason = isNotAdmitted(error) ? error.reason : null;
  if (reason === "no-spoken-capability") return { kind: "refused", reason };
  return reason === "session-replaced" || isUnavailable(error)
    ? { kind: "failed", committed: "no", cause: "connection-lost" }
    : { kind: "failed", committed: "no" };
}
