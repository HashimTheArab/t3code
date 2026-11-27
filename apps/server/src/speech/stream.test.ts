import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { beforeEach, expect, type Mock, vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  type AuthSessionId,
  CloudSpeechError,
  ThreadId,
  type VoiceSessionEvent,
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  SpeechStreamEvent,
  type SpeechTranscriptionOptions,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  SPEECH_STREAM_MAX_CHUNK_BYTES,
} from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";
import { runSpeechSocket, speechStreamRouteLayer } from "./stream.ts";
import { layerEngines, makeFakeVoiceEngine } from "./VoiceEngine.testkit.ts";
import * as VoiceSession from "./VoiceSession.ts";
import * as Metrics from "../observability/Metrics.ts";
import type * as NetAddress from "effect/net/NetAddress";
import { SMART_TURN } from "@t3tools/shared/speech";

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
  transcribe: vi.fn(
    async (
      _pcm: Float32Array,
      _options?: unknown,
      _filterSilence?: boolean,
      _vadPath?: string,
    ) => ({
      text: "utterance",
    }),
  ),
}));
const loadNative = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => native));
const loadVad = vi.hoisted(() =>
  vi.fn(
    async (
      _path: string,
      _signal: AbortSignal,
    ): Promise<{
      reset: () => Promise<void>;
      feed: (pcm: Float32Array) => Promise<number[]>;
      dispose: () => Promise<void>;
    }> => {
      throw new Error("unset");
    },
  ),
);
const loadTurn = vi.hoisted(() =>
  vi.fn(async (_path: string, _signal: AbortSignal): Promise<FakeTurn> => {
    throw new Error("unset");
  }),
);
vi.mock("./native.ts", () => ({
  loadNativeSpeechModel: loadNative,
  loadNativeVad: loadVad,
  loadNativeTurn: loadTurn,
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
/** Raw text frames the server wrote, in order. */
let written: string[] = [];
let holdVadFeed: (pcm: Float32Array) => Promise<void> = async () => {};

/** Silero stand-in: each complete 512-sample frame scores as its first sample. */
type FakeVad = {
  readonly samples: number[];
  readonly feed: Mock<(pcm: Float32Array) => Promise<number[]>>;
  readonly reset: Mock<() => Promise<void>>;
  readonly dispose: Mock<() => Promise<void>>;
};
const vadWorkers: FakeVad[] = [];
function fakeVad() {
  let pending: number[] = [];
  const worker: FakeVad = {
    samples: [] as number[],
    feed: vi.fn(async (pcm: Float32Array) => {
      await holdVadFeed(pcm);
      worker.samples.push(...pcm);
      pending.push(...pcm);
      const probabilities: number[] = [];
      while (pending.length >= 512) {
        probabilities.push(pending[0]!);
        pending = pending.slice(512);
      }
      return probabilities;
    }),
    reset: vi.fn(async () => {
      pending = [];
    }),
    dispose: vi.fn(async () => journal.record("vad-dispose")),
  };
  vadWorkers.push(worker);
  return worker;
}
/** Smart Turn stand-in: each ask records its audio and waits for the test's verdict. */
type FakeTurn = {
  readonly asked: Float32Array[];
  readonly verdicts: PromiseWithResolvers<number>[];
  readonly tryPredict: Mock<(pcm: Float32Array) => Promise<number> | undefined>;
  readonly dispose: Mock<() => Promise<void>>;
};
const turnWorkers: FakeTurn[] = [];
function fakeTurn() {
  const worker: FakeTurn = {
    asked: [],
    verdicts: [],
    tryPredict: vi.fn((pcm: Float32Array) => {
      const verdict = Promise.withResolvers<number>();
      worker.asked.push(pcm);
      worker.verdicts.push(verdict);
      journal.mark(`turn-asked:${turnWorkers.indexOf(worker)}:${worker.asked.length}`);
      return verdict.promise;
    }),
    // Like the real worker, stopping it rejects the request in flight.
    dispose: vi.fn(async () => {
      for (const verdict of worker.verdicts) verdict.reject(new Error("Speech process stopped."));
      journal.record("turn-dispose");
    }),
  };
  turnWorkers.push(worker);
  journal.mark(`turn-loaded:${turnWorkers.length - 1}`);
  return worker;
}
const vadDownload = vi.fn<SpeechModelStore.SpeechModelStore["Service"]["download"]>(() =>
  Effect.succeed("vad.onnx"),
);
/** False leaves no local speech model on disk, as for a cloud-only user. */
let asrInstalled = true;
const cloudVendor = async (input: string | URL | Request) =>
  new URL(String(input)).pathname.endsWith("/models")
    ? Response.json({ data: [{ id: "acme/transcribe-1" }] })
    : Response.json({ text: "cloud utterance" });
/** Vendor HTTP beneath the real CloudSpeech. */
const vendorFetch = vi.fn<typeof fetch>(cloudVendor);
const uploads = () =>
  vendorFetch.mock.calls.flatMap(([input, init]) =>
    String(input).endsWith("/audio/transcriptions") ? [{ url: String(input), init: init! }] : [],
  );

beforeEach(() => {
  journal.reset();
  releaseGate = Promise.resolve();
  written = [];
  holdVadFeed = async () => {};
  vadWorkers.length = 0;
  loadVad.mockReset().mockImplementation(async () => fakeVad());
  turnWorkers.length = 0;
  loadTurn.mockReset().mockImplementation(async () => {
    throw new Error("unset");
  });
  vadDownload.mockReset().mockImplementation(() => Effect.succeed("vad.onnx"));
  asrInstalled = true;
  vendorFetch.mockReset().mockImplementation(cloudVendor);
  native.begin.mockReset().mockImplementation(async () => {});
  native.transcribe.mockReset().mockImplementation(async () => ({ text: "utterance" }));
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

type CloudChoice = { provider: CloudSpeechProvider; model?: CloudSpeechModelId };
const router: CloudChoice = { provider: "openrouter", model: "acme/transcribe-1" };

type Binding = { sessionId: string; utteranceId: string; captureSample?: number };

function client(
  url: string,
  endpointing = false,
  cloud?: CloudChoice,
  binding?: Binding,
  options: SpeechTranscriptionOptions = DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
) {
  const socket = new WebSocket(url);
  socket.addEventListener("open", () =>
    socket.send(
      JSON.stringify({
        type: "start",
        options,
        ...(endpointing ? { endpointing: true } : {}),
        ...(cloud ? { cloud } : {}),
        ...(binding
          ? {
              session: {
                captureSample: 0,
                ...binding,
                language: { transcript: "en", ui: "en" },
              },
            }
          : {}),
      }),
    ),
  );
  const events: SpeechStreamEvent[] = [];
  const raw: string[] = [];
  const closed = Promise.withResolvers<CloseEvent>();
  let waiter: ReturnType<typeof Promise.withResolvers<SpeechStreamEvent>> | undefined;
  socket.addEventListener("message", ({ data }) => {
    raw.push(data);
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
    raw,
    closed: closed.promise,
    next: () => {
      const event = events.shift();
      if (event) return Promise.resolve(event);
      waiter = Promise.withResolvers<SpeechStreamEvent>();
      return waiter.promise;
    },
  };
}

const unusedCloud = { transcribe: () => Effect.die("not used") };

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
      yield* runSpeechSocket(
        socket,
        { startStream, startEndpointingStream: () => Effect.die("not used") },
        unusedCloud,
      ).pipe(Effect.scoped);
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
        await connection.next();
        for (const value of [0.25, 0.5]) {
          connection.socket.send(new Float32Array([value]));
          await connection.next();
        }
        connection.socket.send(JSON.stringify({ type: "finish" }));
        await connection.next();
        // Dictation's wire bytes are fixed; conversation-mode fields must never leak into them.
        expect(connection.raw).toEqual([
          '{"type":"ready"}',
          '{"type":"update","revision":1,"text":{"committed":"hello ","tentative":"world"}}',
          '{"type":"update","revision":2,"text":{"committed":"hello ","tentative":"world"}}',
          '{"type":"finished","text":"hello world"}',
        ]);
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
    yield* runSpeechSocket(
      socket,
      {
        startStream: () =>
          Effect.acquireRelease(Effect.succeed(stream), () =>
            Deferred.succeed(released, undefined),
          ),
        startEndpointingStream: () => Effect.die("not used"),
      },
      unusedCloud,
    ).pipe(Effect.scoped, Effect.forkChild);

    yield* TestClock.adjust("1 minute");
    expect(yield* Deferred.isDone(released)).toBe(true);
  }),
);

const audio = (value: number) => new Float32Array([value]);

/** An in-memory socket that answers each pull with the next batch and journals sent frames. */
const scriptedSocket = (
  script: ReadonlyArray<readonly [string | Uint8Array, ...Array<string | Uint8Array>]>,
) => {
  const frames: SpeechStreamEvent[] = [];
  const closed = Deferred.makeUnsafe<number>();
  let pulls = 0;
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Effect.suspend(() => {
        const batch = script[pulls++];
        return batch ? Effect.succeed(batch) : Effect.never;
      }),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({
      write: (chunk: string | Uint8Array | Socket.CloseEvent) => {
        if (Socket.isCloseEvent(chunk))
          return Deferred.succeed(closed, chunk.code).pipe(Effect.asVoid);
        return Effect.sync(() => {
          if (typeof chunk !== "string") return;
          const event = decodeEvent(chunk);
          frames.push(event);
          journal.record(`sent:${event.type}`);
        });
      },
      writeAll: () => Effect.void,
    }),
  });
  return { socket, frames, closed };
};

const modelStore = Layer.succeed(
  SpeechModelStore.SpeechModelStore,
  SpeechModelStore.SpeechModelStore.of({
    isReady: () => Effect.sync(() => asrInstalled),
    installedPath: () => Effect.sync(() => (asrInstalled ? "model.gguf" : undefined)),
    download: (model) => vadDownload(model),
    link: () => Effect.succeed([]),
    linkedFrom: () => Effect.undefined,
    openVerified: () => Effect.undefined,
    remove: () => Effect.void,
  }),
);

// The real service, with release milestones around the stream's own finalizers.
const speechLayer = Layer.effect(
  SpeechService.SpeechService,
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    let starts = 0;
    const milestones = <A, E, R>(start: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        journal.mark(`start:${++starts}`);
        yield* Effect.addFinalizer(() => Effect.sync(() => journal.record("released")));
        const stream = yield* start;
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => {
            journal.record("releasing");
            return releaseGate;
          }),
        );
        return stream;
      });
    return SpeechService.SpeechService.of({
      ...speech,
      startStream: (options) => milestones(speech.startStream(options)),
      startEndpointingStream: (...args) => milestones(speech.startEndpointingStream(...args)),
    });
  }),
).pipe(
  Layer.provide(SpeechService.layer),
  Layer.provide(modelStore),
  Layer.provide(ServerSettings.layerTest({ speechAcceleration: "cpu" })),
);

