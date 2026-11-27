import {
  BearerConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { PHONON_VOICE, type SpeechVoiceFile } from "@t3tools/shared/speech";
import { describe, expect, it, vi } from "vite-plus/test";

import { readLocalStorageValue } from "../hooks/useLocalStorage";
import { randomUUID } from "../lib/utils";
import { stubGlobal } from "../../test/render";
import type { PhononWorkerPort } from "./phononEngine";
import type { PhononReply, PhononRequest } from "./phononWorker";
import {
  clearPhononSlowVerdict,
  createPhononVoice,
  PHONON_SLOW_KEY,
  phononFallbackReason,
  PhononSlowVerdict,
} from "./phononVoice";

vi.mock("../connection/runtime", async () => {
  const [{ Atom }, { layerRemoteHttpClient }] = await Promise.all([
    import("effect/reactivity"),
    import("@t3tools/client-runtime/rpc"),
  ]);
  return {
    connectionAtomRuntime: Atom.runtime(
      layerRemoteHttpClient((input, init) => globalThis.fetch(input, init)),
    ),
  };
});

const ENVIRONMENT = EnvironmentId.make("phonon-source");
const PREPARED: PreparedConnection = {
  environmentId: ENVIRONMENT,
  label: "Studio",
  httpBaseUrl: window.location.origin,
  socketUrl: "ws://localhost/ws",
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: new BearerConnectionTarget({
    environmentId: ENVIRONMENT,
    label: "Studio",
    connectionId: "connection-1",
  }),
};

const hex = async (bytes: BufferSource) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
const fixture = (file: SpeechVoiceFile) => new TextEncoder().encode(`fixture:${file.path}`);
// The release's paths with small stand-in bytes, so a copy is quick and its digests are known.
const FILES = await Promise.all(
  PHONON_VOICE.files.map(async (file) => {
    const bytes = fixture(file);
    return { ...file, size: bytes.length, sha256: await hex(bytes) };
  }),
);
const key = (file: SpeechVoiceFile) => `https://t3code-voice.invalid/${file.sha256}`;

// The worker as the page talks to it: the test answers each request and moves the clock.
class FakeWorker implements PhononWorkerPort {
  constructor(private readonly tick: (ms: number) => void) {}
  onmessage: PhononWorkerPort["onmessage"] = null;
  onerror: PhononWorkerPort["onerror"] = null;
  onmessageerror: PhononWorkerPort["onmessageerror"] = null;
  terminated = false;
  readonly messages: PhononRequest[] = [];
  #listeners: Array<() => void> = [];
  postMessage(message: PhononRequest) {
    this.messages.push(message);
    for (const listener of this.#listeners.splice(0)) listener();
  }
  terminate() {
    this.terminated = true;
  }
  /** The `nth` message of `type`, once posted. */
  async posted<T extends PhononRequest["type"]>(type: T, nth = 0) {
    for (;;) {
      const found = this.messages.filter((message) => message.type === type)[nth];
      if (found) return found as Extract<PhononRequest, { type: T }>;
      await new Promise<void>((resolve) => this.#listeners.push(resolve));
    }
  }
  reply(data: PhononReply) {
    this.onmessage?.({ data } as MessageEvent<PhononReply>);
  }
  /** Loads, then answers the measurement with `realtime` times real time. */
  async pass(realtime = 10) {
    await this.posted("init");
    this.reply({ type: "ready" });
    const probe = await this.posted("generate");
    this.tick(1_000 / realtime); // one second of audio
    this.reply({ type: "chunk", id: probe.id, pcm: new Float32Array(24_000) });
    this.reply({ type: "done", id: probe.id });
  }
}

/** `name`: another page's cache and channel, to share its device copy as a second tab does. */
function setup(name = `phonon-test-${randomUUID()}`) {
  const cleanup = new DisposableStack();
  const workers: FakeWorker[] = [];
  let created = Promise.withResolvers<FakeWorker>();
  const timers: Array<{ ms: number; run: () => void; live: boolean }> = [];
  let clock = 0;
  const voice = createPhononVoice({
    files: FILES,
    worker: () => {
      const worker = new FakeWorker((ms) => {
        clock += ms;
      });
      workers.push(worker);
      created.resolve(worker);
      created = Promise.withResolvers<FakeWorker>();
      return worker;
    },
    timer: (ms, run) => {
      const timer = { ms, run, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    now: () => clock,
    cacheName: name,
    channel: name,
  });
  cleanup.defer(() => void caches.delete(name));
  cleanup.defer(clearPhononSlowVerdict);
  const abort = new AbortController();
  cleanup.defer(() => abort.abort());
  return {
    voice,
    workers,
    cacheName: name,
    nextWorker: () => created.promise,
    signal: abort.signal,
    /** Runs the newest live timer of `ms`, as its deadline passing would. */
    fire(ms: number) {
      const timer = timers.findLast((candidate) => candidate.live && candidate.ms === ms);
      if (!timer) throw new Error(`no live ${ms} ms timer`);
      timer.live = false;
      timer.run();
    },
    async store(files = FILES) {
      const cache = await caches.open(name);
      for (const file of files) await cache.put(key(file), new Response(fixture(file)));
    },
    stored: async () => (await (await caches.open(name)).keys()).map(({ url }) => url),
    [Symbol.dispose]: () => cleanup.dispose(),
  };
}

// The environment's voice file route; `body` overrides what a digest serves.
function serveFiles(body: (file: SpeechVoiceFile) => BodyInit | undefined = () => undefined) {
  const requests: string[] = [];
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    requests.push(url.pathname);
    const file = FILES.find(({ sha256 }) => url.pathname === `/api/voice/models/files/${sha256}`);
    if (!file) return new Response(null, { status: 404 });
    return new Response(body(file) ?? fixture(file));
  });
  return { requests, [Symbol.dispose]: () => network.mockRestore() };
}

const download = (voice: ReturnType<typeof setup>["voice"]) => voice.download(PREPARED, "Studio");

const reasonOf = async (promise: Promise<unknown>) =>
  phononFallbackReason(
    await promise.then(
      () => null,
      (error: unknown) => error,
    ),
  );

const segment = (
  local: ReturnType<ReturnType<typeof setup>["voice"]["open"]>,
  text: string,
  signal: AbortSignal,
) =>
  local.source
    .stream(text, { voice: { id: null, language: "en" }, rate: 1, signal })
    [Symbol.asyncIterator]();

describe("device copy", () => {
  it("fetches only the missing files from the environment's route and keeps them by digest", async () => {
    using h = setup();
    using network = serveFiles();
    await h.store([FILES[1]!]);
    await download(h.voice);
    expect(network.requests).toEqual(
      [FILES[0]!, FILES[2]!, FILES[3]!].map(({ sha256 }) => `/api/voice/models/files/${sha256}`),
    );
    expect((await h.stored()).toSorted()).toEqual(FILES.map(key).toSorted());
    expect(h.voice.device()).toEqual({ copy: "complete", job: null });
    expect(h.workers).toEqual([]); // a copy never loads the engine
  });

  it.each([
    ["the wrong bytes", (file: SpeechVoiceFile) => new Uint8Array(file.size)],
    ["more bytes than the release", (file: SpeechVoiceFile) => new Uint8Array(file.size + 1)],
  ])("refuses a file with %s and keeps nothing of it", async (_name, bad) => {
    using h = setup();
    using _network = serveFiles((file) => (file === FILES[2] ? bad(file) : undefined));
    await expect(download(h.voice)).rejects.toThrow("does not match this release");
    expect((await h.stored()).toSorted()).toEqual([FILES[0]!, FILES[1]!].map(key).toSorted());
    expect(h.voice.device().copy).toBe("partial");
  });

  it("Cancel mid-transfer keeps nothing of the file in flight", async () => {
    using h = setup();
    const first = Promise.withResolvers<void>();
    using _network = serveFiles((file) =>
      file === FILES[0]
        ? new ReadableStream({
            start(controller) {
              controller.enqueue(fixture(file).subarray(0, 3));
              first.resolve();
            },
          })
        : undefined,
    );
    const copying = download(h.voice);
    await first.promise;
    await vi.waitFor(() => expect(h.voice.device().job?.copied).toBe(3));
    h.voice.device().job!.cancel();
    await copying;
    expect(await h.stored()).toEqual([]);
    expect(h.voice.device()).toEqual({ copy: "none", job: null });
  });
});

describe("speaking", () => {
  it("streams a segment's PCM before its synthesis ends, and abort cancels it", async () => {
    using h = setup();
    await h.store();
    const local = h.voice.open();
    local.prime(); // speech onset: measured before the first reply asks
    const worker = await h.nextWorker();
    const init = await worker.posted("init");
    expect(init.files.map((file) => file.byteLength)).toEqual(FILES.map(({ size }) => size));
    await worker.pass();
    const cut = new AbortController();
    const chunks = segment(local, "Hello there.", cut.signal);
    const first = chunks.next();
    const request = await worker.posted("generate", 1);
    expect(request.text).toBe("Hello there.");
    worker.reply({ type: "chunk", id: request.id, pcm: new Float32Array([0.5, -1]) });
    expect((await first).value).toEqual(new Int16Array([16_383, -32_768]));

    const next = chunks.next();
    cut.abort(new Error("barge-in"));
    await expect(next).rejects.toThrow("barge-in");
    expect(await worker.posted("cancel")).toEqual({ type: "cancel", id: request.id });
    expect(worker.terminated).toBe(false);
  });

  it("is not loaded without a complete copy on this device", async () => {
    using h = setup();
    await h.store(FILES.slice(1));
    const local = h.voice.open();
    expect(await reasonOf(local.ready)).toBeNull();
    expect(h.workers).toEqual([]);
  });

  it("a measurement below 1.5× real time falls back with the factor until Retry measures again", async () => {
    using h = setup();
    await h.store();
    const local = h.voice.open();
    local.prime();
    const worker = await h.nextWorker();
    const waiting = segment(local, "Hello.", h.signal).next();
    await worker.pass(1.2);
    const slow =
      "Phonon is too slow on this device (1.2× real time), so replies use a device voice.";
    expect(await reasonOf(waiting)).toBe(slow);
    expect(worker.messages.filter(({ type }) => type === "generate")).toHaveLength(1);
    expect(worker.terminated).toBe(true);
    expect(readLocalStorageValue(PHONON_SLOW_KEY, null, PhononSlowVerdict)).toEqual({
      realtime: 1.2,
    });

    expect(await reasonOf(h.voice.open().ready)).toBe(slow);
    expect(h.workers).toHaveLength(1);

    clearPhononSlowVerdict();
    h.voice.open().prime();
    const retried = await h.nextWorker();
    await retried.posted("init");
    retried.reply({ type: "ready" });
    expect((await retried.posted("generate")).text).toBe(
      (await worker.posted("generate")).text, // the same inaudible measurement
    );
  });

  it("a measurement that sends one frame and stalls ends at its bound, with no verdict", async () => {
    using h = setup();
    await h.store();
    const local = h.voice.open();
    const worker = await h.nextWorker();
    await worker.posted("init");
    worker.reply({ type: "ready" });
    const waiting = segment(local, "Hello.", h.signal).next();
    const probe = await worker.posted("generate");
    worker.reply({ type: "chunk", id: probe.id, pcm: new Float32Array(1_920) });
    h.fire(15_000);
    expect(await reasonOf(waiting)).toBe("Phonon did not start, so replies use a device voice.");
    expect(worker.terminated).toBe(true);
    expect(readLocalStorageValue(PHONON_SLOW_KEY, null, PhononSlowVerdict)).toBeNull();
  });

  it.each([
    [
      "a load error",
      async (worker: FakeWorker) => {
        await worker.posted("init");
        worker.reply({ type: "error", message: "this browser cannot run phonon-tts" });
      },
      "Phonon did not start, so replies use a device voice.",
    ],
    [
      "a crash mid-segment",
      async (worker: FakeWorker) => {
        await worker.pass();
        await worker.posted("generate", 1);
        worker.onerror?.(new ErrorEvent("error", { message: "out of memory", cancelable: true }));
      },
      "Phonon stopped, so replies use a device voice.",
    ],
    [
      "a segment that stops producing audio",
      async (worker: FakeWorker, fire: (ms: number) => void) => {
        await worker.pass();
        await worker.posted("generate", 1);
        fire(10_000);
      },
      "Phonon stopped, so replies use a device voice.",
    ],
  ])("%s ends the engine with its reason", async (_name, fail, reason) => {
    using h = setup();
    await h.store();
    const local = h.voice.open();
    const worker = await h.nextWorker();
    const waiting = segment(local, "Hello.", h.signal).next();
    await fail(worker, (ms) => h.fire(ms));
    expect(await reasonOf(waiting)).toBe(reason);
    expect(worker.terminated).toBe(true);
  });

  it("a damaged copy is refused and dropped, so the device copy reads incomplete", async () => {
    using h = setup();
    await h.store();
    const cache = await caches.open(h.cacheName);
    await cache.put(key(FILES[0]!), new Response(new Uint8Array(FILES[0]!.size)));
    const local = h.voice.open();
    const waiting = segment(local, "Hello.", h.signal).next();
    expect(await reasonOf(waiting)).toMatch(/damaged/);
    expect(h.workers).toEqual([]);
    await vi.waitFor(() => expect(h.voice.device().copy).toBe("partial"));
  });
});

describe("the copy changing in another tab", () => {
  it("a copy or Remove finished in another tab updates this one", async () => {
    using h = setup();
    using other = setup(h.cacheName);
    using _network = serveFiles();
    expect(await h.voice.refresh()).toBe("none");
    const reads = (copy: string) =>
      new Promise<void>((resolve) => {
        const off = h.voice.subscribe(() => {
          if (h.voice.device().copy !== copy) return;
          off();
          resolve();
        });
      });
    const complete = reads("complete");
    await download(other.voice);
    await complete;
    const none = reads("none");
    await other.voice.remove();
    await none;
  });

  it("a browser without BroadcastChannel still copies and reads its own copy", async () => {
    using _channel = stubGlobal("BroadcastChannel", undefined);
    using h = setup();
    using _network = serveFiles();
    await download(h.voice);
    expect(await h.voice.refresh()).toBe("complete");
    await h.voice.remove();
    expect(await h.voice.refresh()).toBe("none");
  });
});

describe("the copy changing under a conversation", () => {
  it("Remove ends a speaking engine, so the segment falls back with its reason", async () => {
    using h = setup();
    await h.store();
    const local = h.voice.open();
    const worker = await h.nextWorker();
    const reason = reasonOf(segment(local, "Hello.", h.signal).next());
    await worker.pass();
    await worker.posted("generate", 1);
    await h.voice.remove();
    expect(await reason).toBe("Phonon stopped, so replies use a device voice.");
    expect(worker.terminated).toBe(true);
    expect(await h.stored()).toEqual([]);
    expect(h.voice.device().copy).toBe("none");
  });

  it("a conversation that starts during a copy keeps the device voice and never loads", async () => {
    using h = setup();
    const held = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    using _network = serveFiles((file) =>
      file === FILES[1]
        ? new ReadableStream({
            start: () => requested.resolve(),
            pull: () => held.promise,
          })
        : undefined,
    );
    const copying = download(h.voice);
    await requested.promise;
    expect(await reasonOf(h.voice.open().ready)).toBeNull();
    expect(h.workers).toEqual([]);
    h.voice.device().job!.cancel();
    held.resolve();
    await copying;
  });
});
