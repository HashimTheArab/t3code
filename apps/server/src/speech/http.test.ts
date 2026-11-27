import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off - real HTTP streaming boundary test.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, vi } from "vite-plus/test";
import {
  AuthSessionId,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  CloudSpeechError,
  ElevenLabsError,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  SPEECH_MAX_OPTIONS_BYTES,
  TextGenerationError,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  type EnvironmentSpeechModel,
  EnvironmentVoiceHttpApi,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as NetAddress from "effect/net/NetAddress";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SpeechService from "./SpeechService.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import { fixtureBytes, makeFakeHub } from "./SpeechModelStore.testkit.ts";
import { SPEECH_VOICES } from "./model.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as ElevenLabs from "./ElevenLabs.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { speechHttpApiLayer } from "./http.ts";

vi.mock("./model.ts", async (importOriginal) => {
  const model = await importOriginal<typeof import("./model.ts")>();
  const { withFixtureFiles } = await import("./SpeechModelStore.testkit.ts");
  const voices = model.SPEECH_VOICES.map(withFixtureFiles);
  return {
    ...model,
    SPEECH_VOICES: voices,
    getSpeechVoice: (voiceId: string) => voices.find((voice) => voice.id === voiceId),
  };
});

const decodeSessionId = Schema.decodeUnknownSync(AuthSessionId);

const principalWith = (scopes: ReadonlySet<AuthEnvironmentScope>) =>
  Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    effect.pipe(
      Effect.provideService(EnvironmentAuthenticatedPrincipal, {
        sessionId: decodeSessionId("voice-test"),
        subject: "test",
        method: "bearer-access-token",
        scopes,
      }),
    ),
  );
const principal = (...scopes: AuthEnvironmentScope[]) => principalWith(new Set(scopes));

const dependencies = Layer.mergeAll(
  Layer.mock(CloudSpeech.CloudSpeech)({}),
  Layer.mock(ElevenLabs.ElevenLabs)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
  }),
  Layer.succeed(
    TextGeneration.TextGeneration,
    TextGeneration.TextGeneration.of({
      generateCommitMessage: () => Effect.die("not used"),
      generatePrContent: () => Effect.die("not used"),
      generateBranchName: () => Effect.die("not used"),
      generateThreadTitle: () => Effect.die("not used"),
      generateReviewGuide: () => Effect.die("not used"),
      generateTranscriptionPostProcessing: () => Effect.die("not used"),
    }),
  ),
);

effectIt.live("rejects oversized chunked audio without invoking transcription", () =>
  Effect.gen(function* () {
    const transcribe = vi.fn(() => Effect.succeed("unexpected"));
    const routes = HttpApiBuilder.layer(
      HttpApi.make("environment").add(EnvironmentVoiceHttpApi),
    ).pipe(
      Layer.provide(speechHttpApiLayer),
      Layer.provide(principal(AuthOrchestrationOperateScope)),
      Layer.provide(
        Layer.succeed(SpeechService.SpeechService, {
          status: Effect.succeed({ supported: false as const, reason: "test" }),
          prepareModel: Effect.void,
          models: () => Effect.succeed({ models: [] }),
          downloadModel: () => Effect.succeed({ models: [], cancelled: false }),
          linkModels: () => Effect.succeed({ models: [] }),
          selectModel: () => Effect.succeed({ models: [] }),
          cancelDownload: () => Effect.succeed({ models: [] }),
          updateAcceleration: () => Effect.succeed({ supported: false as const, reason: "test" }),
          updateModelUnloadTimeout: () =>
            Effect.succeed({ supported: false as const, reason: "test" }),
          transcribe,
          startStream: () => Effect.die("not used"),
          startEndpointingStream: () => Effect.die("not used"),
          removeModel: () => Effect.succeed({ models: [] }),
          voiceFile: () => Effect.undefined,
        }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
      const server = yield* HttpServer.HttpServer;
      const address = server.address as NetAddress.InetAddress;
      const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
      const url = `http://${host}:${address.port}/api/voice/transcribe`;
      const select = yield* Effect.promise(() =>
        fetch(new URL("models/select", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelId: "test" }),
        }),
      );
      expect(select.status).toBe(403);
      const changeKey = yield* Effect.promise(() =>
        fetch(new URL("cloud/xai/key", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "fixture" }),
        }),
      );
      expect(changeKey.status).toBe(403);
      yield* Effect.promise(() =>
        expect(
          fetch(url, {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new Uint8Array(SpeechService.MAX_SPEECH_BYTES + SPEECH_MAX_OPTIONS_BYTES + 4),
                );
                controller.enqueue(new Uint8Array(4));
                controller.close();
              },
            }),
            duplex: "half",
          }),
        ).resolves.toMatchObject({ status: 413 }),
      );
      expect(transcribe).not.toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, dependencies)));
  }),
);