// The real CloudSpeech with OpenRouter and xAI keys saved; requests reach `vendorFetch`.
const cloudLayer = Layer.effect(
  CloudSpeech.CloudSpeech,
  Effect.gen(function* () {
    const cloud = yield* CloudSpeech.CloudSpeech;
    return CloudSpeech.CloudSpeech.of({
      ...cloud,
      transcribe: (...args) =>
        cloud.transcribe(...args).pipe(Effect.provideService(FetchHttpClient.Fetch, vendorFetch)),
    });
  }),
).pipe(
  Layer.provide(CloudSpeech.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(
    ServerSettings.layerTest({
      cloudSpeechCredentials: { openrouter: "router-key", xai: "xai-key" },
    }),
  ),
  Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
);

const routeLayer = Layer.mergeAll(
  speechLayer,
  cloudLayer,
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
            writer: socket.writer.pipe(
              Effect.map((writer) => ({
                ...writer,
                write: (chunk: Parameters<typeof writer.write>[0]) => {
                  if (typeof chunk === "string") written.push(chunk);
                  return writer.write(chunk);
                },
              })),
            ),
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
      readonly connect: (
        url: string,
        endpointing?: boolean,
        cloud?: CloudChoice,
        binding?: Binding,
        options?: SpeechTranscriptionOptions,
      ) => ReturnType<typeof client>;
      /** Held work the harness lets go on teardown, so a failing test cannot hang it. */
      readonly gate: () => PromiseWithResolvers<void>;
      /** The real voice sessions over a fake transcript engine. */
      readonly voice: {
        readonly fake: Effect.Success<ReturnType<typeof makeFakeVoiceEngine>>;
        readonly open: (principal: AuthSessionId) => Effect.Effect<{
          readonly sessionId: string;
          readonly events: Queue.Queue<VoiceSessionEvent>;
          readonly service: VoiceSession.VoiceSessionService["Service"];
        }>;
      };
    }) => Effect.Effect<void>,
  ) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const scope = yield* Effect.scope;
    const fake = yield* makeFakeVoiceEngine();
    const voice = yield* VoiceSession.VoiceSessionService.pipe(
      Effect.provide(
        VoiceSession.layer.pipe(
          Layer.provide(layerEngines(fake.engine)),
          Layer.provide(NodePlatformCrypto.layer),
        ),
      ),
    );
    let threads = 0;
    yield* Layer.build(
      HttpRouter.serve(
        Layer.mergeAll(
          speechStreamRouteLayer.pipe(
            Layer.provide(Layer.succeed(VoiceSession.VoiceSessionService, voice)),
          ),
          markQueuedAudio,
        ),
        { disableLogger: true, disableListenLog: true },
      ),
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
      connect: (url, endpointing, cloud, binding, options) => {
        const connection = client(url, endpointing, cloud, binding, options);
        sockets.push(connection.socket);
        return connection;
      },
      gate: () => {
        const gate = Promise.withResolvers<void>();
        gates.push(gate);
        return gate;
      },
      voice: {
        fake,
        open: (principal) =>
          Effect.gen(function* () {
            const events = yield* Queue.unbounded<VoiceSessionEvent>();
            yield* voice
              .open(principal, {
                threadId: ThreadId.make(`thread-${++threads}`),
                engine: "fake",
                history: [],
              })
              .pipe(
                Stream.runForEach((event) => Queue.offer(events, event)),
                Effect.orDie,
                Effect.forkIn(scope),
              );
            const ready = yield* Queue.take(events);
            return {
              sessionId: ready.type === "ready" ? ready.sessionId : "",
              events,
              service: voice,
            };
          }),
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

it.live.each([
  { case: "dictation", endpointing: false, cloud: undefined },
  { case: "cloud", endpointing: true, cloud: router },
])("starts a concurrent $case stream once the holder finishes", ({ endpointing, cloud }) =>
  withRoute((route) =>
    Effect.gen(function* () {
      const session = yield* route.pair;
      const [urlA, urlB] = [yield* session.url, yield* session.url];
      const a = route.connect(urlA, endpointing, cloud);
      expect(yield* wait(a.next())).toMatchObject({ type: "ready" });
      const b = route.connect(urlB, endpointing, cloud);
      yield* wait(journal.seen("start:2"));
      a.socket.send(JSON.stringify({ type: "finish" }));
      expect(yield* wait(a.next())).toMatchObject({ type: "finished" });
      expect(yield* wait(b.next())).toMatchObject({ type: "ready" });
      expect(vendorFetch).not.toHaveBeenCalled();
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

const samples = (count: number, value: number) => new Float32Array(count).fill(value);
const joined = (...parts: Float32Array[]) => {
  const all = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return all;
};
// 20 speech frames, then 22 silent frames that end the utterance; 0.77 starts the next
// utterance inside the endpoint chunk and 0.66 arrives after the endpoint.
const speech = samples(20 * 512, 0.9);
const endpointChunk = joined(samples(22 * 512, 0), samples(1024, 0.77));
const afterEndpoint = samples(512, 0.66);
const endSample = 20 * 512 + 3200;
const utterance = joined(speech, samples(endSample - speech.length, 0));
const transcribed = () =>
  native.transcribe.mock.calls.map(([pcm, , , vadPath]) => ({ pcm, vadPath }));

it.live("acknowledges audio after Silero scoring, then transcribes only the utterance once", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const session = yield* route.pair;
      const scoring = route.gate();
      let feeds = 0;
      holdVadFeed = async () => {
        if (feeds++ !== 1) return;
        journal.mark("endpoint-scoring");
        await scoring.promise;
      };
      const engine = route.gate();
      native.transcribe.mockImplementationOnce(async () => {
        await engine.promise;
        return { text: "utterance" };
      });
      const a = route.connect(yield* session.url, true);
      expect(yield* wait(a.next())).toEqual({ type: "ready", endpointing: true });
      a.socket.send(speech);
      expect(yield* wait(a.next())).toEqual({ type: "speech-start", startSample: 0 });
      expect(yield* wait(a.next())).toEqual({ type: "update", revision: 1, text: null });
      a.socket.send(endpointChunk);
      yield* wait(journal.seen("endpoint-scoring"));
      a.socket.send(afterEndpoint);
      yield* wait(journal.seen("queued:3"));
      expect(a.events).toEqual([]);
      scoring.resolve();
      expect([yield* wait(a.next()), yield* wait(a.next()), yield* wait(a.next())]).toEqual([
        { type: "endpoint", endSample, voicedMs: 20 * 32 },
        { type: "update", revision: 2, text: null },
        { type: "update", revision: 3, text: null },
      ]);
      engine.resolve();
      expect(yield* wait(a.next())).toEqual({ type: "finished", text: "utterance" });
      expect(transcribed()).toEqual([{ pcm: utterance, vadPath: "vad.onnx" }]);
      expect(vadWorkers[0]?.samples).toHaveLength(speech.length + endpointChunk.length);
      expect(native.begin).not.toHaveBeenCalled();
      expect(native.feed).not.toHaveBeenCalled();
    }),
  ),
);

it.live("sends the endpoint and acknowledgements without waiting for a slow engine", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const session = yield* route.pair;
      const engine = route.gate();
      let writtenAtStart: string[] | undefined;
      native.transcribe.mockImplementationOnce(async () => {
        writtenAtStart = [...written];
        await engine.promise;
        return { text: "slow" };
      });
      const a = route.connect(yield* session.url, true);
      yield* wait(a.next());
      a.socket.send(speech);
      yield* wait(a.next());
      yield* wait(a.next());
      expect(loadNative).not.toHaveBeenCalled();
      a.socket.send(endpointChunk);
      a.socket.send(afterEndpoint);
      expect([yield* wait(a.next()), yield* wait(a.next()), yield* wait(a.next())]).toEqual([
        { type: "endpoint", endSample, voicedMs: 640 },
        { type: "update", revision: 2, text: null },
        { type: "update", revision: 3, text: null },
      ]);
      expect(native.transcribe).toHaveBeenCalledOnce();
      expect(writtenAtStart?.slice(0, 5).map((frame) => JSON.parse(frame).type)).toEqual([
        "ready",
        "speech-start",
        "update",
        "endpoint",
        "update",
      ]);
      engine.resolve();
      expect(yield* wait(a.next())).toEqual({ type: "finished", text: "slow" });
    }),
  ),
);

