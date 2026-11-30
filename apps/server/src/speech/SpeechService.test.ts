import { beforeEach, describe, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import { resolveSpeechVocabulary, SMART_TURN } from "@t3tools/shared/speech";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SPEECH_VOICES } from "./model.ts";
import { listNativeSpeechGpuDevices } from "./native.ts";
import {
  ACCURACY_PERSONAL_WORDS,
  ACCURACY_PROJECT_WORDS,
  MISHEARD_IDENTIFIERS,
  ORDINARY_SENTENCES,
} from "./identifierAccuracy.testFixtures.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import { fixtureBytes, makeFakeHub } from "./SpeechModelStore.testkit.ts";
import * as SpeechService from "./SpeechService.ts";
import { SILERO_VAD } from "./silero.ts";

const native = vi.hoisted(() => ({
  backend: "Vulkan0",
  supportsStreaming: true,
  supportsLongForm: false,
  supportsTranslation: true,
  supportsVocabulary: false,
  languages: ["en", "fr"] as readonly string[],
  begin: vi.fn(async (_options?: unknown, _filterSilence?: boolean, _vadPath?: string) => {}),
  feed: vi.fn(async (_pcm: Float32Array) => ({
    revision: 1,
    text: { committed: "", tentative: "hello" },
  })),
  finish: vi.fn(async () => "hello"),
  reset: vi.fn(async () => {}),
  dispose: vi.fn(),
  transcribe: vi.fn(async (_pcm: Float32Array, _options?: unknown) => ({ text: "hello" })),
}));
const loadNative = vi.hoisted(() =>
  vi.fn(
    async (
      _path: string,
      _signal: AbortSignal,
      _moduleUrl?: string,
      backend: "auto" | "cpu" = "auto",
    ) => {
      native.backend = backend === "cpu" ? "CPU" : "Vulkan0";
      return native;
    },
  ),
);
type FakeVad = {
  reset: () => Promise<void>;
  feed: (pcm: Float32Array) => Promise<number[]>;
  dispose: () => Promise<void>;
};
const loadVad = vi.hoisted(() =>
  vi.fn(async (_path: string, _signal: AbortSignal): Promise<FakeVad> => {
    throw new Error("unset");
  }),
);
type FakeTurn = {
  tryPredict: (pcm: Float32Array) => Promise<number> | undefined;
  dispose: () => Promise<void>;
};
const loadTurn = vi.hoisted(() =>
  vi.fn(async (_path: string, _signal: AbortSignal): Promise<FakeTurn> => {
    throw new Error("unset");
  }),
);
const readyModels = vi.hoisted(() => new Set(["test-model", "fallback-model"]));
const modelDefinitions = vi.hoisted(() => [
  {
    id: "test-model",
    revision: "a".repeat(40),
    filename: "test.gguf",
    sha256: "0".repeat(64),
    name: "test",
    description: "test",
    size: 4,
    languages: ["en", "fr"],
    accuracy: 1,
    benchmark: {
      accuracy: { en: { grade: "A-", errorPercent: 4 } },
      secondsPer30s: { cpu: 3, accelerated: 1.2 },
    },
    speed: 1,
    recommended: true,
    supportsStreaming: true,
    supportsLanguageDetection: false,
    supportsTranslation: true,
  },
  {
    id: "fallback-model",
    revision: "a".repeat(40),
    filename: "fallback.gguf",
    sha256: "0".repeat(64),
    name: "fallback",
    description: "fallback",
    size: 8,
    languages: ["en", "fr"],
    accuracy: 2,
    speed: 2,
    recommended: false,
    supportsStreaming: false,
    supportsLanguageDetection: false,
    supportsTranslation: true,
  },
  {
    id: "linked-model",
    revision: "a".repeat(40),
    filename: "linked.gguf",
    sha256: "0".repeat(64),
    name: "linked",
    description: "linked",
    size: 2,
    languages: ["en"],
    accuracy: 3,
    speed: 3,
    recommended: false,
    supportsStreaming: false,
    supportsLanguageDetection: false,
    supportsTranslation: false,
  },
]);
vi.mock("./native.ts", () => ({
  loadNativeSpeechModel: loadNative,
  loadNativeVad: loadVad,
  loadNativeTurn: loadTurn,
  listNativeSpeechGpuDevices: vi.fn(async () => [{ id: '["vulkan","gpu-1"]', name: "Test GPU" }]),
}));
vi.mock("./model.ts", async (importOriginal) => {
  const { SPEECH_VOICES } = await importOriginal<typeof import("./model.ts")>();
  const { withFixtureFiles } = await import("./SpeechModelStore.testkit.ts");
  const voices = SPEECH_VOICES.map(withFixtureFiles);
  return {
    DEFAULT_SPEECH_MODEL_ID: "test-model",
    SPEECH_MODELS: modelDefinitions,
    getSpeechModel: (modelId: string) => modelDefinitions.find((model) => model.id === modelId),
    SPEECH_VOICES: voices,
    getSpeechVoice: (voiceId: string) => voices.find((voice) => voice.id === voiceId),
    effectiveSpeechLanguage: (model: { languages: string[] }, intent: string) =>
      intent !== "auto" && model.languages.includes(intent) ? intent : "en",
  };
});
const fetchFile: SpeechModelStore.SpeechModelStore["Service"]["download"] = (model) =>
  Effect.sync(() => {
    readyModels.add(model.id);
    return "test.gguf";
  });
const download = vi.fn(fetchFile);
const link = vi.fn<SpeechModelStore.SpeechModelStore["Service"]["link"]>(() => Effect.succeed([]));
const store = Layer.succeed(
  SpeechModelStore.SpeechModelStore,
  SpeechModelStore.SpeechModelStore.of({
    isReady: (model) => Effect.sync(() => readyModels.has(model.id)),
    installedPath: (model) =>
      Effect.sync(() => (readyModels.has(model.id) ? "test.gguf" : undefined)),
    download,
    link: (...args) => link(...args),
    linkedFrom: () => Effect.undefined,
    // Only presence matters to the service; serving is covered with the real store.
    openVerified: (model) =>
      Effect.sync(() =>
        readyModels.has(model.id)
          ? { file: Object.create(null) as FileSystem.File, size: model.size }
          : undefined,
      ),
    remove: (model) =>
      Effect.sync(() => {
        readyModels.delete(model.id);
      }),
  }),
);
const layer = SpeechService.layer.pipe(
  Layer.provide(store),
  Layer.provideMerge(ServerSettings.layerTest({ speechModelId: "test-model" })),
  Layer.provide(NodeServices.layer),
);
const pcm = () => new Uint8Array(new Float32Array([0.25]).buffer);
/** Runs `effect` against a held slot and reports how it ended once the 2 s wait is spent. */
const afterSlotWait = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.result(effect).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("2 seconds");
    return yield* Fiber.join(fiber);
  });

beforeEach(() => {
  vi.clearAllMocks();
  download.mockImplementation(fetchFile);
  loadNative.mockReset();
  loadTurn.mockReset().mockRejectedValue(new Error("unset"));
  native.finish.mockReset();
  native.backend = "Vulkan0";
  native.supportsVocabulary = false;
  native.supportsStreaming = true;
  native.languages = ["en", "fr"];
  readyModels.clear();
  readyModels.add("test-model");
  readyModels.add("fallback-model");
});

