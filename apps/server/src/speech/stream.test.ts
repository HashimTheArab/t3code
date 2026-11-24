import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { beforeEach, expect, vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  type AuthSessionId,
  SpeechStreamEvent,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
} from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";
import { runSpeechSocket, speechStreamRouteLayer } from "./stream.ts";
import type * as NetAddress from "effect/net/NetAddress";

type SpeechStream = SpeechService.SpeechStream;

const native = vi.hoisted(() => ({
  backend: "CPU",
  supportsStreaming: true,
  supportsLongForm: false,
  supportsTranslation: false,
  supportsVocabulary: false,
  languages: ["en"] as readonly string[],
  begin: vi.fn(async (_options?: unknown, _filterSilence?: boolean, _vadPath?: string) => {}),
  feed: vi.fn(async (_pcm: Float32Array) => ({
    revision: 1,
    text: { committed: "", tentative: "hello" } as { committed: string; tentative: string } | null,
  })),
  finish: vi.fn(async () => "hello"),
  reset: vi.fn(async () => {}),
  dispose: vi.fn(async () => {}),
}));
const loadNative = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => native));
vi.mock("./native.ts", () => ({
  loadNativeSpeechModel: loadNative,
  listNativeSpeechGpuDevices: vi.fn(async () => []),
}));

/** Ordered record of engine, release and client milestones, so tests never depend on timing. */
const journal = (() => {
  let waiters = new Map<string, PromiseWithResolvers<void>>();
  const waiter = (name: string) => {
    let entry = waiters.get(name);
    if (!entry) waiters.set(name, (entry = Promise.withResolvers<void>()));
    return entry;
  };
  return {
    order: [] as string[],
    reset() {
      this.order = [];
      waiters = new Map();
    },
    mark: (name: string) => waiter(name).resolve(),
    record(name: string) {
      this.order.push(name);
      waiter(name).resolve();
    },
    seen: (name: string) => waiter(name).promise,
  };
})();
let releaseGate: Promise<void> = Promise.resolve();

beforeEach(() => {
  journal.reset();
  releaseGate = Promise.resolve();
  loadNative.mockReset().mockImplementation(async () => native);
  native.feed.mockReset().mockImplementation(async () => ({
    revision: 1,
    text: { committed: "", tentative: "hello" },
  }));
  native.finish.mockReset().mockImplementation(async () => "hello");
  native.reset.mockReset().mockImplementation(async () => {});
  native.dispose.mockReset().mockImplementation(async () => {});
});

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechStreamEvent));

function client(url: string) {
  const socket = new WebSocket(url);
  socket.addEventListener("open", () =>
    socket.send(JSON.stringify({ type: "start", options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS })),
  );
  const events: SpeechStreamEvent[] = [];
  const closed = Promise.withResolvers<CloseEvent>();
  let waiter: ReturnType<typeof Promise.withResolvers<SpeechStreamEvent>> | undefined;
  socket.addEventListener("message", ({ data }) => {
    const event = decodeEvent(data);
    if (waiter) {
      waiter.resolve(event);
      waiter = undefined;
    } else events.push(event);
  });
  socket.addEventListener("error", () => waiter?.reject(new Error("Speech socket failed.")));
  socket.addEventListener("close", (event) => {
    closed.resolve(event);
    waiter?.reject(new Error("Speech socket closed."));
  });
  return {
    socket,
    events,
    closed: closed.promise,
    next: () => {
      const event = events.shift();
      if (event) return Promise.resolve(event);
      waiter = Promise.withResolvers<SpeechStreamEvent>();
      return waiter.promise;
    },
  };
}

const withServer = Effect.fn("test.speech.withServer")(function* (
  startStream: SpeechService.SpeechService["Service"]["startStream"],
  run: (url: string) => Promise<void>,
) {
  const routes = HttpRouter.add(
    "GET",
    "/ws/voice",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const socket = yield* request.upgrade;
      yield* runSpeechSocket(socket, { startStream }).pipe(Effect.scoped);
      return HttpServerResponse.empty();
    }),
  );
  yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
  const server = yield* HttpServer.HttpServer;
  const address = server.address as NetAddress.InetAddress;
  const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
  const url = `ws://${host}:${address.port}/ws/voice`;
  yield* Effect.promise(() => run(url));
});

