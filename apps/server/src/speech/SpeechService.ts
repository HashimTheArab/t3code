import {
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  type CloudSpeechError,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechModels,
  type EnvironmentSpeechModelState,
  type EnvironmentSpeechStatus,
  type EnvironmentSpeechVoice,
  type SpeechAcceleration,
  type SpeechModelUnloadTimeout,
  type ServerSettingsError,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { SpeechVoice } from "@t3tools/shared/speech";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Metrics from "../observability/Metrics.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  makeSpeechTextCorrector,
  normalizeSpeechCustomWords,
  speechRecognitionWords,
} from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import {
  DEFAULT_SPEECH_MODEL_ID,
  effectiveSpeechLanguage,
  getSpeechModel,
  getSpeechVoice,
  SPEECH_MODELS,
  SPEECH_VOICES,
  type SpeechModel,
} from "./model.ts";
import {
  createEndpointer,
  type EndpointerEvent,
  TURN_ASK_FRAMES,
  VAD_FRAME_SAMPLES,
} from "./endpointer.ts";
import {
  listNativeSpeechGpuDevices,
  loadNativeSpeechModel,
  loadNativeTurn,
  loadNativeVad,
} from "./native.ts";
import { nativeSpeechLanguage } from "./nativeLanguage.ts";
import { SILERO_VAD } from "./silero.ts";
import {
  SMART_TURN,
  SMART_TURN_FINISHED,
  SMART_TURN_SAMPLES,
  SMART_TURN_UNFINISHED,
} from "./smartTurn.ts";
import { isSpeechPlatformSupported } from "./platform.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";

const SAMPLE_RATE = 16_000;
const MAX_SPEECH_DURATION_SECONDS = 5 * 60;
export const MAX_SPEECH_BYTES =
  SAMPLE_RATE * Float32Array.BYTES_PER_ELEMENT * MAX_SPEECH_DURATION_SECONDS;

export class SpeechInvalidAudioError extends Schema.TaggedError<SpeechInvalidAudioError>()(
  "SpeechInvalidAudioError",
  { byteLength: Schema.Number, message: Schema.String },
) {}

export function decodeSpeechPcm(pcmBytes: Uint8Array): Float32Array {
  if (
    pcmBytes.byteLength === 0 ||
    pcmBytes.byteLength > MAX_SPEECH_BYTES ||
    pcmBytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0
  ) {
    throw new SpeechInvalidAudioError({
      byteLength: pcmBytes.byteLength,
      message: "audio must contain at most five minutes of 16 kHz mono Float32 PCM",
    });
  }
  // WebSocket frames can be pooled Node Buffers whose backing storage is larger
  // than the frame. Copy the view so only the received bytes are decoded.
  const pcm = new Float32Array(Uint8Array.from(pcmBytes).buffer);
  for (const sample of pcm) {
    if (!Number.isFinite(sample) || sample < -1 || sample > 1) {
      throw new SpeechInvalidAudioError({
        byteLength: pcmBytes.byteLength,
        message: "audio contains an invalid PCM sample",
      });
    }
  }
  return pcm;
}

export class SpeechOperationError extends Schema.TaggedError<SpeechOperationError>()(
  "SpeechOperationError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Environment speech ${this.operation} failed.`;
  }
}

export class SpeechUnsupportedPlatformError extends Schema.TaggedError<SpeechUnsupportedPlatformError>()(
  "SpeechUnsupportedPlatformError",
  { platform: Schema.String, architecture: Schema.String },
) {}

export class SpeechBusyError extends Schema.TaggedError<SpeechBusyError>()("SpeechBusyError", {
  operation: Schema.String,
}) {}

export class SpeechModelNotFoundError extends Schema.TaggedError<SpeechModelNotFoundError>()(
  "SpeechModelNotFoundError",
  { modelId: Schema.String },
) {}

export class SpeechDownloadCancelledError extends Schema.TaggedError<SpeechDownloadCancelledError>()(
  "SpeechDownloadCancelledError",
  { modelId: Schema.String },
) {}

export type SpeechError =
  | SpeechOperationError
  | SpeechInvalidAudioError
  | SpeechUnsupportedPlatformError
  | SpeechModelNotFoundError
  | SpeechDownloadCancelledError
  | SpeechBusyError;

const isSpeechError = Schema.is(
  Schema.Union([
    SpeechInvalidAudioError,
    SpeechUnsupportedPlatformError,
    SpeechBusyError,
    SpeechModelNotFoundError,
    SpeechDownloadCancelledError,
    SpeechOperationError,
  ]),
);

type LoadedModel = Awaited<ReturnType<typeof loadNativeSpeechModel>>;
type LoadedVad = Awaited<ReturnType<typeof loadNativeVad>>;
type LoadedTurn = Awaited<ReturnType<typeof loadNativeTurn>>;

export type SpeechStream = {
  readonly feed: (
    pcm: Uint8Array,
  ) => Effect.Effect<Awaited<ReturnType<LoadedModel["feed"]>>, SpeechError>;
  readonly finish: Effect.Effect<string, SpeechError>;
};

/** Replaces the local engine for an endpointing stream's one transcription. */
export type UtteranceTranscriber = (
  pcm: Float32Array,
) => Effect.Effect<string, SpeechError | CloudSpeechError | ServerSettingsError>;

/** Conversation-mode stream: Silero scores audio as it arrives; ASR runs once, in `finish`. */
export type EndpointingStream = {
  /** Events to send before this chunk's acknowledgement; audio after an endpoint or no-speech is discarded. */
  readonly feed: (pcm: Uint8Array) => Effect.Effect<ReadonlyArray<EndpointerEvent>, SpeechError>;
  /** Transcribes audio up to the endpoint and `endSample`, or everything received without them. */
  readonly finish: (
    endSample?: number,
  ) => Effect.Effect<string, SpeechError | CloudSpeechError | ServerSettingsError>;
  /** Stops a held prefetch, which the stream's scope would only stop after other cleanup. */
  readonly abort: Effect.Effect<void>;
};