it("decodes a pooled Node Buffer without reading adjacent bytes", () => {
  const pool = Buffer.allocUnsafe(64);
  pool.fill(0xff);
  Buffer.from(new Float32Array([0.25]).buffer).copy(pool, 20);
  expect([...SpeechService.decodeSpeechPcm(pool.subarray(20, 24))]).toEqual([0.25]);
});

it("rejects empty, misaligned, non-finite, and oversized PCM as invalid audio", () => {
  for (const input of [
    new Uint8Array(),
    new Uint8Array(3),
    new Uint8Array(new Float32Array([Number.NaN]).buffer),
    new Uint8Array(SpeechService.MAX_SPEECH_BYTES + 4),
  ]) {
    expect(() => SpeechService.decodeSpeechPcm(input)).toThrow(
      expect.objectContaining({ _tag: "SpeechInvalidAudioError" }),
    );
  }
});

it.effect.each(["CPU", "Vulkan0"])(
  "prepares a batch model on %s before audio arrives and reuses it for transcription",
  (backend) =>
    Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      yield* speech.selectModel("fallback-model");
      loadNative.mockImplementationOnce(async () => {
        native.backend = backend;
        return native;
      });
      yield* speech.prepareModel;
      expect(yield* speech.status).toMatchObject({
        benchmarkTier: backend === "CPU" ? "cpu" : "accelerated",
      });
      expect(loadNative).toHaveBeenCalledTimes(1);
      expect(native.transcribe).not.toHaveBeenCalled();
      native.supportsStreaming = false;
      yield* Effect.gen(function* () {
        const stream = yield* speech.startStream({
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "fr",
          speechTranslateToEnglish: true,
          speechSilenceFiltering: false,
        });
        expect(native.begin).toHaveBeenLastCalledWith(
          { timestamps: "none", language: "fr", task: "translate", targetLanguage: "en" },
          false,
          "test.gguf",
        );
        expect(yield* stream.finish).toBe("hello");
      }).pipe(Effect.scoped);
      expect(yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)).toBe("hello");
      expect(loadNative).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layer)),
);

it.effect("sends the chosen language in the spelling the loaded model advertises", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    // Nemotron Streaming 3.5 advertises regional tags while the catalog lists bare codes.
    native.languages = ["en-US", "en-GB", "fr-FR"];
    yield* Effect.gen(function* () {
      const stream = yield* speech.startStream({
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: "fr",
      });
      expect(native.begin).toHaveBeenLastCalledWith(
        { timestamps: "none", language: "fr-FR" },
        true,
        "test.gguf",
      );
      expect(yield* stream.finish).toBe("hello");
    }).pipe(Effect.scoped);
    native.supportsStreaming = false;
    expect(
      yield* speech.transcribe(pcm(), {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: "fr",
      }),
    ).toBe("hello");
    expect(native.transcribe).toHaveBeenLastCalledWith(
      expect.any(Float32Array),
      { timestamps: "none", language: "fr-FR" },
      true,
      "test.gguf",
    );
    // A language the model does not advertise reaches it unchanged, so the model reports it.
    yield* speech.updateAcceleration("cpu");
    native.languages = ["en-US"];
    native.transcribe.mockRejectedValueOnce(new Error("transcribe_run: unsupported language"));
    const rejected = yield* Effect.result(
      speech.transcribe(pcm(), { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "fr" }),
    );
    expect(Result.isFailure(rejected) && rejected.failure).toMatchObject({
      _tag: "SpeechOperationError",
      operation: "inference",
    });
    expect(native.transcribe).toHaveBeenLastCalledWith(
      expect.any(Float32Array),
      { timestamps: "none", language: "fr" },
      true,
      "test.gguf",
    );
    expect(loadNative.mock.calls.map(([path, , , acceleration]) => [path, acceleration])).toEqual([
      ["test.gguf", "auto"],
      ["test.gguf", "cpu"],
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["cancellation", "timeout"] as const)(
  "releases a stalled model preparation on %s",
  (reason) =>
    Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const started = Promise.withResolvers<AbortSignal>();
      const stalled = Promise.withResolvers<typeof native>();
      const disposed = Promise.withResolvers<void>();
      const abandoned = { ...native, dispose: vi.fn(() => disposed.resolve()) };
      loadNative.mockImplementationOnce((_path, signal) => {
        started.resolve(signal);
        return stalled.promise;
      });
      const request = yield* speech.prepareModel.pipe(Effect.forkChild);
      const signal = yield* Effect.promise(() => started.promise);
      try {
        if (reason === "cancellation") {
          yield* Fiber.interrupt(request).pipe(Effect.forkChild({ startImmediately: true }));
        }
        yield* TestClock.adjust(reason === "timeout" ? "2 minutes" : 0);
        expect(signal.aborted).toBe(true);
        const exit = yield* Fiber.await(request);
        expect(Exit.isFailure(exit)).toBe(true);
        if (reason === "timeout") {
          expect(Exit.findErrorOption(exit)).toMatchObject({
            value: { _tag: "SpeechOperationError", operation: "model preparation" },
          });
        }
        yield* speech.selectModel("fallback-model");
        const transcribe = speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
        expect(yield* transcribe).toBe("hello");
        stalled.resolve(abandoned);
        yield* Effect.promise(() => disposed.promise);
        expect(yield* transcribe).toBe("hello");
        expect(loadNative).toHaveBeenCalledTimes(2);
      } finally {
        stalled.resolve(abandoned);
      }
    }).pipe(Effect.provide(layer)),
);

