import { expect, it, vi } from "vite-plus/test";

import type { ListenCommand, ListenMessage } from "./pcmWorklet";

class Worklet {
  readonly port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    postMessage: vi.fn<(data: unknown, transfer?: unknown) => void>(),
  };
  process(_inputs: Float32Array[][]): boolean {
    return true;
  }
}
type Processor = new (options?: { processorOptions: Record<string, unknown> }) => Worklet;

// Installs fake AudioWorkletGlobalScope globals and loads a fresh copy of the processor.
async function loadProcessor(globals: DisposableStack, rate: number) {
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  const processors = new Map<string, Processor>();
  setGlobal("sampleRate", rate);
  setGlobal("currentFrame", 0);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (name: string, processor: Processor) => {
    processors.set(name, processor);
  });
  vi.resetModules();
  await import("./pcmWorklet");
  return { Processor: processors.get("t3-pcm-capture")!, Listen: processors.get("t3-pcm-listen")! };
}

it("meters microphone-only capture like transcription without emitting PCM", async () => {
  using globals = new DisposableStack();
  const { Processor } = await loadProcessor(globals, 48_000);
  const transcription = new Processor();
  const microphone = new Processor({ processorOptions: { meterOnly: true } });
  transcription.port.onmessage?.({ data: "start" });
  microphone.port.onmessage?.({ data: "start" });
  const feed = (samples: Float32Array) => {
    transcription.process([[samples]]);
    microphone.process([[samples]]);
  };
  const levels = (processor: Worklet) =>
    processor.port.postMessage.mock.calls
      .map(([data]) => data)
      .filter((data) => typeof data === "number");

  feed(new Float32Array(2_399).fill(0.1));
  expect(levels(microphone)).toHaveLength(0);
  feed(new Float32Array(1).fill(0.1));
  expect(levels(microphone)).toHaveLength(1);
  feed(new Float32Array(48_000).fill(0.25));
  feed(new Float32Array(2_400));

  const measured = levels(microphone);
  expect(measured).toEqual(levels(transcription));
  expect(measured).toHaveLength(22);
  expect(measured[0]).toBeGreaterThan(0);
  expect(measured[0]).toBeLessThan(0.4);
  expect(measured.at(-1)).toBeGreaterThan(0);
  expect(measured.at(-1)).toBeLessThan(measured.at(-2)!);
  expect(
    transcription.port.postMessage.mock.calls.some(([data]) => data instanceof Float32Array),
  ).toBe(true);
  expect(microphone.port.postMessage.mock.calls.every(([data]) => typeof data === "number")).toBe(
    true,
  );
  microphone.port.onmessage?.({ data: "stop" });
  expect(microphone.port.postMessage).toHaveBeenLastCalledWith("stopped");
});

// Hashes recorded from the dictation processor before listen mode existed.
it.each([
  { rate: 48_000, hash: "178f6e9b5724ce5427836dd612b0730818d8fe914f6d580b945fb83fba8c2ece" },
  { rate: 44_100, hash: "081c0c9304d6bba2aec635ae4f9223e1238f01e4282956789f41e3cb7ae5bc20" },
])("dictation output at $rate Hz is unchanged", async ({ rate, hash }) => {
  using globals = new DisposableStack();
  const { Processor } = await loadProcessor(globals, rate);
  const processor = new Processor();
  processor.port.onmessage?.({ data: "start" });
  let seed = 7;
  const blocks = [128, 97, 300, 1, 128, 513];
  for (let block = 0, t = 0; block < 400; block++) {
    const left = new Float32Array(blocks[block % blocks.length]!);
    const right = new Float32Array(left.length);
    for (let i = 0; i < left.length; i++, t++) {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      left[i] = 0.4 * Math.sin((2 * Math.PI * 440 * t) / rate) + (seed / 2_147_483_648 - 0.5) * 0.1;
      right[i] = 0.3 * Math.sin((2 * Math.PI * 3_100 * t) / rate);
    }
    processor.process([[left, right]]);
  }
  processor.port.onmessage?.({ data: "stop" });
  const out = processor.port.postMessage.mock.calls.flatMap(([data]) =>
    data instanceof Float32Array ? [...data] : typeof data === "number" ? [data] : [],
  );
  const digest = await crypto.subtle.digest("SHA-256", Float64Array.from(out));
  expect(Buffer.from(digest).toString("hex")).toBe(hash);
});