effectIt.effect(
  "keeps keys write-only and returns provider failures without an auth challenge",
  () =>
    Effect.gen(function* () {
      let stored = false;
      const reference = { provider: "work", reference: "op://Work/Voice/key" };
      const scopes = new Set<AuthEnvironmentScope>([
        AuthOrchestrationOperateScope,
        AuthSettingsWriteScope,
      ]);
      const save = vi.fn();
      const transcribe = vi.fn();
      const cloud = Layer.mock(CloudSpeech.CloudSpeech)({
        configured: Effect.sync(() => ({ openai: stored, xai: false })),
        models: Effect.succeed([{ id: "acme/transcribe-1", name: "Acme Transcribe" }]),
        setKey: (provider, key) =>
          Effect.sync(() => {
            save(provider, key);
            stored =
              provider === "openai" &&
              Redacted.isRedacted(key) &&
              Redacted.value(key) === "fixture";
          }),
        transcribe: (provider, _pcm, _options, model) => {
          transcribe(provider, model);
          return Effect.fail(new CloudSpeechError({ provider, reason: "rejected-key" }));
        },
      });
      const elevenLabsCalls = vi.fn();
      const elevenLabs = Layer.mock(ElevenLabs.ElevenLabs)({
        voices: Effect.sync(() => {
          elevenLabsCalls("voices");
          return [{ id: "voiceA1", name: "Ada", language: "en" }];
        }),
        usage: Effect.suspend(() => {
          elevenLabsCalls("usage");
          return Effect.fail(new ElevenLabsError({ reason: "usage-unavailable" }));
        }),
      });
      const linkedModel: EnvironmentSpeechModel = {
        id: "fixture/model",
        name: "Fixture",
        description: "",
        size: 1,
        languages: ["en"],
        accuracy: 0,
        speed: 0,
        recommended: false,
        supportsStreaming: false,
        supportsLanguageDetection: false,
        supportsTranslation: false,
        active: true,
        state: "installed",
        linkedFrom: "/home/someone/models/fixture.gguf",
      };
      const { handler, dispose } = HttpRouter.toWebHandler(
        HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
          Layer.provide(speechHttpApiLayer),
          Layer.provide(principalWith(scopes)),
          Layer.provide(
            Layer.mock(SpeechService.SpeechService)({
              models: () => Effect.succeed({ models: [linkedModel] }),
              downloadModel: () => Effect.succeed({ models: [linkedModel], cancelled: true }),
            }),
          ),
          Layer.provide(cloud),
          Layer.provide(elevenLabs),
          Layer.provide(dependencies),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(NodeServices.layer),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const call = (path: string, init?: RequestInit) =>
        Effect.promise(() =>
          handler(new Request(`http://localhost/api/voice/cloud/${path}`, init), context),
        );
      const saved = yield* call("openai/key", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "fixture" }),
      });
      expect(saved.status).toBe(204);
      expect(yield* Effect.promise(() => saved.text())).toBe("");
      const keys = yield* call("keys");
      expect(yield* Effect.promise(() => keys.json())).toEqual({
        openai: true,
        xai: false,
      });
      const setReference = (key: unknown) =>
        call("xai/key", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key }),
        });
      // A reference needs the scope that saving it through settings would.
      const refused = yield* setReference(reference);
      expect(refused.status).toBe(403);
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({
        requiredPermission: AuthProvidersManageScope,
      });
      expect(save).toHaveBeenCalledTimes(1);
      scopes.add(AuthProvidersManageScope);
      expect((yield* setReference(reference)).status).toBe(204);
      expect(save).toHaveBeenLastCalledWith("xai", reference);
      expect((yield* setReference(reference.reference)).status).toBe(400);
      expect(save).toHaveBeenCalledTimes(2);
      // An ElevenLabs key is saved on the same route, but nothing can transcribe with it.
      const eleven = yield* call("elevenlabs/key", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: reference }),
      });
      expect(eleven.status).toBe(204);
      expect(save).toHaveBeenLastCalledWith("elevenlabs", reference);
      const elevenTranscribe = yield* call("elevenlabs/transcribe", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: encodeSpeechPcmRequest(new Uint8Array(4), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      });
      expect(elevenTranscribe.status).toBe(400);
      expect(transcribe).not.toHaveBeenCalledWith("elevenlabs", undefined);
      const failed = yield* call("openai/transcribe", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: encodeSpeechPcmRequest(new Uint8Array(4), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      });
      expect(failed.status).toBe(422);
      expect(yield* Effect.promise(() => failed.json())).toEqual({
        _tag: "CloudSpeechError",
        provider: "openai",
        reason: "rejected-key",
      });
      expect(transcribe).toHaveBeenLastCalledWith("openai", undefined);
      const catalog = yield* call("openrouter/models");
      expect(yield* Effect.promise(() => catalog.json())).toEqual({
        models: [{ id: "acme/transcribe-1", name: "Acme Transcribe" }],
      });
      const audio = {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: encodeSpeechPcmRequest(new Uint8Array(4), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      };
      expect((yield* call("openrouter/transcribe?model=openrouter%2Fauto", audio)).status).toBe(
        400,
      );
      expect((yield* call("openrouter/transcribe?model=acme%2Ftranscribe-1", audio)).status).toBe(
        422,
      );
      expect(transcribe).toHaveBeenLastCalledWith("openrouter", "acme/transcribe-1");
      // Naming a path on the environment needs filesystem access, not only settings access.
      const link = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/models/link", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "/models" }),
          }),
          context,
        ),
      );
      expect(link.status).toBe(403);
      const listed = yield* Effect.promise(() =>
        handler(new Request("http://localhost/api/voice/models"), context),
      );
      expect(yield* Effect.promise(() => listed.text())).not.toContain("/home/someone");
      const downloaded = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/models/download", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ modelId: linkedModel.id }),
          }),
          context,
        ),
      );
      expect(downloaded.status).toBe(200);
      const { linkedFrom: _, ...publicModel } = linkedModel;
      expect(yield* Effect.promise(() => downloaded.json())).toEqual({
        models: [publicModel],
        cancelled: true,
      });
      const voices = yield* call("elevenlabs/voices");
      expect(yield* Effect.promise(() => voices.json())).toEqual({
        voices: [{ id: "voiceA1", name: "Ada", language: "en" }],
      });
      const usage = yield* call("elevenlabs/usage");
      expect(usage.status).toBe(422);
      expect(yield* Effect.promise(() => usage.json())).toEqual({
        _tag: "ElevenLabsError",
        reason: "usage-unavailable",
      });
      // What the paid account holds and has spent is guarded like speaking with it.
      scopes.delete(AuthOrchestrationOperateScope);
      expect((yield* call("elevenlabs/voices")).status).toBe(403);
      expect((yield* call("elevenlabs/usage")).status).toBe(403);
      expect(elevenLabsCalls.mock.calls).toEqual([["voices"], ["usage"]]);
    }),
);

