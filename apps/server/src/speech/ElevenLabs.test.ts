import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  ELEVENLABS_STREAM_PATH,
  type ElevenLabsErrorReason,
  ElevenLabsStreamEvent,
  SecretProviderId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the fake vendor answers raw upgrade requests.
import * as NodeHttp from "node:http";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import type * as NetAddress from "effect/net/NetAddress";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpRouter, HttpServer } from "effect/http";
import { expect, vi } from "vite-plus/test";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ElevenLabs from "./ElevenLabs.ts";
import { elevenLabsStreamRouteLayer } from "./stream.ts";

const KEY = "xi-secret-fixture-4242";
const VOICE = "voiceA1";
const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(ElevenLabsStreamEvent));
const wait = <A>(promise: Promise<A>) => Effect.promise(() => promise);

/** Messages a vendor callback pushes, taken in order by the test. */
const inbox = <A>() => {
  const items: A[] = [];
  const takers: Array<(item: A) => void> = [];
  return {
    push: (item: A) => {
      const taker = takers.shift();
      if (taker) taker(item);
      else items.push(item);
    },
    take: Effect.promise(() =>
      items.length > 0
        ? Promise.resolve(items.shift()!)
        : new Promise<A>((resolve) => takers.push(resolve)),
    ),
    size: () => items.length,
  };
};

/** ElevenLabs' dialogue socket on loopback: records each dial and answers as the test scripts it. */
interface Upstream {
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly received: ReturnType<typeof inbox<Record<string, unknown>>>;
  readonly closed: Promise<void>;
  readonly say: (message: Record<string, unknown>) => void;
  readonly audio: (bytes: number[], final?: boolean) => void;
  readonly timeOut: () => void; // ElevenLabs closing a socket that got no text for 20 s
}
const fakeVendor = Effect.gen(function* () {
  const dials: NodeHttp.IncomingMessage[] = [];
  const connections = yield* Queue.unbounded<Upstream>();
  const vendor = {
    dials,
    connections,
    /** Answers the next handshakes; undefined accepts. */
    handshake: async (_request: NodeHttp.IncomingMessage) =>
      undefined as { status: number; body: string } | undefined,
    origin: "",
  };
  const wss = new NodeWS.WebSocketServer({ noServer: true });
  const server = NodeHttp.createServer();
  server.on("upgrade", (request, socket, head) => {
    dials.push(request);
    void vendor.handshake(request).then((refusal) => {
      if (refusal) {
        socket.end(
          `HTTP/1.1 ${refusal.status} Refused\r\nContent-Type: application/json\r\n` +
            `Content-Length: ${Buffer.byteLength(refusal.body)}\r\nConnection: close\r\n\r\n${refusal.body}`,
        );
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        const received = inbox<Record<string, unknown>>();
        const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
        ws.on("message", (data) => received.push(JSON.parse(String(data))));
        Queue.offerUnsafe(connections, {
          url: request.url ?? "",
          headers: request.headers,
          received,
          closed,
          say: (message) => ws.send(JSON.stringify(message)),
          audio: (bytes, final = false) =>
            ws.send(
              JSON.stringify({
                audio: Buffer.from(bytes).toString("base64"),
                ...(final ? { is_final_audio_for_turn: true } : {}),
              }),
            ),
          timeOut: () => ws.close(1008, "Input timeout exceeded"),
        });
      });
    });
  });
  yield* Effect.acquireRelease(
    Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))),
    () =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of wss.clients) client.terminate();
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Missing vendor port");
  vendor.origin = `ws://127.0.0.1:${address.port}`;
  return vendor;
});

type ClientFrame =
  | ElevenLabsStreamEvent
  | { readonly binary: number[] }
  | { readonly close: number };