it.effect("rejects model mutations outside the offered registry", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    for (const id of [
      "handy-computer/canary-1b-gguf",
      "handy-computer/granite-speech-5.0-470m-turboctc-nc-gguf",
      "unknown-model",
    ]) {
      for (const mutation of [speech.downloadModel, speech.selectModel, speech.removeModel]) {
        const result = yield* Effect.result(mutation(id));
        expect(Result.isFailure(result) && result.failure).toMatchObject({
          _tag: "SpeechModelNotFoundError",
          modelId: id,
        });
      }
    }
    expect(download).not.toHaveBeenCalled();
    const current = (yield* speech.models(false)).models.find((model) => model.active);
    expect(current?.id).toBe("test-model");
    expect(current).not.toHaveProperty("benchmark");
    expect(
      (yield* speech.models(true)).models.find((model) => model.active)?.benchmark?.secondsPer30s,
    ).toEqual({ cpu: 3, accelerated: 1.2 });
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a detached download exclusive until the transfer finishes", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const helperStarted = yield* Deferred.make<void>();
    let helperStartedDuringInstall = false;
    let helperInterrupted = false;
    download
      .mockImplementationOnce(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as("test.gguf"),
        ),
      )
      .mockImplementationOnce(() =>
        Deferred.isDone(finish).pipe(
          Effect.tap((done) =>
            Effect.sync(() => {
              helperStartedDuringInstall = !done;
            }),
          ),
          Effect.andThen(Deferred.succeed(helperStarted, undefined)),
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              helperInterrupted = true;
            }),
          ),
        ),
      );
    const request = yield* speech.downloadModel("test-model").pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Deferred.await(helperStarted);
    yield* Fiber.interrupt(request);
    yield* Deferred.succeed(finish, undefined);
    yield* TestClock.adjust("16 seconds");
    expect(helperInterrupted).toBe(false);
    const removed = yield* Effect.result(speech.removeModel("test-model"));
    expect(Result.isFailure(removed) && removed.failure).toMatchObject({ _tag: "SpeechBusyError" });
    const join = yield* speech
      .downloadModel("test-model")
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("2 minutes");
    expect(helperInterrupted).toBe(true);
    yield* Fiber.join(join);
    expect(download.mock.calls.map(([model]) => model.id)).toEqual(["test-model", SILERO_VAD.id]);
    expect(helperStartedDuringInstall).toBe(true);
    yield* speech.removeModel("test-model");
    expect(readyModels.has("test-model")).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("voice downloads and native speech never make each other busy", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const voiceId = SPEECH_VOICES[0]!.id;
    const started = yield* Deferred.make<void>();
    download.mockImplementation((model, progress) =>
      model.id === voiceId
        ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
        : fetchFile(model, progress),
    );
    const request = yield* Effect.gen(function* () {
      const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      expect(Result.isSuccess(yield* afterSlotWait(speech.removeModel(voiceId)))).toBe(true);
      const request = yield* speech.downloadModel(voiceId).pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(started), Fiber.join(request).pipe(Effect.asVoid));
      expect(yield* stream.finish).toBe("hello");
      return request;
    }).pipe(Effect.scoped);
    native.finish.mockResolvedValueOnce("again");
    const dictated = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(
      Effect.flatMap((stream) => stream.finish),
      Effect.scoped,
      Effect.result,
    );
    expect(dictated).toMatchObject({ _tag: "Success", success: "again" });
    const removed = yield* Effect.result(speech.removeModel(voiceId));
    expect(Result.isFailure(removed) && removed.failure).toMatchObject({ _tag: "SpeechBusyError" });
    yield* speech.cancelDownload(voiceId);
    expect(yield* Fiber.join(request)).toMatchObject({ cancelled: true });
  }).pipe(Effect.provide(layer)),
);

it.effect("reports cancellation even after the speech weights are installed", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    readyModels.delete("fallback-model");
    const weightsInstalled = yield* Deferred.make<void>();
    const helperStarted = yield* Deferred.make<void>();
    download
      .mockImplementationOnce(() =>
        Effect.sync(() => {
          readyModels.add("fallback-model");
        }).pipe(
          Effect.andThen(Deferred.succeed(weightsInstalled, undefined)),
          Effect.as("test.gguf"),
        ),
      )
      .mockImplementationOnce(() =>
        Deferred.succeed(helperStarted, undefined).pipe(Effect.andThen(Effect.never)),
      );

    const request = yield* speech.downloadModel("fallback-model").pipe(Effect.forkChild);
    yield* Deferred.await(weightsInstalled);
    yield* Deferred.await(helperStarted);
    yield* speech.cancelDownload("fallback-model");

    expect(yield* Fiber.join(request)).toMatchObject({
      cancelled: true,
      models: expect.arrayContaining([
        expect.objectContaining({ id: "fallback-model", state: "installed", active: false }),
        expect.objectContaining({ id: "test-model", active: true }),
      ]),
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("preserves the current model when another client removes a selection candidate", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    yield* speech.removeModel("fallback-model");
    const selection = yield* Effect.result(speech.selectModel("fallback-model"));
    expect(Result.isFailure(selection) && selection.failure).toMatchObject({
      _tag: "SpeechModelNotFoundError",
      modelId: "fallback-model",
    });
    expect(yield* speech.status).toMatchObject({ supported: true, modelId: "test-model" });
  }).pipe(Effect.provide(layer)),
);

it.effect("bounds missing Silero recovery during recording and continues with raw audio", () =>
  Effect.gen(function* () {
    const helperStarted = yield* Deferred.make<void>();
    const helperInterrupted = yield* Deferred.make<void>();
    download.mockImplementationOnce(() =>
      Deferred.succeed(helperStarted, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(helperInterrupted, undefined)),
      ),
    );
    const speech = yield* SpeechService.SpeechService;
    const recording = yield* speech
      .startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
      .pipe(Effect.forkChild);
    yield* Deferred.await(helperStarted);
    yield* TestClock.adjust("14999 millis");
    expect(native.begin).not.toHaveBeenCalled();
    yield* TestClock.adjust("1 millis");
    yield* Deferred.await(helperInterrupted);
    const stream = yield* Fiber.join(recording);
    expect(native.begin).toHaveBeenLastCalledWith(expect.anything(), true, undefined);
    yield* stream.feed(pcm());
    expect(yield* stream.finish).toBe("hello");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps the installed speech model usable when optional Silero acquisition fails", () =>
  Effect.gen(function* () {
    download
      .mockImplementationOnce(() => Effect.succeed("test.gguf"))
      .mockImplementationOnce(() =>
        Effect.fail(
          new PlatformError.PlatformError(
            new PlatformError.SystemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "open",
            }),
          ),
        ),
      );
    const speech = yield* SpeechService.SpeechService;
    const installed = yield* speech.downloadModel("test-model");
    expect(installed).toHaveProperty("cancelled", false);
    expect(installed.models.find((model) => model.id === "test-model")?.state).toBe("installed");
    expect(yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)).toBe("hello");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
        expect(yield* stream.finish).toBe("hello");
      }),
    );
    expect(download).toHaveBeenCalledTimes(2);
    yield* TestClock.adjust("10 minutes");
    expect(yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)).toBe("hello");
    expect(download).toHaveBeenCalledTimes(3);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "allows another model operation after an already-installed download completes immediately",
  () =>
    Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const models = yield* speech.downloadModel("test-model").pipe(
        Effect.provideService(Scheduler.Scheduler, {
          executionMode: "sync",
          shouldYield: () => false,
          makeDispatcher: () => ({ scheduleTask: (task) => task(), flush: () => {} }),
        }),
      );
      expect(models.models.find((model) => model.id === "test-model")?.state).toBe("installed");
      yield* speech.selectModel("fallback-model");
    }).pipe(Effect.provide(layer)),
);