it.effect.each(["fails", "hangs"] as const)(
  "a Silero feed that %s fails the stream, drops the worker and frees the slot first",
  (outcome) =>
    Effect.gen(function* () {
      const called = Promise.withResolvers<void>();
      holdVadFeed = () => {
        called.resolve();
        return outcome === "fails"
          ? Promise.reject(new Error("Silero failed"))
          : new Promise(() => {});
      };
      const a = scriptedSocket([
        [
          JSON.stringify({
            type: "start",
            options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            endpointing: true,
          }),
        ],
        [new Uint8Array(speech.buffer), JSON.stringify({ type: "finish" })],
      ]);
      yield* runSpeechSocket(a.socket, yield* SpeechService.SpeechService, unusedCloud).pipe(
        Effect.scoped,
        Effect.forkChild,
      );
      yield* Effect.promise(() => called.promise);
      if (outcome === "hangs") yield* TestClock.adjust("2 seconds");
      expect(yield* Deferred.await(a.closed)).toBe(1008);
      expect(a.frames).toEqual([
        { type: "ready", endpointing: true },
        { type: "error", message: "Live transcription failed. Please try recording again." },
      ]);
      expect(journal.order).toEqual([
        "sent:ready",
        "vad-dispose",
        "releasing",
        "released",
        "sent:error",
      ]);
      expect(vadWorkers[0]?.dispose).toHaveBeenCalledOnce();
      expect(native.transcribe).not.toHaveBeenCalled();
    }).pipe(Effect.provide(speechLayer.pipe(Layer.provide(NodeServices.layer)))),
);

it.effect("refuses a stream as busy once it has waited 2 s for the slot", () =>
  Effect.gen(function* () {
    const speechService = yield* SpeechService.SpeechService;
    yield* speechService.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
    const b = scriptedSocket([
      [JSON.stringify({ type: "start", options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS })],
    ]);
    yield* runSpeechSocket(b.socket, speechService, unusedCloud).pipe(
      Effect.scoped,
      Effect.forkChild,
    );
    yield* TestClock.adjust("1999 millis");
    expect(b.frames).toEqual([]);
    yield* TestClock.adjust("1 millis");
    expect(yield* Deferred.await(b.closed)).toBe(1008);
    expect(b.frames).toEqual([
      {
        type: "error",
        code: "busy",
        message: "Speech transcription is busy. Try again in a moment.",
      },
    ]);
  }).pipe(Effect.scoped, Effect.provide(speechLayer.pipe(Layer.provide(NodeServices.layer)))),
);

it.live("lets no audio from a stream closed mid-scoring reach the next stream", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const session = yield* route.pair;
      const late = Promise.withResolvers<void>();
      holdVadFeed = async () => {
        holdVadFeed = async () => {};
        journal.mark("A:scoring");
        await late.promise;
      };
      const a = route.connect(yield* session.url, true);
      yield* wait(a.next());
      a.socket.send(afterEndpoint);
      yield* wait(journal.seen("A:scoring"));
      a.socket.close();
      yield* wait(journal.seen("released"));
      expect(vadWorkers[0]?.dispose).toHaveBeenCalledOnce();
      const b = route.connect(yield* session.url, true);
      expect(yield* wait(b.next())).toEqual({ type: "ready", endpointing: true });
      late.resolve();
      b.socket.send(speech);
      b.socket.send(JSON.stringify({ type: "finish" }));
      expect(yield* wait(b.next())).toEqual({ type: "speech-start", startSample: 0 });
      expect(yield* wait(b.next())).toMatchObject({ type: "update", revision: 1 });
      expect(yield* wait(b.next())).toEqual({ type: "finished", text: "utterance" });
      expect(loadVad).toHaveBeenCalledTimes(2);
      expect(vadWorkers[1]?.samples).toEqual(Array.from(speech));
      expect(transcribed()).toEqual([{ pcm: speech, vadPath: "vad.onnx" }]);
    }),
  ),
);