/** The page's end of `/ws/voice/session`, in memory. `hold` makes the client stop draining audio. */
const fakeClient = Effect.gen(function* () {
  const inbox = yield* Queue.unbounded<string | Uint8Array | "close">();
  const outbox = yield* Queue.unbounded<ClientFrame>();
  const raw: string[] = [];
  let hold: Deferred.Deferred<void> | undefined;
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Queue.take(inbox).pipe(
        Effect.flatMap((frame) =>
          frame === "close"
            ? Effect.fail(
                new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) }),
              )
            : Effect.succeed([frame] as const),
        ),
      ),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({
      write: (chunk) => {
        if (typeof chunk === "string") raw.push(chunk);
        return Queue.offer(
          outbox,
          typeof chunk === "string"
            ? decodeEvent(chunk)
            : chunk instanceof Uint8Array
              ? { binary: Array.from(chunk) }
              : { close: chunk.code },
        ).pipe(Effect.asVoid);
      },
      writeAll: () => Effect.die("unused"),
    }),
  });
  return {
    socket,
    raw,
    drained: Effect.suspend(() => (hold ? Deferred.await(hold) : Effect.void)),
    hold: Effect.sync(() => {
      hold = Deferred.makeUnsafe<void>();
    }),
    send: (command: Record<string, unknown>) => Queue.offer(inbox, JSON.stringify(command)),
    close: Queue.offer(inbox, "close"),
    next: Queue.take(outbox),
  };
});

const resolver = {
  value: undefined as string | undefined,
  gate: undefined as Promise<void> | undefined,
};
const layer = (settings: Parameters<typeof ServerSettings.layerTest>[0] = {}) =>
  Layer.mergeAll(
    ServerSettings.layerTest({
      cloudSpeechCredentials: { elevenlabs: KEY },
      elevenLabsMonthlyCharacterCap: 1_000,
      ...settings,
    }),
    Layer.mock(SecretResolver.SecretResolver)({
      read: () => Effect.promise(async () => [(await resolver.gate, resolver.value)]),
      invalidate: () => Effect.void,
      label: () => Effect.succeed("Work"),
    }),
    FetchHttpClient.layer,
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-elevenlabs-test-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const logs: string[] = [];
const captureLogs = Logger.layer(
  [Logger.make(({ message }) => void logs.push(JSON.stringify(message)))],
  { mergeWithExisting: false },
);

/** A fresh service on the shared settings, state directory and vendor, as after a restart. */
const service = (vendor: { readonly origin: string }) =>
  ElevenLabs.make({ api: "https://api.elevenlabs.io", socket: vendor.origin });

const open = Effect.fn("test.elevenLabs.open")(function* (relay: ElevenLabs.ElevenLabs["Service"]) {
  const client = yield* fakeClient;
  yield* relay.relay(client.socket, client.drained).pipe(Effect.scoped, Effect.forkChild);
  return client;
});

const settingsService = ServerSettings.ServerSettingsService;
const setSettings = (
  patch: Parameters<ServerSettings.ServerSettingsService["Service"]["updateSettings"]>[0],
) => settingsService.use((settings) => settings.updateSettings(patch)).pipe(Effect.orDie);

const errorOf = (reason: ElevenLabsErrorReason) => ({ type: "error", reason });

it.effect("relays a short first clause, then each later segment, in order and framed", () =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const client = yield* open(yield* service(vendor));
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Sure." });
    const upstream = yield* Queue.take(vendor.connections);
    expect(upstream.url).toBe(
      "/v1/text-to-dialogue/stream-input?model_id=eleven_v4_turbo&output_format=mp3_44100_128",
    );
    expect(upstream.headers["xi-api-key"]).toBe(KEY);
    expect(yield* upstream.received.take).toEqual({ voices: [VOICE] });
    expect(yield* client.next).toEqual({ type: "ready" });
    expect(yield* upstream.received.take).toEqual({
      inputs: [{ text: "Sure.", voice_id: VOICE, new_turn: true }],
    });
    // The flush makes a clause under ElevenLabs' 40-character buffer speak at once.
    expect(yield* upstream.received.take).toEqual({ flush: true });
    upstream.audio([1, 2]);
    upstream.audio([3], true);
    expect(yield* client.next).toEqual({ binary: [1, 2] });
    expect(yield* client.next).toEqual({ binary: [3] });
    expect(yield* client.next).toEqual({ type: "segment-end" });

    for (const [byte, text] of [
      [1, "Here is the rest of the answer, which is long."],
      [2, "And a last sentence."],
    ] as const) {
      yield* client.send({ type: "segment", text });
      expect(yield* upstream.received.take).toEqual({
        inputs: [{ text, voice_id: VOICE, new_turn: true }],
      });
      expect(yield* upstream.received.take).toEqual({ flush: true });
      upstream.say({
        audio: Buffer.from([byte]).toString("base64"),
        is_final_audio_for_turn: true,
      });
      expect(yield* client.next).toEqual({ binary: [byte] });
      expect(yield* client.next).toEqual({ type: "segment-end" });
    }
    expect(vendor.dials).toHaveLength(1);

    // Ending the reply is closing its socket, which closes ElevenLabs' at once.
    yield* client.close;
    yield* wait(upstream.closed);
  }).pipe(Effect.provide(layer())),
);

