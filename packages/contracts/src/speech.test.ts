import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  appendFrontModelExchange,
  CloudSpeechKeys,
  ElevenLabsError,
  ElevenLabsStreamCommand,
  EnvironmentSpeechModel,
  EnvironmentSpeechStatus,
  FRONT_MODEL_HISTORY_MAX_EXCHANGES,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  FrontModelHistory,
  SpeechStreamCommand,
  SpeechStreamEvent,
  STATE_BLOCK_MAX_CHARS,
  VoiceSessionClientMessage,
  VoiceSessionError,
  VoiceSessionEvent,
  VoiceSessionStart,
} from "./speech.ts";

const decodeStatus = Schema.decodeUnknownSync(EnvironmentSpeechStatus);
const encodeStatus = Schema.encodeSync(EnvironmentSpeechStatus);
const decodeModel = Schema.decodeUnknownSync(EnvironmentSpeechModel);
const encodeModel = Schema.encodeSync(EnvironmentSpeechModel);

const legacyStatus = {
  supported: true,
  state: "ready",
  modelId: "test",
  model: "Test",
  size: 100,
  supportsStreaming: false,
  supportsTranslation: false,
  acceleration: "auto",
  modelUnloadTimeout: "never",
  gpuDevices: [],
};
const gpuDevices = [{ id: "gpu", name: "Remote GPU" }];

it.each([
  { acceleration: "cpu", gpuDevices, tier: "cpu" },
  { acceleration: "auto", gpuDevices: [], tier: "cpu" },
  { acceleration: "auto", gpuDevices, tier: "accelerated" },
  { acceleration: "gpu:gpu", gpuDevices: [], tier: "accelerated" },
])("decodes legacy speech status for $acceleration with $gpuDevices", ({ tier, ...settings }) => {
  const status = decodeStatus({
    ...legacyStatus,
    ...settings,
  });
  expect(status).toMatchObject({ ...settings, benchmarkTier: tier });
  expect(encodeStatus(status)).toMatchObject({ benchmarkTier: tier });

  const fallback = { ...legacyStatus, ...settings, benchmarkTier: "cpu" };
  expect(decodeStatus(fallback)).toEqual(fallback);
  expect(() =>
    decodeStatus({
      ...legacyStatus,
      benchmarkTier: "unknown",
    }),
  ).toThrow();
});

it.each([
  { wire: { secondsPer30s: 2.1 }, expected: { accelerated: 2.1 } },
  { wire: { secondsPer30s: null }, expected: { accelerated: null } },
  { wire: { secondsPer30s: 2.1, cpuSecondsPer30s: 5 }, expected: { cpu: 5, accelerated: 2.1 } },
  {
    wire: { secondsPer30s: null, cpuSecondsPer30s: null },
    expected: { cpu: null, accelerated: null },
  },
  {
    wire: { secondsPer30s: { cpu: 5, accelerated: 2.1 } },
    expected: { cpu: 5, accelerated: 2.1 },
  },
  { wire: { secondsPer30s: { accelerated: 2.1 } }, expected: { accelerated: 2.1 } },
])("keeps speech benchmark $wire compatible with old and new clients", ({ wire, expected }) => {
  const model = {
    id: "test",
    name: "Test",
    description: "",
    size: 100,
    languages: ["en"],
    accuracy: 0,
    speed: 0,
    benchmark: { accuracy: { en: { grade: "A-", errorPercent: 4 } }, ...wire },
    recommended: false,
    supportsStreaming: false,
    supportsLanguageDetection: false,
    supportsTranslation: false,
    active: true,
    state: "installed",
  };
  const decoded = decodeModel(model);
  expect(decoded.benchmark).toEqual({
    accuracy: model.benchmark.accuracy,
    secondsPer30s: expected,
  });
  const encoded = encodeModel(decoded);
  const legacyBenchmark = Schema.Struct({ secondsPer30s: Schema.NullOr(Schema.Finite) });
  expect(Schema.decodeUnknownSync(legacyBenchmark)(encoded.benchmark)).toEqual({
    secondsPer30s: expected.accelerated,
  });
  expect(decodeModel(encoded)).toEqual(decoded);
  for (const secondsPer30s of ["2.1", { cpu: 5 }, Number.NaN]) {
    expect(() =>
      decodeModel({
        ...model,
        benchmark: { ...model.benchmark, secondsPer30s },
      }),
    ).toThrow();
  }
});

const historyCodec = Schema.toCodecJson(FrontModelHistory);
const encodeHistoryJson = Schema.encodeSync(historyCodec);
const decodeHistoryJson = Schema.decodeUnknownSync(historyCodec);
const decodeHistory = Schema.decodeUnknownSync(FrontModelHistory);

