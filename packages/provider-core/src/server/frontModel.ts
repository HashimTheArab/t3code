import { FrontModelFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * Why a front-model request failed, as a code only: vendor text and request details can echo the
 * key or the user's words. `incomplete` is a reply cut short (output limit, refusal, no end).
 */
export class FrontModelError extends Schema.TaggedError<FrontModelError>()("FrontModelError", {
  reason: Schema.Literals([...FrontModelFailure.literals, "incomplete"]),
  status: Schema.optional(Schema.Number),
}) {}