it.effect("a second segment before the first one's end is refused as invalid", () =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const client = yield* open(yield* service(vendor));
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "First." });
    const upstream = yield* Queue.take(vendor.connections);
    expect(yield* client.next).toMatchObject({ type: "ready" });
    yield* client.send({ type: "segment", text: "Too soon." });
    expect(yield* client.next).toEqual({ close: 1008 });
    yield* wait(upstream.closed);
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  { name: "a client close mid-segment (interrupt)", afterEnd: false },
  { name: "a client close after the segment ended (End)", afterEnd: true },
])("$name closes ElevenLabs' socket", ({ afterEnd }) =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const client = yield* open(yield* service(vendor));
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Hello there." });
    const upstream = yield* Queue.take(vendor.connections);
    yield* client.next;
    upstream.audio([9], afterEnd);
    yield* client.next;
    if (afterEnd) expect(yield* client.next).toEqual({ type: "segment-end" });
    yield* client.close;
    yield* wait(upstream.closed);
  }).pipe(Effect.provide(layer())),
);

it.effect(
  "keeps a segment open while audio flows, then idles out once 15 s have passed since its text",
  () =>
    Effect.gen(function* () {
      const vendor = yield* fakeVendor;
      const client = yield* open(yield* service(vendor));
      yield* client.send({ type: "start", voiceId: VOICE });
      yield* client.send({ type: "segment", text: "A long answer." });
      const upstream = yield* Queue.take(vendor.connections);
      yield* client.next;
      yield* upstream.received.take;
      yield* upstream.received.take;
      yield* upstream.received.take;
      // Audio keeps flowing for 27 s, past the idle limit, never 15 s apart.
      for (const byte of [1, 2, 3]) {
        upstream.audio([byte]);
        expect(yield* client.next).toEqual({ binary: [byte] });
        yield* TestClock.adjust("9 seconds");
      }
      upstream.audio([4], true);
      expect(yield* client.next).toEqual({ binary: [4] });
      expect(yield* client.next).toEqual({ type: "segment-end" });
      expect(yield* client.next).toEqual({ close: 1000 });
      yield* wait(upstream.closed);
    }).pipe(Effect.provide(layer())),
);

