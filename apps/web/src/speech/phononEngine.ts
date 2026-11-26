import * as Schema from "effect/Schema";

import type { PhononFiles, PhononReply, PhononRequest } from "./phononWorker";

export interface PhononStats {
  readonly samples: number;
  readonly totalMs: number; // measured in the worker from the start of generation
}

/** Why an engine stopped; every kind but `closed` terminated a worker that failed. */
export class PhononEngineError extends Schema.TaggedError<PhononEngineError>()(
  "PhononEngineError",
  {
    kind: Schema.Literals(["load", "crash", "stall", "closed"]),
    message: Schema.String,
  },
) {}

export interface PhononEngine {
  /** Streams one segment's PCM as it is made; `stats` settles when it ends. Abort cancels it. */
  speak(
    text: string,
    signal: AbortSignal,
  ): { readonly chunks: AsyncIterable<Float32Array>; readonly stats: Promise<PhononStats> };
  readonly dead: Promise<PhononEngineError>; // settles once, when the engine stops
  dispose(): void;
}

export type PhononWorkerPort = {
  postMessage(message: PhononRequest, transfer: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<PhononReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
};

/**
 * Starts a worker and loads `files` into it. A crash, a generation error or `stallMs` without a
 * frame terminates the worker and fails every request, so a stuck engine never holds a caller.
 */
export async function startPhononEngine(
  files: PhononFiles,
  deps: {
    readonly worker: () => PhononWorkerPort;
    readonly relaxedSimd: boolean;
    timer(ms: number, run: () => void): () => void;
    readonly loadMs: number;
    readonly stallMs: number;
  },
): Promise<PhononEngine> {
  const worker = deps.worker();
  const requests = new Map<number, (reply: PhononReply) => void>();
  const loaded = Promise.withResolvers<void>();
  const dead = Promise.withResolvers<PhononEngineError>();
  let failure: PhononEngineError | null = null;
  let nextId = 0;

  const die = (error: PhononEngineError) => {
    if (failure !== null) return;
    failure = error;
    worker.terminate();
    loaded.reject(error);
    dead.resolve(error);
    for (const reply of requests.values()) reply({ type: "error", message: error.message });
  };
  worker.onmessage = ({ data }) => {
    if (data.type === "ready") return loaded.resolve();
    if (data.type === "error" && data.id === undefined) {
      return die(new PhononEngineError({ kind: "load", message: data.message }));
    }
    if ("id" in data && data.id !== undefined) requests.get(data.id)?.(data);
  };
  worker.onerror = (event) => {
    event.preventDefault();
    die(
      new PhononEngineError({
        kind: "crash",
        message: event.message || "The Phonon worker crashed",
      }),
    );
  };
  worker.onmessageerror = () =>
    die(new PhononEngineError({ kind: "crash", message: "Phonon sent an unreadable message" }));
  worker.postMessage({ type: "init", files, relaxedSimd: deps.relaxedSimd }, [...files]);
  const unwatch = deps.timer(deps.loadMs, () =>
    die(new PhononEngineError({ kind: "load", message: "Phonon did not load in time" })),
  );
  try {
    await loaded.promise;
  } finally {
    unwatch();
  }

  return {
    dead: dead.promise,
    dispose: () => die(new PhononEngineError({ kind: "closed", message: "Phonon was closed" })),
    speak(text, signal) {
      const id = nextId++;
      const queue: Float32Array[] = [];
      const stats = Promise.withResolvers<PhononStats>();
      stats.promise.catch(() => undefined);
      let ended: { readonly error?: unknown } | null = null;
      let wake = () => {};
      let unwatch = () => {};
      const watch = () => {
        unwatch();
        unwatch = deps.timer(deps.stallMs, () =>
          die(new PhononEngineError({ kind: "stall", message: "Phonon stopped producing audio" })),
        );
      };
      const end = (error?: unknown) => {
        if (ended !== null) return;
        ended = error === undefined ? {} : { error };
        unwatch();
        requests.delete(id);
        signal.removeEventListener("abort", cancel);
        if (error !== undefined) stats.reject(error);
        wake();
      };
      const cancel = () => {
        if (ended !== null) return;
        if (failure === null) worker.postMessage({ type: "cancel", id }, []);
        end(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      requests.set(id, (reply) => {
        if (reply.type === "chunk") {
          queue.push(reply.pcm);
          watch();
          wake();
        } else if (reply.type === "done") {
          stats.resolve({ samples: reply.samples, totalMs: reply.totalMs });
          end();
        } else if (reply.type === "error") {
          const error = failure ?? new PhononEngineError({ kind: "crash", message: reply.message });
          end(error);
          die(error); // after a wasm trap the model is unusable
        }
      });
      if (failure !== null) end(failure);
      else {
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
        else {
          worker.postMessage({ type: "generate", id, text }, []);
          watch();
        }
      }
      async function* chunks() {
        try {
          for (;;) {
            const next = queue.shift();
            if (next !== undefined) {
              yield next;
              continue;
            }
            if (ended !== null) {
              if ("error" in ended) throw ended.error;
              return;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        } finally {
          cancel(); // the consumer stopped early
        }
      }
      return { chunks: chunks(), stats: stats.promise };
    },
  };
}