it.effect("honors exact aliases and phrase boundaries in batch and streamed text", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const options = {
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechCustomWords: [
        { term: "AI", aliases: ["ay eye"] },
        { term: "Bob", aliases: ["Robert"] },
        { term: "Roberts", aliases: [] },
        { term: "O'Reilly", aliases: ['"the publisher"'] },
        { term: "GitHub", aliases: [] },
        { term: "McDonald’s", aliases: [] },
        { term: "King’s Cross", aliases: [] },
        { term: "C#", aliases: [] },
        { term: "React", aliases: ["瑞安特"] },
        { term: "Kubernetes", aliases: [] },
        { term: "T3 Code", aliases: [] },
        { term: "VSCode", aliases: [] },
        { term: "iOS", aliases: [] },
      ],
    };
    const spoken =
      'a test with a i and ay eye. Robert, Roberts. "the publisher" and the publisher. (git hub), git (hub). ' +
      "git hub's API, git hub’s API, git’s hub, mac donald's menu, king's cross. vitamin c and plan c. " +
      "我用github和瑞安特，部署到kubernetis上。Robert用git hub。githubで管理する。" +
      "Open T 3 code and VS code. I use I os, not VS CODE or VS CODE's.";
    const expected =
      "a test with AI and AI. Bob, Roberts. O'Reilly and the publisher. (GitHub), git (hub). " +
      "GitHub's API, GitHub’s API, git’s hub, McDonald’s menu, King’s Cross. vitamin c and plan c. " +
      "我用GitHub和React，部署到Kubernetes上。Bob用GitHub。GitHubで管理する。" +
      "Open T3 Code and VSCode. I use iOS, not VSCODE or VSCODE's.";
    native.transcribe.mockResolvedValueOnce({ text: spoken });
    native.finish.mockResolvedValueOnce(spoken);
    expect(yield* speech.transcribe(pcm(), options)).toBe(expected);
    const stream = yield* speech.startStream(options);
    expect(yield* stream.finish).toBe(expected);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("uses vocabulary only for supported transcription and always applies aliases", () =>
  Effect.gen(function* () {
    for (const supportsVocabulary of [false, true]) {
      for (const translate of [false, true]) {
        yield* Effect.gen(function* () {
          native.supportsVocabulary = supportsVocabulary;
          const speech = yield* SpeechService.SpeechService;
          const options = {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "fr" as const,
            speechTranslateToEnglish: translate,
            speechCustomWords: [
              { term: "GitHub", aliases: [] },
              { term: "Bob", aliases: ["Robert"] },
              { term: "T3 Code", aliases: [] },
            ],
            speechHints: ["Server"],
          };
          const vocabulary =
            supportsVocabulary && !translate ? ["Server", "GitHub", "Bob", "T3 Code"] : undefined;
          native.transcribe.mockResolvedValueOnce({ text: "git hub and Robert on the server" });
          expect(yield* speech.transcribe(pcm(), options)).toBe(
            vocabulary ? "git hub and Bob on the server" : "GitHub and Bob on the server",
          );
          const delivered = native.transcribe.mock.lastCall?.[1];
          expect(delivered).toEqual({
            timestamps: "none",
            language: "fr",
            ...(translate ? { task: "translate", targetLanguage: "en" } : {}),
            ...(vocabulary ? { vocabulary } : {}),
          });
          if (translate) return;
          native.feed.mockResolvedValueOnce({
            revision: 1,
            text: { committed: "git hub", tentative: "Robert" },
          });
          native.finish.mockResolvedValueOnce("git hub and Robert on the server");
          const stream = yield* speech.startStream(options);
          expect(yield* stream.feed(pcm())).toEqual({
            revision: 1,
            text: { committed: vocabulary ? "git hub" : "GitHub", tentative: "Bob" },
          });
          expect(yield* stream.finish).toBe(
            vocabulary ? "git hub and Bob on the server" : "GitHub and Bob on the server",
          );
          expect(native.begin.mock.lastCall).toEqual([
            { timestamps: "none", language: "fr", ...(vocabulary ? { vocabulary } : {}) },
            true,
            "test.gguf",
          ]);
        }).pipe(Effect.scoped, Effect.provide(layer));
      }
    }
  }),
);

// The identifier-accuracy gate: a project dictionary must never rewrite ordinary English.
it.effect.each([
  {
    engine: "without vocabulary (the fuzzy corrector)",
    supportsVocabulary: false,
    recall: { personal: 1, project: 11 },
  },
  { engine: "with vocabulary", supportsVocabulary: true, recall: { personal: 0, project: 2 } },
])(
  "conversation transcription $engine: exact identifier recall, no false corrections",
  ({ supportsVocabulary, recall }) =>
    Effect.gen(function* () {
      native.supportsVocabulary = supportsVocabulary;
      const speech = yield* SpeechService.SpeechService;
      // Options the conversation builds for a local engine, with and without the project's words.
      const arms = {
        personal: [],
        project: ACCURACY_PROJECT_WORDS,
      };
      const measured: Record<string, number> = {};
      for (const [arm, project] of Object.entries(arms)) {
        const options = {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "en" as const,
          ...resolveSpeechVocabulary({
            personal: ACCURACY_PERSONAL_WORDS,
            project,
            projectName: "acme-app",
            sharing: "private",
          }).transcription,
        };
        const heard = (text: string) =>
          Effect.suspend(() => {
            native.transcribe.mockResolvedValueOnce({ text });
            return speech.transcribe(pcm(), options);
          });
        const changed: string[] = [];
        for (const sentence of ORDINARY_SENTENCES) {
          const text = yield* heard(sentence);
          if (text !== sentence) changed.push(`${sentence} → ${text}`);
        }
        expect(changed, arm).toEqual([]);
        let hits = 0;
        for (const { heard: said, meant } of MISHEARD_IDENTIFIERS) {
          if ((yield* heard(said)).split(/[\s.,]+/u).includes(meant)) hits += 1;
        }
        measured[arm] = hits;
      }
      // Out of MISHEARD_IDENTIFIERS.length (13). A vocabulary engine spells terms itself, so the
      // host only restores their case; this fake engine returns the heard text unchanged.
      expect(measured).toEqual(recall);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("unloads after the chosen idle period and reloads on the next recording", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    yield* speech.updateModelUnloadTimeout("min_2");
    yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
    yield* TestClock.adjust(2 * 60_000 - 1);
    expect(native.dispose).not.toHaveBeenCalled();
    yield* TestClock.adjust(1);
    expect(native.dispose).toHaveBeenCalledOnce();
    yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
    expect(loadNative).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  {
    cue: undefined,
    remove: true,
    text: "First paragraph.\n\nSecond paragraph.",
    expected: "First paragraph.\n\nSecond paragraph.",
  },
  {
    cue: undefined,
    remove: true,
    text: "First um\n\nuh Second.",
    expected: "First\n\nSecond.",
  },
  {
    cue: undefined,
    remove: true,
    text: "First um\r\n\r\nuh Second.",
    expected: "First\r\n\r\nSecond.",
  },
  { cue: "um", remove: true, text: "Make it red, um, blue.", expected: "Make it red, um, blue." },
  {
    cue: "uh no",
    remove: true,
    text: "Make it red, uh no, blue.",
    expected: "Make it red, uh no, blue.",
  },
  {
    cue: "uh no",
    remove: true,
    text: "Uh, Make it red, UH  NO, blue. Uh nope.",
    expected: "Make it red, UH NO, blue. nope.",
  },
  {
    cue: " UM ",
    remove: true,
    text: "Uh, Make it red, um, blue.",
    expected: "Make it red, um, blue.",
  },
  {
    cue: undefined,
    remove: true,
    text: "Uh, Make it red, um, blue.",
    expected: "Make it red, blue.",
  },
  {
    cue: "um",
    remove: false,
    text: "Uh, Make it red, um, blue.",
    expected: "Uh, Make it red, um, blue.",
  },
])(
  "preserves only an explicit correction cue during batch and stream filler removal: $cue / $remove",
  ({ cue, remove, text, expected }) =>
    Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const options = {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: "en",
        speechRemoveFillerWords: remove,
        speechCustomWords: [{ term: "um", aliases: [] }],
        ...(cue === undefined ? {} : { speechCorrectionWord: cue }),
      };
      native.transcribe.mockResolvedValueOnce({ text });
      native.finish.mockResolvedValueOnce(text);
      expect(yield* speech.transcribe(pcm(), options)).toBe(expected);
      const stream = yield* speech.startStream(options);
      expect(yield* stream.finish).toBe(expected);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("holds model ownership until the stream scope closes and preserves silence", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    yield* Effect.gen(function* () {
      const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      const busy = yield* afterSlotWait(speech.selectModel("fallback-model"));
      expect(Result.isFailure(busy) && busy.failure).toMatchObject({ _tag: "SpeechBusyError" });
      yield* stream.feed(new Uint8Array(new Float32Array(160).buffer));
      expect(native.feed.mock.calls[0]?.[0]).toHaveLength(160);
      expect(yield* stream.finish).toBe("hello");
    }).pipe(Effect.scoped);
    expect(native.dispose).not.toHaveBeenCalled();
    yield* speech.selectModel("fallback-model");
    expect(native.dispose).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layer)),
);

it.effect("resets cancelled streams and reuses the loaded model", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(Effect.scoped);
    expect(native.reset).toHaveBeenCalledOnce();
    expect(native.dispose).not.toHaveBeenCalled();
    yield* Effect.gen(function* () {
      const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      yield* stream.feed(pcm());
      yield* stream.finish;
    }).pipe(Effect.scoped);
    expect(loadNative).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layer)),
);

