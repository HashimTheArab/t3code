import type { ElevenLabsStreamEvent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createElevenLabsSource, type ElevenLabsSpeechReason } from "./elevenLabs.ts";

// The relay socket as the page sees it; nothing happens until the test says so.
class FakeSocket extends EventTarget {
  binaryType = "blob";
  closed = false;
  readonly sent: unknown[] = [];
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.dispatchEvent(new Event("close"));
  }
  open() {
    this.dispatchEvent(new Event("open"));
  }
  event(event: ElevenLabsStreamEvent) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
  audio(samples: number) {
    this.dispatchEvent(new MessageEvent("message", { data: new Uint8Array(samples).buffer }));
  }
}

// The relay, the codec and the clock: a frame of n bytes decodes to n samples at once.
function setup({ allowed = (): boolean => true } = {}) {
  const sockets: FakeSocket[] = [];
  let created = Promise.withResolvers<FakeSocket>();
  const mints: Array<PromiseWithResolvers<string>> = [];
  const decoders: Array<{ closed: boolean }> = [];
  const timers: Array<{ ms: number; run: () => void; cleared: boolean }> = [];
  let now = 0;
  const source = createElevenLabsSource({
    voiceId: "voice1",
    mint: () => {
      const minted = Promise.withResolvers<string>();
      mints.push(minted);
      return minted.promise;
    },
    decoder(output) {
      const decoder = { closed: false };
      decoders.push(decoder);
      return {
        decode: (bytes) => output.pcm(new Int16Array(bytes.length)),
        flush: () => Promise.resolve(),
        close: () => {
          decoder.closed = true;
        },
      };
    },
    allowed,
    timer(ms, run) {
      const timer = { ms, run, cleared: false };
      timers.push(timer);
      return () => {
        timer.cleared = true;
      };
    },
    now: () => now,
    createSocket(url) {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      created.resolve(socket);
      created = Promise.withResolvers<FakeSocket>();
      return socket as unknown as WebSocket;
    },
  });
  // Consumes a segment as the player does; `next` resolves with the next chunk's length.
  const play = (text: string, signal = new AbortController().signal) => {
    const chunks: number[] = [];
    let arrived = Promise.withResolvers<number>();
    const iterator = source.stream(text, { voice: { id: null, language: "en" }, rate: 1, signal });
    const done = (async () => {
      for await (const chunk of iterator) {
        chunks.push(chunk.length);
        arrived.resolve(chunk.length);
        arrived = Promise.withResolvers<number>();
      }
      return chunks;
    })();
    done.catch(() => undefined);
    return { chunks, done, next: () => arrived.promise };
  };
  const reason = async (promise: Promise<unknown>) =>
    promise.then(
      () => "played",
      (error: { reason?: ElevenLabsSpeechReason }) => error.reason,
    );
  // Mints the newest ticket; resolves with the socket it opens.
  const mint = () => {
    const socket = created.promise;
    mints.at(-1)!.resolve(`wss://env/ws/voice/session?wsTicket=${mints.length}`);
    return socket;
  };
  const connect = async () => {
    const socket = await mint();
    socket.open();
    return socket;
  };
  const live = () => timers.filter((timer) => !timer.cleared);
  return {
    source,
    sockets,
    mints,
    mint,
    decoders,
    play,
    reason,
    connect,
    advance: (ms: number) => {
      now += ms;
    },
    fire: () => {
      expect(live()).toHaveLength(1);
      live()[0]!.run();
    },
    live,
  };
}