it.live("aborts the utterance transcription before releasing when a later chunk fails", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const session = yield* route.pair;
      native.transcribe.mockImplementationOnce(() => {
        journal.mark("transcribing");
        return new Promise(() => {});
      });
      native.dispose.mockImplementationOnce(async () => journal.record("asr-dispose"));
      const a = route.connect(yield* session.url, true);
      yield* wait(a.next());
      a.socket.send(speech);
      a.socket.send(endpointChunk);
      for (let index = 0; index < 4; index++) yield* wait(a.next());
      yield* wait(journal.seen("transcribing"));
      const held = route.gate();
      releaseGate = held.promise;
      a.socket.send(new Uint8Array(SPEECH_STREAM_MAX_CHUNK_BYTES + 4));
      yield* wait(journal.seen("asr-dispose"));
      expect(journal.order).not.toContain("released");
      held.resolve();
      expect(yield* wait(a.next())).toMatchObject({ type: "error" });
      yield* wait(a.closed);
      expect(journal.order.at(-1)).toBe("released");
      expect(a.events).toEqual([]);
    }),
  ),
);

it.live("closes a revoked session's socket while an endpointed stream is releasing", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const [revoked, other] = [yield* route.pair, yield* route.pair];
      const held = route.gate();
      releaseGate = held.promise;
      const a = route.connect(yield* revoked.url, true);
      yield* wait(a.next());
      a.socket.send(speech);
      a.socket.send(endpointChunk);
      yield* wait(journal.seen("releasing"));
      yield* route.revoke(revoked.sessionId);
      yield* wait(a.closed);
      expect(journal.order).toEqual(["releasing"]);
      expect(a.events.map((event) => event.type)).not.toContain("finished");
      held.resolve();
      yield* wait(journal.seen("released"));
      const b = route.connect(yield* other.url);
      expect(yield* wait(b.next())).toEqual({ type: "ready" });
    }),
  ),
);

const silence = samples(24 * 512, 0);
const finish = JSON.stringify({ type: "finish" });
const quantized = (pcm: Float32Array) =>
  Int16Array.from(pcm, (sample) => Math.round(sample * (sample < 0 ? 32768 : 32767)));
const uploaded = (init: RequestInit) =>
  Effect.promise(async () => {
    const body = JSON.parse(await new Response(init.body).text()) as {
      model: string;
      input_audio: { data: string };
    };
    const wav = Buffer.from(body.input_audio.data, "base64");
    return {
      model: body.model,
      audio: new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.byteLength)),
    };
  });
const events = (connection: ReturnType<typeof client>, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => wait(connection.next()));

it.live("uploads only the endpointed utterance to the chosen vendor, once, on finish", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      asrInstalled = false;
      const session = yield* route.pair;
      const a = route.connect(yield* session.url, true, router);
      expect(yield* wait(a.next())).toEqual({ type: "ready", endpointing: true });
      a.socket.send(speech);
      a.socket.send(endpointChunk);
      a.socket.send(afterEndpoint);
      expect(yield* events(a, 5)).toEqual([
        { type: "speech-start", startSample: 0 },
        { type: "update", revision: 1, text: null },
        { type: "endpoint", endSample, voicedMs: 640 },
        { type: "update", revision: 2, text: null },
        { type: "update", revision: 3, text: null },
      ]);
      expect(vendorFetch).not.toHaveBeenCalled();
      a.socket.send(finish);
      expect(yield* wait(a.next())).toEqual({ type: "finished", text: "cloud utterance" });
      const [upload, ...more] = uploads();
      expect(more).toEqual([]);
      expect(upload?.url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
      expect(new Headers(upload?.init.headers).get("authorization")).toBe("Bearer router-key");
      // The 0.77 next-utterance marker shares the endpoint chunk; neither it nor 0.66 is sent.
      expect(yield* uploaded(upload!.init)).toEqual({
        model: "acme/transcribe-1",
        audio: quantized(utterance),
      });
      expect(loadNative).not.toHaveBeenCalled();
      expect(native.transcribe).not.toHaveBeenCalled();
    }),
  ),
);

const legacyVocabulary = {
  ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  speechCustomWords: [{ term: "useState", aliases: [] }],
  speechHints: ["acme-app"],
};
it.live.each([
  // A pre-keyterm client sends its project words and name with no vendor list: none go out.
  { arm: "legacy", options: legacyVocabulary, sent: [] },
  { arm: "default", options: { ...legacyVocabulary, speechKeyterms: [] }, sent: [] },
  {
    arm: "opted in",
    options: { ...legacyVocabulary, speechKeyterms: ["acme-app", "useState"] },
    sent: ["acme-app", "useState"],
  },
])("a hands-free xAI upload, $arm, carries only the listed keyterms", ({ options, sent }) =>
  withRoute((route) =>
    Effect.gen(function* () {
      asrInstalled = false;
      const session = yield* route.pair;
      const a = route.connect(yield* session.url, true, { provider: "xai" }, undefined, options);
      expect(yield* wait(a.next())).toEqual({ type: "ready", endpointing: true });
      a.socket.send(speech);
      a.socket.send(endpointChunk);
      yield* events(a, 4);
      a.socket.send(finish);
      expect(yield* wait(a.next())).toEqual({ type: "finished", text: "cloud utterance" });
      const [upload, ...more] = vendorFetch.mock.calls;
      expect(more).toEqual([]);
      expect(String(upload![0])).toBe("https://api.x.ai/v1/stt");
      expect((upload![1]!.body as FormData).getAll("keyterm")).toEqual(sent);
    }),
  ),
);

it.live("uploads nothing when the client closes after an endpoint", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const session = yield* route.pair;
      const a = route.connect(yield* session.url, true, router);
      yield* wait(a.next());
      a.socket.send(speech);
      a.socket.send(endpointChunk);
      expect(yield* events(a, 4)).toEqual([
        { type: "speech-start", startSample: 0 },
        { type: "update", revision: 1, text: null },
        { type: "endpoint", endSample, voicedMs: 640 },
        { type: "update", revision: 2, text: null },
      ]);
      a.socket.close();
      yield* wait(journal.seen("released"));
      expect(vendorFetch).not.toHaveBeenCalled();
    }),
  ),
);

it.live.each([
  { case: "local", cloud: undefined },
  { case: "cloud", cloud: router },
])("finishes a $case stream with empty text and no transcription after no speech", ({ cloud }) =>
  withRoute((route) =>
    Effect.gen(function* () {
      const session = yield* route.pair;
      const a = route.connect(yield* session.url, true, cloud);
      yield* wait(a.next());
      a.socket.send(silence);
      a.socket.send(silence);
      a.socket.send(speech);
      a.socket.send(finish);
      expect(yield* events(a, 5)).toEqual([
        { type: "update", revision: 1, text: null },
        { type: "no-speech" },
        { type: "update", revision: 2, text: null },
        { type: "update", revision: 3, text: null },
        { type: "finished", text: "" },
      ]);
      expect(native.transcribe).not.toHaveBeenCalled();
      expect(vendorFetch).not.toHaveBeenCalled();
    }),
  ),
);