it.effect("between segments the relay closes cleanly before ElevenLabs' 20 s without text", () =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const client = yield* open(yield* service(vendor));
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "A long answer." });
    const upstream = yield* Queue.take(vendor.connections);
    yield* client.next;
    for (let index = 0; index < 3; index++) yield* upstream.received.take;
    // Text at t=0, its audio until t=10, ElevenLabs' timeout at t=20, the next segment at t=22.
    upstream.audio([1]);
    expect(yield* client.next).toEqual({ binary: [1] });
    yield* TestClock.adjust("10 seconds");
    upstream.audio([2], true);
    expect(yield* client.next).toEqual({ binary: [2] });
    expect(yield* client.next).toEqual({ type: "segment-end" });
    yield* TestClock.adjust("10 seconds");
    upstream.timeOut();
    yield* wait(upstream.closed);
    yield* TestClock.adjust("2 seconds");
    yield* client.send({ type: "segment", text: "Next." });
    expect(yield* client.next).toEqual({ close: 1000 });
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  { name: "a vendor that goes silent before its final frame", hold: false },
  { name: "a client that stops draining audio", hold: true },
])("$name ends the stream as stalled and closes ElevenLabs", ({ hold }) =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const client = yield* open(yield* service(vendor));
    if (hold) yield* client.hold;
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Stalls." });
    const upstream = yield* Queue.take(vendor.connections);
    yield* client.next;
    for (let index = 0; index < 3; index++) yield* upstream.received.take;
    upstream.audio([1]);
    expect(yield* client.next).toEqual({ binary: [1] });
    yield* TestClock.adjust("15 seconds");
    expect(yield* client.next).toEqual(errorOf("stalled"));
    expect(yield* client.next).toEqual({ close: 1008 });
    yield* wait(upstream.closed);
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  { name: "401", status: 401, body: "{}", reason: "rejected-key" },
  {
    name: "401 quota_exceeded",
    status: 401,
    body: JSON.stringify({ detail: { status: "quota_exceeded" } }),
    reason: "quota",
  },
  { name: "403", status: 403, body: "", reason: "rejected-key" },
  { name: "402", status: 402, body: "", reason: "quota" },
  { name: "429", status: 429, body: "", reason: "quota" },
  { name: "500", status: 500, body: "", reason: "network" },
] as const)("a $name handshake is $reason", ({ status, body, reason }) =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    vendor.handshake = async () => ({ status, body });
    const relay = yield* service(vendor);
    const client = yield* open(relay);
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Hi." });
    expect(yield* client.next).toEqual(errorOf(reason));
    expect(yield* client.next).toEqual({ close: 1008 });
    // No text reached ElevenLabs, so the segment's characters are not spent.
    expect((yield* relay.usage).characters).toBe(0);
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  {
    name: "a quota message",
    message: { error: "quota_exceeded", message: "Out of credits" },
    reason: "quota",
  },
  { name: "an auth message", message: { error: "invalid_api_key" }, reason: "rejected-key" },
  { name: "another error", message: { error: "internal", message: "boom" }, reason: "network" },
  { name: "an unrequested final frame", message: { is_final: true }, reason: "network" },
] as const)("inside the socket, $name is $reason and closes upstream", ({ message, reason }) =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const client = yield* open(yield* service(vendor));
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Hi." });
    const upstream = yield* Queue.take(vendor.connections);
    yield* client.next;
    upstream.say(message);
    expect(yield* client.next).toEqual(errorOf(reason));
    yield* wait(upstream.closed);
  }).pipe(Effect.provide(layer())),
);

const reference = { provider: SecretProviderId.make("work"), reference: "op://Work/eleven" };

it.effect.each([
  {
    name: "no key",
    settings: { cloudSpeechCredentials: { elevenlabs: "" } },
    reason: "missing-key",
  },
  {
    name: "an unreadable vault reference",
    settings: { cloudSpeechCredentials: { elevenlabs: reference } },
    reason: "unreadable-key",
  },
  {
    name: "a malformed resolved value",
    settings: { cloudSpeechCredentials: { elevenlabs: reference } },
    resolved: "https://not-a-key",
    reason: "unreadable-key",
  },
  { name: "a zero cap", settings: { elevenLabsMonthlyCharacterCap: 0 }, reason: "cap-reached" },
] as const)("$name is $reason before anything dials ElevenLabs", ({ settings, resolved, reason }) =>
  Effect.gen(function* () {
    resolver.value = resolved;
    const vendor = yield* fakeVendor;
    const relay = yield* service(vendor);
    const client = yield* open(relay);
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Hi." });
    expect(yield* client.next).toEqual(errorOf(reason));
    expect(vendor.dials).toEqual([]);
    expect(yield* relay.usage.pipe(Effect.map((usage) => usage.characters))).toBe(0);
  }).pipe(Effect.provide(layer(settings))),
);

it.effect("sends the key only as the handshake header, never to the client, a body or a log", () =>
  Effect.gen(function* () {
    logs.length = 0;
    const vendor = yield* fakeVendor;
    const relay = yield* service(vendor);
    const client = yield* open(relay);
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Hi." });
    const upstream = yield* Queue.take(vendor.connections);
    expect(upstream.headers["xi-api-key"]).toBe(KEY);
    const sent = [];
    for (let index = 0; index < 3; index++) sent.push(yield* upstream.received.take);
    upstream.say({ error: "invalid_api_key" });
    expect(yield* client.next).toMatchObject({ type: "ready" });
    expect(yield* client.next).toEqual(errorOf("rejected-key"));
    vendor.handshake = async () => ({ status: 401, body: "{}" });
    const refused = yield* open(relay);
    yield* refused.send({ type: "start", voiceId: VOICE });
    yield* refused.send({ type: "segment", text: "Again." });
    expect(yield* refused.next).toEqual(errorOf("rejected-key"));
    expect(vendor.dials.map((dial) => dial.headers["xi-api-key"])).toEqual([KEY, KEY]);
    const exposed = [
      upstream.url,
      ...sent.map((message) => JSON.stringify(message)),
      ...client.raw,
      ...refused.raw,
      ...logs,
    ];
    expect(exposed.filter((text) => text.includes(KEY))).toEqual([]);
  }).pipe(Effect.provide(Layer.merge(layer(), captureLogs))),
);