describe("createElevenLabsSource", () => {
  it("streams a segment's audio as it arrives and reuses the socket for the next segment", async () => {
    const t = setup();
    const first = t.play("Hello there.");
    const socket = await t.connect();
    expect(socket.sent).toEqual([
      { type: "start", voiceId: "voice1" },
      { type: "segment", text: "Hello there." },
    ]);
    expect(socket.binaryType).toBe("arraybuffer");
    socket.event({ type: "ready" });
    const arrived = first.next();
    socket.audio(100);
    expect(await arrived).toBe(100); // before segment-end
    socket.audio(50);
    socket.event({ type: "segment-end" });
    expect(await first.done).toEqual([100, 50]);
    expect(t.live()).toEqual([]);

    t.advance(9_000);
    const second = t.play("The rest.");
    expect(socket.sent.at(-1)).toEqual({ type: "segment", text: "The rest." });
    socket.audio(10);
    socket.event({ type: "segment-end" });
    expect(await second.done).toEqual([10]);
    expect(t.mints).toHaveLength(1);
    expect(t.sockets).toHaveLength(1);
  });

  it("closes the socket on any abort, also after segment-end while buffered audio plays, and on close()", async () => {
    const t = setup();
    const midway = new AbortController();
    const first = t.play("One.", midway.signal);
    const one = await t.connect();
    const arrived = first.next();
    one.audio(10);
    await arrived;
    midway.abort(new Error("Stop audio"));
    expect(one.closed).toBe(true);
    expect(t.decoders[0]!.closed).toBe(true);
    await expect(first.done).rejects.toThrow("Stop audio");

    const buffered = new AbortController();
    const second = t.play("Two.", buffered.signal);
    const two = await t.connect();
    two.audio(10);
    two.event({ type: "segment-end" });
    await second.done;
    expect(two.closed).toBe(false);
    buffered.abort(new Error("barge-in")); // the player is still playing its buffered audio
    expect(two.closed).toBe(true);

    const third = t.play("Three.");
    const three = await t.connect();
    three.audio(10);
    three.event({ type: "segment-end" });
    await third.done;
    t.source.close(); // the conversation ended
    expect(three.closed).toBe(true);
    expect(t.mints).toHaveLength(3);
  });

  it("opens a new socket after an idle close or once the last text is 10 s old", async () => {
    const t = setup();
    const speak = async () => {
      const segment = t.play("Again.");
      const socket = await t.connect();
      socket.audio(10);
      socket.event({ type: "segment-end" });
      await segment.done;
      return socket;
    };
    const idle = await speak();
    idle.close(); // the server's clean idle close between segments
    const old = await speak();
    t.advance(10_000);
    await speak();
    expect(old.closed).toBe(true);
    expect(t.sockets).toHaveLength(3);
  });

  it("fails a segment with the server's reason, network for a lost socket or ticket, and unplayable for no audio", async () => {
    const t = setup();
    const capped = t.play("Capped.");
    (await t.connect()).event({ type: "error", reason: "cap-reached" });
    expect(await t.reason(capped.done)).toBe("cap-reached");

    const dropped = t.play("Dropped.");
    const socket = await t.connect();
    socket.audio(10);
    socket.close();
    expect(await t.reason(dropped.done)).toBe("network");

    const unminted = t.play("No ticket.");
    t.mints.at(-1)!.reject(new Error("offline"));
    expect(await t.reason(unminted.done)).toBe("network");
    expect(t.sockets).toHaveLength(2);

    const silent = t.play("Silent.");
    const empty = await t.connect();
    empty.event({ type: "segment-end" });
    expect(await t.reason(silent.done)).toBe("unplayable");
    expect(empty.closed).toBe(true);
  });

  it("gives up after 20 s without transport progress: network before the socket opens, stalled after", async () => {
    const t = setup();
    const unopened = t.play("Never opens.");
    await t.mint();
    expect(t.live().map((timer) => timer.ms)).toEqual([20_000]);
    t.fire();
    expect(await t.reason(unopened.done)).toBe("network");
    expect(t.sockets[0]!.closed).toBe(true);

    const stalled = t.play("Stalls.");
    const socket = await t.connect();
    const arrived = stalled.next();
    socket.audio(10);
    await arrived;
    t.fire();
    expect(await t.reason(stalled.done)).toBe("stalled");
    expect(socket.closed).toBe(true);
  });

  it("revoked while the ticket is minting, it opens and sends nothing; revoked before a send, it sends nothing", async () => {
    let allowed = true;
    const t = setup({ allowed: () => allowed });
    const minting = t.play("Pending.");
    expect(t.mints).toHaveLength(1);
    allowed = false;
    t.source.close();
    expect(await t.reason(minting.done)).toBe("off");
    t.mints[0]!.resolve("wss://env/ws/voice/session");
    await t.mints[0]!.promise;
    expect(t.sockets).toEqual([]);

    allowed = true;
    const first = t.play("First.");
    const socket = await t.connect();
    socket.audio(10);
    socket.event({ type: "segment-end" });
    await first.done;
    allowed = false;
    const refused = t.play("Not sent.");
    expect(await t.reason(refused.done)).toBe("off");
    expect(socket.sent.map((command) => (command as { type: string }).type)).toEqual([
      "start",
      "segment",
    ]);
    expect(socket.closed).toBe(true);
  });
});