// A 16 kHz listen-mode processor whose input sample `i` is `ramp(i)`, so output names its position.
async function listen(globals: DisposableStack, rate = 16_000) {
  const { Listen } = await loadProcessor(globals, rate);
  const processor = new Listen();
  let position = 0;
  const messages = () =>
    processor.port.postMessage.mock.calls.map(([data]) => data as ListenMessage);
  return {
    processor,
    messages,
    send: (command: ListenCommand) => processor.port.onmessage?.({ data: command }),
    /** Feeds `samples` input samples in 128-sample quanta, valued by `value(position)`. */
    feed(samples: number, value: (i: number) => number = ramp) {
      for (let done = 0; done < samples; done += 128) {
        const block = new Float32Array(Math.min(128, samples - done));
        for (let i = 0; i < block.length; i++) block[i] = value(position++);
        processor.process([[block]]);
      }
    },
    pcm: (id = 1) =>
      messages().flatMap((message) =>
        message.t === "pcm" && message.id === id
          ? [...message.pcm].map((value, offset) => ({ sample: message.sample + offset, value }))
          : [],
      ),
    clear: () => processor.port.postMessage.mockClear(),
  };
}
const ramp = (i: number) => Math.fround(i / 100_000);
const positions = (samples: ReadonlyArray<{ sample: number; value: number }>) => {
  for (const { sample, value } of samples) expect(value).toBe(ramp(sample));
  return samples.map(({ sample }) => sample);
};
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

it("ticks every 20 ms with raw RMS on its own sample clock, gated, delivering and sealed", async () => {
  using globals = new DisposableStack();
  const capture = await listen(globals);
  capture.feed(640, () => 0.5);
  capture.send({ t: "gate", open: true, gen: 1 });
  capture.send({ t: "begin", id: 1, from: 640 });
  capture.feed(640, () => 0.25);
  capture.send({ t: "end", id: 1, through: 960 });
  capture.feed(640, () => -0.5);

  const ticks = capture.messages().filter((message) => message.t === "tick");
  expect(capture.messages()[0]).toEqual({ t: "origin", frame: 0 });
  expect(ticks).toEqual([
    { t: "tick", sample: 0, samples: 320, rms: 0.5, gen: 0, live: false },
    { t: "tick", sample: 320, samples: 320, rms: 0.5, gen: 0, live: false },
    { t: "tick", sample: 640, samples: 320, rms: 0.25, gen: 1, live: true },
    { t: "tick", sample: 960, samples: 320, rms: 0.25, gen: 1, live: true },
    { t: "tick", sample: 1280, samples: 320, rms: 0.5, gen: 1, live: false },
    { t: "tick", sample: 1600, samples: 320, rms: 0.5, gen: 1, live: false },
  ]);
});

it("a gen change ends the partial frame, so no tick mixes two gate states", async () => {
  using globals = new DisposableStack();
  const capture = await listen(globals);
  capture.feed(200);
  capture.send({ t: "gate", open: true, gen: 1 });
  capture.feed(320);
  const ticks = capture.messages().filter((message) => message.t === "tick");
  expect(ticks.map(({ sample, samples, gen, live }) => ({ sample, samples, gen, live }))).toEqual([
    { sample: 0, samples: 200, gen: 0, live: false },
    { sample: 200, samples: 320, gen: 1, live: true },
  ]);
});

it("delivers the pre-roll from `from`, then 100 ms chunks, and cuts exactly at the end", async () => {
  using globals = new DisposableStack();
  const capture = await listen(globals);
  capture.send({ t: "gate", open: true, gen: 1 });
  capture.feed(20_000); // more than the ring holds
  capture.send({ t: "begin", id: 1, from: 2_000 });
  const firstChunk = capture.messages().find((message) => message.t === "pcm");
  expect(firstChunk).toMatchObject({ sample: 4_000 }); // clamped to the ring's start
  capture.clear();
  capture.send({ t: "begin", id: 2, from: 20_100 });
  capture.feed(3_400);
  const live = capture.messages().filter((message) => message.t === "pcm");
  expect(live.map((message) => message.pcm.length)).toEqual([1_600, 1_600]);

  capture.send({ t: "end", id: 2, through: 23_500 });
  capture.feed(200);
  const delivered = positions(capture.pcm(2));
  expect(delivered).toEqual(range(20_100, 23_500));
  expect(capture.messages().at(-1)).toEqual({ t: "ended", id: 2, through: 23_500 });
});

