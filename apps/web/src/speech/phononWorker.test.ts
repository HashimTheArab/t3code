import { describe, expect, it } from "vite-plus/test";

import {
  createPhononWorkerHandler,
  type PhononFiles,
  type PhononModel,
  type PhononReply,
} from "./phononWorker";

const FILES: PhononFiles = [
  new ArrayBuffer(4),
  new ArrayBuffer(1),
  new ArrayBuffer(1),
  new Uint8Array([7]).buffer,
];

// The wasm Model as the worker drives it: each step waits for the test to release one frame.
function fakeModel(frames: number) {
  const steps: Array<PromiseWithResolvers<Float32Array | undefined>> = [];
  const waiting: Array<() => void> = [];
  const calls: string[] = [];
  let left = frames;
  let chunk = 0;
  const model: PhononModel = {
    add_voice(voice) {
      calls.push(`voice:${voice[0]}`);
      return 3;
    },
    flush: async () => undefined,
    start_generation(voice, text) {
      calls.push(`start:${voice}:${text}`);
      return 1;
    },
    next_chunk: () => (chunk++ === 0 ? 1 : undefined),
    generation_step() {
      const step = Promise.withResolvers<Float32Array | undefined>();
      if (left-- <= 0) step.resolve(undefined);
      else {
        steps.push(step);
        waiting.shift()?.();
      }
      return step.promise;
    },
    stop_generation() {
      calls.push("stop");
    },
  };
  // The next frame the worker asks for.
  const step = (index: number) =>
    steps[index]
      ? Promise.resolve(steps[index])
      : new Promise<PromiseWithResolvers<Float32Array | undefined>>((resolve) =>
          waiting.push(() => resolve(steps[index]!)),
        );
  return { model, steps, step, calls };
}

function harness(model: PhononModel) {
  const replies: PhononReply[] = [];
  const posted: Array<() => void> = [];
  const yielded = Promise.withResolvers<void>();
  let held: PromiseWithResolvers<void> | null = null;
  let clock = 0;
  const handle = createPhononWorkerHandler({
    load: async () => model,
    now: () => clock,
    // Held when a test lands a message between frames; otherwise it returns at once.
    yieldFrame: () => {
      if (held === null) return Promise.resolve();
      yielded.resolve();
      return held.promise;
    },
    post(reply) {
      replies.push(reply);
      posted.shift()?.();
    },
  });
  const next = () => new Promise<void>((resolve) => posted.push(resolve));
  return {
    handle,
    replies,
    next,
    holdYields() {
      held = Promise.withResolvers<void>();
      return { yielded: yielded.promise, release: () => held!.resolve() };
    },
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe("createPhononWorkerHandler", () => {
  it("posts each frame as it is made, then the samples and generation time", async () => {
    const { model, step, calls } = fakeModel(2);
    const h = harness(model);
    h.handle({ type: "init", files: FILES, relaxedSimd: true });
    await h.next();
    expect(h.replies).toEqual([{ type: "ready" }]);

    h.tick(1_000); // queue delay before generation is not counted
    h.handle({ type: "generate", id: 1, text: "Hello there." });
    const frame = await step(0);
    h.tick(30);
    const first = h.next();
    frame.resolve(new Float32Array(1_920));
    await first;
    expect(h.replies.at(-1)).toMatchObject({ type: "chunk", id: 1 });
    expect(h.replies.some((reply) => reply.type === "done")).toBe(false);

    const next = await step(1);
    h.tick(20);
    const second = h.next();
    next.resolve(new Float32Array(1_920));
    await second;
    await h.next();
    expect(h.replies.at(-1)).toEqual({ type: "done", id: 1, samples: 3_840, totalMs: 50 });
    expect(calls).toEqual(["voice:7", "start:3:Hello there.", "stop"]);
  });

  it("a cancel stops the frames of that request", async () => {
    const { model, steps, step, calls } = fakeModel(5);
    const h = harness(model);
    h.handle({ type: "init", files: FILES, relaxedSimd: false });
    await h.next();
    const between = h.holdYields();
    h.handle({ type: "generate", id: 2, text: "A long reply." });
    (await step(0)).resolve(new Float32Array(1_920));
    await between.yielded;
    h.handle({ type: "cancel", id: 2 });
    const done = h.next();
    between.release();
    await done;
    expect(h.replies.filter((reply) => reply.type === "chunk")).toHaveLength(1);
    expect(h.replies.at(-1)).toMatchObject({ type: "done", id: 2, samples: 1_920 });
    expect(steps).toHaveLength(1);
    expect(calls.at(-1)).toBe("stop");
  });

  it("a trap during generation fails that request", async () => {
    const { model, step } = fakeModel(1);
    const h = harness(model);
    h.handle({ type: "init", files: FILES, relaxedSimd: true });
    await h.next();
    h.handle({ type: "generate", id: 3, text: "Boom." });
    const frame = await step(0);
    const failed = h.next();
    frame.reject(new WebAssembly.RuntimeError("unreachable"));
    await failed;
    expect(h.replies.at(-1)).toEqual({ type: "error", id: 3, message: "unreachable" });
  });
});