it.effect("counts characters before sending them and refuses past the monthly cap", () =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const relay = yield* service(vendor);
    yield* TestClock.setTime(Date.UTC(2026, 10, 30, 23, 0));
    // Code points, not UTF-16 units: the emoji counts once.
    const twenty = "Twenty characters! 🎉";
    expect(Array.from(twenty)).toHaveLength(20);
    const first = yield* open(relay);
    yield* first.send({ type: "start", voiceId: VOICE });
    yield* first.send({ type: "segment", text: twenty });
    const upstream = yield* Queue.take(vendor.connections);
    for (let index = 0; index < 3; index++) yield* upstream.received.take;
    yield* first.next;
    expect(yield* relay.usage).toEqual({ month: "2026-11", characters: 20 });

    // Two streams race for budget left for one segment; the loser never dials.
    yield* setSettings({ elevenLabsMonthlyCharacterCap: 40 });
    const racers = [yield* open(relay), yield* open(relay)];
    for (const racer of racers) yield* racer.send({ type: "start", voiceId: VOICE });
    yield* Effect.forEach(racers, (racer) => racer.send({ type: "segment", text: twenty }), {
      concurrency: "unbounded",
    });
    const answers = yield* Effect.forEach(racers, (racer) => racer.next);
    expect(answers.map((answer) => ("type" in answer ? answer.type : "")).toSorted()).toEqual([
      "error",
      "ready",
    ]);
    expect(answers).toContainEqual(errorOf("cap-reached"));
    expect(vendor.dials).toHaveLength(2);
    for (const racer of racers) yield* racer.close;

    // An open stream at the cap sends nothing more.
    upstream.audio([1], true);
    yield* first.next;
    yield* first.next;
    yield* first.send({ type: "segment", text: "More." });
    expect(yield* first.next).toEqual(errorOf("cap-reached"));
    yield* wait(upstream.closed);
    expect(yield* Effect.sync(upstream.received.size)).toBe(0);

    // Raising the cap admits again, and the count survives a restart.
    yield* setSettings({ elevenLabsMonthlyCharacterCap: 45 });
    const restarted = yield* service(vendor);
    expect(yield* restarted.usage).toEqual({ month: "2026-11", characters: 40 });
    const again = yield* open(restarted);
    yield* again.send({ type: "start", voiceId: VOICE });
    yield* again.send({ type: "segment", text: "Okay." });
    expect(yield* again.next).toMatchObject({ type: "ready" });
    expect(yield* restarted.usage).toEqual({ month: "2026-11", characters: 45 });
    yield* again.close;

    // A new UTC month starts at zero; a clock set back does not reopen the spent one.
    yield* TestClock.setTime(Date.UTC(2026, 11, 1, 0, 30));
    expect(yield* restarted.usage).toEqual({ month: "2026-12", characters: 0 });
    const december = yield* open(restarted);
    yield* december.send({ type: "start", voiceId: VOICE });
    yield* december.send({ type: "segment", text: "December." });
    expect(yield* december.next).toMatchObject({ type: "ready" });
    yield* december.close;
    yield* TestClock.setTime(Date.UTC(2026, 10, 30, 23, 30));
    expect((yield* Effect.flip(restarted.usage)).reason).toBe("usage-unavailable");
    const backward = yield* open(restarted);
    yield* backward.send({ type: "start", voiceId: VOICE });
    yield* backward.send({ type: "segment", text: "Back." });
    expect(yield* backward.next).toEqual(errorOf("usage-unavailable"));
    yield* TestClock.setTime(Date.UTC(2026, 11, 1, 1, 0));
    expect(yield* restarted.usage).toEqual({ month: "2026-12", characters: 9 });
  }).pipe(Effect.provide(layer())),
);