effectIt.effect.each([
  {
    error: new SpeechService.SpeechInvalidAudioError({ byteLength: 3, message: "invalid PCM" }),
    reason: "invalid_audio",
  },
  {
    error: new SpeechService.SpeechUnsupportedPlatformError({
      platform: "win32",
      architecture: "arm64",
    }),
    reason: "speech_unavailable",
  },
  {
    malformedOptions: true,
    error: new SpeechService.SpeechInvalidAudioError({ byteLength: 3, message: "invalid PCM" }),
    reason: "invalid_audio",
  },
  {
    oversized: true,
    error: new SpeechService.SpeechInvalidAudioError({ byteLength: 3, message: "invalid PCM" }),
    reason: "invalid_audio",
  },
  {
    error: new SpeechService.SpeechBusyError({ operation: "transcription" }),
    reason: "speech_busy",
  },
])(
  "returns a typed client error for $reason instead of HTTP 500",
  ({ error, reason, ...options }) =>
    Effect.gen(function* () {
      // Only authentication and the native service are replaced; exercise the actual HTTP handlers and codecs.
      const transcribe = vi.fn(() => Effect.fail(error));
      const service = Layer.succeed(SpeechService.SpeechService, {
        status: Effect.succeed({ supported: false as const, reason: "test" }),
        prepareModel: Effect.void,
        models: () => Effect.succeed({ models: [] }),
        downloadModel: () => Effect.fail(error),
        linkModels: () => Effect.fail(error),
        selectModel: () => Effect.fail(error),
        cancelDownload: () => Effect.fail(error),
        updateAcceleration: () => Effect.fail(error),
        updateModelUnloadTimeout: () => Effect.fail(error),
        transcribe,
        startStream: () => Effect.fail(error),
        startEndpointingStream: () => Effect.fail(error),
        removeModel: () => Effect.fail(error),
        voiceFile: () => Effect.undefined,
      });
      const api = HttpApi.make("environment").add(EnvironmentVoiceHttpApi);
      const { handler, dispose } = HttpRouter.toWebHandler(
        HttpApiBuilder.layer(api).pipe(
          Layer.provide(speechHttpApiLayer),
          Layer.provide(principal(AuthOrchestrationOperateScope)),
          Layer.provide(service),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(dependencies),
          Layer.provide(NodeServices.layer),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const request = new Request("http://localhost/api/voice/transcribe", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body:
          "malformedOptions" in options
            ? new Uint8Array([255, 255, 255, 255])
            : encodeSpeechPcmRequest(new Uint8Array(3), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      });
      const decode = vi.spyOn(request, "arrayBuffer");
      if ("oversized" in options)
        request.headers.set(
          "content-length",
          String(SpeechService.MAX_SPEECH_BYTES + SPEECH_MAX_OPTIONS_BYTES + 5),
        );
      const context = yield* Layer.build(Layer.mergeAll(dependencies, NodeServices.layer));
      const response = yield* Effect.promise(() => handler(request, context));
      if ("oversized" in options) expect(decode).not.toHaveBeenCalled();
      if ("malformedOptions" in options || "oversized" in options) {
        expect(transcribe).not.toHaveBeenCalled();
      } else {
        expect(transcribe).toHaveBeenCalledWith(
          new Uint8Array(3),
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        );
      }
      expect(response.status).toBe(400);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        code: "invalid_request",
        reason,
      });
    }),
);