it.live("acknowledges binary audio and returns the finalized transcript over a real socket", () => {
  const closed = Promise.withResolvers<void>();
  const received: number[] = [];
  const stream: SpeechStream = {
    feed: (bytes) =>
      Effect.sync(() => {
        received.push(
          new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat32(0, true),
        );
        return { revision: received.length, text: { committed: "hello ", tentative: "world" } };
      }),
    finish: Effect.sync(() => {
      expect(received).toEqual([0.25, 0.5]);
      return "hello world";
    }),
  };
  return withServer(
    () => Effect.acquireRelease(Effect.succeed(stream), () => Effect.sync(() => closed.resolve())),
    async (url) => {
      const connection = client(url);
      try {
        expect(await connection.next()).toEqual({ type: "ready" });
        for (const value of [0.25, 0.5]) {
          connection.socket.send(new Float32Array([value]));
          expect(await connection.next()).toMatchObject({
            type: "update",
            text: { tentative: "world" },
          });
        }
        connection.socket.send(JSON.stringify({ type: "finish" }));
        expect(await connection.next()).toEqual({ type: "finished", text: "hello world" });
        await closed.promise;
      } finally {
        connection.socket.close();
      }
    },
  ).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
});

it.live("releases in-flight inference after disconnect", () => {
  const feeding = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const stream: SpeechStream = {
    feed: () => Effect.sync(() => feeding.resolve()).pipe(Effect.andThen(Effect.never)),
    finish: Effect.succeed("unexpected"),
  };
  return withServer(
    () => Effect.acquireRelease(Effect.succeed(stream), () => Effect.sync(() => closed.resolve())),
    async (url) => {
      const connection = client(url);
      try {
        await connection.next();
        connection.socket.send(new Float32Array([0.25]));
        await feeding.promise;
        connection.socket.close();
        await closed.promise;
      } finally {
        connection.socket.close();
      }
    },
  ).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
});

it.live("processes pipelined audio before the finish command", () => {
  const firstFeed = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const received: number[] = [];
  const stream: SpeechStream = {
    feed: (bytes) =>
      Effect.promise(async () => {
        const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat32(
          0,
          true,
        );
        received.push(value);
        if (received.length === 1) {
          firstFeed.resolve();
          await releaseFirst.promise;
        }
        return { revision: received.length, text: null };
      }),
    finish: Effect.sync(() => {
      expect(received).toEqual([0.25, 0.5]);
      return "done";
    }),
  };
  return withServer(
    () => Effect.succeed(stream),
    async (url) => {
      const connection = client(url);
      try {
        expect(await connection.next()).toEqual({ type: "ready" });
        connection.socket.send(new Float32Array([0.25]));
        await firstFeed.promise;
        connection.socket.send(new Float32Array([0.5]));
        connection.socket.send(JSON.stringify({ type: "finish" }));
        releaseFirst.resolve();
        expect(await connection.next()).toMatchObject({ type: "update", revision: 1 });
        expect(await connection.next()).toMatchObject({ type: "update", revision: 2 });
        expect(await connection.next()).toEqual({ type: "finished", text: "done" });
      } finally {
        connection.socket.close();
      }
    },
  ).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
});

it.effect("releases the stream when a started client goes silent", () =>
  Effect.gen(function* () {
    const released = yield* Deferred.make<void>();
    let pulls = 0;
    const socket = Socket.make({
      reader: Effect.succeed({
        pull: Effect.suspend(() =>
          pulls++ === 0
            ? Effect.succeed([
                JSON.stringify({ type: "start", options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS }),
              ] as const)
            : Effect.never,
        ),
        upgrade: () => Effect.void,
      }),
      writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void }),
    });
    const stream: SpeechStream = { feed: () => Effect.never, finish: Effect.never };
    yield* runSpeechSocket(socket, {
      startStream: () =>
        Effect.acquireRelease(Effect.succeed(stream), () => Deferred.succeed(released, undefined)),
    }).pipe(Effect.scoped, Effect.forkChild);

    yield* TestClock.adjust("1 minute");
    expect(yield* Deferred.isDone(released)).toBe(true);
  }),
);

const audio = (value: number) => new Float32Array([value]);

const modelStore = Layer.succeed(
  SpeechModelStore.SpeechModelStore,
  SpeechModelStore.SpeechModelStore.of({
    isReady: () => Effect.succeed(true),
    installedPath: () => Effect.succeed("model.gguf"),
    download: () => Effect.succeed("vad.onnx"),
    link: () => Effect.succeed([]),
    linkedFrom: () => Effect.undefined,
    remove: () => Effect.void,
  }),
);

// The real service, with release milestones around the stream's own finalizers.
const speechLayer = Layer.effect(
  SpeechService.SpeechService,
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    return SpeechService.SpeechService.of({
      ...speech,
      startStream: (options) =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(() => journal.record("released")));
          const stream = yield* speech.startStream(options);
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => {
              journal.record("releasing");
              return releaseGate;
            }),
          );
          return stream;
        }),
    });
  }),
).pipe(
  Layer.provide(SpeechService.layer),
  Layer.provide(modelStore),
  Layer.provide(ServerSettings.layerTest({ speechAcceleration: "cpu" })),
);

