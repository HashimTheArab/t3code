import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  appendFrontModelExchange,
  EnvironmentSpeechModel,
  EnvironmentSpeechStatus,
  FRONT_MODEL_HISTORY_MAX_EXCHANGES,
  FrontModelHistory,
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
const decodeHistory = Schema.decodeSync(FrontModelHistory);
const decodeUnknownHistory = Schema.decodeUnknownSync(FrontModelHistory);

describe("front model history", () => {
  const exchange = (user: string, speech: string, heardChars?: number) =>
    appendFrontModelExchange([], {
      user,
      speech,
      ...(heardChars === undefined ? {} : { heardChars }),
    })[0];

  it("stores a cut reply as what was heard plus a marker", () => {
    expect(exchange("fix it", "Let me pass that on. Then I can tell you more.", 20)).toEqual({
      user: "fix it",
      reply: "Let me pass that on. [interrupted]",
    });
    expect(exchange("fix it", "Let me pass that on.", 0)?.reply).toBe("[interrupted]");
    expect(exchange("fix it", "🦊🦊 done", 3)?.reply).toBe("🦊 [interrupted]");
    expect(exchange("fix it", "Let me pass that on.", 99)?.reply).toBe("Let me pass that on.");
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

  it("round-trips through the client-held form and rejects an oversized one", () => {
    let history: FrontModelHistory = [];
    history = appendFrontModelExchange(history, {
      user: "run the tests",
      speech: "Let me pass that on.",
    });
    history = appendFrontModelExchange(history, {
      user: "is it done",
      speech: "Not yet; it is still running.",
      heardChars: 8,
    });
    const wire = JSON.stringify(encodeHistoryJson(history));
    expect(decodeHistoryJson(JSON.parse(wire))).toEqual(history);
    const decode = decodeUnknownHistory;
    expect(() =>
      decode(Array.from({ length: FRONT_MODEL_HISTORY_MAX_EXCHANGES + 1 }, () => history[0])),
    ).toThrow();
    expect(() => decode([{ user: "x".repeat(2_001), reply: "" }])).toThrow();
    expect(() => decode([{ user: "", reply: "x".repeat(1_001) }])).toThrow();
  });
});
