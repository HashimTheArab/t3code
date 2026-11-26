import type {
  FrontModelHistory,
  ThreadId,
  VoiceEngineCapabilities,
  VoiceSessionEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export class VoiceEngineError extends Schema.TaggedError<VoiceEngineError>()("VoiceEngineError", {
  engine: Schema.String,
  operation: Schema.Literals(["open", "turn", "events"]),
  cause: Schema.Defect(),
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
  /** Resolves once the engine accepted the turn; its reply arrives on `events`. */
  readonly turn: (input: {
    readonly utteranceId: string;
    readonly transcript: string;
  }) => Effect.Effect<void, VoiceEngineError>;
  readonly context: (stateBlock: string) => Effect.Effect<void>;
  /**
   * The last reply was cut after `heardChars`; it always arrives before the next turn, and the
   * session drops the rest of that reply.
   */
  readonly interrupt: (input: {
    readonly replyId: string;
    readonly heardChars: number;
  }) => Effect.Effect<void>;
  /** A cheap, idempotent hint that a turn is likely soon, so a sleeping runtime wakes. */
  readonly prewarm: Effect.Effect<void>;
  /** Ending or failing closes the voice session. */
  readonly events: Stream.Stream<VoiceEngineEvent, VoiceEngineError>;
}

/** Turns the user's words into a spoken reply and, when asked for, one send for the client. */
export interface VoiceEngine {
  readonly id: string;
  readonly capabilities: VoiceEngineCapabilities;
  /** Closing the scope closes the engine session. */
  readonly open: (input: {
    readonly threadId: ThreadId;
    readonly history: FrontModelHistory;
  }) => Effect.Effect<VoiceEngineSession, VoiceEngineError, Scope.Scope>;
}

export class VoiceEngines extends Context.Service<VoiceEngines, ReadonlyMap<string, VoiceEngine>>()(
  "t3/speech/VoiceEngine/VoiceEngines",
) {}

// No engine ships yet; each front-model runtime registers its own.
export const layer = Layer.succeed(VoiceEngines, new Map<string, VoiceEngine>());
