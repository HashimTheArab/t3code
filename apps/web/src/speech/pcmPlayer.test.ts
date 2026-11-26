import { describe, expect, it } from "vite-plus/test";

import { createPcmPlayer } from "./pcmPlayer";

const RATE = 24_000;
const LEAD = 0.03;

class FakeBuffer {
  readonly duration: number;
  private readonly data: Float32Array;
  constructor(readonly length: number) {
    this.duration = length / RATE;
    this.data = new Float32Array(length);
  }
  getChannelData() {
    return this.data;
  }
}

class FakeNode {
  buffer: FakeBuffer | null = null;
  onended: (() => void) | null = null;
  at = -1;
  stoppedAt: number | null = null;
  constructor(private readonly audio: FakeAudio) {}
  connect() {}
  start(at: number) {
    this.at = at;
  }
  stop() {
    this.stoppedAt = this.audio.currentTime;
  }
  get endsAt() {
    return this.at + this.buffer!.duration;
  }
}

class FakeGain {
  readonly targets: Array<[number, number]> = []; // [target, from]
  readonly gain = {
    value: 1,
    setTargetAtTime: (target: number, from: number) => this.targets.push([target, from]),
  };
  connect() {}
}

// The audio device boundary: time moves only by `advance`, which ends nodes in order.
class FakeAudio {
  state = "running";
  currentTime = 0;
  outputLatency: number | undefined = 0.02;
  destination = {};
  readonly nodes: FakeNode[] = [];
  readonly gains: FakeGain[] = [];
  createGain() {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
  createBuffer(_channels: number, length: number, rate: number) {
    expect(rate).toBe(RATE);
    return new FakeBuffer(length);
  }
  createBufferSource() {
    const node = new FakeNode(this);
    this.nodes.push(node);
    return node;
  }
  advance(seconds: number) {
    const target = this.currentTime + seconds;
    for (;;) {
      const next = this.nodes
        .filter((node) => node.stoppedAt === null && node.at >= 0 && node.endsAt <= target)
        .sort((a, b) => a.endsAt - b.endsAt)[0];
      if (!next) break;
      this.currentTime = next.endsAt;
      next.stoppedAt = next.endsAt;
      next.onended?.();
    }
    this.currentTime = target;
  }
  /** [start, end) of each node that played, as heard. */
  heard() {
    return this.nodes.map((node) => [node.at, Math.min(node.endsAt, node.stoppedAt ?? Infinity)]);
  }
}

// A speech engine streaming chunks; `push` resolves once the player asks for the next one.
function source({ returnThrows = false } = {}) {
  const waiting: Array<(result: IteratorResult<Int16Array>) => void> = [];
  const ready: IteratorResult<Int16Array>[] = [];
  let pulled = () => {};
  const state = { returned: false, signal: null as AbortSignal | null };
  const deliver = (result: IteratorResult<Int16Array>) => {
    const pull = new Promise<void>((resolve) => {
      pulled = resolve;
    });
    const consumer = waiting.shift();
    if (consumer) consumer(result);
    else ready.push(result);
    return pull;
  };
  const iterable: AsyncIterable<Int16Array> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        pulled();
        const result = ready.shift();
        if (result) return Promise.resolve(result);
        return new Promise((resolve) => waiting.push(resolve));
      },
      return: () => {
        state.returned = true;
        if (returnThrows) throw new Error("cleanup failed");
        return Promise.resolve({ done: true, value: undefined });
      },
    }),
  };
  return {
    open: (signal: AbortSignal) => {
      state.signal = signal;
      return iterable;
    },
    state,
    push: (ms: number) => deliver({ done: false, value: new Int16Array((ms * RATE) / 1000) }),
    end: () => void deliver({ done: true, value: undefined }),
  };
}

function setup() {
  const audio = new FakeAudio();
  const player = createPcmPlayer(() => audio as unknown as AudioContext);
  const chunks = source();
  const abort = new AbortController();
  const starts: Array<number | undefined> = [];
  let outcome: "pending" | "resolved" | unknown = "pending";
  const played = player
    .play(chunks.open, { signal: abort.signal, onStart: (ms) => starts.push(ms) })
    .then(
      () => {
        outcome = "resolved";
      },
      (error: unknown) => {
        outcome = error;
      },
    );
  return { audio, player, chunks, abort, starts, played, outcome: () => outcome };
}