effectIt.effect("tells the client why transcript cleanup failed", () =>
  Effect.gen(function* () {
    const detail = "OpenCode returned invalid structured output.";
    const failingCleanup = Layer.mergeAll(
      dependencies,
      Layer.succeed(
        TextGeneration.TextGeneration,
        TextGeneration.TextGeneration.of({
          generateCommitMessage: () => Effect.die("not used"),
          generatePrContent: () => Effect.die("not used"),
          generateBranchName: () => Effect.die("not used"),
          generateThreadTitle: () => Effect.die("not used"),
          generateReviewGuide: () => Effect.die("not used"),
          generateTranscriptionPostProcessing: () =>
            Effect.fail(
              new TextGenerationError({
                operation: "generateTranscriptionPostProcessing",
                detail,
              }),
            ),
        }),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
        Layer.provide(speechHttpApiLayer),
        Layer.provide(principal(AuthOrchestrationOperateScope)),
        Layer.provide(Layer.mock(SpeechService.SpeechService)({})),
        Layer.provide(failingCleanup),
        // Cleanup makes a real temporary directory; the HTTP services only carry a no-op filesystem.
        Layer.provide(NodeServices.layer),
        Layer.provide(HttpServer.layerServices),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const context = yield* Layer.build(Layer.mergeAll(failingCleanup, NodeServices.layer));
    const response = yield* Effect.promise(() =>
      handler(
        new Request("http://localhost/api/voice/post-process", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            options: {
              speechCustomWords: [],
              speechPostProcessingPrompt: { mode: "default", customInstructions: "" },
            },
            transcript: "um so hello world",
            draft: { text: "", selection: { start: 0, end: 0 } },
          }),
        }),
        context,
      ),
    );
    expect(response.ok).toBe(false);
    expect(yield* Effect.promise(() => response.text())).toContain(detail);
  }),
);