it("front model history round-trips through the client-held form and rejects an oversized one", () => {
  const history: FrontModelHistory = [
    { user: "run the tests", reply: "Let me pass that on." },
    { user: "is it done", reply: "Not yet; [interrupted]" },
  ];
  const wire = JSON.stringify(encodeHistoryJson(history));
  expect(decodeHistoryJson(JSON.parse(wire))).toEqual(history);
  expect(() =>
    decodeHistory(Array.from({ length: FRONT_MODEL_HISTORY_MAX_EXCHANGES + 1 }, () => history[0])),
  ).toThrow();
  expect(() => decodeHistory([{ user: "x".repeat(2_001), reply: "" }])).toThrow();
  expect(() => decodeHistory([{ user: "", reply: "x".repeat(1_001) }])).toThrow();
});

describe("front model history", () => {
  const exchange = (user: string, speech: string, heardChars?: number) =>
    appendFrontModelExchange([], {
      user,
      speech,
      ...(heardChars === undefined ? {} : { heardChars }),
    })[0];

  it("stores a cut reply as what was heard plus a marker, even when all of it was heard", () => {
    expect(exchange("fix it", "Let me pass that on. Then I can tell you more.", 20)).toEqual({
      user: "fix it",
      reply: "Let me pass that on. [interrupted]",
    });
    expect(exchange("fix it", "Let me pass that on.", 0)?.reply).toBe("[interrupted]");
    expect(exchange("fix it", "🦊🦊 done", 3)?.reply).toBe("🦊 [interrupted]");
    // Each side holds different reply text past what was heard, so a cut never reads as whole.
    expect(exchange("fix it", "Let me pass that on.", 99)?.reply).toBe(
      "Let me pass that on. [interrupted]",
    );
    expect(exchange(" fix it ", " Let me pass that on. ")).toEqual({
      user: "fix it",
      reply: "Let me pass that on.",
    });
  });

  it("keeps the newest exchanges within the cap and every string within its bound", () => {
    let history: FrontModelHistory = [];
    for (let turn = 1; turn <= FRONT_MODEL_HISTORY_MAX_EXCHANGES + 5; turn += 1) {
      history = appendFrontModelExchange(history, { user: `turn ${turn}`, speech: "Okay." });
    }
    expect(history).toHaveLength(FRONT_MODEL_HISTORY_MAX_EXCHANGES);
    expect(history[0]?.user).toBe("turn 6");
    expect(history.at(-1)?.user).toBe(`turn ${FRONT_MODEL_HISTORY_MAX_EXCHANGES + 5}`);
    const long = appendFrontModelExchange([], {
      user: "u".repeat(9_000),
      speech: "r".repeat(9_000),
      heardChars: 8_000,
    });
    expect(() => decodeHistory(long)).not.toThrow();
    expect(long[0]?.reply.endsWith(" [interrupted]")).toBe(true);
  });
});

const voiceClientMessages: ReadonlyArray<VoiceSessionClientMessage> = [
  { type: "context", stateBlock: "Thread state: running." },
  { type: "utterance", utteranceId: "u1", transcript: "run the tests" },
  { type: "interrupt", replyId: "r1", heardChars: 12 },
  { type: "standby" },
  { type: "resume" },
  { type: "trace", utteranceId: "u1", transcriptMs: 120.5, firstAudioMs: 700 },
  { type: "end" },
];
const voiceEvents: ReadonlyArray<VoiceSessionEvent> = [
  {
    type: "ready",
    sessionId: "s1",
    capabilities: { input: "transcript", output: "text", bargeIn: "client" },
  },
  { type: "heard", utteranceId: "u1", transcript: "run the tests" },
  { type: "reply.delta", replyId: "r1", utteranceId: "u1", text: "Sure." },
  { type: "reply.end", replyId: "r1", utteranceId: "u1" },
  { type: "reply.end", replyId: "r1", utteranceId: "u1", problem: "malformed" },
  { type: "delegate", delegationId: "d1", utteranceId: "u1", mode: "verbatim" },
  { type: "delegate", delegationId: "d1", utteranceId: "u1", mode: "rewrite", text: "Fix it" },
  { type: "error", code: "turn-failed", utteranceId: "u1" },
  { type: "error", code: "turn-failed", utteranceId: "u1", reason: "rejected-key" },
  { type: "closed", reason: "idle" },
  { type: "closed", reason: "consent-required" },
  { type: "closed", reason: "usage-limit" },
  { type: "closed", reason: "auth-failed" },
];

const decodeVoiceMessage = Schema.decodeUnknownSync(VoiceSessionClientMessage);
const encodeVoiceMessage = Schema.encodeSync(VoiceSessionClientMessage);
const decodeVoiceEvent = Schema.decodeUnknownSync(VoiceSessionEvent);
const encodeVoiceEvent = Schema.encodeSync(VoiceSessionEvent);
const decodeVoiceStart = Schema.decodeUnknownSync(VoiceSessionStart);
const encodeVoiceError = Schema.encodeSync(VoiceSessionError);