describe("pcm player", () => {
  it("plays chunks back to back with no gap or overlap, then settles", async () => {
    const t = setup();
    await t.chunks.push(100);
    await t.chunks.push(200);
    t.audio.advance(0.05);
    await t.chunks.push(100);
    expect(t.starts).toEqual([expect.closeTo((LEAD + 0.02) * 1000, 6)]);
    const [first, second, third] = t.audio.heard();
    expect(first![0]).toBeCloseTo(LEAD, 9);
    expect(second![0]).toBeCloseTo(first![1]!, 9);
    expect(third![0]).toBeCloseTo(second![1]!, 9);

    t.chunks.end();
    t.audio.advance(0.4);
    await t.played;
    expect(t.outcome()).toBe("resolved");
    expect(t.player.playedMs()).toBeCloseTo(400, 6);
  });

  it("waits through an underrun and continues after the lead", async () => {
    const t = setup();
    await t.chunks.push(100);
    t.audio.advance(0.5); // the source falls behind
    expect(t.player.playedMs()).toBeCloseTo(100, 6);
    expect(t.outcome()).toBe("pending");

    await t.chunks.push(100);
    expect(t.audio.heard()[1]![0]).toBeCloseTo(0.5 + LEAD, 9);
    t.chunks.end();
    t.audio.advance(0.2);
    await t.played;
    expect(t.outcome()).toBe("resolved");
    expect(t.player.playedMs()).toBeCloseTo(200, 6);
  });

  it("abort stops every node at once, ends the stream and keeps what played", async () => {
    const t = setup();
    await t.chunks.push(100);
    await t.chunks.push(100);
    t.audio.advance(LEAD + 0.15);
    const reason = new Error("barge-in");
    t.abort.abort(reason);

    expect(t.audio.nodes.map((node) => node.stoppedAt)).toEqual([
      expect.closeTo(LEAD + 0.1, 9),
      expect.closeTo(LEAD + 0.15, 9),
    ]);
    await t.played;
    expect(t.outcome()).toBe(reason);
    expect(t.chunks.state.returned).toBe(true);
    expect(t.chunks.state.signal!.aborted).toBe(true);
    t.audio.advance(1);
    expect(t.player.playedMs()).toBeCloseTo(150, 6);
    expect(t.player.heard()).toBeUndefined(); // cut before its length was known
  });

  it("abort while waiting for the first chunk settles with nothing played", async () => {
    const t = setup();
    t.abort.abort();
    await t.played;
    expect(t.outcome()).toBeInstanceOf(DOMException);
    expect(t.audio.nodes).toEqual([]);
    expect(t.player.playedMs()).toBe(0);
  });

  it("a duck lowers the volume without stopping or moving any node, and carries to the next segment", async () => {
    const t = setup();
    await t.chunks.push(100);
    t.audio.advance(LEAD + 0.04);
    t.player.duck(true);
    await t.chunks.push(100);
    t.audio.advance(0.02);
    t.player.duck(false);
    const [gain] = t.audio.gains;
    expect(t.audio.gains).toHaveLength(1);
    expect(gain!.targets).toEqual([
      [0.25, expect.closeTo(LEAD + 0.04, 9)],
      [1, expect.closeTo(LEAD + 0.06, 9)],
    ]);
    const [first, second] = t.audio.heard();
    expect(first).toEqual([expect.closeTo(LEAD, 9), expect.closeTo(LEAD + 0.1, 9)]);
    expect(second![0]).toBeCloseTo(first![1]!, 9);
    expect(t.audio.nodes.every((node) => node.stoppedAt === null)).toBe(true);

    t.player.duck(true); // between segments
    t.chunks.end();
    t.audio.advance(1);
    await t.played;
    const next = source();
    void t.player.play(next.open, { signal: new AbortController().signal });
    await next.push(100);
    expect(t.audio.gains).toHaveLength(1);
    expect(gain!.targets.at(-1)![0]).toBe(0.25);
  });

  it("reports the share heard once the length is known, net of the output's latency where the browser reports one", async () => {
    const t = setup();
    await t.chunks.push(100);
    await t.chunks.push(100);
    t.audio.advance(LEAD + 0.15);
    expect(t.player.heard()).toBeUndefined();
    t.chunks.end();
    t.audio.advance(1);
    await t.played;
    expect(t.player.heard()).toBeCloseTo(0.9, 9); // 20 ms of 200 still in the output
    t.audio.outputLatency = undefined;
    expect(t.player.heard()).toBe(1);
  });

  it("a new segment stops the one playing and cancels its synthesis", async () => {
    const t = setup();
    await t.chunks.push(100); // the source is now blocked in its next read
    t.audio.advance(LEAD + 0.05);
    const next = source();
    const second = t.player.play(next.open, { signal: new AbortController().signal });
    // Aborted at once: a source blocked in its read never settles from return() alone.
    expect(t.chunks.state.signal?.aborted).toBe(true);
    await t.played;
    expect(t.outcome()).toBeInstanceOf(Error);
    expect(t.audio.nodes[0]!.stoppedAt).toBeCloseTo(LEAD + 0.05, 9);
    expect(t.player.playedMs()).toBe(0);

    await next.push(100);
    next.end();
    t.audio.advance(1);
    await second;
    expect(t.player.playedMs()).toBeCloseTo(100, 6);
  });

  it("a playback failure after a chunk closes the source", async () => {
    const audio = new FakeAudio();
    const chunks = source();
    const failure = new Error("onStart threw");
    const played = createPcmPlayer(() => audio as unknown as AudioContext).play(chunks.open, {
      signal: new AbortController().signal,
      onStart: () => {
        throw failure;
      },
    });
    void chunks.push(100);
    await expect(played).rejects.toBe(failure);
    expect(chunks.state.returned).toBe(true);
    expect(chunks.state.signal!.aborted).toBe(true);
  });

  it("still rejects with the playback failure when closing the source throws", async () => {
    const audio = new FakeAudio();
    const chunks = source({ returnThrows: true });
    const failure = new Error("onStart threw");
    const played = createPcmPlayer(() => audio as unknown as AudioContext).play(chunks.open, {
      signal: new AbortController().signal,
      onStart: () => {
        throw failure;
      },
    });
    void chunks.push(100);
    await expect(played).rejects.toBe(failure);
    expect(chunks.state.returned).toBe(true);
  });

  it("refuses to play before the start gesture primed the output", async () => {
    const audio = new FakeAudio();
    audio.state = "suspended";
    const player = createPcmPlayer(() => audio as unknown as AudioContext);
    await expect(
      player.play(source().open, { signal: new AbortController().signal }),
    ).rejects.toThrow();
    await expect(
      createPcmPlayer(() => undefined).play(source().open, {
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
  });
});