it.effect("releases a failed stream start without waiting for its socket scope to close", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const socket = yield* Scope.fork(yield* Effect.scope);
    yield* speech.updateAcceleration("cpu");
    native.begin.mockRejectedValueOnce(new Error("cannot start streaming"));
    const error = yield* speech
      .startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
      .pipe(Scope.provide(socket), Effect.flip);
    expect(error._tag).toBe("SpeechOperationError");
    expect(yield* speech.status).toMatchObject({ state: "ready" });
    expect(native.dispose).toHaveBeenCalledOnce();
    const next = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
    yield* Scope.close(socket, Exit.void);
    expect(yield* speech.status).toMatchObject({ state: "transcribing" });
    expect(yield* next.finish).toBe("hello");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("closes its scope without waiting for hung native inference", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    native.transcribe.mockImplementationOnce(() => {
      started.resolve();
      return new Promise(() => {});
    });
    yield* Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const request = yield* speech
        .transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(request);
    }).pipe(Effect.provide(layer));
    expect(native.dispose).toHaveBeenCalledOnce();
  }),
);

it.effect("reports unsupported hosts without wrapping a synthetic cause", () =>
  Effect.gen(function* () {
    const upload = vi.fn(() => Effect.succeed("uploaded"));
    const { status, failure, endpointing } = yield* Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      // Clients synthesize voices, so this host still downloads them.
      yield* speech.downloadModel(SPEECH_VOICES[0]!.id);
      return {
        status: yield* speech.status,
        failure: yield* Effect.flip(speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)),
        // Like a host without Silero: the client records the cloud utterance and uploads it.
        endpointing: yield* speech
          .startEndpointingStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, upload)
          .pipe(Effect.scoped),
      };
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Architecture, "arm64"),
    );
    expect(status).toMatchObject({ supported: false });
    expect(failure).toMatchObject({
      _tag: "SpeechUnsupportedPlatformError",
      platform: "win32",
      architecture: "arm64",
    });
    expect(endpointing).toBeUndefined();
    expect(download.mock.calls).toEqual(
      SPEECH_VOICES[0]!.files.map((file) => [file, expect.any(Object)]),
    );
    expect(upload).not.toHaveBeenCalled();
  }),
);

it.effect("a held slot freed within 2 s is taken by the waiter", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const holder = yield* Scope.make();
    yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(Scope.provide(holder));
    const waiting = yield* speech
      .selectModel("fallback-model")
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1999 millis");
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* Scope.close(holder, Exit.void);
    yield* Fiber.join(waiting);
    expect(yield* speech.status).toMatchObject({ modelId: "fallback-model" });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a waiter that loses the slot to another keeps waiting inside its own 2 s", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const [first, second] = [yield* Scope.make(), yield* Scope.make()];
    yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(Scope.provide(first));
    const winner = yield* speech
      .startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
      .pipe(Scope.provide(second), Effect.forkChild({ startImmediately: true }));
    const loser = yield* speech
      .selectModel("fallback-model")
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    yield* Scope.close(first, Exit.void);
    yield* Fiber.join(winner);
    expect(loser.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("999 millis");
    yield* Scope.close(second, Exit.void);
    yield* Fiber.join(loser);
    expect(yield* speech.status).toMatchObject({ modelId: "fallback-model" });
  }).pipe(Effect.provide(layer)),
);

it.effect("a waiter interrupted while the slot is held leaves at once without taking it", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const holder = yield* Scope.make();
    yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(Scope.provide(holder));
    const waiting = yield* speech
      .selectModel("fallback-model")
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Fiber.interrupt(waiting);
    yield* Scope.close(holder, Exit.void);
    expect(yield* speech.status).toMatchObject({ modelId: "test-model" });
    yield* speech.selectModel("fallback-model");
  }).pipe(Effect.provide(layer)),
);

it.effect("work that waited for the slot reads the model selection current when it runs", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const holder = yield* Scope.make();
    yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(Scope.provide(holder));
    link.mockImplementationOnce(() =>
      Effect.sync(() => {
        readyModels.add("linked-model");
        return ["linked-model"];
      }),
    );
    const waiting = [
      speech.removeModel("test-model"),
      speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      speech.linkModels("/models"),
    ];
    const fibers = yield* Effect.forEach(waiting, (effect) =>
      Effect.forkChild(effect, { startImmediately: true }),
    );
    yield* Scope.close(holder, Exit.void);
    const [, transcript] = yield* Fiber.joinAll(fibers);
    // Read before the wait, the removed model would be missing and the link would replace the fallback.
    expect(transcript).toBe("hello");
    expect(yield* speech.status).toMatchObject({ modelId: "fallback-model" });
  }).pipe(Effect.provide(layer)),
);