it("voice session messages round-trip and unknown or out-of-bounds ones are rejected", () => {
  for (const message of voiceClientMessages) {
    expect(decodeVoiceMessage(encodeVoiceMessage(message))).toEqual(message);
  }
  for (const event of voiceEvents) expect(decodeVoiceEvent(encodeVoiceEvent(event))).toEqual(event);
  const start = { threadId: "thread-1", engine: "fake", history: [{ user: "hi", reply: "hello" }] };
  expect(decodeVoiceStart(start)).toEqual(start);
  const cascade = {
    ...start,
    engine: "cascade",
    runtime: { kind: "textGenerator", instanceId: "router", model: "claude-haiku-5-5" },
  };
  expect(decodeVoiceStart(cascade)).toEqual(cascade);
  expect(() => decodeVoiceStart({ ...cascade, runtime: { kind: "claude" } })).toThrow();
  const subscription = { ...cascade, runtime: { kind: "providerInstance", instanceId: "claude" } };
  expect(decodeVoiceStart(subscription)).toEqual(subscription);
  for (const code of ["session-limit", "policy-blocked", "usage-limit", "auth-failed"] as const) {
    expect(encodeVoiceError(new VoiceSessionError({ code }))).toEqual({
      _tag: "VoiceSessionError",
      code,
    });
  }

  for (const invalid of [
    { type: "audio", utteranceId: "u1" },
    { type: "played", replyId: "r1" },
    { type: "utterance", utteranceId: "u1" },
    { type: "context", stateBlock: "x".repeat(STATE_BLOCK_MAX_CHARS + 1) },
    { type: "utterance", utteranceId: "u1", transcript: "x".repeat(4_001) },
    { type: "utterance", utteranceId: "x".repeat(129), transcript: "hi" },
    { type: "interrupt", replyId: "r1", heardChars: -1 },
    { type: "trace", utteranceId: "u1", firstDeltaMs: 120_001 },
  ]) {
    expect(() => decodeVoiceMessage(invalid)).toThrow();
  }
  for (const invalid of [
    { type: "reply.cancelled", replyId: "r1" },
    { type: "delegate", delegationId: "d1", utteranceId: "u1", mode: "rewrite" },
    { type: "closed", reason: "revoked" },
  ]) {
    expect(() => decodeVoiceEvent(invalid)).toThrow();
  }
});

it("a bound speech stream's start, ready, endpoints and finish decode; oversized ids do not", () => {
  const decodeCommand = Schema.decodeUnknownSync(SpeechStreamCommand);
  const decodeEvent = Schema.decodeUnknownSync(SpeechStreamEvent);
  const session = {
    sessionId: "s1",
    utteranceId: "u1",
    language: { transcript: "auto", ui: "pt-BR" },
    captureSample: 48_000,
  };
  const start = {
    type: "start",
    options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    endpointing: true,
    session,
  };
  expect(decodeCommand(start)).toEqual(start);
  for (const event of [
    { type: "ready", endpointing: true, bound: true },
    { type: "endpoint", endSample: 9_000, voicedMs: 640, provisional: true },
    { type: "finished", text: "run the tests", turn: "filtered" },
  ]) {
    expect(decodeEvent(event)).toEqual(event);
  }
  for (const invalid of [
    { ...session, utteranceId: "x".repeat(129) },
    { ...session, captureSample: -1 },
    { ...session, language: { transcript: "auto" } },
  ]) {
    expect(() => decodeCommand({ ...start, session: invalid })).toThrow();
  }
  expect(() => decodeEvent({ type: "finished", text: "", turn: "speculative" })).toThrow();
});

const decodeElevenLabsCommand = Schema.decodeUnknownSync(
  Schema.fromJsonString(ElevenLabsStreamCommand),
);
const decodeCloudKeys = Schema.decodeSync(CloudSpeechKeys);
const encodeElevenLabsError = Schema.encodeSync(ElevenLabsError);

it("an ElevenLabs segment is bounded in code points, and older servers' key status still decodes", () => {
  const decodeCommand = decodeElevenLabsCommand;
  // 3,500 emoji are 7,000 UTF-16 units but within the code-point bound.
  expect(
    decodeCommand(JSON.stringify({ type: "segment", id: 0, text: "🎉".repeat(3_500) })),
  ).toMatchObject({
    type: "segment",
  });
  expect(() =>
    decodeCommand(JSON.stringify({ type: "segment", id: 0, text: "a".repeat(3_501) })),
  ).toThrow();
  expect(() => decodeCommand(JSON.stringify({ type: "start", voiceId: "../voices" }))).toThrow();
  expect(decodeCloudKeys({ openai: true, xai: false })).toEqual({
    openai: true,
    xai: false,
  });
  // The reason is the whole wire error: no cause, so no key or vendor text can ride along.
  expect(
    JSON.parse(JSON.stringify(encodeElevenLabsError(new ElevenLabsError({ reason: "quota" })))),
  ).toEqual({ _tag: "ElevenLabsError", reason: "quota" });
});