it.live.each([
  { case: "local", cloud: undefined },
  { case: "cloud", cloud: router },
])(
  "no Silero: a $case stream frees the slot, then answers ready without endpointing",
  ({ cloud }) =>
    withRoute((route) =>
      Effect.gen(function* () {
        vadDownload.mockImplementation(() =>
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
        const session = yield* route.pair;
        const [urlA, urlB] = [yield* session.url, yield* session.url];
        const a = route.connect(urlA, true, cloud);
        const b = Promise.withResolvers<SpeechStreamEvent>();
        a.socket.addEventListener("message", () => {
          journal.record("A:ready");
          void route.connect(urlB, true, cloud).next().then(b.resolve, b.reject);
        });
        expect(yield* wait(a.next())).toEqual({ type: "ready" });
        expect((yield* wait(a.closed)).code).toBe(1000);
        expect(yield* wait(b.promise)).toEqual({ type: "ready" });
        expect(journal.order.slice(0, 3)).toEqual(["releasing", "released", "A:ready"]);
        expect(uploads()).toEqual([]);
        expect(loadNative).not.toHaveBeenCalled();
      }),
    ),
);

it.live("fails a cloud stream without a saved key as batch transcription does", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      asrInstalled = false;
      const session = yield* route.pair;
      const a = route.connect(yield* session.url, true, { provider: "openai" });
      yield* wait(a.next());
      a.socket.send(speech);
      a.socket.send(endpointChunk);
      yield* events(a, 4);
      a.socket.send(finish);
      expect(yield* wait(a.next())).toEqual({
        type: "error",
        message: new CloudSpeechError({ provider: "openai", reason: "missing-key" }).message,
      });
      expect((yield* wait(a.closed)).code).toBe(1008);
      expect(journal.order).toContain("released");
      expect(vendorFetch).not.toHaveBeenCalled();
    }),
  ),
);

it.live("uploads nothing when the client closes while the upload is being prepared", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const catalog = route.gate();
      vendorFetch.mockImplementation(async (input) => {
        if (!new URL(String(input)).pathname.endsWith("/models")) return cloudVendor(input);
        journal.mark("catalog");
        await catalog.promise;
        return cloudVendor(input);
      });
      const session = yield* route.pair;
      const a = route.connect(yield* session.url, true, router);
      yield* wait(a.next());
      a.socket.send(speech);
      a.socket.send(endpointChunk);
      yield* events(a, 4);
      a.socket.send(finish);
      yield* wait(journal.seen("catalog"));
      a.socket.close();
      yield* wait(journal.seen("released"));
      catalog.resolve();
      expect(uploads()).toEqual([]);
    }),
  ),
);

// 96 ms of silence: three whole Silero frames, so pauses count in frames.
const pauseChunk = samples(3 * 512, 0);
const smartTurnDownloads = () =>
  vadDownload.mock.calls.filter(([model]) => model.id === SMART_TURN.id).length;
/** Streams `pauseChunk`s, each after the last one's acknowledgement, until the endpoint; returns its chunk. */
const streamPause = (
  connection: ReturnType<typeof client>,
  afterChunk: (chunk: number) => Effect.Effect<void> = () => Effect.void,
) =>
  Effect.gen(function* () {
    for (let chunk = 1; ; chunk++) {
      connection.socket.send(pauseChunk);
      const event = yield* wait(connection.next());
      if (event.type === "endpoint") {
        expect(yield* wait(connection.next())).toMatchObject({ type: "update" });
        return { chunk, event };
      }
      yield* afterChunk(chunk);
    }
  });
/** Settles the worker's nth ask once it is made; the verdict lands before the next chunk is scored. */
const answer = (worker: number, ask: number, probability: number) =>
  Effect.gen(function* () {
    yield* wait(journal.seen(`turn-asked:${worker}:${ask}`));
    const verdict = turnWorkers[worker]!.verdicts[ask - 1]!;
    verdict.resolve(probability);
    yield* wait(verdict.promise);
  });

it.live.each([
  { case: "an unfinished thought at 62 silent frames", probability: 0.2, chunk: 21 },
  // An unbound stream's confident verdict never ends a turn early, even provisionally.
  { case: "a finished sentence at 22 silent frames", probability: 0.9, chunk: 8 },
])("ends an unbound stream's pause after $case", ({ probability, chunk }) =>
  withRoute((route) =>
    Effect.gen(function* () {
      loadTurn.mockImplementation(async () => fakeTurn());
      const session = yield* route.pair;
      const a = route.connect(yield* session.url, true);
      expect(yield* wait(a.next())).toEqual({ type: "ready", endpointing: true });
      yield* wait(journal.seen("turn-loaded:0"));
      a.socket.send(speech);
      yield* events(a, 2);
      // The sixth silent frame arrives with the second chunk.
      const ended = yield* streamPause(a, (sent) =>
        sent === 2 ? answer(0, 1, probability) : Effect.void,
      );
      expect(ended).toEqual({ chunk, event: { type: "endpoint", endSample, voicedMs: 640 } });
      expect(yield* wait(a.next())).toEqual({ type: "finished", text: "utterance" });
      expect(transcribed()).toEqual([{ pcm: utterance, vadPath: "vad.onnx" }]);
      expect(turnWorkers[0]?.asked).toEqual([joined(speech, pauseChunk, pauseChunk)]);
    }),
  ),
);

it.live("keeps one utterance when speech resumes inside the hold, judging only the last 8 s", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      loadTurn.mockImplementation(async () => fakeTurn());
      const session = yield* route.pair;
      const a = route.connect(yield* session.url, true);
      yield* wait(a.next());
      yield* wait(journal.seen("turn-loaded:0"));
      // 217 frames (6.9 s) of speech, then a 36-frame pause, longer than the 22-frame rule.
      const lead = Array.from({ length: 7 }, () => samples(31 * 512, 0.9));
      for (const chunk of lead) a.socket.send(chunk);
      yield* events(a, 8);
      for (let chunk = 1; chunk <= 12; chunk++) {
        a.socket.send(pauseChunk);
        expect(yield* wait(a.next())).toMatchObject({ type: "update" });
        if (chunk === 2) yield* answer(0, 1, 0.2);
      }
      const resumed = samples(8 * 512, 0.9);
      a.socket.send(resumed);
      yield* wait(a.next());
      const ended = yield* streamPause(a, (sent) => (sent === 2 ? answer(0, 2, 0.9) : Effect.void));
      expect(ended).toEqual({
        chunk: 8,
        event: { type: "endpoint", endSample: 261 * 512 + 3200, voicedMs: 225 * 32 },
      });
      expect(yield* wait(a.next())).toEqual({ type: "finished", text: "utterance" });
      const heard = joined(...lead, ...Array<Float32Array>(12).fill(pauseChunk), resumed);
      expect(transcribed()).toEqual([
        { pcm: joined(heard, samples(3200, 0)), vadPath: "vad.onnx" },
      ]);
      const secondAsk = joined(heard, pauseChunk, pauseChunk);
      expect(turnWorkers[0]?.asked[1]).toEqual(secondAsk.subarray(secondAsk.length - 128_000));
    }),
  ),
);

