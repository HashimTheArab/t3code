// @effect-diagnostics nodeBuiltinImport:off - Fixture digests are computed inside vi.mock factories.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";
import { HttpClient, type HttpClientError, HttpClientResponse } from "effect/http";

import type { SpeechVoice } from "@t3tools/shared/speech";

/** Small stand-in bytes for a repository file, distinct per path. */
export const fixtureBytes = (path: string) => new TextEncoder().encode(`fixture:${path}`);

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** The voice with its real repository, revision and paths, and fixture sizes and digests. */
export const withFixtureFiles = (voice: SpeechVoice): SpeechVoice => ({
  ...voice,
  files: voice.files.map((file) => {
    const bytes = fixtureBytes(file.path);
    return { ...file, size: bytes.length, sha256: sha256(bytes) };
  }),
});

/** Hugging Face as the store sees it: serves `fixtureBytes`, unless a path's body is replaced. */
export const makeFakeHub = () => {
  const requests: string[] = [];
  const bodies = new Map<string, Stream.Stream<Uint8Array, HttpClientError.HttpClientError>>();
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request.url);
      const [, rest = ""] = new URL(request.url).pathname.split("/resolve/");
      const path = rest.split("/").slice(1).join("/");
      const body = bodies.get(path);
      const response = HttpClientResponse.fromWeb(
        request,
        new Response(body ? null : fixtureBytes(path), { status: 200 }),
      );
      return body ? Object.defineProperty(response, "stream", { value: body }) : response;
    }),
  );
  return { requests, bodies, layer: Layer.succeed(HttpClient.HttpClient, client) };
};