it.effect.each([{ devices: [] }, { devices: [{ id: "gpu", name: "Test GPU" }] }])(
  "retries failed GPU discovery without repeatedly probing on status polls: $devices",
  ({ devices }) =>
    Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const discover = vi.mocked(listNativeSpeechGpuDevices).mockReset();
      discover.mockRejectedValueOnce(new Error("driver not ready")).mockResolvedValueOnce(devices);
      expect(yield* speech.status).toMatchObject({ gpuDevices: [], benchmarkTier: "cpu" });
      yield* speech.status;
      expect(discover).toHaveBeenCalledOnce();
      yield* TestClock.adjust("1 minute");
      expect(yield* speech.status).toMatchObject({
        gpuDevices: devices,
        benchmarkTier: devices.length ? "accelerated" : "cpu",
      });
      expect(yield* speech.updateAcceleration("cpu")).toMatchObject({ benchmarkTier: "cpu" });
      expect(yield* speech.updateAcceleration('gpu:["vulkan","gpu-1"]')).toMatchObject({
        benchmarkTier: "accelerated",
      });
      yield* speech.updateAcceleration("auto");
      yield* TestClock.adjust("1 minute");
      expect(yield* speech.status).toMatchObject({ gpuDevices: devices });
      expect(discover).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "retries Auto-placed inference with the dictionary and the CPU's vocabulary capability",
  () =>
    Effect.gen(function* () {
      for (const cpuSupportsVocabulary of [true, false]) {
        yield* Effect.gen(function* () {
          native.supportsVocabulary = true;
          loadNative.mockImplementationOnce(async () => native);
          loadNative.mockImplementationOnce(async () => ({
            ...native,
            backend: "CPU",
            supportsVocabulary: cpuSupportsVocabulary,
          }));
          native.transcribe
            .mockRejectedValueOnce(new Error("worker stopped"))
            .mockResolvedValueOnce({ text: "git hub Robert" });
          const options = {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechCustomWords: [
              { term: "GitHub", aliases: [] },
              { term: "Bob", aliases: ["Robert"] },
            ],
          };
          const speech = yield* SpeechService.SpeechService;
          expect(yield* speech.status).toMatchObject({ benchmarkTier: "accelerated" });
          expect(yield* speech.transcribe(pcm(), options)).toBe(
            cpuSupportsVocabulary ? "git hub Bob" : "GitHub Bob",
          );
          expect(yield* speech.status).toMatchObject({ benchmarkTier: "cpu" });
          expect(yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)).toBe(
            "hello",
          );
          expect(loadNative.mock.calls.slice(-2).map((call) => call[3])).toEqual(["auto", "cpu"]);
          expect(native.transcribe.mock.calls.slice(-3, -1).map((call) => call[1])).toEqual([
            { timestamps: "none", language: "en", vocabulary: ["GitHub", "Bob"] },
            {
              timestamps: "none",
              language: "en",
              ...(cpuSupportsVocabulary ? { vocabulary: ["GitHub", "Bob"] } : {}),
            },
          ]);
        }).pipe(Effect.provide(layer));
      }
    }),
);

it.effect("reports a failure on a GPU the person chose instead of switching to CPU", () =>
  Effect.gen(function* () {
    const failure = new Error("GPU failed");
    native.transcribe.mockRejectedValueOnce(failure);
    const speech = yield* SpeechService.SpeechService;
    const acceleration = 'gpu:["vulkan","gpu-1"]';
    yield* speech.updateAcceleration(acceleration);
    const result = yield* Effect.result(
      speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
    );
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "SpeechOperationError",
      operation: "inference",
      cause: failure,
    });
    expect(loadNative).toHaveBeenCalledTimes(1);
    expect(loadNative.mock.calls[0]?.[3]).toBe(acceleration);
  }).pipe(Effect.provide(layer)),
);