it.effect("a usage file that cannot be written or read pauses paid speech until it is fixed", () =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const usageFile = path.join(stateDir, "elevenlabs-usage.json");
    const relay = yield* service(vendor);
    const speak = Effect.fn("test.speak")(function* (target: typeof relay, text: string) {
      const client = yield* open(target);
      yield* client.send({ type: "start", voiceId: VOICE });
      yield* client.send({ type: "segment", text });
      return yield* client.next;
    });
    expect(yield* speak(relay, "Hello.")).toMatchObject({ type: "ready" });

    yield* fs.chmod(stateDir, 0o500);
    const refused = yield* speak(relay, "Not written.").pipe(
      Effect.ensuring(fs.chmod(stateDir, 0o700).pipe(Effect.orDie)),
    );
    expect(refused).toEqual(errorOf("usage-unavailable"));
    expect(vendor.dials).toHaveLength(1);
    expect((yield* (yield* service(vendor)).usage).characters).toBe(6);

    yield* fs.writeFileString(usageFile, "{not json");
    const corrupt = yield* service(vendor);
    expect((yield* Effect.flip(corrupt.usage)).reason).toBe("usage-unavailable");
    expect(yield* speak(corrupt, "Hi.")).toEqual(errorOf("usage-unavailable"));
    expect(vendor.dials).toHaveLength(1);
    yield* fs.remove(usageFile);
    expect((yield* corrupt.usage).characters).toBe(0);
  }).pipe(Effect.provide(layer())),
);

// Holds the ledger's durable write so a test can change settings while it is in progress.
const holdRename = (writing: PromiseWithResolvers<void>, release: Promise<void>) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) =>
      FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          Effect.promise(() => {
            writing.resolve();
            return release;
          }).pipe(Effect.andThen(fs.rename(from, to))),
      }),
    ),
  ).pipe(Layer.provide(NodeFileSystem.layer));

it.effect.each([
  {
    name: "key replaced",
    change: { cloudSpeechCredentials: { elevenlabs: "xi-other-key" } },
    reason: "key-changed",
  },
  {
    name: "key cleared",
    change: { cloudSpeechCredentials: { elevenlabs: "" } },
    reason: "missing-key",
  },
  { name: "cap lowered", change: { elevenLabsMonthlyCharacterCap: 2 }, reason: "cap-reached" },
] as const)("a $name while the count is written sends no text", ({ change, reason }) =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const relay = yield* service(vendor).pipe(Effect.provide(holdRename(writing, release.promise)));
    const client = yield* open(relay);
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Hello." });
    yield* wait(writing.promise);
    yield* setSettings(change);
    release.resolve();
    expect(yield* client.next).toEqual(errorOf(reason));
    expect(vendor.dials).toEqual([]);
  }).pipe(Effect.provide(layer())),
);

