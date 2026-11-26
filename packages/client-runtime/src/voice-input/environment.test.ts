import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, type EnvironmentSpeechModel } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { BearerConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import {
  getEnvironmentVoiceFile,
  getSpeechVoiceDownloadOutcome,
  installEnvironmentSpeechModel,
} from "./environment.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PREPARED: PreparedConnection = {
  environmentId: ENVIRONMENT_ID,
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.test",
  socketUrl: "wss://remote.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: new BearerConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: "Remote environment",
    connectionId: "connection-1",
  }),
};

const model = (
  state: EnvironmentSpeechModel["state"],
  active: boolean,
): EnvironmentSpeechModel => ({
  id: "voxtral-mini",
  name: "Voxtral Mini",
  description: "",
  size: 1,
  languages: ["en"],
  accuracy: 1,
  speed: 1,
  recommended: false,
  supportsStreaming: false,
  supportsLanguageDetection: false,
  supportsTranslation: false,
  active,
  state,
});

describe("installEnvironmentSpeechModel", () => {
  it.effect.each([
    {
      name: "keeps the current model after a cancelled download",
      downloaded: model("downloadable", false),
      selects: false,
    },
    {
      name: "selects the model once its download finishes",
      downloaded: model("installed", false),
      selects: true,
    },
    {
      name: "leaves a model already in use alone",
      downloaded: model("installed", true),
      selects: false,
    },
  ])("$name", ({ downloaded, selects }) =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const client = HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        paths.push(path);
        const answer = path.endsWith("/select") ? model("installed", true) : downloaded;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ models: [answer] })),
        );
      });

      const { models } = yield* installEnvironmentSpeechModel(PREPARED, downloaded.id).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );

      expect(paths).toEqual([
        "/api/voice/models/download",
        ...(selects ? ["/api/voice/models/select"] : []),
      ]);
      expect(models[0]?.active).toBe(selects || downloaded.active);
    }),
  );

  it.effect("keeps the current model when cancellation leaves the weights installed", () =>
    Effect.gen(function* () {
      const downloaded = model("installed", false);
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              new URL(request.url).pathname.endsWith("/select")
                ? { models: [model("installed", true)] }
                : { models: [downloaded], cancelled: true },
            ),
          ),
        ),
      );
      const { models } = yield* installEnvironmentSpeechModel(PREPARED, downloaded.id).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(models).toEqual([downloaded]);
    }),
  );
});

describe("getEnvironmentVoiceFile", () => {
  const SHA = "a".repeat(64);
  const serve = (chunks: ReadonlyArray<Uint8Array>, paths: string[]) =>
    HttpClient.make((request) => {
      paths.push(new URL(request.url).pathname);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
    });

  it.effect("reads the content-addressed route's whole body and reports its progress", () =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const progress: number[] = [];
      const bytes = yield* getEnvironmentVoiceFile(PREPARED, SHA, 5, (received) =>
        progress.push(received),
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          serve([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])], paths),
        ),
      );
      expect(paths).toEqual([`/api/voice/models/files/${SHA}`]);
      expect([...bytes!]).toEqual([1, 2, 3, 4, 5]);
      expect(progress).toEqual([2, 5]);
    }),
  );

  it.effect("stops reading once the body passes the release's size", () =>
    Effect.gen(function* () {
      const progress: number[] = [];
      const bytes = yield* getEnvironmentVoiceFile(PREPARED, SHA, 3, (received) =>
        progress.push(received),
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          serve([new Uint8Array([1, 2]), new Uint8Array([3, 4]), new Uint8Array([5])], []),
        ),
      );
      expect(bytes).toBeNull();
      expect(progress).toEqual([2]);
    }),
  );
});

describe("getSpeechVoiceDownloadOutcome", () => {
  const voice = (state: "installed" | "downloadable") => ({
    id: "gradium/phonon-31m-en",
    name: "Phonon English",
    description: "",
    languages: ["en"],
    license: "Apache-2.0",
    state,
    files: [],
  });
  it.each([
    { download: { models: [], voices: [voice("installed")] }, outcome: "installed" },
    {
      download: { models: [], voices: [voice("installed")], cancelled: true },
      outcome: "incomplete",
    },
    { download: { models: [], voices: [voice("downloadable")] }, outcome: "incomplete" },
    { download: { models: [] }, outcome: "incomplete" },
  ] as const)("$outcome for $download", ({ download, outcome }) => {
    expect(getSpeechVoiceDownloadOutcome(download, "gradium/phonon-31m-en")).toBe(outcome);
  });
});
