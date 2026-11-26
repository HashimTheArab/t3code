import type { PhononFiles, PhononReply, PhononRequest } from "./phononWorker";

export interface PhononEngine {
  /** Streams one segment's PCM as it is made. Abort cancels it. */
  speak(text: string, signal: AbortSignal): AsyncIterable<Float32Array>;
  readonly dead: Promise<void>; // settles once, when the engine stops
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
  const dead = Promise.withResolvers<void>();
  let failure: Error | null = null;
  let nextId = 0;

  const die = (message: string) => {
    if (failure !== null) return;
    const error = new Error(message);
    failure = error;
    worker.terminate();
    loaded.reject(error);
    dead.resolve();
    for (const reply of requests.values()) reply({ type: "error", message: error.message });
  };
  worker.onmessage = ({ data }) => {
    if (data.type === "ready") return loaded.resolve();
    if (data.type === "error" && data.id === undefined) {
      return die(data.message);
    }
    if ("id" in data && data.id !== undefined) requests.get(data.id)?.(data);
  };
  worker.onerror = (event) => {
    event.preventDefault();
    die(event.message || "The Phonon worker crashed");
  };
  worker.onmessageerror = () => die("Phonon sent an unreadable message");
  worker.postMessage({ type: "init", files, relaxedSimd: deps.relaxedSimd }, [...files]);
  const unwatch = deps.timer(deps.loadMs, () => die("Phonon did not load in time"));
  try {
    await loaded.promise;
  } finally {
    unwatch();
  }

  return {
    dead: dead.promise,
    dispose: () => die("Phonon was closed"),
    speak(text, signal) {
      const id = nextId++;
      const queue: Float32Array[] = [];
      let ended: { readonly error?: unknown } | null = null;
      let wake = () => {};
      let unwatch = () => {};
      const watch = () => {
        unwatch();
        unwatch = deps.timer(deps.stallMs, () => die("Phonon stopped producing audio"));
      };
      const end = (error?: unknown) => {
        if (ended !== null) return;
        ended = error === undefined ? {} : { error };
        unwatch();
        requests.delete(id);
        signal.removeEventListener("abort", cancel);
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
          end();
        } else if (reply.type === "error") {
          end(failure ?? new Error(reply.message));
          die(reply.message); // after a wasm trap the model is unusable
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
      return chunks();
    },
  };
}
