import { FrontModelFailure, type ThreadId } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

/**
 * Why a front-model request failed, as a code only: vendor text and request details can echo the
 * key or the user's words. `incomplete` is a reply cut short (output limit, refusal, no end);
 * `usage-limit` and `auth-failed` mean the account can no longer run it.
 */
export class FrontModelError extends Schema.TaggedError<FrontModelError>()("FrontModelError", {
  reason: Schema.Literals([
    ...FrontModelFailure.literals,
    "incomplete",
    "usage-limit",
    "auth-failed",
  ]),
  status: Schema.optional(Schema.Number),
}) {}

/** A provider instance's own model as a voice front model, on the user's sign-in. */
export interface ProviderFrontModel {
  readonly model: string; // checked against the instance's usage windows
  /**
   * Where this instance would send the user's words now, or why it cannot. `dispatch: false`
   * skips what only a probe knows (version, models), for checks between and after dispatches.
   */
  authorize(input: {
    readonly dispatch: boolean;
  }): Effect.Effect<
    FrontModelRoute | { readonly unavailable: "not-configured" | "policy-blocked" }
  >;
}

/** One resolved route; its launch credentials stay inside `open`. */
export interface FrontModelRoute {
  readonly destination: string; // the origin the user's words go to
  readonly label: string;
  readonly launch: string; // fingerprint of the launch environment; never shown
  /** Closing the scope ends the session and waits for its process to exit. */
  open(input: {
    readonly threadId: ThreadId;
    readonly system: string;
  }): Effect.Effect<ProviderFrontModelSession, FrontModelError, Scope.Scope>;
}

export interface ProviderFrontModelSession {
  /**
   * One reply's text deltas. `send` runs the hand-off of the user's words, and the caller wraps
   * it in its consent check. Ending the stream early leaves the session not `reusable`.
   */
  turn(input: {
    readonly message: string;
    readonly guard: (send: Effect.Effect<void>) => Effect.Effect<void, FrontModelError>;
  }): Stream.Stream<string, FrontModelError>;
  /** False once it may still hold an earlier turn, so the caller replaces it. */
  reusable(): boolean;
}