it.effect("replays streamed audio on CPU after an Auto-placed feed crashes, once", () =>
  Effect.gen(function* () {
    for (const cpuSupportsVocabulary of [true, false]) {
      yield* Effect.gen(function* () {
        native.supportsVocabulary = true;
        const feedCalls = native.feed.mock.calls.length;
        const text = { committed: "", tentative: "git hub Robert" };
        const corrected = { committed: "", tentative: "git hub Bob" };
        const options = {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechCustomWords: [
            { term: "GitHub", aliases: [] },
            { term: "Bob", aliases: ["Robert"] },
          ],
        };
        native.feed
          .mockResolvedValueOnce({ revision: 3, text })
          .mockRejectedValueOnce(new Error("worker stopped"))
          .mockResolvedValueOnce({ revision: 1, text })
          .mockResolvedValueOnce({ revision: 2, text })
          .mockResolvedValueOnce({ revision: 3, text });
        loadNative.mockImplementationOnce(async () => native);
        loadNative.mockImplementationOnce(async () => ({
          ...native,
          backend: "CPU",
          supportsVocabulary: cpuSupportsVocabulary,
        }));
        const speech = yield* SpeechService.SpeechService;
        const stream = yield* speech.startStream(options);
        expect(yield* stream.feed(pcm())).toEqual({ revision: 3, text: corrected });
        const recovered = {
          committed: "",
          tentative: cpuSupportsVocabulary ? "git hub Bob" : "GitHub Bob",
        };
        expect(yield* stream.feed(pcm())).toEqual({ revision: 5, text: recovered });
        expect(loadNative.mock.calls.slice(-2).map((call) => call[3])).toEqual(["auto", "cpu"]);
        expect(native.begin.mock.calls.slice(-2).map(([options]) => options)).toEqual([
          { timestamps: "none", language: "en", vocabulary: ["GitHub", "Bob"] },
          {
            timestamps: "none",
            language: "en",
            ...(cpuSupportsVocabulary ? { vocabulary: ["GitHub", "Bob"] } : {}),
          },
        ]);
        expect(native.feed).toHaveBeenCalledTimes(feedCalls + 4);
        expect(yield* stream.feed(pcm())).toEqual({ revision: 6, text: recovered });
        const loads = loadNative.mock.calls.length;
        native.finish.mockRejectedValueOnce(new Error("CPU finish failed"));
        expect(Result.isFailure(yield* Effect.result(stream.finish))).toBe(true);
        expect(Result.isFailure(yield* Effect.result(stream.feed(pcm())))).toBe(true);
        expect(loadNative).toHaveBeenCalledTimes(loads);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }
  }),
);

it.effect.each([false, true])(
  "recovers Auto stream finalization on a fresh CPU worker with retained audio: %s",
  (withAudio) =>
    Effect.gen(function* () {
      const cpu = {
        ...native,
        backend: "CPU",
        begin: vi.fn(async (_options?: unknown) => {}),
        feed: vi.fn(async (_pcm: Float32Array) => ({
          revision: 1,
          text: { committed: "", tentative: "" },
        })),
        finish: vi.fn(async () => "Robert"),
        dispose: vi.fn(),
      };
      const gpu = {
        ...native,
        finish: vi.fn(async () => {
          throw new Error("GPU finish failed");
        }),
      };
      loadNative.mockResolvedValueOnce(gpu).mockResolvedValueOnce(cpu);
      const speech = yield* SpeechService.SpeechService;
      const chunks = withAudio ? [new Float32Array([0.25, 0]), new Float32Array([-0.5])] : [];
      yield* Effect.gen(function* () {
        const stream = yield* speech.startStream({
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "fr",
          speechCustomWords: [{ term: "Bob", aliases: ["Robert"] }],
        });
        for (const chunk of chunks) yield* stream.feed(new Uint8Array(chunk.buffer));
        expect(yield* stream.finish).toBe("Bob");
        expect(cpu.feed.mock.calls.map(([chunk]) => [...chunk])).toEqual(
          chunks.map((chunk) => [...chunk]),
        );
        expect(cpu.begin).toHaveBeenCalledWith(
          { timestamps: "none", language: "fr" },
          true,
          "test.gguf",
        );
        expect(gpu.dispose).toHaveBeenCalledOnce();
        expect(cpu.dispose).not.toHaveBeenCalled();
        const busy = yield* afterSlotWait(speech.selectModel("fallback-model"));
        expect(Result.isFailure(busy) && busy.failure).toMatchObject({ _tag: "SpeechBusyError" });
      }).pipe(Effect.scoped);
      expect(loadNative.mock.calls.map(([path, , , acceleration]) => [path, acceleration])).toEqual(
        [
          ["test.gguf", "auto"],
          ["test.gguf", "cpu"],
        ],
      );
      yield* speech.selectModel("fallback-model");
      expect(cpu.dispose).toHaveBeenCalledOnce();
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["auto", 'gpu:["vulkan","gpu-1"]', "cpu"] as const)(
  "reports finalization failure without repeated or explicit-backend fallback: %s",
  (acceleration) =>
    Effect.gen(function* () {
      const failure = new Error("finish failed");
      const worker = {
        ...native,
        backend: acceleration === "cpu" ? "CPU" : "Vulkan0",
        finish: vi.fn(async () => {
          throw failure;
        }),
      };
      const cpu = { ...worker, backend: "CPU", dispose: vi.fn() };
      loadNative.mockResolvedValueOnce(worker);
      if (acceleration === "auto") loadNative.mockResolvedValueOnce(cpu);
      const speech = yield* SpeechService.SpeechService;
      yield* speech.updateAcceleration(acceleration);
      const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      expect(Result.isFailure(yield* Effect.result(stream.finish))).toBe(true);
      expect(worker.finish).toHaveBeenCalledTimes(acceleration === "auto" ? 2 : 1);
      expect(loadNative).toHaveBeenCalledTimes(acceleration === "auto" ? 2 : 1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("does not restart a stream cancelled while native finalization is pending", () =>
  Effect.gen(function* () {
    const pending = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    native.finish.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const speech = yield* SpeechService.SpeechService;
    const streamScope = yield* Scope.make();
    const stream = yield* speech
      .startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
      .pipe(Effect.provideService(Scope.Scope, streamScope));
    const request = yield* Effect.result(stream.finish).pipe(Effect.forkChild);
    yield* Effect.promise(() => started.promise);
    yield* Scope.close(streamScope, Exit.void);
    pending.reject(new Error("cancelled worker stopped"));
    expect(Result.isFailure(yield* Fiber.join(request))).toBe(true);
    expect(loadNative).toHaveBeenCalledOnce();
    expect(native.reset).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layer)),
);

const fakeVad = () => ({
  reset: vi.fn(async () => {}),
  feed: vi.fn(async (_pcm: Float32Array): Promise<number[]> => []),
  dispose: vi.fn(async () => {}),
});
// Resolves `started` when called, then never settles; reports whether it was aborted.
const hang = () => {
  const started = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  return {
    started: started.promise,
    aborted: () => signal?.aborted === true,
    run: (_path?: string, abort?: AbortSignal) => {
      signal = abort;
      started.resolve();
      return new Promise<never>(() => {});
    },
  };
};

it.effect("reuses a healthy Silero worker and replaces one whose 2 s reset or 5 s load hangs", () =>
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const endpointing = speech.startEndpointingStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(
      Effect.map((stream) => stream !== undefined),
      Effect.scoped,
    );
    const first = fakeVad();
    loadVad.mockResolvedValueOnce(first);
    expect(yield* endpointing).toBe(true);
    expect(yield* endpointing).toBe(true);
    expect(loadVad).toHaveBeenCalledOnce();
    expect(first.reset).toHaveBeenCalledOnce();

    const reset = hang();
    first.reset.mockImplementationOnce(reset.run);
    const load = hang();
    loadVad.mockImplementationOnce(load.run);
    const starting = yield* endpointing.pipe(Effect.forkChild);
    yield* Effect.promise(() => reset.started);
    yield* TestClock.adjust("1999 millis");
    expect(first.dispose).not.toHaveBeenCalled();
    yield* TestClock.adjust("1 millis");
    expect(first.dispose).toHaveBeenCalledOnce();
    yield* Effect.promise(() => load.started);
    yield* TestClock.adjust("5 seconds");
    expect(load.aborted()).toBe(true);
    expect(yield* Fiber.join(starting)).toBe(false);
    expect(native.begin).not.toHaveBeenCalled();
    expect(loadNative).not.toHaveBeenCalled();

    loadVad.mockResolvedValueOnce(fakeVad());
    expect(yield* endpointing).toBe(true);
    expect(loadVad).toHaveBeenCalledTimes(3);
  }).pipe(Effect.provide(layer)),
);

it.effect("disposes Silero and Smart Turn on idle unload, and on shutdown when unload is off", () =>
  Effect.gen(function* () {
    const start = Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      yield* speech
        .startEndpointingStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
        .pipe(Effect.scoped);
      return speech;
    });
    const idle = fakeVad();
    loadVad.mockResolvedValueOnce(idle);
    yield* Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      yield* speech.updateModelUnloadTimeout("min_2");
      yield* start;
      yield* TestClock.adjust(2 * 60_000 - 1);
      expect(idle.dispose).not.toHaveBeenCalled();
      yield* TestClock.adjust(1);
      expect(idle.dispose).toHaveBeenCalledOnce();
    }).pipe(Effect.provide(layer));

    // Unloading at once, Smart Turn can finish loading after Silero is already gone.
    const unloaded = Promise.withResolvers<void>();
    loadVad.mockResolvedValueOnce({ ...fakeVad(), dispose: async () => unloaded.resolve() });
    const released = Promise.withResolvers<void>();
    const turn = { tryPredict: vi.fn(), dispose: async () => released.resolve() };
    const loaded = Promise.withResolvers<FakeTurn>();
    loadTurn.mockReturnValueOnce(loaded.promise);
    yield* Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      yield* speech.updateModelUnloadTimeout("immediately");
      yield* start;
      yield* Effect.promise(() => unloaded.promise);
      loaded.resolve(turn);
      yield* Effect.promise(() => released.promise);
    }).pipe(Effect.provide(layer));

    const kept = fakeVad();
    loadVad.mockResolvedValueOnce(kept);
    const keptTurn = { tryPredict: vi.fn(), dispose: vi.fn(async () => {}) };
    const keptLoad = Promise.resolve(keptTurn);
    loadTurn.mockReturnValueOnce(keptLoad);
    yield* Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      yield* speech.updateModelUnloadTimeout("never");
      yield* start;
      yield* Effect.promise(() => keptLoad);
      yield* TestClock.adjust("1 hour");
      expect(kept.dispose).not.toHaveBeenCalled();
      expect(keptTurn.dispose).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
    expect(kept.dispose).toHaveBeenCalledOnce();
    expect(keptTurn.dispose).toHaveBeenCalledOnce();
  }),
);

it.effect("bounds a stalled Smart Turn download and waits 10 minutes before trying again", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    download.mockImplementation((model) =>
      model.id === SMART_TURN.id
        ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.succeed("test.gguf"),
    );
    loadVad.mockImplementation(async () => fakeVad());
    const turnDownloads = () =>
      download.mock.calls.filter(([model]) => model.id === SMART_TURN.id).length;
    const speech = yield* SpeechService.SpeechService;
    const open = speech
      .startEndpointingStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
      .pipe(Effect.scoped);
    yield* open;
    yield* Deferred.await(started);
    yield* open;
    expect(turnDownloads()).toBe(1);
    yield* TestClock.adjust("2 minutes");
    yield* open;
    expect(turnDownloads()).toBe(1);
    yield* TestClock.adjust("10 minutes");
    yield* open;
    expect(turnDownloads()).toBe(2);
    expect(loadTurn).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer)),
);

