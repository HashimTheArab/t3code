import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import {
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
  { type: "closed", reason: "idle" },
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
  expect(encodeVoiceError(new VoiceSessionError({ code: "session-limit" }))).toEqual({
    _tag: "VoiceSessionError",
    code: "session-limit",
  });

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