describe("voice files", () => {
  effectIt.effect("serves only verified voice files to operators, addressed by SHA-256", () => {
    const hub = makeFakeHub();
    return Effect.gen(function* () {
      const scopes = new Set<AuthEnvironmentScope>([
        AuthOrchestrationOperateScope,
        AuthSettingsWriteScope,
      ]);
      const environment = yield* Layer.build(
        ServerConfig.layerTest("/tmp", { prefix: "speech-voice-files-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      );
      // The real service and store; only Hugging Face and authentication are faked.
      const speech = SpeechService.layer.pipe(
        Layer.provide(SpeechModelStore.layer.pipe(Layer.provide(hub.layer))),
        Layer.provide(Layer.succeedContext(environment)),
        Layer.provide(dependencies),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(
        HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
          Layer.provide(speechHttpApiLayer),
          Layer.provide(principalWith(scopes)),
          Layer.provide(speech),
          Layer.provide(dependencies),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(NodeServices.layer),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(Layer.mergeAll(dependencies, NodeServices.layer));
      const call = (path: string, init?: RequestInit) =>
        Effect.promise(() =>
          handler(new Request(`http://localhost/api/voice/${path}`, init), context),
        );
      const command = (path: string) =>
        call(`models/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelId: voice.id }),
        });
      const fetchFile = (sha256: string) => call(`models/files/${sha256}`);
      const bytesOf = (response: Response) =>
        Effect.promise(() => response.arrayBuffer()).pipe(
          Effect.map((body) => [...new Uint8Array(body)]),
        );
      const listing = call("models").pipe(
        Effect.flatMap((response) => Effect.promise(() => response.json())),
      );
      const voice = SPEECH_VOICES[0]!;
      const [weights] = voice.files;
      const etag = `"${weights!.sha256}"`;

      // Nothing is served before the store has downloaded and verified it.
      expect((yield* fetchFile(weights!.sha256)).status).toBe(404);
      const downloaded = yield* command("download");
      expect(yield* Effect.promise(() => downloaded.json())).toMatchObject({
        voices: [{ id: voice.id, state: "installed" }],
      });
      for (const file of voice.files) {
        const response = yield* fetchFile(file.sha256);
        expect(response.status).toBe(200);
        expect(yield* bytesOf(response)).toEqual([...fixtureBytes(file.path)]);
      }
      const served = yield* fetchFile(weights!.sha256);
      expect(Object.fromEntries(served.headers)).toMatchObject({
        etag,
        "content-type": "application/octet-stream",
        "content-length": String(weights!.size),
        "cache-control": "private, max-age=31536000, immutable, no-transform",
        "x-content-type-options": "nosniff",
      });
      expect(served.headers.has("last-modified")).toBe(false);
      expect((yield* fetchFile("A".repeat(64))).status).toBe(400);
      const unknown = yield* fetchFile("f".repeat(64));
      expect(unknown.status).toBe(404);
      expect(yield* Effect.promise(() => unknown.json())).toMatchObject({
        reason: "voice_file_not_found",
      });
      scopes.delete(AuthOrchestrationOperateScope);
      expect((yield* fetchFile(weights!.sha256)).status).toBe(403);
      scopes.add(AuthOrchestrationOperateScope);

      // A missing marker is never rebuilt by a read; only the download reverifies, without refetching.
      const config = ServerConfig.ServerConfig.pipe(Effect.provide(environment));
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const weightsPath = path.join(
        (yield* config).stateDir,
        "speech",
        "models",
        weights!.filename,
      );
      yield* fs.remove(`${weightsPath}.verified`);
      expect((yield* fetchFile(weights!.sha256)).status).toBe(404);
      expect(yield* listing).toMatchObject({ voices: [{ state: "downloadable" }] });
      const requests = hub.requests.length;
      yield* command("download");
      expect(hub.requests).toHaveLength(requests);
      expect((yield* fetchFile(weights!.sha256)).status).toBe(200);

      yield* command("remove");
      expect((yield* fetchFile(weights!.sha256)).status).toBe(404);
      expect(yield* listing).toMatchObject({ voices: [{ state: "downloadable" }] });
    }).pipe(Effect.provide(NodeServices.layer));
  });
});

describe("held cloud upload", () => {
  effectIt.effect.each([
    // A pre-keyterm client's project words and name reach no vendor.
    { arm: "legacy", keyterms: undefined, sent: [] },
    { arm: "default", keyterms: [], sent: [] },
    { arm: "opted in", keyterms: ["acme-app", "useState"], sent: ["acme-app", "useState"] },
  ])("an OpenAI upload, $arm, carries only the listed keyterms", ({ keyterms, sent }) =>
    Effect.gen(function* () {
      const vendor = vi.fn<typeof fetch>(async () => Response.json({ text: "use state works" }));
      const cloud = Layer.effect(
        CloudSpeech.CloudSpeech,
        Effect.gen(function* () {
          const real = yield* CloudSpeech.CloudSpeech;
          return CloudSpeech.CloudSpeech.of({
            ...real,
            transcribe: (...args) =>
              real.transcribe(...args).pipe(Effect.provideService(FetchHttpClient.Fetch, vendor)),
          });
        }),
      ).pipe(
        Layer.provide(CloudSpeech.layer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(
          ServerSettings.layerTest({ cloudSpeechCredentials: { openai: "openai-key" } }),
        ),
        Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(
        HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
          Layer.provide(speechHttpApiLayer),
          Layer.provide(principal(AuthOrchestrationOperateScope)),
          Layer.provide(Layer.mock(SpeechService.SpeechService)({})),
          Layer.provide(cloud),
          Layer.provide(dependencies),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(NodeServices.layer),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const options = {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechCustomWords: [{ term: "useState", aliases: ["use state"] }],
        speechHints: ["acme-app"],
        ...(keyterms === undefined ? {} : { speechKeyterms: keyterms }),
      };
      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/cloud/openai/transcribe", {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: encodeSpeechPcmRequest(
              new Uint8Array(new Float32Array([0, 0.5]).buffer),
              options,
            ),
          }),
          context,
        ),
      );
      expect(response.status).toBe(200);
      // The host still applies the project's alias, though the vendor never saw the term.
      expect(yield* Effect.promise(() => response.json())).toEqual({ text: "useState works" });
      const [[url, init]] = vendor.mock.calls as [[string, RequestInit]];
      expect(String(url)).toBe("https://api.openai.com/v1/audio/transcriptions");
      expect((init.body as FormData).getAll("keywords[]")).toEqual(sent);
    }).pipe(Effect.scoped),
  );
});
