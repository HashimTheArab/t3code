import {
  type FrontModelEligibility,
  FrontModelFailure,
  type FrontModelHistory,
  type FrontModelRuntimeSelection,
  FrontModelUnavailable,
  type ThreadId,
  type VoiceEngineCapabilities,
  type VoiceSessionEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export class VoiceEngineError extends Schema.TaggedError<VoiceEngineError>()("VoiceEngineError", {
  engine: Schema.String,
  operation: Schema.Literals(["open", "turn", "events"]),
  cause: Schema.Defect(),
  // The session's refusal or close reason; otherwise it is `engine-failed` or `engine-closed`.
  unavailable: Schema.optional(FrontModelUnavailable),
  failure: Schema.optional(FrontModelFailure), // a failed turn's reason
}) {
  override get message(): string {
    return `Voice engine ${this.engine} failed to ${this.operation === "events" ? "stream its reply" : this.operation}.`;
  }
}

export type VoiceEngineEvent = Extract<
  VoiceSessionEvent,
  { readonly type: "reply.delta" | "reply.end" | "delegate" }
>;

/**
 * One conversation inside an engine. A turn's events are its deltas and at most one delegate,
 * then `reply.end`; reply ids are unique within the session.
 */
export interface VoiceEngineSession {
  /**
   * Resolves once the reply ended, or at once for an engine that replies elsewhere; its events
   * arrive on `events`. Failing is a failed turn, and cancelling it cancels the reply.
   */
  readonly turn: (input: {
    readonly utteranceId: string;
    readonly transcript: string;
  }) => Effect.Effect<void, VoiceEngineError>;
  readonly context: (stateBlock: string) => Effect.Effect<void>;
  /**
   * The last reply was cut after `heardChars`; it always arrives before the next turn, and the
   * session drops the rest of that reply.
   */
  readonly interrupt: (heardChars: number) => Effect.Effect<void>;
  /** A hint that a turn is likely soon, so a sleeping runtime wakes; never sent during a turn. */
  readonly prewarm: Effect.Effect<void>;
  /** Ending or failing closes the voice session. */
  readonly events: Stream.Stream<VoiceEngineEvent, VoiceEngineError>;
  readonly destination?: string; // the one origin this session sends the user's words to
}

/** Turns the user's words into a spoken reply and, when asked for, one send for the client. */
export interface VoiceEngine {
  readonly id: string;
  readonly capabilities: VoiceEngineCapabilities;
  /** Closing the scope closes the engine session. */
  readonly open: (input: {
    readonly threadId: ThreadId;
    readonly history: FrontModelHistory;
    readonly historyDestination?: string | undefined;
    readonly runtime?: FrontModelRuntimeSelection | undefined;
  }) => Effect.Effect<VoiceEngineSession, VoiceEngineError, Scope.Scope>;
  /** For an engine with front models: each runtime it could run on now, or why not. */
  readonly frontModels?: Effect.Effect<ReadonlyArray<FrontModelEligibility>>;
}

export class VoiceEngines extends Context.Service<VoiceEngines, ReadonlyMap<string, VoiceEngine>>()(
  "t3/speech/VoiceEngine/VoiceEngines",
) {}
