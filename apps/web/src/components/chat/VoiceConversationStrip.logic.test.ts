import type { ConversationState, SpokenSendItem } from "@t3tools/client-runtime/voice-conversation";
import { MessageId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  followLastSpoken,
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
      [state({ gate: ["send-unknown", "request"] }), true, { kind: "request" }],
      [state({ gate: ["editing"] }), false, { kind: "editing" }],
      [state({ gate: ["send-unknown"] }), false, { kind: "send-unknown" }],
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
  it("is sent once a confirmed send takes it out of the ledger, or queued behind a run", () => {
    const sending = [item("a")];
    const last = followLastSpoken(null, sending, 0);
    expect(lastSpokenDelivery(last, sending, [])).toEqual({ kind: "sending" });
    const after = followLastSpoken(last, [], 1);
    expect(lastSpokenDelivery(after, [], [])).toEqual({ kind: "sent" });
    expect(followLastSpoken(after, [], 1)).toBe(after);
    const queuedRun = { userMessageId: MessageId.make("message-a"), status: "queued" as const };
    expect(lastSpokenDelivery(after, [], [queuedRun])).toEqual({ kind: "queued" });
  });

  it("shows nothing for one that left without a confirmed send, such as after Stop", () => {
    const last = followLastSpoken(null, [item("a")], 3);
    expect(lastSpokenDelivery(followLastSpoken(last, [], 3), [], [])).toBeNull();
  });

  it("never turns sent when an earlier send confirms after it was dropped by Stop", () => {
    const inFlight = item("a");
    let last = followLastSpoken(null, [inFlight, item("b", "waiting")], 0);
    expect(last?.item.id).toBe("b");
    last = followLastSpoken(last, [inFlight], 0); // Stop discards b
    last = followLastSpoken(last, [], 1); // a confirms
    expect(lastSpokenDelivery(last, [], [])).toBeNull();
  });

  it("never turns sent when an earlier unknown send confirms after it was moved", () => {
    const unknown = item("a", "unknown");
    const withdrawn = item("b", "unsent");
    let last = followLastSpoken(null, [unknown, withdrawn], 4);
    last = followLastSpoken(last, [unknown], 4); // Move to composer takes b
    last = followLastSpoken(last, [], 5); // reconcile commits a
    expect(lastSpokenDelivery(last, [], [])).toBeNull();
  });

  it("keeps following the newest message when an older one is still held", () => {
    const unknown = item("a", "unknown");
    let last = followLastSpoken(null, [unknown], 0);
    last = followLastSpoken(last, [unknown, item("b")], 0);
    expect(last?.item.id).toBe("b");
    // b was confirmed; the older unknown one never becomes the newest again.
    last = followLastSpoken(last, [unknown], 1);
    expect(last?.item.id).toBe("b");
    expect(lastSpokenDelivery(last, [unknown], [])).toEqual({ kind: "sent" });
    const refused = item("c", "unsent");
    expect(lastSpokenDelivery(followLastSpoken(last, [refused], 1), [refused], [])).toEqual({
      kind: "unsent",
      reason: { kind: "refused", refusal: "request-pending" },
    });
  });
});