it.effect("an admission that hangs ends the stream as stalled before anything dials", () =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const relay = yield* service(vendor).pipe(Effect.provide(holdRename(writing, release.promise)));
    const client = yield* open(relay);
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Hello." });
    yield* wait(writing.promise);
    yield* TestClock.adjust("15 seconds");
    release.resolve();
    expect(yield* client.next).toEqual(errorOf("stalled"));
    expect(yield* client.next).toEqual({ close: 1008 });
    expect(vendor.dials).toEqual([]);
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  {
    name: "key replaced",
    change: { cloudSpeechCredentials: { elevenlabs: "xi-other-key" } },
    reason: "key-changed",
  },
  {
    name: "key cleared",
    change: { cloudSpeechCredentials: { elevenlabs: "" } },
    reason: "missing-key",
  },
  { name: "cap lowered", change: { elevenLabsMonthlyCharacterCap: 2 }, reason: "cap-reached" },
] as const)("a $name during the handshake closes it before any text", ({ change, reason }) =>
  Effect.gen(function* () {
    const vendor = yield* fakeVendor;
    const dialed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vendor.handshake = async () => {
      dialed.resolve();
      await release.promise;
      return undefined;
    };
    const relay = yield* service(vendor);
    const client = yield* open(relay);
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Hello." });
    yield* wait(dialed.promise);
    yield* setSettings(change);
    release.resolve();
    const upstream = yield* Queue.take(vendor.connections);
    expect(yield* client.next).toEqual(errorOf(reason));
    yield* wait(upstream.closed);
    expect(yield* Effect.sync(upstream.received.size)).toBe(0);
    expect((yield* relay.usage).characters).toBe(0);
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  {
    name: "key replaced",
    change: { cloudSpeechCredentials: { elevenlabs: "xi-other-key" } },
    reason: "key-changed",
  },
  { name: "cap lowered", change: { elevenLabsMonthlyCharacterCap: 6 }, reason: "cap-reached" },
] as const)(
  "a $name between segments refuses the next one with no upstream input",
  ({ change, reason }) =>
    Effect.gen(function* () {
      const vendor = yield* fakeVendor;
      const client = yield* open(yield* service(vendor));
      yield* client.send({ type: "start", voiceId: VOICE });
      yield* client.send({ type: "segment", text: "Hello." });
      const upstream = yield* Queue.take(vendor.connections);
      for (let index = 0; index < 3; index++) yield* upstream.received.take;
      upstream.audio([1], true);
      yield* client.next;
      yield* client.next;
      yield* client.next;
      yield* setSettings(change);
      yield* client.send({ type: "segment", text: "More." });
      expect(yield* client.next).toEqual(errorOf(reason));
      yield* wait(upstream.closed);
      expect(yield* Effect.sync(upstream.received.size)).toBe(0);
    }).pipe(Effect.provide(layer())),
);

it.effect("a vault answering differently behind the same reference is a changed key", () =>
  Effect.gen(function* () {
    resolver.value = KEY;
    const vendor = yield* fakeVendor;
    const client = yield* open(yield* service(vendor));
    yield* client.send({ type: "start", voiceId: VOICE });
    yield* client.send({ type: "segment", text: "Hello." });
    const upstream = yield* Queue.take(vendor.connections);
    for (let index = 0; index < 3; index++) yield* upstream.received.take;
    upstream.audio([1], true);
    for (let index = 0; index < 3; index++) yield* client.next;
    resolver.value = "xi-another-account";
    yield* client.send({ type: "segment", text: "More." });
    expect(yield* client.next).toEqual(errorOf("key-changed"));
    yield* wait(upstream.closed);
    resolver.value = undefined;
  }).pipe(Effect.provide(layer({ cloudSpeechCredentials: { elevenlabs: reference } }))),
);

const voicesPage = (voices: unknown[], next?: string) =>
  Response.json({ voices, has_more: next !== undefined, next_page_token: next ?? null });

it.effect("lists the account's voices across pages with the key only in its header", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).searchParams.get("next_page_token") === "p2"
        ? voicesPage([
            { voice_id: "voiceB2", name: "Bo", verified_languages: [{ language: "de" }] },
          ])
        : voicesPage(
            [
              { voice_id: "voiceA1", name: "Ada", labels: { language: "en" } },
              { voice_id: "not a voice id", name: "Bad" },
              { voice_id: "voiceC3", name: "Cy" },
            ],
            "p2",
          ),
    );
    const relay = yield* service({ origin: "ws://unused" });
    const voices = yield* relay.voices.pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(voices).toEqual([
      { id: "voiceA1", name: "Ada", language: "en" },
      { id: "voiceC3", name: "Cy" },
      { id: "voiceB2", name: "Bo", language: "de" },
    ]);
    for (const [input, init] of upstream.mock.calls) {
      const url = new URL(String(input));
      expect(url.origin + url.pathname).toBe("https://api.elevenlabs.io/v2/voices");
      expect(String(input)).not.toContain(KEY);
      expect(new Headers(init?.headers).get("xi-api-key")).toBe(KEY);
      expect(init?.redirect).toBe("error");
    }
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  { name: "401", answer: () => new Response("{}", { status: 401 }), reason: "rejected-key" },
  {
    name: "401 quota_exceeded",
    answer: () => Response.json({ detail: { code: "quota_exceeded" } }, { status: 401 }),
    reason: "quota",
  },
  { name: "403", answer: () => new Response(null, { status: 403 }), reason: "rejected-key" },
  { name: "402", answer: () => new Response(null, { status: 402 }), reason: "quota" },
  { name: "429", answer: () => new Response(null, { status: 429 }), reason: "quota" },
  { name: "500", answer: () => new Response(null, { status: 500 }), reason: "network" },
  { name: "a bad body", answer: () => Response.json({ nope: true }), reason: "network" },
  {
    name: "a failed fetch",
    answer: () => {
      throw new TypeError("offline");
    },
    reason: "network",
  },
] as const)("a voices answer of $name is $reason", ({ answer, reason }) =>
  Effect.gen(function* () {
    const relay = yield* service({ origin: "ws://unused" });
    const error = yield* relay.voices.pipe(
      Effect.provideService(FetchHttpClient.Fetch, async () => answer()),
      Effect.flip,
    );
    expect(error.reason).toBe(reason);
  }).pipe(Effect.provide(layer())),
);