const routeLayer = Layer.mergeAll(
  speechLayer,
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-speech-stream-test-" })),
  ),
).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
);

// Marks `queued:<n>` when the speech socket asks for more after queueing n audio frames.
const markQueuedAudio = HttpRouter.middleware(
  (app) =>
    Effect.updateService(app, HttpServerRequest.HttpServerRequest, (request) => {
      const upgrade = request.upgrade.pipe(
        Effect.map((socket) => {
          let frames = 0;
          return Socket.make({
            reader: socket.reader.pipe(
              Effect.map((reader) => ({
                ...reader,
                pull: Effect.suspend(() => {
                  journal.mark(`queued:${frames}`);
                  return reader.pull.pipe(
                    Effect.tap((batch) =>
                      Effect.sync(() => {
                        frames += batch.filter((frame) => typeof frame !== "string").length;
                      }),
                    ),
                  );
                }),
              })),
            ),
            writer: socket.writer,
          });
        }),
      );
      return new Proxy(request, {
        get: (target, key) => {
          if (key === "upgrade") return upgrade;
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }),
  { global: true },
);

const wait = <A>(promise: Promise<A>) => Effect.promise(() => promise);

const withRoute = Effect.fn("test.speech.withRoute")(
  function* (
    run: (route: {
      readonly pair: Effect.Effect<{
        readonly sessionId: AuthSessionId;
        readonly url: Effect.Effect<string>;
      }>;
      readonly revoke: (sessionId: AuthSessionId) => Effect.Effect<void>;
      readonly connect: (url: string) => ReturnType<typeof client>;
      /** Held work the harness lets go on teardown, so a failing test cannot hang it. */
      readonly gate: () => PromiseWithResolvers<void>;
    }) => Effect.Effect<void>,
  ) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    yield* Layer.build(
      HttpRouter.serve(Layer.mergeAll(speechStreamRouteLayer, markQueuedAudio), {
        disableLogger: true,
        disableListenLog: true,
      }),
    );
    const address = (yield* HttpServer.HttpServer).address as NetAddress.InetAddress;
    const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
    const sockets: WebSocket[] = [];
    const gates: PromiseWithResolvers<void>[] = [];
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const gate of gates) gate.resolve();
        for (const socket of sockets) socket.close();
      }),
    );
    yield* run({
      pair: auth.issueSession().pipe(
        Effect.map(({ sessionId }) => ({
          sessionId,
          url: auth.issueWebSocketTicket({ sessionId }, { use: "media" }).pipe(
            Effect.map(
              ({ ticket }) =>
                `ws://${host}:${address.port}/ws/voice?wsTicket=${encodeURIComponent(Redacted.value(ticket))}`,
            ),
            Effect.orDie,
          ),
        })),
        Effect.orDie,
      ),
      revoke: (sessionId) => sessions.revoke(sessionId).pipe(Effect.asVoid, Effect.orDie),
      connect: (url) => {
        const connection = client(url);
        sockets.push(connection.socket);
        return connection;
      },
      gate: () => {
        const gate = Promise.withResolvers<void>();
        gates.push(gate);
        return gate;
      },
    });
  },
  Effect.scoped,
  Effect.provide(routeLayer),
);

it.live("releases the stream before reporting finished, so the next recording starts at once", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const session = yield* route.pair;
      const [urlA, urlB] = [yield* session.url, yield* session.url];
      const held = route.gate();
      releaseGate = held.promise;
      const a = route.connect(urlA);
      expect(yield* wait(a.next())).toEqual({ type: "ready" });
      const b = Promise.withResolvers<SpeechStreamEvent>();
      a.socket.addEventListener("message", ({ data }) => {
        if (decodeEvent(data).type !== "finished") return;
        journal.record("A:finished");
        void route.connect(urlB).next().then(b.resolve, b.reject);
      });
      a.socket.send(JSON.stringify({ type: "finish" }));
      yield* wait(journal.seen("releasing"));
      expect(journal.order).toEqual(["releasing"]);
      held.resolve();
      expect(yield* wait(b.promise)).toEqual({ type: "ready" });
      journal.record("B:ready");
      expect(journal.order).toEqual(["releasing", "released", "A:finished", "B:ready"]);
    }),
  ),
);