// Only closing a stream, which drops a hung worker, skips the retry delay: the next stream reloads.
it.live.each([
  { case: "missing", dropped: false, reloads: false },
  { case: "busy", dropped: false, reloads: false },
  { case: "rejecting", dropped: true, reloads: false },
  { case: "hung", dropped: true, reloads: true },
] as const)(
  "keeps the 22-frame rule and one transcript when Smart Turn is $case, without blocking Silero",
  ({ case: fault, dropped, reloads }) =>
    withRoute((route) =>
      Effect.gen(function* () {
        if (fault === "missing")
          vadDownload.mockImplementation((model) =>
            model.id === SMART_TURN.id
              ? Effect.fail(
                  new PlatformError.PlatformError(
                    new PlatformError.SystemError({
                      _tag: "NotFound",
                      module: "FileSystem",
                      method: "open",
                    }),
                  ),
                )
              : Effect.succeed("vad.onnx"),
          );
        else
          loadTurn.mockImplementation(async () => {
            const worker = fakeTurn();
            if (fault === "busy")
              worker.tryPredict.mockImplementation(() => {
                journal.mark("turn-asked:0:1");
                return undefined;
              });
            if (fault === "rejecting")
              worker.tryPredict.mockImplementation(() => {
                journal.mark("turn-asked:0:1");
                return Promise.reject(new Error("Speech process exited (SIGKILL)."));
              });
            return worker;
          });
        const session = yield* route.pair;
        const run = Effect.gen(function* () {
          const a = route.connect(yield* session.url, true);
          yield* wait(a.next());
          return a;
        });
        const a = yield* run;
        if (fault !== "missing") yield* wait(journal.seen("turn-loaded:0"));
        // Silero scores the third chunk only once the ask is out; the 22nd silent frame waits behind it.
        let feeds = 0;
        holdVadFeed = async () => {
          if (++feeds === 4 && fault !== "missing") await journal.seen("turn-asked:0:1");
        };
        a.socket.send(speech);
        for (let chunk = 0; chunk < 8; chunk++) a.socket.send(pauseChunk);
        const sent = yield* events(a, 12);
        expect(sent.filter((event) => event.type !== "update")).toEqual([
          { type: "speech-start", startSample: 0 },
          { type: "endpoint", endSample, voicedMs: 640 },
          { type: "finished", text: "utterance" },
        ]);
        expect(transcribed()).toEqual([{ pcm: utterance, vadPath: "vad.onnx" }]);
        yield* wait(journal.seen("released"));
        expect(
          turnWorkers.map((worker) => [
            worker.tryPredict.mock.calls.length,
            worker.dispose.mock.calls.length > 0,
          ]),
        ).toEqual(fault === "missing" ? [] : [[1, dropped]]);

        yield* run;
        expect(loadTurn).toHaveBeenCalledTimes(fault === "missing" ? 0 : reloads ? 2 : 1);
        expect(smartTurnDownloads()).toBe(reloads ? 2 : 1);
      }),
    ),
);

it.live("drops the worker of an ask in flight at teardown and prepares a fresh one next time", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      loadTurn.mockImplementation(async () => fakeTurn());
      const session = yield* route.pair;
      const a = route.connect(yield* session.url, true);
      yield* wait(a.next());
      yield* wait(journal.seen("turn-loaded:0"));
      a.socket.send(speech);
      a.socket.send(pauseChunk);
      a.socket.send(pauseChunk);
      yield* wait(journal.seen("turn-asked:0:1"));
      a.socket.close();
      yield* wait(journal.seen("released"));
      expect(turnWorkers[0]?.dispose).toHaveBeenCalledOnce();

      const b = route.connect(yield* session.url, true);
      yield* wait(b.next());
      yield* wait(journal.seen("turn-loaded:1"));
      b.socket.send(speech);
      b.socket.send(pauseChunk);
      b.socket.send(pauseChunk);
      yield* answer(1, 1, 0.9);
      b.socket.send(finish);
      expect((yield* events(b, 5)).at(-1)).toEqual({ type: "finished", text: "utterance" });
      expect(loadTurn).toHaveBeenCalledTimes(2);
    }),
  ),
);

// Bound streams: the session's engine gets the screened transcript from the server.
const notUpdates = (events: ReadonlyArray<SpeechStreamEvent>) =>
  events.filter((event) => event.type !== "update");
/**
 * Streams `chunks`, each after the last one's acknowledgement, until `finished`; returns every
 * event but updates. Each `answers` entry settles the next ask once its chunk is acknowledged.
 */
const streamUntilFinished = (
  connection: ReturnType<typeof client>,
  chunks: ReadonlyArray<Float32Array | string>,
  answers: ReadonlyArray<readonly [chunk: number, probability: number]> = [],
) =>
  Effect.gen(function* () {
    const seen: SpeechStreamEvent[] = [];
    const settled = () => ["update", "finished"].includes(seen.at(-1)?.type ?? "");
    for (const [index, chunk] of chunks.entries()) {
      connection.socket.send(chunk);
      do seen.push(yield* wait(connection.next()));
      while (!settled());
      if (seen.at(-1)?.type === "finished") return notUpdates(seen);
      for (const [ask, [after, probability]] of answers.entries())
        if (after === index + 1) yield* answer(0, ask + 1, probability);
    }
    while (seen.at(-1)?.type !== "finished") seen.push(yield* wait(connection.next()));
    return notUpdates(seen);
  });
const provisionalCut = { type: "endpoint", endSample, voicedMs: 640, provisional: true } as const;
const finalCut = { type: "endpoint", endSample, voicedMs: 640 } as const;
const falseCutoffs = (merged: "true" | "false") =>
  Metric.value(Metric.withAttributes(Metrics.voiceFalseCutoffs, { merged })).pipe(
    Effect.map((state) => state.count),
  );
const takeAll = <A>(queue: Queue.Queue<A>) => Queue.clear(queue);
const takeN = <A>(queue: Queue.Queue<A>, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => Queue.take(queue));

it.live("a bound stream hands its screened transcript to the engine with no client message", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const principal = yield* route.pair;
      const voice = yield* route.voice.open(principal.sessionId);
      const results = [];
      for (const [index, text] of [
        "cancel",
        "/cancel",
        "Thanks for watching.",
        "  /run the tests",
      ].entries()) {
        native.transcribe.mockImplementationOnce(async () => ({ text }));
        const a = route.connect(yield* principal.url, true, undefined, {
          sessionId: voice.sessionId,
          utteranceId: `u${index}`,
        });
        expect(yield* wait(a.next())).toEqual({ type: "ready", endpointing: true, bound: true });
        results.push((yield* streamUntilFinished(a, [speech, endpointChunk])).at(-1));
        yield* wait(a.closed);
      }
      // The client still gets every transcript to show; only the last one reached the engine.
      expect(results).toEqual([
        { type: "finished", text: "cancel", turn: "filtered" },
        { type: "finished", text: "/cancel", turn: "filtered" },
        { type: "finished", text: "Thanks for watching.", turn: "filtered" },
        { type: "finished", text: "/run the tests", turn: "started" },
      ]);
      yield* route.voice.fake.emit({
        type: "reply.delta",
        replyId: "r3",
        utteranceId: "u3",
        text: "Running them.",
      });
      expect([yield* Queue.take(voice.events), yield* Queue.take(voice.events)]).toEqual([
        { type: "heard", utteranceId: "u3", transcript: "run the tests" },
        { type: "reply.delta", replyId: "r3", utteranceId: "u3", text: "Running them." },
      ]);
      const calls = yield* takeN(route.voice.fake.calls, 6);
      expect(calls.filter((call) => call.type === "turn")).toEqual([
        { type: "turn", utteranceId: "u3", transcript: "run the tests" },
      ]);
    }),
  ),
);