it.effect("a key changed while a voices page is pending publishes nothing", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const page = Promise.withResolvers<Response>();
    const relay = yield* service({ origin: "ws://unused" });
    const listing = yield* relay.voices.pipe(
      Effect.provideService(FetchHttpClient.Fetch, async () => {
        started.resolve();
        return page.promise;
      }),
      Effect.flip,
      Effect.forkChild,
    );
    yield* wait(started.promise);
    yield* setSettings({ cloudSpeechCredentials: { elevenlabs: "xi-other-key" } });
    page.resolve(voicesPage([{ voice_id: "voiceA1", name: "Ada" }]));
    expect((yield* Fiber.join(listing)).reason).toBe("key-changed");
  }).pipe(Effect.provide(layer())),
);

const routeLayer = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(layer()),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(NodePlatformCrypto.layer),
);

it.live(
  "the route needs a media ticket with operate scope and closes ElevenLabs on revocation",
  () =>
    Effect.gen(function* () {
      const vendor = yield* fakeVendor;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const relay = yield* service(vendor);
      yield* Layer.build(
        HttpRouter.serve(
          elevenLabsStreamRouteLayer.pipe(
            Layer.provide(Layer.succeed(ElevenLabs.ElevenLabs, relay)),
          ),
          { disableLogger: true, disableListenLog: true },
        ),
      );
      const address = (yield* HttpServer.HttpServer).address as NetAddress.InetAddress;
      const base = `ws://127.0.0.1:${address.port}${ELEVENLABS_STREAM_PATH}`;
      const ticketFor = Effect.fn("test.ticketFor")(function* (
        scopes?: ReadonlyArray<AuthEnvironmentScope>,
      ) {
        const { sessionId } = yield* auth.issueSession(scopes ? { scopes } : {});
        // A remote client's session is DPoP-bound; its media ticket still needs no proof.
        const { ticket } = yield* auth.issueWebSocketTicket(
          { sessionId, proofKeyThumbprint: makeDpopKey().thumbprint },
          { use: "media" },
        );
        return { sessionId, url: `${base}?wsTicket=${encodeURIComponent(Redacted.value(ticket))}` };
      });
      const refusal = (url: string) =>
        wait(
          new Promise<number>((resolve) => {
            const socket = new NodeWS.WebSocket(url);
            socket.on("unexpected-response", (_request, response) => {
              resolve(response.statusCode ?? 0);
              socket.terminate();
            });
            socket.on("error", () => undefined);
          }),
        );
      expect(yield* refusal(base)).toBe(401);
      const reader = yield* ticketFor([AuthOrchestrationReadScope]);
      expect(yield* refusal(reader.url)).toBe(403);
      expect(vendor.dials).toEqual([]);

      const operator = yield* ticketFor();
      const socket = new NodeWS.WebSocket(operator.url);
      const frames = yield* Queue.unbounded<string | number[]>();
      socket.on("message", (data, binary) =>
        Queue.offerUnsafe(frames, binary ? Array.from(data as Buffer) : String(data)),
      );
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      yield* wait(new Promise((resolve) => socket.once("open", resolve)));
      socket.send(JSON.stringify({ type: "start", voiceId: VOICE }));
      socket.send(JSON.stringify({ type: "segment", text: "Sure." }));
      const upstream = yield* Queue.take(vendor.connections);
      upstream.audio([5, 6], true);
      expect(decodeEvent(yield* Queue.take(frames))).toMatchObject({ type: "ready" });
      expect(yield* Queue.take(frames)).toEqual([5, 6]);
      expect(decodeEvent(yield* Queue.take(frames))).toEqual({ type: "segment-end" });
      yield* sessions.revoke(operator.sessionId);
      yield* wait(Promise.all([upstream.closed, closed]));
    }).pipe(Effect.scoped, Effect.provide(routeLayer)),
);