describe("voices", () => {
  const PINNED =
    "https://huggingface.co/gradium/phonon-31m-en/resolve/8f7a37c94a4c58b04c8287300c53f11d2e208eae";
  const voice = SPEECH_VOICES[0]!;
  const [first, second] = voice.files as [(typeof voice.files)[0], (typeof voice.files)[0]];
  // The real store over a temporary state directory; only Hugging Face is faked.
  const voiceLayer = (hub: ReturnType<typeof makeFakeHub>) =>
    SpeechService.layer.pipe(
      Layer.provide(SpeechModelStore.layer.pipe(Layer.provide(hub.layer))),
      Layer.provideMerge(ServerSettings.layerTest({ speechModelId: "test-model" })),
      Layer.provideMerge(ServerConfig.layerTest("/tmp", { prefix: "speech-voices-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  const modelFiles = Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const names = yield* fs.readDirectory(path.join(config.stateDir, "speech", "models"));
    return names.sort();
  });
  const listedVoice = (speech: SpeechService.SpeechService["Service"]) =>
    speech.models(false).pipe(Effect.map(({ voices }) => voices?.[0]));

  it.effect("downloads every file from the pinned repository, then serves only those", () => {
    const hub = makeFakeHub();
    return Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const bytes = fixtureBytes(second.path);
      hub.bodies.set(
        second.path,
        Stream.concat(
          Stream.succeed(bytes.subarray(0, 3)),
          Stream.fromEffect(
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ).pipe(Stream.drain),
        ).pipe(Stream.concat(Stream.succeed(bytes.subarray(3)))),
      );
      const request = yield* speech.downloadModel(voice.id).pipe(Effect.forkChild);
      yield* Deferred.await(held);
      expect(yield* listedVoice(speech)).toMatchObject({
        state: "downloading",
        downloaded: first.size + 3,
      });
      yield* Deferred.succeed(release, undefined);
      const { voices } = yield* Fiber.join(request);
      expect(voices).toEqual([
        {
          id: "gradium/phonon-31m-en",
          name: voice.name,
          description: voice.description,
          languages: ["en"],
          license: "Apache-2.0",
          state: "installed",
          files: voice.files.map(({ path, size, sha256 }) => ({ name: path, size, sha256 })),
        },
      ]);
      expect(hub.requests).toEqual(
        ["model.q8.gguf", "tokenizer.json", "config.json", "default-voice.safetensors"].map(
          (path) => `${PINNED}/${path}`,
        ),
      );
      for (const file of voice.files) {
        const served = yield* speech.voiceFile(file.sha256).pipe(
          Effect.flatMap((opened) => opened!.file.readAlloc(opened!.size)),
          Effect.scoped,
        );
        expect([...Option.getOrThrow(served)]).toEqual([...fixtureBytes(file.path)]);
      }
      expect(yield* speech.voiceFile("f".repeat(64)).pipe(Effect.scoped)).toBeUndefined();
      const selected = yield* Effect.result(speech.selectModel(voice.id));
      expect(Result.isFailure(selected) && selected.failure).toMatchObject({
        _tag: "SpeechModelNotFoundError",
      });
    }).pipe(Effect.provide(voiceLayer(hub)));
  });

  it.effect("fails the install when a file's verified marker cannot be written", () => {
    const hub = makeFakeHub();
    return Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      // A directory in the marker's place makes its write fail, like a full disk.
      const marker = path.join(config.stateDir, "speech", "models", `${first.filename}.verified`);
      yield* fs.makeDirectory(marker, { recursive: true });
      const result = yield* Effect.result(speech.downloadModel(voice.id));
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "SpeechOperationError" } });
      expect(hub.requests).toEqual([`${PINNED}/${first.path}`]);
      expect(yield* listedVoice(speech)).toMatchObject({ state: "downloadable" });
    }).pipe(Effect.provide(voiceLayer(hub)));
  });

  it.effect("refuses a download or second Remove while a Remove of the voice is running", () => {
    const hub = makeFakeHub();
    const held = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    // Holds the first file's removal before it touches disk, so every file is still verified.
    const holdingFileSystem = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return {
          ...fs,
          remove: (path: string, options?: Parameters<typeof fs.remove>[1]) =>
            (path.endsWith(first.filename) && !Deferred.isDoneUnsafe(release)
              ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void
            ).pipe(Effect.andThen(fs.remove(path, options))),
        };
      }),
    ).pipe(Layer.provide(NodeServices.layer));
    return Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      yield* speech.downloadModel(voice.id);
      const removal = yield* speech.removeModel(voice.id).pipe(Effect.forkChild);
      yield* Deferred.await(held);
      for (const overlapping of [speech.downloadModel(voice.id), speech.removeModel(voice.id)]) {
        expect(yield* Effect.result(overlapping)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "SpeechBusyError" },
        });
      }
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(removal);
      expect(yield* listedVoice(speech)).toMatchObject({ state: "downloadable" });
      expect(yield* modelFiles).toEqual([]);
      const { voices } = yield* speech.downloadModel(voice.id);
      expect(voices?.[0]).toMatchObject({ state: "installed" });
    }).pipe(
      Effect.provide(
        SpeechService.layer.pipe(
          Layer.provide(SpeechModelStore.layer.pipe(Layer.provide(hub.layer))),
          Layer.provideMerge(ServerSettings.layerTest({ speechModelId: "test-model" })),
          Layer.provideMerge(ServerConfig.layerTest("/tmp", { prefix: "speech-voices-" })),
          Layer.provideMerge(
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, holdingFileSystem),
          ),
        ),
      ),
    );
  });

  it.effect.each(["mismatched bytes", "a short body", "cancellation"] as const)(
    "keeps verified files after %s on a later file, and Remove frees them",
    (failure) => {
      const hub = makeFakeHub();
      return Effect.gen(function* () {
        const speech = yield* SpeechService.SpeechService;
        const started = yield* Deferred.make<void>();
        const bytes = fixtureBytes(second.path);
        hub.bodies.set(
          second.path,
          failure === "mismatched bytes"
            ? Stream.succeed(new Uint8Array(bytes.length))
            : failure === "a short body"
              ? Stream.succeed(bytes.subarray(1))
              : Stream.fromEffect(Deferred.succeed(started, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.never),
                ),
        );
        const request = yield* speech
          .downloadModel(voice.id)
          .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
        if (failure === "cancellation") {
          yield* Deferred.await(started);
          yield* speech.cancelDownload(voice.id);
        }
        const result = yield* Fiber.join(request);
        expect(result).toMatchObject(
          failure === "cancellation"
            ? { _tag: "Success", success: { cancelled: true } }
            : { _tag: "Failure", failure: { _tag: "SpeechOperationError" } },
        );
        expect(yield* modelFiles).toEqual([first.filename, `${first.filename}.verified`]);
        // Listed as held, so a client can offer Remove without finishing the download.
        expect(yield* listedVoice(speech)).toMatchObject({
          state: "downloadable",
          downloaded: first.size,
        });
        yield* speech.removeModel(voice.id);
        expect(yield* modelFiles).toEqual([]);
        expect(yield* listedVoice(speech)).not.toHaveProperty("downloaded");
      }).pipe(Effect.provide(voiceLayer(hub)));
    },
  );
});