it("an end already passed posts the staged samples below it before its acknowledgement", async () => {
  using globals = new DisposableStack();
  const capture = await listen(globals);
  capture.send({ t: "gate", open: true, gen: 1 });
  capture.feed(1_000);
  capture.send({ t: "begin", id: 1, from: 500 });
  capture.feed(1_000); // 500 ring + 1 000 staged, none of it a full chunk
  capture.send({ t: "end", id: 1, through: 1_700 });

  const tail = capture.messages().slice(-2);
  expect(tail[0]).toMatchObject({ t: "pcm", sample: 1_000 });
  expect(tail[1]).toEqual({ t: "ended", id: 1, through: 1_700 });
  expect(positions(capture.pcm())).toEqual(range(500, 1_700));
});

it("drops gated audio and never keeps audio between an utterance's end and the next cut", async () => {
  using globals = new DisposableStack();
  const capture = await listen(globals);
  capture.feed(1_000); // gated
  capture.send({ t: "gate", open: true, gen: 1 });
  capture.feed(1_000);
  capture.send({ t: "begin", id: 1, from: 0 });
  capture.send({ t: "end", id: 1, through: 2_000 });
  // The user mutes and unmutes while the transcript is pending.
  capture.feed(500);
  capture.send({ t: "gate", open: false, gen: 2 });
  capture.feed(500);
  capture.send({ t: "gate", open: true, gen: 3 });
  capture.feed(500);
  capture.send({ t: "cut", gen: 4 });
  capture.feed(1_000);
  capture.send({ t: "begin", id: 2, from: 0 });

  expect(positions(capture.pcm(1))).toEqual(range(1_000, 2_000));
  expect(positions(capture.pcm(2))).toEqual(range(3_500, 4_500));
});

it("an end while the gate is closed acknowledges at once with what was delivered", async () => {
  using globals = new DisposableStack();
  const capture = await listen(globals);
  capture.send({ t: "gate", open: true, gen: 1 });
  capture.send({ t: "begin", id: 1, from: 0 });
  capture.feed(1_000);
  capture.send({ t: "gate", open: false, gen: 2 });
  capture.feed(1_000);
  capture.send({ t: "end", id: 1, through: 5_000 });

  expect(capture.messages().at(-1)).toEqual({ t: "ended", id: 1, through: 1_000 });
  expect(positions(capture.pcm())).toEqual(range(0, 1_000));
});

it("a cancel drops the staged tail and delivers nothing more to that utterance", async () => {
  using globals = new DisposableStack();
  const capture = await listen(globals);
  capture.send({ t: "gate", open: true, gen: 1 });
  capture.send({ t: "begin", id: 1, from: 0 });
  capture.feed(2_000); // one full chunk out, 400 staged
  capture.send({ t: "cancel", id: 1 });
  capture.feed(2_000);

  expect(positions(capture.pcm())).toEqual(range(0, 1_600));
  expect(capture.messages().some((message) => message.t === "ended")).toBe(false);
});

it("reopening clears the resampler, so audio from before never colours the first samples", async () => {
  using globals = new DisposableStack();
  const capture = await listen(globals, 48_000);
  capture.feed(4_800, (i) => (i === 4_799 ? 1 : 0)); // a gated click just before reopening
  capture.send({ t: "gate", open: true, gen: 1 });
  capture.send({ t: "begin", id: 1, from: 0 });
  capture.feed(4_800, () => 0);
  capture.send({ t: "end", id: 1, through: 3_200 });

  const delivered = capture.pcm();
  expect(delivered.map(({ sample }) => sample)).toEqual(range(1_600, 3_200));
  expect(delivered.every(({ value }) => value === 0)).toBe(true);
});

it("allocates no sample buffers per quantum while no utterance takes audio", async () => {
  using globals = new DisposableStack();
  const capture = await listen(globals, 48_000);
  const blocks = Array.from({ length: 200 }, () => new Float32Array(128).fill(0.1));
  const stereo = Array.from({ length: 200 }, () => [
    new Float32Array(128).fill(0.1),
    new Float32Array(128).fill(0.2),
  ]);
  capture.processor.process([[blocks[0]!]]); // the origin
  capture.processor.process([stereo[0]!]); // first use sizes the mix buffer
  const constructed = vi.fn();
  const NativeFloat32Array = Float32Array;
  globals.defer(() => {
    globalThis.Float32Array = NativeFloat32Array;
  });
  globalThis.Float32Array = new Proxy(NativeFloat32Array, {
    construct(target, args) {
      constructed();
      return Reflect.construct(target, args);
    },
  });
  for (const block of blocks) capture.processor.process([[block]]);
  capture.send({ t: "gate", open: true, gen: 1 });
  for (const channels of stereo) capture.processor.process([channels]);
  globalThis.Float32Array = NativeFloat32Array;

  expect(constructed).not.toHaveBeenCalled();
});