export class SpeechService extends Context.Service<
  SpeechService,
  {
    readonly status: Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
    readonly models: (
      includeBenchmarks: boolean,
    ) => Effect.Effect<EnvironmentSpeechModels, SpeechError>;
    readonly downloadModel: (
      modelId: string,
    ) => Effect.Effect<EnvironmentSpeechModels & { readonly cancelled: boolean }, SpeechError>;
    readonly selectModel: (modelId: string) => Effect.Effect<EnvironmentSpeechModels, SpeechError>;
    readonly cancelDownload: (
      modelId: string,
    ) => Effect.Effect<EnvironmentSpeechModels, SpeechError>;
    /** Also takes a voice id, and frees whatever files of it are held. */
    readonly removeModel: (modelId: string) => Effect.Effect<EnvironmentSpeechModels, SpeechError>;
    /** A verified catalog voice file, open in the caller's scope; undefined for anything else. */
    readonly voiceFile: (
      sha256: string,
    ) => Effect.Effect<
      { readonly file: FileSystem.File; readonly size: number } | undefined,
      never,
      Scope.Scope
    >;
    /** Uses catalog model files already on this machine, from a file or folder path. */
    readonly linkModels: (source: string) => Effect.Effect<EnvironmentSpeechModels, SpeechError>;
    readonly prepareModel: Effect.Effect<void, SpeechError>;
    readonly transcribe: (
      pcmBytes: Uint8Array,
      options: SpeechTranscriptionOptions,
    ) => Effect.Effect<string, SpeechError>;
    readonly startStream: (
      options: SpeechTranscriptionOptions,
    ) => Effect.Effect<SpeechStream, SpeechError, Scope.Scope>;
    /**
     * With `transcribe`, no local speech model is needed or loaded; only Silero runs.
     * `provisional` lets a finished Smart Turn verdict end a pause early, but provisionally.
     * Undefined when Silero cannot run here.
     */
    readonly startEndpointingStream: (
      options: SpeechTranscriptionOptions,
      transcribe?: UtteranceTranscriber,
      provisional?: boolean,
    ) => Effect.Effect<EndpointingStream | undefined, SpeechError, Scope.Scope>;
    readonly updateAcceleration: (
      acceleration: SpeechAcceleration,
    ) => Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
    readonly updateModelUnloadTimeout: (
      timeout: SpeechModelUnloadTimeout,
    ) => Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
  }
>()("t3/speech/SpeechService") {}

const UNLOAD_MILLISECONDS: Record<Exclude<SpeechModelUnloadTimeout, "never">, number> = {
  immediately: 0,
  min_2: 2 * 60_000,
  min_5: 5 * 60_000,
  min_10: 10 * 60_000,
  min_15: 15 * 60_000,
  hour_1: 60 * 60_000,
};

