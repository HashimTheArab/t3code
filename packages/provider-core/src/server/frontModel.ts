import { FrontModelFailure, type FrontModelUnavailable, type ThreadId } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

/**
 * A code only: vendor text can echo the key or the user's words. `incomplete` is a reply cut short;
 * `usage-limit`, `auth-failed` and `policy-blocked` mean the instance can no longer run it.
 */
export class FrontModelError extends Schema.TaggedError<FrontModelError>()("FrontModelError", {
  reason: Schema.Literals([
    ...FrontModelFailure.literals,
    "incomplete",
    "usage-limit",
    "auth-failed",
    "policy-blocked",
  ]),
}) {}

/** Runs `send`, the hand-off of the user's words, under the consent check, or stops the call. */
export type FrontModelGuard = <A>(send: Effect.Effect<A>) => Effect.Effect<A, FrontModelError>;

// What a front-model CLI needs to start, sign in and reach the network. Nothing here configures it.
const FRONT_MODEL_PROCESS_VARIABLES = [
  "PATH",
  // Travels with PATH, or a same-named `mise x` wrapper resolves itself and loops (os-jank.ts).
  "__MISE_DIFF",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "XDG_RUNTIME_DIR",
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "ProgramData",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

/** The defined values of those variables and of `extra`, and nothing else from `env`. */
export const pickFrontModelProcessEnv = (
  env: NodeJS.ProcessEnv,
  extra: ReadonlyArray<string> = [],
): Record<string, string> => {
  const picked: Record<string, string> = {};
  for (const name of [...FRONT_MODEL_PROCESS_VARIABLES, ...extra]) {
    const value = env[name];
    if (value !== undefined) picked[name] = value;
  }
  return picked;
};

/** A provider instance's own model as a voice front model, on the user's sign-in. */
export interface ProviderFrontModel {
  readonly model: string; // the slug usage windows are matched against
  /** Where this instance would send the user's words now, or why it cannot. */
  authorize(): Effect.Effect<FrontModelRoute | { readonly unavailable: FrontModelUnavailable }>;
}

/** One resolved route; its launch credentials stay inside `open`. */
export interface FrontModelRoute {
  readonly route: "subscription" | "endpoint";
  readonly destination: string; // the origin the user's words go to
  readonly launch: string; // the launch environment, credentials included; never shown or logged
  /** Closing the scope ends the session and waits for its process to exit. */
  open(input: {
    readonly threadId: ThreadId;
    readonly system: string;
  }): Effect.Effect<ProviderFrontModelSession, FrontModelError, Scope.Scope>;
}

export interface ProviderFrontModelSession {
  /** One reply's text deltas; ending the stream early leaves the session not `reusable`. */
  turn(input: {
    readonly message: string;
    readonly guard: FrontModelGuard;
  }): Stream.Stream<string, FrontModelError>;
  /** False once it may still hold an earlier turn, so the caller replaces it. */
  reusable(): boolean;
}
