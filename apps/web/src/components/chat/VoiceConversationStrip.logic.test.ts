import type { ConversationState, SpokenSendItem } from "@t3tools/client-runtime/voice-conversation";
import { MessageId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  lastSpokenDelivery,
  voiceCaptureClosed,
  voiceStripPhase,
} from "./VoiceConversationStrip.logic";

const SPEECH = { speaking: false, replyReady: false, caption: null, more: false, voiceOff: false };
const state = (patch: Partial<ConversationState>): ConversationState => ({
  status: { kind: "listening" },
  gate: [],
  utterance: null,
  headphones: false,
  speech: SPEECH,
  transcript: null,
  notice: null,
  frontModel: null,
  ...patch,
});

describe("voiceStripPhase", () => {
  it("names the open utterance first, then our audio, then what gates capture, then the run", () => {
    const speaking = { ...SPEECH, speaking: true };
    const cases: Array<[ConversationState, boolean, ReturnType<typeof voiceStripPhase>]> = [
      [state({ status: { kind: "capturing" }, speech: speaking }), true, { kind: "hearing" }],
      [
        state({ status: { kind: "transcribing" }, gate: ["request"] }),
        true,
        { kind: "transcribing" },
      ],
      [state({ speech: speaking, gate: ["request"] }), true, { kind: "speaking" }],
      // A cue or the echo tail closes half-duplex capture without a spoken reply.
      [state({ gate: ["playback"] }), false, { kind: "speaking" }],
      [state({ gate: ["editing", "request"] }), true, { kind: "request" }],
      [state({ gate: ["background", "editing"] }), false, { kind: "editing" }],
      [state({ gate: ["background"] }), false, { kind: "background" }],
      [state({ status: { kind: "sending" } }), true, { kind: "sending" }],
      [state({}), true, { kind: "working" }],
      [state({}), false, { kind: "listening" }],
      [state({ status: { kind: "muted" }, speech: speaking }), false, { kind: "muted" }],
      [
        state({ status: { kind: "paused", reason: "stopped" }, speech: speaking }),
        true,
        { kind: "paused", reason: "stopped" },
      ],
      [
        state({ status: { kind: "standby", reason: "presence" } }),
        false,
        { kind: "standby", reason: "presence" },
      ],
    ];
    for (const [input, working, phase] of cases) {
      expect(voiceStripPhase(input, working)).toEqual(phase);
    }
  });

  it("counts capture closed only while muted, in standby, paused or ended", () => {
    expect(voiceCaptureClosed(null)).toBe(true);
    for (const status of [
      { kind: "muted" },
      { kind: "standby", reason: "idle" },
      { kind: "paused", reason: "connection-lost" },
      { kind: "ended", reason: "user" },
    ] as const) {
      expect(voiceCaptureClosed(state({ status }))).toBe(true);
    }
    for (const kind of ["listening", "capturing", "transcribing", "sending"] as const) {
      expect(voiceCaptureClosed(state({ status: { kind } }))).toBe(false);
    }
  });
});

const item = (id: string, status: SpokenSendItem["status"] = "sending"): SpokenSendItem => ({
  id,
  text: `text ${id}`,
  status,
  reason: status === "unsent" ? { kind: "refused", refusal: "request-pending" } : null,
  messageId: MessageId.make(`message-${id}`),
});

describe("the last voice message", () => {
  const latest = (id: string, sent: boolean) => ({
    id,
    text: `text ${id}`,
    messageId: MessageId.make(`message-${id}`),
    sent,
  });

  it("shows its own delivery while held, then sent, or queued behind a run", () => {
    expect(lastSpokenDelivery(latest("a", false), [item("a")], [])).toEqual({ kind: "sending" });
    expect(lastSpokenDelivery(latest("a", true), [], [])).toEqual({ kind: "sent" });
    const queuedRun = { userMessageId: MessageId.make("message-a"), status: "queued" as const };
    expect(lastSpokenDelivery(latest("a", true), [], [queuedRun])).toEqual({ kind: "queued" });
  });

  it("shows nothing once it left without a confirmed send, or after Stop cleared it", () => {
    expect(lastSpokenDelivery(latest("a", false), [], [])).toBeNull();
    expect(lastSpokenDelivery(null, [item("b", "uncertain")], [])).toBeNull();
  });

  it("keeps an unsent newest message's reason", () => {
    expect(lastSpokenDelivery(latest("c", false), [item("c", "unsent")], [])).toEqual({
      kind: "unsent",
      reason: { kind: "refused", refusal: "request-pending" },
    });
  });
});