// A VAD request that misses its deadline kills the worker, so a late reply can never reach another stream.
const VAD_LOAD_DEADLINE = "5 seconds";
const VAD_CALL_DEADLINE = "2 seconds";
// A verdict after the 22nd silent frame can no longer extend the pause.
const TURN_PREDICT_DEADLINE = "1 second";
const TURN_RETRY_MILLISECONDS = 10 * 60_000;
// A second recording waits this long for the single slot before it is refused as busy.
const SLOT_WAIT_MILLISECONDS = 2_000;

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const store = yield* SpeechModelStore.SpeechModelStore;
  const scope = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe();
  const libc = platform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
  const unsupportedReason = isSpeechPlatformSupported(platform, architecture, libc)
    ? null
    : `voice transcription is not available on ${platform}-${architecture}`;

  let model: LoadedModel | undefined;
  let loadedModelId: string | undefined;
  let loadedAcceleration: string | undefined;
  let autoCpuModel: string | undefined;
  let loading: Promise<LoadedModel> | undefined;
  let vad: LoadedVad | undefined;
  // Optional: without a published worker, endpointing streams keep the silence rule.
  let turn: LoadedTurn | undefined;
  let preparingTurn = false;
  let turnRetryAt = 0;
  const discoverGpuDevices = yield* Effect.tryPromise({
    try: () => listNativeSpeechGpuDevices(),
    catch: (cause) => new SpeechOperationError({ operation: "discover GPU devices", cause }),
  }).pipe(Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? Duration.infinity : "1 minute")));
  let downloading:
    | {
        modelId: string;
        downloaded: number;
        verifying: boolean;
        fiber: Deferred.Deferred<Fiber.Fiber<string, SpeechError>>;
      }
    | undefined;
  let removingVoice: string | undefined; // a voice Remove in progress; its download is refused
  let activeTranscriptions = 0;
  // One native request at a time; the slot is a promise so unload waits for it.
  let activeOperation: Promise<unknown> | undefined;
  // Voices are synthesized by clients, so their downloads never hold up native speech.
  const nativeDownload = () =>
    downloading && !getSpeechVoice(downloading.modelId) ? downloading : undefined;
  const operationBusy = () => Boolean(activeOperation || nativeDownload());
  let closing = false;
  // @effect-diagnostics-next-line abortControllerInEffect:off - Cached native workers must also stop on service shutdown.
  const lifetime = new AbortController();
  let unloadTimeout: SpeechModelUnloadTimeout = "min_15";

  // Deadlines are absolute: the consumer fiber registers its sleep a few scheduler
  // hops after the request, so a relative delay would drift.
  const unloadRequests = yield* Queue.sliding<{ deadline: number } | null>(1);
  const clearUnloadTimer = () => Queue.offerUnsafe(unloadRequests, null);
  const scheduleUnload = (minimumDelayMs = 0) => {
    clearUnloadTimer();
    if (!(model || vad || turn) || closing || unloadTimeout === "never") return;
    Queue.offerUnsafe(unloadRequests, {
      deadline: now() + Math.max(minimumDelayMs, UNLOAD_MILLISECONDS[unloadTimeout]),
    });
  };

  const forgetModel = (target: LoadedModel) => {
    if (model !== target) return;
    model = undefined;
    loadedModelId = undefined;
    loadedAcceleration = undefined;
  };
  const disposeModel = async () => {
    const target = model;
    if (!target) return;
    forgetModel(target);
    await target.dispose();
  };
  const disposeVad = async () => {
    const target = vad;
    vad = undefined;
    await target?.dispose();
  };
  const dropVad = (target: LoadedVad) => {
    if (vad === target) vad = undefined;
    void target.dispose().catch(() => undefined);
  };
  const disposeTurn = async () => {
    const target = turn;
    turn = undefined;
    await target?.dispose();
  };
  const dropTurn = (target: LoadedTurn) => {
    if (turn === target) turn = undefined;
    void target.dispose().catch(() => undefined);
  };
  // Stops the isolated process without waiting for native work to settle.
  const dropModel = (target: LoadedModel) => {
    forgetModel(target);
    void Promise.resolve()
      .then(() => target.dispose())
      .catch(() => undefined);
  };

  // Auto placement may land on a GPU the native engine cannot actually run; one retry on
  // this host's CPU recovers it. A GPU the person chose, and CPU itself, report the error.
  const canRetryOnCpu = (acceleration: SpeechAcceleration, loaded: LoadedModel) =>
    acceleration === "auto" && loaded.backend.toLowerCase() !== "cpu";

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closing = true;
      clearUnloadTimer();
      lifetime.abort();
      await Promise.all([disposeModel(), disposeVad(), disposeTurn()]);
    }),
  );

  yield* Stream.fromQueue(unloadRequests).pipe(
    Stream.switchMap((request) =>
      request === null
        ? Stream.empty
        : Stream.fromEffect(
            Effect.gen(function* () {
              yield* Effect.sleep(Math.max(0, request.deadline - now()));
              if (closing) return;
              if (operationBusy() || activeTranscriptions || loading) {
                scheduleUnload(1000);
                return;
              }
              yield* Effect.promise(() =>
                Promise.all([disposeModel(), disposeVad(), disposeTurn()]).catch(() => undefined),
              ).pipe(Effect.uninterruptible);
            }),
          ),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );

  type SettingsSnapshot = Effect.Success<
    ServerSettings.ServerSettingsService["Service"]["getSettings"]
  >;

  const selectedModel = (settings: SettingsSnapshot): SpeechModel =>
    getSpeechModel(settings.speechModelId) ?? getSpeechModel(DEFAULT_SPEECH_MODEL_ID)!;

  let silenceRetryAt = 0;
  const acquireSilenceModel = Effect.fn("SpeechService.acquireSilenceModel")(function* (
    purpose: "installation" | "recording",
  ) {
    if (purpose === "recording" && now() < silenceRetryAt) return undefined;
    const path = yield* store.download(SILERO_VAD).pipe(
      Effect.timeout(purpose === "recording" ? "15 seconds" : "2 minutes"),
      Effect.orElseSucceed(() => undefined),
    );
    if (path !== undefined) {
      silenceRetryAt = 0;
      return path;
    }
    silenceRetryAt = now() + 10 * 60_000;
    yield* Effect.logWarning("Silero unavailable; using raw audio with bounded ASR processing.");
  });

  const isVerified = (file: SpeechVoice["files"][number]) =>
    Effect.scoped(store.openVerified(file)).pipe(Effect.map((opened) => opened !== undefined));

  // Publish the reservation before forking: a cached transfer can finish before forkIn returns.
  const downloadFiber = Effect.fn("SpeechService.downloadFiber")(function* (modelId: string) {
    const definition = getSpeechModel(modelId);
    const voice = definition ? undefined : getSpeechVoice(modelId);
    if (!definition && !voice) return yield* new SpeechModelNotFoundError({ modelId });
    if (
      closing ||
      (activeOperation && !voice) ||
      (downloading && downloading.modelId !== modelId) ||
      removingVoice === modelId
    )
      return yield* new SpeechBusyError({ operation: "model download" });
    if (downloading) return yield* Deferred.await(downloading.fiber);
    const transfer = {
      modelId,
      downloaded: 0,
      verifying: false,
      fiber: Deferred.makeUnsafe<Fiber.Fiber<string, SpeechError>>(),
    };
    downloading = transfer;
    const progress = (before: number) => ({
      onProgress: (downloaded: number) => {
        transfer.downloaded = before + downloaded;
        transfer.verifying = false;
      },
      onVerificationStart: () => {
        transfer.verifying = true;
      },
    });
    const install = definition
      ? Effect.all([store.download(definition, progress(0)), acquireSilenceModel("installation")], {
          concurrency: 2,
        }).pipe(Effect.map(([modelPath]) => modelPath))
      : // Verified files are kept, so a retry after a failure fetches only the rest.
        Effect.gen(function* () {
          let before = 0;
          for (const file of voice!.files) {
            yield* store.download(file, progress(before));
            // The store tolerates a lost marker, but a voice file is served only with one.
            if (!(yield* isVerified(file)))
              return yield* new SpeechOperationError({
                operation: "model download",
                cause: `${file.path} could not be marked verified`,
              });
            before += file.size;
          }
          return voice!.id;
        });
    const fiber = yield* install.pipe(
      Effect.mapError((cause) => speechError("model download", cause)),
      Effect.forkIn(scope),
    );
    fiber.addObserver(() => {
      if (downloading !== transfer) return;
      downloading = undefined;
      scheduleUnload();
    });
    yield* Deferred.succeed(transfer.fiber, fiber);
    return fiber;
  }, Effect.uninterruptible);

  const download = Effect.fn("SpeechService.download")(function* (modelId: string) {
    const exit = yield* Fiber.await(yield* downloadFiber(modelId));
    if (Exit.isSuccess(exit)) return exit.value;
    return yield* Cause.hasInterruptsOnly(exit.cause)
      ? new SpeechDownloadCancelledError({ modelId })
      : Effect.failCause(exit.cause);
  });

  const installedModelPath = (definition: SpeechModel) =>
    store.installedPath(definition).pipe(
      Effect.filterOrFail(
        (modelPath) => modelPath !== undefined,
        () => new SpeechModelNotFoundError({ modelId: definition.id }),
      ),
    );

  const loadModel = async (
    modelPath: string,
    definition: SpeechModel,
    signal = lifetime.signal,
    requestedAcceleration = "auto",
  ) => {
    const acceleration =
      requestedAcceleration === "auto" && autoCpuModel === definition.id
        ? "cpu"
        : requestedAcceleration;
    if (model && loadedModelId === definition.id && loadedAcceleration === acceleration) {
      scheduleUnload();
      return model;
    }
    if (loading) return loading;
    await disposeModel();
    signal.throwIfAborted();
    const pending = loadNativeSpeechModel(modelPath, signal, undefined, acceleration).then(
      async (loaded) => {
        if (closing || signal.aborted) {
          await loaded.dispose();
          signal.throwIfAborted();
          throw new SpeechBusyError({ operation: "model preparation" });
        }
        model = loaded;
        loadedModelId = definition.id;
        loadedAcceleration = acceleration;
        scheduleUnload();
        return loaded;
      },
    );
    const release = () => {
      if (loading === pending) loading = undefined;
    };
    loading = pending;
    signal.addEventListener("abort", release, { once: true });
    try {
      return await pending;
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  };

  const speechError = (operation: string, cause: unknown): SpeechError =>
    isSpeechError(cause) ? cause : new SpeechOperationError({ operation, cause });

  const attempt = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (cause) => speechError(operation, cause) });

  // Holds the single native slot until the scope closes. Only the wait for the holder is
  // interruptible, so a taken slot always gets its release. Downloads run for minutes; never waited on.
  const holdSlot = (operation: string, unloadDelayMs = 0) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const deadline = now() + SLOT_WAIT_MILLISECONDS;
        while (true) {
          if (closing || nativeDownload()) return yield* new SpeechBusyError({ operation });
          const holder = activeOperation;
          if (!holder) break;
          const freed = yield* restore(
            Effect.promise(() => holder).pipe(Effect.timeoutOption(Math.max(0, deadline - now()))),
          );
          if (Option.isNone(freed)) return yield* new SpeechBusyError({ operation });
        }
        const gate = Promise.withResolvers<void>();
        activeOperation = gate.promise;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (activeOperation === gate.promise) activeOperation = undefined;
            scheduleUnload(unloadDelayMs);
            gate.resolve();
          }),
        );
      }),
    );

  // A finalizer releases the slot, so interrupting frees it without waiting on native work.
  const exclusive = <A, E, R>(operation: string, effect: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      holdSlot(
        operation,
        operation === "model preparation" ? MAX_SPEECH_DURATION_SECONDS * 1000 : 0,
      ).pipe(Effect.andThen(effect)),
    );

  const readSettings = (operation: string) =>
    serverSettings.getSettings.pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          if (settings.speechModelId !== autoCpuModel || settings.speechAcceleration !== "auto")
            autoCpuModel = undefined;
          if (unloadTimeout !== settings.speechModelUnloadTimeout) {
            unloadTimeout = settings.speechModelUnloadTimeout;
            scheduleUnload();
          }
        }),
      ),
      Effect.mapError((cause) => new SpeechOperationError({ operation, cause })),
    );

  const writeSettings = (
    operation: string,
    patch: Parameters<ServerSettings.ServerSettingsService["Service"]["updateSettings"]>[0],
  ) =>
    serverSettings
      .updateSettings(patch)
      .pipe(Effect.mapError((cause) => new SpeechOperationError({ operation, cause })));

  const currentStatus = Effect.fn("SpeechService.currentStatus")(function* (
    settings: SettingsSnapshot,
  ): Effect.fn.Return<EnvironmentSpeechStatus> {
    if (unsupportedReason) return { supported: false, reason: unsupportedReason };
    const definition = selectedModel(settings);
    const ready = yield* store.isReady(definition);
    const gpuDevices = yield* discoverGpuDevices.pipe(Effect.orElseSucceed(() => []));
    const autoUsesCpu =
      gpuDevices.length === 0 ||
      autoCpuModel === definition.id ||
      (loadedModelId === definition.id &&
        loadedAcceleration === "auto" &&
        model?.backend.toLowerCase() === "cpu");
    return {
      supported: true,
      state: activeTranscriptions > 0 ? "transcribing" : ready ? "ready" : "missing-model",
      modelId: definition.id,
      model: definition.name,
      size: definition.size,
      supportsStreaming: definition.supportsStreaming,
      supportsBufferedStreaming: true,
      supportsModelLinking: true,
      supportsTranslation: definition.supportsTranslation,
      languages: definition.languages,
      supportsLanguageDetection: definition.supportsLanguageDetection,
      acceleration: settings.speechAcceleration,
      benchmarkTier:
        settings.speechAcceleration === "cpu" ||
        (settings.speechAcceleration === "auto" && autoUsesCpu)
          ? "cpu"
          : "accelerated",
      modelUnloadTimeout: settings.speechModelUnloadTimeout,
      gpuDevices,
    };
  });

  const modelState = (operation: typeof downloading, ready: boolean): EnvironmentSpeechModelState =>
    operation
      ? operation.verifying
        ? "verifying"
        : "downloading"
      : ready
        ? "installed"
        : "downloadable";

  const listVoice = Effect.fn("SpeechService.listVoice")(function* (voice: SpeechVoice) {
    const verified = yield* Effect.forEach(voice.files, isVerified, { concurrency: "unbounded" });
    const operation = downloading?.modelId === voice.id ? downloading : undefined;
    const ready = verified.every(Boolean);
    // Files a stopped download kept, so the set can be removed without finishing it.
    const held = voice.files.reduce(
      (sum, file, index) => sum + (verified[index] ? file.size : 0),
      0,
    );
    return {
      id: voice.id,
      name: voice.name,
      description: voice.description,
      languages: voice.languages,
      license: voice.license,
      state: modelState(operation, ready),
      ...(operation
        ? { downloaded: operation.downloaded }
        : !ready && held > 0
          ? { downloaded: held }
          : {}),
      files: voice.files.map((file) => ({ name: file.path, size: file.size, sha256: file.sha256 })),
    } satisfies EnvironmentSpeechVoice;
  });

  const listModels = Effect.fn("SpeechService.listModels")(function* (
    settings: SettingsSnapshot,
    includeBenchmarks: boolean,
  ): Effect.fn.Return<EnvironmentSpeechModels> {
    const selected = selectedModel(settings);
    const models = yield* Effect.forEach(
      SPEECH_MODELS,
      (definition) =>
        Effect.all([store.isReady(definition), store.linkedFrom(definition)]).pipe(
          Effect.map(([ready, linkedFrom]): EnvironmentSpeechModel => {
            const operation = downloading?.modelId === definition.id ? downloading : undefined;
            return {
              id: definition.id,
              name: definition.name,
              description: definition.description,
              size: definition.size,
              languages: definition.languages,
              accuracy: definition.accuracy,
              speed: definition.speed,
              ...(includeBenchmarks ? { benchmark: definition.benchmark } : {}),
              recommended: definition.recommended,
              supportsStreaming: definition.supportsStreaming,
              supportsLanguageDetection: definition.supportsLanguageDetection,
              supportsTranslation: definition.supportsTranslation,
              active: ready && selected.id === definition.id,
              state: modelState(operation, ready),
              ...(operation ? { downloaded: operation.downloaded } : {}),
              ...(ready && linkedFrom ? { linkedFrom } : {}),
            };
          }),
        ),
      { concurrency: "unbounded" },
    );
    const voices = yield* Effect.forEach(SPEECH_VOICES, listVoice, { concurrency: "unbounded" });
    return { models, voices };
  });

  const freshStatus = (operation: string) =>
    readSettings(operation).pipe(Effect.flatMap(currentStatus));
  const readModels = (includeBenchmarks: boolean) =>
    readSettings("model listing").pipe(
      Effect.flatMap((settings) => listModels(settings, includeBenchmarks)),
    );
  const modelsEffect = readModels(false);

  const requireSupported = Effect.suspend(() =>
    unsupportedReason
      ? Effect.fail(new SpeechUnsupportedPlatformError({ platform, architecture }))
      : Effect.void,
  );

  const finalizeTranscript = (
    text: string,
    options: SpeechTranscriptionOptions,
    language: string | undefined,
  ) => {
    return (
      options.speechRemoveFillerWords
        ? removeSpeechFillerWords(text, language, options.speechCorrectionWord)
        : text
    ).trim();
  };

  // Settings are read inside the slot: a waiter must not load a model removed while it waited.
  const prepareModel = exclusive(
    "model preparation",
    Effect.gen(function* () {
      yield* requireSupported;
      const settings = yield* readSettings("model preparation");
      const definition = selectedModel(settings);
      const modelPath = yield* installedModelPath(definition);
      yield* attempt("model preparation", (signal) =>
        loadModel(
          modelPath,
          definition,
          AbortSignal.any([signal, lifetime.signal]),
          settings.speechAcceleration,
        ),
      ).pipe(
        Effect.timeout("2 minutes"),
        Effect.catchTags({
          TimeoutError: (cause) =>
            Effect.fail(new SpeechOperationError({ operation: "model preparation", cause })),
        }),
      );
    }),
  );

  const silenceModelPath = Effect.fn("SpeechService.silenceModelPath")(function* (
    loaded: LoadedModel,
    options: SpeechTranscriptionOptions,
    nativeStreaming: boolean,
  ) {
    if (!options.speechSilenceFiltering && (nativeStreaming || loaded.supportsLongForm))
      return undefined;
    return yield* acquireSilenceModel("recording");
  });

  // The batch path; callers hold the slot.
  const transcribePcm = Effect.fnUntraced(function* (
    pcm: Float32Array,
    options: SpeechTranscriptionOptions,
    settings: SettingsSnapshot,
  ) {
    activeTranscriptions += 1;
    return yield* Effect.gen(function* () {
      const definition = selectedModel(settings);
      const language = effectiveSpeechLanguage(definition, options.speechLanguage);
      const translateToEnglish =
        options.speechTranslateToEnglish && definition.supportsTranslation && language !== "en";
      const modelPath = yield* installedModelPath(definition);
      const loaded = yield* Effect.tryPromise({
        try: (signal) =>
          loadModel(
            modelPath,
            definition,
            AbortSignal.any([signal, lifetime.signal]),
            settings.speechAcceleration,
          ),
        catch: (cause) => speechError("model preparation", cause),
      });
      const vadPath = yield* silenceModelPath(loaded, options, false);
      const dictionary = normalizeSpeechCustomWords(options.speechCustomWords);
      const customWords = dictionary.map(({ term }) => term);
      const recognitionWords = speechRecognitionWords(options.speechHints, customWords);
      // The vocabulary capability guarantees plain transcription, not translation.
      const vocabularyFor = (inference: LoadedModel) =>
        inference.supportsVocabulary && !translateToEnglish ? recognitionWords : [];
      const transcribeWith = (inference: LoadedModel) =>
        Effect.tryPromise({
          try: (signal) => {
            // Interruption kills the isolated process; the next request reloads the model.
            signal.addEventListener("abort", () => dropModel(inference), { once: true });
            const hint = nativeSpeechLanguage(inference.languages, language);
            return inference.transcribe(
              pcm,
              {
                timestamps: "none",
                ...(hint ? { language: hint } : {}),
                ...(translateToEnglish
                  ? { task: "translate" as const, targetLanguage: "en" as const }
                  : {}),
                ...(vocabularyFor(inference).length > 0 ? { vocabulary: recognitionWords } : {}),
              },
              options.speechSilenceFiltering,
              vadPath,
            );
          },
          catch: (cause) => {
            dropModel(inference);
            return speechError("inference", cause);
          },
        });
      let inference = loaded;
      const result = yield* transcribeWith(loaded).pipe(
        Effect.catch((error) => {
          if (!canRetryOnCpu(settings.speechAcceleration, loaded)) return Effect.fail(error);
          return Effect.tryPromise({
            try: (signal) =>
              loadModel(modelPath, definition, AbortSignal.any([signal, lifetime.signal]), "cpu"),
            catch: (cause) => speechError("model preparation", cause),
          }).pipe(
            Effect.flatMap((cpu) => {
              autoCpuModel = definition.id;
              inference = cpu;
              return transcribeWith(cpu);
            }),
          );
        }),
      );
      const correct = makeSpeechTextCorrector(
        vocabularyFor(inference).length > 0 ? [] : customWords,
        dictionary,
      );
      return finalizeTranscript(
        correct(result.text),
        options,
        translateToEnglish ? "en" : language === "auto" ? undefined : language,
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          activeTranscriptions -= 1;
        }),
      ),
    );
  });

  const transcribe: SpeechService["Service"]["transcribe"] = Effect.fn("SpeechService.transcribe")(
    function* (pcmBytes, options) {
      return yield* exclusive(
        "transcription",
        Effect.gen(function* () {
          yield* requireSupported;
          const settings = yield* readSettings("transcription");
          const pcm = yield* Effect.try({
            try: () => decodeSpeechPcm(pcmBytes),
            catch: (cause) => speechError("transcription", cause),
          });
          if (pcm.length === 0) return "";
          return yield* transcribePcm(pcm, options, settings);
        }),
      );
    },
  );

  // Stream setup shares the public startStream span.
  const openStream = Effect.fnUntraced(function* (options: SpeechTranscriptionOptions) {
    const operation = "streaming transcription";
    yield* requireSupported;
    // @effect-diagnostics-next-line abortControllerInEffect:off - Stream cancellation must abort native work independently of the caller fiber.
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime.signal]);
    let finished = false;
    let closed = false;
    let started = false;
    let loaded: LoadedModel | undefined;
    yield* holdSlot(operation);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        activeTranscriptions += 1;
      }),
      () =>
        Effect.sync(() => {
          activeTranscriptions -= 1;
        }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        closed = true;
        if (!finished) {
          const dispose = Effect.promise(async () => {
            const pending = loading;
            controller.abort();
            await pending?.catch(() => undefined);
            if (loaded) {
              forgetModel(loaded);
              await loaded.dispose();
            }
          });
          if (loaded && started) {
            yield* attempt("reset stream", () => loaded!.reset()).pipe(
              Effect.timeout("2500 millis"),
              Effect.catch(() => dispose),
            );
          } else {
            yield* dispose;
          }
        }
      }),
    );
    const settings = yield* readSettings(operation);
    const definition = selectedModel(settings);
    const language = effectiveSpeechLanguage(definition, options.speechLanguage);
    const dictionary = normalizeSpeechCustomWords(options.speechCustomWords);
    const customWords = dictionary.map(({ term }) => term);
    const recognitionWords = speechRecognitionWords(options.speechHints, customWords);
    let correct = makeSpeechTextCorrector(customWords, dictionary);
    const modelPath = yield* installedModelPath(definition);
    let streamModel = yield* attempt(operation, () =>
      loadModel(modelPath, definition, signal, settings.speechAcceleration),
    );
    loaded = streamModel;
    const vadPath = yield* silenceModelPath(streamModel, options, streamModel.supportsStreaming);
    let translateToEnglish = false;
    const beginStream = async () => {
      translateToEnglish =
        options.speechTranslateToEnglish &&
        !streamModel.supportsStreaming &&
        streamModel.supportsTranslation &&
        language !== "en";
      const vocabulary =
        streamModel.supportsVocabulary && !translateToEnglish && recognitionWords.length
          ? recognitionWords
          : undefined;
      const hint = nativeSpeechLanguage(streamModel.languages, language);
      await streamModel.begin(
        {
          timestamps: "none",
          ...(hint ? { language: hint } : {}),
          ...(translateToEnglish ? { task: "translate", targetLanguage: "en" } : {}),
          ...(vocabulary ? { vocabulary } : {}),
        },
        options.speechSilenceFiltering,
        vadPath,
      );
      correct = makeSpeechTextCorrector(vocabulary ? [] : customWords, dictionary);
      started = true;
    };
    // Audio already fed is kept so a CPU restart can replay it; the limit caps it at one recording.
    const received: Float32Array[] = [];
    let retriedOnCpu = false;
    const recoverOnCpu = async (cause: unknown) => {
      started = false;
      if (closed || signal.aborted || retriedOnCpu) throw cause;
      if (!canRetryOnCpu(settings.speechAcceleration, streamModel)) throw cause;
      retriedOnCpu = true;
      forgetModel(streamModel);
      await streamModel.dispose();
      if (closed || signal.aborted) throw cause;
      streamModel = await loadModel(modelPath, definition, signal, "cpu");
      autoCpuModel = definition.id;
      loaded = streamModel;
      await beginStream();
      let update: Awaited<ReturnType<LoadedModel["feed"]>> | undefined;
      for (const chunk of received) {
        if (closed || signal.aborted) throw new Error("Speech stream is closed.");
        update = await streamModel.feed(chunk);
      }
      return update;
    };
    yield* attempt(operation, async () => {
      try {
        await beginStream();
      } catch (cause) {
        await recoverOnCpu(cause);
      }
    });
    let byteLength = 0;
    let busy = false;
    // Client revisions stay monotonic across a native restart, whose own counter resets.
    let revisionBase = 0;
    let lastNativeRevision = 0;
    const run = <A>(work: () => Promise<A>) =>
      attempt(operation, async () => {
        if (busy || finished || closed || !started || signal.aborted)
          throw new Error("Speech stream is not ready.");
        busy = true;
        try {
          return await work();
        } finally {
          busy = false;
        }
      });
    return {
      feed: (bytes: Uint8Array) =>
        run(async () => {
          if (
            bytes.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES ||
            byteLength + bytes.byteLength > MAX_SPEECH_BYTES
          )
            throw new SpeechInvalidAudioError({
              byteLength: bytes.byteLength,
              message: "Speech stream audio limit exceeded.",
            });
          const pcm = decodeSpeechPcm(bytes);
          byteLength += bytes.byteLength;
          received.push(pcm);
          let update: Awaited<ReturnType<LoadedModel["feed"]>> | undefined;
          try {
            update = await streamModel.feed(pcm);
          } catch (cause) {
            update = await recoverOnCpu(cause);
            revisionBase += lastNativeRevision;
            lastNativeRevision = 0;
          }
          if (update) lastNativeRevision = update.revision;
          return {
            revision: revisionBase + (update?.revision ?? lastNativeRevision),
            text: update?.text
              ? {
                  committed: correct(update.text.committed),
                  tentative: correct(update.text.tentative),
                }
              : null,
          };
        }),
      finish: run(async () => {
        let text: string;
        try {
          text = await streamModel.finish().catch(async (cause: unknown) => {
            await recoverOnCpu(cause);
            if (closed || signal.aborted) throw cause;
            return streamModel.finish();
          });
        } catch (cause) {
          started = false;
          throw cause;
        }
        finished = true;
        return finalizeTranscript(
          correct(text),
          options,
          translateToEnglish ? "en" : language === "auto" ? undefined : language,
        );
      }),
    };
  });

  // Every worker request settles in time or kills its worker; None means the worker is gone.
  const workerCall = <T, A>(
    drop: (target: T) => void,
    target: T,
    run: (target: T) => Promise<A>,
    deadline: Duration.Input,
  ): Effect.Effect<Option.Option<A>> =>
    Effect.tryPromise({
      try: (signal) => {
        // Registered before the request, so teardown can never leave it holding the worker.
        signal.addEventListener("abort", () => drop(target), { once: true });
        return run(target);
      },
      catch: () => drop(target),
    }).pipe(
      Effect.timeoutOption(deadline),
      Effect.catch(() => Effect.succeedNone),
    );

  const loadVad = (path: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const loaded = await loadNativeVad(path, AbortSignal.any([signal, lifetime.signal]));
        if (!closing) return loaded;
        await loaded.dispose();
        throw new Error("Speech is shutting down.");
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(VAD_LOAD_DEADLINE),
      Effect.catch(() => Effect.succeedNone),
    );

  // A fresh VAD session for one stream, or undefined when Silero cannot start.
  const acquireVadSession = Effect.fnUntraced(function* () {
    const path = yield* acquireSilenceModel("recording");
    if (path === undefined) return undefined;
    const cached = vad;
    if (
      cached &&
      Option.isSome(yield* workerCall(dropVad, cached, (v) => v.reset(), VAD_CALL_DEADLINE))
    )
      return cached;
    const fresh = yield* loadVad(path);
    if (Option.isNone(fresh)) {
      yield* Effect.logWarning("Silero voice activity detection unavailable for this stream.");
      return undefined;
    }
    vad = fresh.value;
    return fresh.value;
  });

  const backOffTurn = Effect.sync(() => {
    turnRetryAt = now() + TURN_RETRY_MILLISECONDS;
  });

  // Never touches `downloading`, so a background fetch never makes speech busy.
  const prepareTurn = Effect.suspend(() => {
    if (turn || preparingTurn || closing || now() < turnRetryAt) return Effect.void;
    preparingTurn = true;
    return store.download(SMART_TURN).pipe(
      Effect.timeout("2 minutes"),
      Effect.flatMap((path) =>
        attempt("end-of-turn model load", (signal) =>
          loadNativeTurn(path, AbortSignal.any([signal, lifetime.signal])),
        ).pipe(Effect.timeout(VAD_LOAD_DEADLINE)),
      ),
      Effect.matchEffect({
        onSuccess: (loaded) =>
          Effect.sync(() => {
            if (closing) return void loaded.dispose().catch(() => undefined);
            turn = loaded;
            // Silero's unload timer releases this too, unless it already fired while this loaded.
            if (!(model || vad)) scheduleUnload();
          }),
        onFailure: (cause) =>
          backOffTurn.pipe(
            Effect.andThen(
              Effect.logWarning("Smart Turn unavailable; hands-free keeps the silence rule.", {
                cause,
              }),
            ),
          ),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          preparingTurn = false;
        }),
      ),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  });

  // Applies only a timely verdict; anything else keeps the silence rule.
  const judgePause = (
    worker: LoadedTurn,
    pcm: Float32Array,
    apply: (probability: number) => void,
  ) =>
    workerCall(
      dropTurn,
      worker,
      (w) => w.tryPredict(pcm) ?? Promise.resolve(undefined),
      TURN_PREDICT_DEADLINE,
    ).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            backOffTurn.pipe(
              Effect.andThen(
                Effect.logDebug("Smart Turn failed; the pause keeps the silence rule."),
              ),
            ),
          onSome: (probability) =>
            Effect.sync(() => {
              if (probability !== undefined) apply(probability);
            }),
        }),
      ),
    );

  const openEndpointingStream = Effect.fnUntraced(function* (
    options: SpeechTranscriptionOptions,
    transcribe: UtteranceTranscriber | undefined,
    provisional: boolean,
  ) {
    if (unsupportedReason) return undefined;
    yield* holdSlot("streaming transcription");
    let utterance = transcribe;
    if (!utterance) {
      const settings = yield* readSettings("streaming transcription");
      yield* installedModelPath(selectedModel(settings));
      utterance = (pcm) => transcribePcm(pcm, options, settings);
    }
    const session = yield* acquireVadSession();
    if (!session) return undefined;
    yield* prepareTurn;
    const streamScope = yield* Effect.scope;
    const endpointer = createEndpointer();
    const received: Float32Array[] = [];
    let byteLength = 0;
    let cutoff: number | undefined;
    // A local transcription of a held provisional endpoint, reused only for the same range. A
    // discarded one is awaited, not interrupted: interrupting kills the speech process.
    let prefetch:
      | {
          readonly end: number;
          readonly fiber: Fiber.Fiber<string, Effect.Error<ReturnType<UtteranceTranscriber>>>;
        }
      | undefined;
    const copyReceived = (start: number, end: number) => {
      const pcm = new Float32Array(end - start);
      let offset = 0;
      for (const chunk of received) {
        if (offset >= end) break;
        const from = Math.max(0, start - offset);
        if (from < chunk.length) pcm.set(chunk.subarray(from, end - offset), offset + from - start);
        offset += chunk.length;
      }
      return pcm;
    };
    const transcribeRange = (end: number) =>
      Effect.suspend(() => {
        const pcm = copyReceived(0, end);
        return pcm.length === 0 ? Effect.succeed("") : utterance(pcm);
      });
    // Transcriptions run one at a time, so a discarded prefetch finishes before the next one.
    const after = (previous: typeof prefetch, end: number) =>
      (previous ? Effect.asVoid(Fiber.await(previous.fiber)) : Effect.void).pipe(
        Effect.andThen(transcribeRange(end)),
      );
    const applyVerdict = (pause: number) => (probability: number) => {
      if (probability <= SMART_TURN_UNFINISHED) endpointer.extend(pause);
      if (provisional && probability >= SMART_TURN_FINISHED) endpointer.endEarly(pause);
    };
    // Judges the audio up to the asking frame, so chunk boundaries never change what is scored.
    const ask = () => {
      const worker = turn;
      const pause = worker ? endpointer.askTurn() : undefined;
      if (!worker || pause === undefined) return undefined;
      const end = (pause + TURN_ASK_FRAMES) * VAD_FRAME_SAMPLES;
      const pcm = copyReceived(Math.max(0, end - SMART_TURN_SAMPLES), end);
      return judgePause(worker, pcm, applyVerdict(pause));
    };
    const stream: EndpointingStream = {
      feed: Effect.fnUntraced(function* (bytes) {
        if (cutoff !== undefined) return [];
        if (byteLength + bytes.byteLength > MAX_SPEECH_BYTES)
          return yield* new SpeechInvalidAudioError({
            byteLength: bytes.byteLength,
            message: "Speech stream audio limit exceeded.",
          });
        const pcm = yield* Effect.try({
          try: () => decodeSpeechPcm(bytes),
          catch: (cause) => speechError("streaming transcription", cause),
        });
        byteLength += bytes.byteLength;
        received.push(pcm);
        if (endpointer.done) return [];
        // The worker is already dropped; the client says it was not sent and the user repeats it.
        const probabilities = yield* workerCall(
          dropVad,
          session,
          (v) => v.feed(pcm),
          VAD_CALL_DEADLINE,
        );
        if (Option.isNone(probabilities))
          return yield* new SpeechOperationError({
            operation: "voice activity detection",
            cause: "Silero failed or missed its deadline",
          });
        const events: EndpointerEvent[] = [];
        if (provisional) {
          // Frame by frame, so a hold that starts and resumes inside one chunk is still counted.
          for (const probability of probabilities.value) {
            const held = endpointer.held;
            events.push(...endpointer.push([probability]));
            if (held !== undefined && endpointer.held === undefined && !endpointer.done)
              yield* Metrics.increment(Metrics.voiceFalseCutoffs, { merged: "true" });
          }
        } else events.push(...endpointer.push(probabilities.value));
        for (const event of events) {
          if (event.type === "endpoint" && !event.provisional) cutoff = event.endSample;
          if (event.type === "no-speech") cutoff = 0;
        }
        const held = endpointer.held;
        // A hold prefetches only once no prefetch runs, so at most one discarded one leads the final.
        const idle = prefetch === undefined || prefetch.fiber.pollUnsafe() !== undefined;
        if (held !== undefined && !transcribe && prefetch?.end !== held && idle) {
          prefetch = { end: held, fiber: yield* Effect.forkIn(transcribeRange(held), streamScope) };
        }
        const judging = ask();
        if (judging) yield* Effect.forkIn(judging, streamScope);
        return events;
      }),
      finish: (endSample) =>
        Effect.suspend(() => {
          const total = byteLength / 4;
          const end = Math.min(cutoff ?? total, endSample ?? total, total);
          return prefetch?.end === end ? Fiber.join(prefetch.fiber) : after(prefetch, end);
        }),
      abort: Effect.suspend(() => (prefetch ? Fiber.interrupt(prefetch.fiber) : Effect.void)),
    };
    return stream;
  });

  // Each stream owns a child scope so a failed start releases at once.
  const inSession = Effect.fnUntraced(function* <A>(
    open: Effect.Effect<A, SpeechError, Scope.Scope>,
  ) {
    const session = yield* Scope.fork(yield* Effect.scope);
    return yield* open.pipe(
      Scope.provide(session),
      Effect.onError((cause) => Scope.close(session, Exit.failCause(cause))),
    );
  });

  return SpeechService.of({
    status: freshStatus("status"),
    models: readModels,
    prepareModel,
    transcribe,
    startStream: Effect.fn("SpeechService.startStream")((options) =>
      inSession(openStream(options)),
    ),
    startEndpointingStream: Effect.fn("SpeechService.startEndpointingStream")(
      (options, transcribe, provisional = false) =>
        inSession(openEndpointingStream(options, transcribe, provisional)),
    ),
    downloadModel: Effect.fn("SpeechService.downloadModel")(function* (modelId) {
      // Voices are synthesized by clients, so hosts without native speech still serve them.
      if (!getSpeechVoice(modelId)) yield* requireSupported;
      const cancelled = yield* download(modelId).pipe(
        Effect.as(false),
        Effect.catchTags({ SpeechDownloadCancelledError: () => Effect.succeed(true) }),
      );
      return { ...(yield* modelsEffect), cancelled };
    }),
    selectModel: Effect.fn("SpeechService.selectModel")((modelId) =>
      exclusive(
        "model selection",
        Effect.gen(function* () {
          const definition = getSpeechModel(modelId);
          if (!definition || !(yield* store.isReady(definition)))
            return yield* new SpeechModelNotFoundError({ modelId });
          yield* attempt("model selection", () => disposeModel());
          yield* writeSettings("model selection", { speechModelId: modelId });
        }),
      ).pipe(Effect.andThen(modelsEffect)),
    ),
    cancelDownload: Effect.fn("SpeechService.cancelDownload")((modelId) =>
      Effect.suspend(() =>
        downloading?.modelId === modelId
          ? Deferred.await(downloading.fiber).pipe(Effect.flatMap(Fiber.interrupt))
          : Effect.void,
      ).pipe(Effect.andThen(modelsEffect)),
    ),
    removeModel: Effect.fn("SpeechService.removeModel")((modelId) => {
      const voice = getSpeechVoice(modelId);
      // A voice uses no native slot, so only its own transfer or Remove makes it busy.
      if (voice)
        return Effect.suspend(() => {
          if (closing || downloading?.modelId === voice.id || removingVoice === voice.id)
            return Effect.fail(new SpeechBusyError({ operation: "model removal" }));
          // Only the owning Remove clears the reservation, so a refused one cannot end it early.
          removingVoice = voice.id;
          return Effect.forEach(voice.files, store.remove, { discard: true }).pipe(
            Effect.mapError((cause) => speechError("model removal", cause)),
            Effect.ensuring(
              Effect.sync(() => {
                removingVoice = undefined;
              }),
            ),
          );
        }).pipe(Effect.andThen(modelsEffect));
      return exclusive(
        "model removal",
        Effect.gen(function* () {
          const settings = yield* readSettings("model removal");
          const definition = getSpeechModel(modelId);
          if (!definition) return yield* new SpeechModelNotFoundError({ modelId });
          yield* attempt("model removal", async () => {
            await loading?.catch(() => undefined);
            if (loadedModelId === modelId) await disposeModel();
          });
          yield* store
            .remove(definition)
            .pipe(Effect.mapError((cause) => speechError("model removal", cause)));
          if (selectedModel(settings).id !== modelId) return;
          const candidates = yield* Effect.forEach(
            SPEECH_MODELS.filter((candidate) => candidate.id !== modelId),
            (candidate) =>
              store.isReady(candidate).pipe(Effect.map((ready) => ({ candidate, ready }))),
            { concurrency: "unbounded" },
          );
          const replacement = candidates.find(({ ready }) => ready)?.candidate;
          if (replacement) yield* writeSettings("model removal", { speechModelId: replacement.id });
        }),
      ).pipe(Effect.andThen(modelsEffect));
    }),
    voiceFile: Effect.fn("SpeechService.voiceFile")(function* (sha256) {
      const file = SPEECH_VOICES.flatMap((voice) => voice.files).find(
        (candidate) => candidate.sha256 === sha256,
      );
      return file ? yield* store.openVerified(file) : undefined;
    }),
    linkModels: Effect.fn("SpeechService.linkModels")(function* (source) {
      yield* requireSupported;
      yield* exclusive(
        "model linking",
        Effect.gen(function* () {
          const settings = yield* readSettings("model linking");
          const linked = yield* store
            .link(SPEECH_MODELS, source)
            .pipe(Effect.mapError((cause) => speechError("model linking", cause)));
          const first = linked[0];
          if (first === undefined) return yield* new SpeechModelNotFoundError({ modelId: source });
          if (!(yield* store.isReady(selectedModel(settings))))
            yield* writeSettings("model linking", { speechModelId: first });
        }),
      );
      return yield* modelsEffect;
    }),
    updateAcceleration: Effect.fn("SpeechService.updateAcceleration")((acceleration) =>
      writeSettings("acceleration update", { speechAcceleration: acceleration }).pipe(
        Effect.andThen(freshStatus("acceleration update")),
      ),
    ),
    updateModelUnloadTimeout: Effect.fn("SpeechService.updateModelUnloadTimeout")((timeout) =>
      writeSettings("model unload timeout update", { speechModelUnloadTimeout: timeout }).pipe(
        Effect.andThen(freshStatus("model unload timeout update")),
      ),
    ),
  });
});

export const layer = Layer.effect(SpeechService, make);
