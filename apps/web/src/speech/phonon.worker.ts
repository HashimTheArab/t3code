import { createPhononWorkerHandler, type PhononRequest } from "./phononWorker";

// A macrotask without the clamp nested timeouts get: one frame is 80 ms of audio.
const channel = new MessageChannel();
const waiting: Array<() => void> = [];
channel.port1.onmessage = () => waiting.shift()?.();

const handle = createPhononWorkerHandler({
  // Only the single-thread glue and its two modules: the package's own worker would also emit
  // the threaded build and its WebGPU engine.
  async load([weights, tokenizer, config], relaxedSimd) {
    const [glue, module] = await Promise.all([
      import("phonon-tts/raw"),
      relaxedSimd
        ? import("phonon-tts/wasm/phonon_tts_bg.wasm?url")
        : import("phonon-tts/wasm/phonon_tts_simd_bg.wasm?url"),
    ]);
    await glue.default({ module_or_path: module.default });
    return glue.Model.load(
      new Uint8Array(weights),
      new Uint8Array(tokenizer),
      new Uint8Array(config),
      "q8",
      "en",
      undefined,
      [],
      "cpu",
    );
  },
  now: () => performance.now(),
  yieldFrame: () =>
    new Promise((resolve) => {
      waiting.push(resolve);
      channel.port2.postMessage(null);
    }),
  post: (reply, transfer = []) => self.postMessage(reply, { transfer }),
});

self.onmessage = (event: MessageEvent<PhononRequest>) => handle(event.data);
