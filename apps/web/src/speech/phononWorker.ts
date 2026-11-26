import type { Model } from "phonon-tts/raw";

/** The four release files in catalog order: weights, tokenizer, config, default voice. */
export type PhononFiles = readonly [ArrayBuffer, ArrayBuffer, ArrayBuffer, ArrayBuffer];

export type PhononRequest =
  | { readonly type: "init"; readonly files: PhononFiles; readonly relaxedSimd: boolean }
  | { readonly type: "generate"; readonly id: number; readonly text: string }
  | { readonly type: "cancel"; readonly id: number };

export type PhononReply =
  | { readonly type: "ready" }
  | { readonly type: "chunk"; readonly id: number; readonly pcm: Float32Array }
  | {
      readonly type: "done";
      readonly id: number;
      readonly samples: number;
      readonly totalMs: number;
    }
  | { readonly type: "error"; readonly id?: number; readonly message: string };

export type PhononModel = Pick<
  Model,
  "add_voice" | "flush" | "start_generation" | "next_chunk" | "generation_step" | "stop_generation"
>;

// phonon-tts's own defaults, so a segment always sounds the same.
const TEMPERATURE = 0.3;
const SEED = 4242424242424242n;

/**
 * Returns the worker's message handler. The CPU loop is adapted from phonon-tts's worker.js
 * (MIT OR Apache-2.0, Gradium): it yields between frames so a cancel lands mid-segment.
 */
export function createPhononWorkerHandler(deps: {
  load(files: PhononFiles, relaxedSimd: boolean): Promise<PhononModel>;
  now(): number;
  yieldFrame(): Promise<void>;
  post(reply: PhononReply, transfer?: Transferable[]): void;
}) {
  let model: PhononModel | null = null;
  let voice = 0;
  const cancelled = new Set<number>();
  let tail = Promise.resolve(); // one request at a time: wasm calls must not overlap

  async function generate(id: number, text: string, current: PhononModel) {
    const started = deps.now();
    let samples = 0;
    current.start_generation(voice, text, TEMPERATURE, SEED);
    try {
      outer: while (!cancelled.has(id) && current.next_chunk() !== undefined) {
        for (;;) {
          if (cancelled.has(id)) break outer;
          const pcm = (await current.generation_step()) as Float32Array | undefined;
          if (pcm === undefined) break;
          samples += pcm.length;
          deps.post({ type: "chunk", id, pcm }, [pcm.buffer]);
          await deps.yieldFrame();
        }
      }
    } finally {
      try {
        current.stop_generation();
      } catch {
        // After a wasm trap every call throws; the original error is the one to report.
      }
      cancelled.delete(id);
    }
    deps.post({ type: "done", id, samples, totalMs: deps.now() - started });
  }

  async function run(request: Exclude<PhononRequest, { type: "cancel" }>) {
    if (request.type === "init") {
      model = await deps.load(request.files, request.relaxedSimd);
      voice = model.add_voice(new Uint8Array(request.files[3]));
      await model.flush();
      return deps.post({ type: "ready" });
    }
    if (model === null) throw new Error("Phonon is not loaded");
    await generate(request.id, request.text, model);
  }

  return (request: PhononRequest) => {
    if (request.type === "cancel") {
      cancelled.add(request.id);
      return;
    }
    tail = tail.then(() =>
      run(request).catch((error: unknown) =>
        deps.post({
          type: "error",
          ...(request.type === "generate" ? { id: request.id } : {}),
          message: error instanceof Error ? error.message : String(error),
        }),
      ),
    );
  };
}
