import { expect, it, vi } from "vite-plus/test";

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
  let Processor!: Processor;
  setGlobal("sampleRate", rate);
  setGlobal("currentFrame", 0);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: Processor) => {
    Processor = processor;
  });
  vi.resetModules();
  await import("./pcmWorklet");
  return { Processor, setGlobal };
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