// The other refusals are VoiceSession's `bind`; this proves the stream binds as its own principal.
it.live("a stream asking for another principal's session stays unbound and hands nothing off", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const [principal, other] = [yield* route.pair, yield* route.pair];
      const voice = yield* route.voice.open(other.sessionId);
      const a = route.connect(yield* principal.url, true, undefined, {
        sessionId: voice.sessionId,
        utteranceId: "u1",
      });
      expect(yield* wait(a.next())).toEqual({ type: "ready", endpointing: true });
      expect((yield* streamUntilFinished(a, [speech, endpointChunk])).at(-1)).toEqual({
        type: "finished",
        text: "utterance",
      });
      const calls = yield* takeAll(route.voice.fake.calls);
      expect(calls.map((call) => call.type)).not.toContain("turn");
    }),
  ),
);

it.live("a stream without endpointing ignores its session and hands nothing off", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      const principal = yield* route.pair;
      const voice = yield* route.voice.open(principal.sessionId);
      const a = route.connect(yield* principal.url, false, undefined, {
        sessionId: voice.sessionId,
        utteranceId: "u1",
      });
      expect(yield* wait(a.next())).toEqual({ type: "ready" });
      a.socket.send(finish);
      expect(yield* wait(a.next())).toEqual({ type: "finished", text: "hello" });
      const calls = yield* takeAll(route.voice.fake.calls);
      expect(calls.map((call) => call.type)).not.toContain("turn");
    }),
  ),
);

/** A bound stream with Smart Turn loaded and its first `speech` scored. */
const boundWithTurn = (
  route: Parameters<Parameters<typeof withRoute>[0]>[0],
  cloud?: CloudChoice,
) =>
  Effect.gen(function* () {
    loadTurn.mockImplementation(async () => fakeTurn());
    const principal = yield* route.pair;
    const voice = yield* route.voice.open(principal.sessionId);
    const a = route.connect(yield* principal.url, true, cloud, {
      sessionId: voice.sessionId,
      utteranceId: "u1",
    });
    expect(yield* wait(a.next())).toEqual({ type: "ready", endpointing: true, bound: true });
    yield* wait(journal.seen("turn-loaded:0"));
    a.socket.send(speech);
    yield* events(a, 2);
    return { a, voice };
  });
// Prefetching the provisional cut answers this text, so a transcript that used it shows.
const cutShort = (pcm: Float32Array) => ({
  text: pcm.length === endSample ? "cut short" : "utterance",
});

it.live("a confident pause ends provisionally, then finally with the held transcription", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      native.transcribe.mockImplementation(async (pcm) => cutShort(pcm));
      const { a, voice } = yield* boundWithTurn(route);
      // Audio after the final endpoint starts no utterance of its own and is not merged.
      const chunks = [...Array<Float32Array>(6).fill(pauseChunk), afterEndpoint];
      const sent = yield* streamUntilFinished(a, chunks, [[2, 0.9]]);
      expect(sent).toEqual([
        provisionalCut,
        finalCut,
        { type: "finished", text: "cut short", turn: "started" },
      ]);
      expect(transcribed()).toEqual([{ pcm: utterance, vadPath: "vad.onnx" }]);
      expect(yield* Queue.take(voice.events)).toEqual({
        type: "heard",
        utteranceId: "u1",
        transcript: "cut short",
      });
      expect((yield* takeN(route.voice.fake.calls, 3)).map((call) => call.type)).toEqual([
        "open",
        "prewarm",
        "turn",
      ]);
    }),
  ),
);

// Speech within the hold continues the utterance; whatever the chunking, no audio is lost.
const resumed = samples(4 * 512, 0.9);
const tail = samples(22 * 512, 0);
it.live.each([
  {
    case: "within the hold",
    chunks: [pauseChunk, pauseChunk, pauseChunk, pauseChunk, resumed, tail],
    prefetched: true,
  },
  {
    case: "in the provisional endpoint's own chunk",
    chunks: [pauseChunk, pauseChunk, joined(pauseChunk, samples(2 * 512, 0), resumed), tail],
    prefetched: false,
  },
  {
    case: "in a frame Silero has not scored yet",
    chunks: [
      pauseChunk,
      pauseChunk,
      joined(pauseChunk, samples(100, 0.9)),
      joined(samples(412, 0.9), resumed),
      tail,
    ],
    prefetched: true,
  },
])("speech resumed $case merges into one utterance", ({ chunks, prefetched }) =>
  withRoute((route) =>
    Effect.gen(function* () {
      native.transcribe.mockImplementation(async (pcm) => cutShort(pcm));
      const { a, voice } = yield* boundWithTurn(route);
      const sent = yield* streamUntilFinished(a, chunks, [[2, 0.9]]);
      const audio = joined(speech, ...chunks);
      const merged = sent[1];
      expect(sent).toEqual([
        provisionalCut,
        { type: "endpoint", endSample: expect.any(Number), voicedMs: expect.any(Number) },
        { type: "finished", text: "utterance", turn: "started" },
      ]);
      const end = merged?.type === "endpoint" ? merged.endSample : 0;
      expect(end).toBeGreaterThan(endSample + resumed.length);
      // A discarded prefetch is awaited, never joined; the final transcription holds every sample.
      expect(transcribed().map(({ pcm }) => pcm.length)).toEqual(
        prefetched ? [endSample, end] : [end],
      );
      expect(transcribed().at(-1)?.pcm).toEqual(audio.subarray(0, end));
      expect(yield* Queue.take(voice.events)).toEqual({
        type: "heard",
        utteranceId: "u1",
        transcript: "utterance",
      });
      expect((yield* takeN(route.voice.fake.calls, 3)).map((call) => call.type)).toEqual([
        "open",
        "prewarm",
        "turn",
      ]);
      expect(yield* falseCutoffs("true")).toBe(1);
    }),
  ).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
);

it.live.each([
  { case: "an 8-frame chunk", chunks: [samples(8 * 512, 0), samples(10 * 512, 0)], asksAt: 1 },
  { case: "3-frame chunks", chunks: Array<Float32Array>(6).fill(pauseChunk), asksAt: 2 },
])("Smart Turn judges the same audio and ends the same way after $case", ({ chunks, asksAt }) =>
  withRoute((route) =>
    Effect.gen(function* () {
      const { a } = yield* boundWithTurn(route);
      expect(yield* streamUntilFinished(a, chunks, [[asksAt, 0.9]])).toEqual([
        provisionalCut,
        finalCut,
        { type: "finished", text: "utterance", turn: "started" },
      ]);
      // Audio up to the sixth silent frame, never the rest of the chunk that asked.
      expect(turnWorkers[0]?.asked).toEqual([joined(speech, samples(6 * 512, 0))]);
      expect(transcribed()).toEqual([{ pcm: utterance, vadPath: "vad.onnx" }]);
    }),
  ),
);