it.live("releases a failed stream before reporting its error", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const session = yield* route.pair;
      const [urlA, urlB] = [yield* session.url, yield* session.url];
      const disposing = route.gate();
      native.feed.mockRejectedValueOnce(new Error("engine failed"));
      native.dispose.mockImplementationOnce(async () => {
        journal.record("dispose-start");
        await disposing.promise;
        journal.record("dispose-done");
      });
      const a = route.connect(urlA);
      expect(yield* wait(a.next())).toEqual({ type: "ready" });
      const b = Promise.withResolvers<SpeechStreamEvent>();
      let error: SpeechStreamEvent | undefined;
      a.socket.addEventListener("message", ({ data }) => {
        const event = decodeEvent(data);
        if (event.type !== "error") return;
        error = event;
        journal.record("A:error");
        void route.connect(urlB).next().then(b.resolve, b.reject);
      });
      a.socket.send(audio(0.25));
      yield* wait(journal.seen("dispose-start"));
      expect(journal.order).toEqual(["releasing", "dispose-start"]);
      disposing.resolve();
      expect(yield* wait(b.promise)).toEqual({ type: "ready" });
      journal.record("B:ready");
      expect(journal.order).toEqual([
        "releasing",
        "dispose-start",
        "dispose-done",
        "released",
        "A:error",
        "B:ready",
      ]);
      expect(error).toEqual({
        type: "error",
        message: "Live transcription failed. Please try recording again.",
      });
    }),
  ),
);

it.live("refuses a concurrent stream as busy and leaves the holder running", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const session = yield* route.pair;
      const [urlA, urlB] = [yield* session.url, yield* session.url];
      const a = route.connect(urlA);
      expect(yield* wait(a.next())).toEqual({ type: "ready" });
      const b = route.connect(urlB);
      expect(yield* wait(b.next())).toEqual({
        type: "error",
        code: "busy",
        message: "Speech transcription is busy. Try again in a moment.",
      });
      expect((yield* wait(b.closed)).code).toBe(1008);
      a.socket.send(JSON.stringify({ type: "finish" }));
      expect(yield* wait(a.next())).toMatchObject({ type: "finished" });
    }),
  ),
);

it.live("closes a revoked session's stream mid-utterance without processing queued audio", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const [revoked, other] = [yield* route.pair, yield* route.pair];
      const a = route.connect(yield* revoked.url);
      expect(yield* wait(a.next())).toEqual({ type: "ready" });
      const feeding = Promise.withResolvers<void>();
      const settle = Promise.withResolvers<Awaited<ReturnType<typeof native.feed>>>();
      native.feed.mockImplementationOnce(() => {
        feeding.resolve();
        return settle.promise;
      });
      const resetting = route.gate();
      // Like the native engine, reset lets the in-flight feed settle before it clears state.
      native.reset.mockImplementationOnce(async () => {
        settle.resolve({ revision: 1, text: { committed: "", tentative: "late" } });
        journal.record("reset-start");
        await resetting.promise;
      });
      a.socket.send(audio(0.25));
      yield* wait(feeding.promise);
      a.socket.send(audio(0.5));
      yield* wait(journal.seen("queued:2"));
      yield* route.revoke(revoked.sessionId);
      yield* wait(a.closed);
      yield* wait(journal.seen("reset-start"));
      resetting.resolve();
      yield* wait(journal.seen("released"));
      expect(a.events).toEqual([]);
      expect(native.feed).toHaveBeenCalledOnce();
      const b = route.connect(yield* other.url);
      expect(yield* wait(b.next())).toEqual({ type: "ready" });
    }),
  ),
);

it.live("closes a revoked session's socket while stream startup is still cleaning up", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const [revoked, other] = [yield* route.pair, yield* route.pair];
      const loaded = route.gate();
      loadNative.mockImplementationOnce(async () => {
        journal.mark("loading");
        await loaded.promise;
        return native;
      });
      const a = route.connect(yield* revoked.url);
      yield* wait(journal.seen("loading"));
      yield* route.revoke(revoked.sessionId);
      yield* wait(a.closed);
      expect(a.events).toEqual([]);
      loaded.resolve();
      yield* wait(journal.seen("released"));
      const b = route.connect(yield* other.url);
      expect(yield* wait(b.next())).toEqual({ type: "ready" });
    }),
  ),
);

it.live("closes a revoked session's socket while a failed stream is still releasing", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const [revoked, other] = [yield* route.pair, yield* route.pair];
      const disposing = route.gate();
      native.feed.mockRejectedValueOnce(new Error("engine failed"));
      native.dispose.mockImplementationOnce(async () => {
        journal.record("dispose-start");
        await disposing.promise;
      });
      const a = route.connect(yield* revoked.url);
      expect(yield* wait(a.next())).toEqual({ type: "ready" });
      a.socket.send(audio(0.25));
      yield* wait(journal.seen("dispose-start"));
      yield* route.revoke(revoked.sessionId);
      yield* wait(a.closed);
      expect(a.events).toEqual([]);
      disposing.resolve();
      yield* wait(journal.seen("released"));
      const b = route.connect(yield* other.url);
      expect(yield* wait(b.next())).toEqual({ type: "ready" });
    }),
  ),
);