const pastCut = 32 * 512;
it.live.each([
  { case: "a local finish during the hold", cloud: undefined, when: "hold" },
  { case: "a cloud finish during the hold", cloud: router, when: "hold" },
  { case: "a local finish at the cap before any endpoint", cloud: undefined, when: "cap" },
  { case: "a cloud finish at the cap before any endpoint", cloud: router, when: "cap" },
  { case: "a cloud finish after the final endpoint", cloud: router, when: "final" },
] as const)("$case transcribes through its cut and starts one turn", ({ cloud, when }) =>
  withRoute((route) =>
    Effect.gen(function* () {
      if (cloud) asrInstalled = false;
      native.transcribe.mockImplementation(async (pcm) => cutShort(pcm));
      const { a } = yield* boundWithTurn(route, cloud);
      const chunks = { hold: 4, cap: 0, final: 6 }[when];
      for (let chunk = 1; chunk <= chunks; chunk++) {
        a.socket.send(pauseChunk);
        if (chunk === 2) yield* answer(0, 1, 0.9);
      }
      const ended = when === "final" ? 2 : when === "hold" ? 1 : 0;
      expect(notUpdates(yield* events(a, chunks + ended))).toEqual(
        [provisionalCut, finalCut].slice(0, ended),
      );
      expect(uploads()).toEqual([]);
      const cut = { hold: pastCut, cap: speech.length, final: endSample }[when];
      a.socket.send(
        JSON.stringify({ type: "finish", ...(when === "hold" ? { endSample: cut } : {}) }),
      );
      const text = cloud ? "cloud utterance" : "utterance";
      expect(yield* wait(a.next())).toEqual({ type: "finished", text, turn: "started" });
      const audio = joined(speech, ...Array<Float32Array>(chunks).fill(pauseChunk)).subarray(
        0,
        cut,
      );
      if (cloud) {
        const [upload, ...more] = uploads();
        expect(more).toEqual([]);
        expect((yield* uploaded(upload!.init)).audio).toEqual(quantized(audio));
      } else expect(transcribed().at(-1)?.pcm).toEqual(audio);
      // The turn starts after `finished` is decided, on its own fiber.
      const calls = yield* takeN(route.voice.fake.calls, 3);
      expect(calls.filter((call) => call.type === "turn")).toEqual([
        { type: "turn", utteranceId: "u1", transcript: text },
      ]);
    }),
  ),
);

it.live("aborts a held prefetch the final endpoint joined before releasing the slot", () =>
  withRoute((route) =>
    Effect.gen(function* () {
      native.transcribe.mockImplementation(() => {
        journal.mark("transcribing");
        return new Promise(() => {});
      });
      native.dispose.mockImplementationOnce(async () => journal.record("asr-dispose"));
      const { a } = yield* boundWithTurn(route);
      for (let chunk = 1; chunk <= 6; chunk++) {
        a.socket.send(pauseChunk);
        if (chunk === 2) yield* answer(0, 1, 0.9);
      }
      expect(notUpdates(yield* events(a, 8))).toEqual([provisionalCut, finalCut]);
      yield* wait(journal.seen("transcribing"));
      const held = route.gate();
      releaseGate = held.promise;
      // Interrupting the joiner alone would leave the prefetch running past the slot's release.
      a.socket.send(new Uint8Array(SPEECH_STREAM_MAX_CHUNK_BYTES + 4));
      yield* wait(journal.seen("asr-dispose"));
      expect(journal.order).not.toContain("released");
      held.resolve();
      expect(yield* wait(a.next())).toMatchObject({ type: "error" });
      yield* wait(a.closed);
      expect(journal.order.at(-1)).toBe("released");
      expect(native.transcribe).toHaveBeenCalledOnce();
    }),
  ),
);

it.live(
  "a hold that begins while a prefetch runs queues none, so one discarded prefetch leads",
  () =>
    withRoute((route) =>
      Effect.gen(function* () {
        const first = route.gate();
        native.transcribe.mockImplementation(async (pcm) => cutShort(pcm));
        native.transcribe.mockImplementationOnce(async (pcm) => {
          await first.promise;
          return cutShort(pcm);
        });
        const { a } = yield* boundWithTurn(route);
        const held = [pauseChunk, pauseChunk, pauseChunk, resumed];
        const seen: SpeechStreamEvent[] = [];
        for (const [index, chunk] of [...held, ...held].entries()) {
          a.socket.send(chunk);
          seen.push(...notUpdates(yield* events(a, index % 4 === 2 ? 2 : 1)));
          if (index % 4 === 1) yield* answer(0, index < 4 ? 1 : 2, 0.9);
        }
        expect(seen).toEqual([
          provisionalCut,
          { ...provisionalCut, endSample: 33 * 512 + 3200, voicedMs: 24 * 32 },
        ]);
        first.resolve();
        const end = 46 * 512 + 3200;
        expect(yield* streamUntilFinished(a, [tail])).toEqual([
          { type: "endpoint", endSample: end, voicedMs: 28 * 32 },
          { type: "finished", text: "utterance", turn: "started" },
        ]);
        expect(transcribed().map(({ pcm }) => pcm.length)).toEqual([endSample, end]);
      }),
    ),
);

const directLayer = speechLayer.pipe(Layer.provide(NodeServices.layer));
const silentFrames = (frames: number) => new Uint8Array(samples(frames * 512, 0).buffer);
/** A stream opened on the service itself, with Smart Turn worker `worker` loaded and `speech` scored. */
const openDirect = (provisional: boolean, worker = 0) =>
  Effect.gen(function* () {
    const stream = (yield* (yield* SpeechService.SpeechService).startEndpointingStream(
      DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      undefined,
      provisional,
    ))!;
    yield* wait(journal.seen(`turn-loaded:${worker}`));
    expect(yield* stream.feed(new Uint8Array(speech.buffer))).toEqual([
      { type: "speech-start", startSample: 0 },
    ]);
    return stream;
  });
/** A second unbound stream's first pause asks the same worker again. */
const asksAgain = Effect.gen(function* () {
  expect(turnWorkers[0]?.dispose).not.toHaveBeenCalled();
  const stream = yield* openDirect(false);
  yield* stream.feed(silentFrames(6));
  yield* wait(journal.seen("turn-asked:0:2"));
  expect(loadTurn).toHaveBeenCalledOnce();
}).pipe(Effect.scoped);

it.effect.each([
  { kind: "bound", provisional: true },
  { kind: "unbound", provisional: false },
])(
  "a stalled Smart Turn ask never delays the $kind stream's endpoint, and closing it reloads at once",
  ({ provisional }) =>
    Effect.gen(function* () {
      loadTurn.mockImplementation(async () => fakeTurn());
      yield* Effect.gen(function* () {
        const stream = yield* openDirect(provisional);
        const pause = yield* Effect.forkChild(stream.feed(silentFrames(6)));
        yield* wait(journal.seen("turn-asked:0:1"));
        // Past the pause's 512 ms silence budget, short of the ask's own 1 s deadline.
        yield* TestClock.adjust("600 millis");
        expect(yield* Fiber.join(pause)).toEqual([]);
        expect(yield* stream.feed(silentFrames(16))).toEqual([finalCut]);
      }).pipe(Effect.scoped);
      expect(turnWorkers[0]?.dispose).toHaveBeenCalledOnce();
      yield* Effect.gen(function* () {
        const stream = yield* openDirect(false, 1);
        yield* stream.feed(silentFrames(6));
        yield* wait(journal.seen("turn-asked:1:1"));
      }).pipe(Effect.scoped);
      expect(loadTurn).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(directLayer)),
);

it.effect("an unbound stream applies a verdict slower than 600 ms and keeps Smart Turn", () =>
  Effect.gen(function* () {
    loadTurn.mockImplementation(async () => fakeTurn());
    yield* Effect.gen(function* () {
      const stream = yield* openDirect(false);
      expect(yield* stream.feed(silentFrames(6))).toEqual([]);
      yield* wait(journal.seen("turn-asked:0:1"));
      yield* TestClock.adjust("700 millis");
      yield* answer(0, 1, 0.2);
      // The unfinished thought holds the pause past the 22nd silent frame.
      expect(yield* stream.feed(silentFrames(16))).toEqual([]);
    }).pipe(Effect.scoped);
    yield* asksAgain;
  }).pipe(Effect.provide(directLayer)),
);
