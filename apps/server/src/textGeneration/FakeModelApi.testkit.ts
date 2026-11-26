import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

/** One request the fake model API received; the test answers it and streams its body. */
export interface FakeModelCall {
  readonly url: URL;
  readonly headers: Headers;
  readonly body: string;
  readonly json: Record<string, unknown>;
  readonly signal: AbortSignal;
  /** Sends the status line and headers; the body then carries what `send` pushes. */
  respond(status?: number): void;
  send(...chunks: ReadonlyArray<string>): void;
  end(): void;
  /** The connection fails before any response. */
  refuse(): void;
}

/** A model API at the `fetch` boundary, answering nothing until the test says so. */
export const makeFakeModelApi = Effect.fn("test.makeFakeModelApi")(function* () {
  const calls = yield* Queue.unbounded<FakeModelCall>();
  const encoder = new TextEncoder();
  const fetch: typeof globalThis.fetch = (input, init) =>
    new Promise<Response>((resolve, reject) => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start: (opened) => {
          controller = opened;
        },
      });
      const signal = init?.signal ?? new AbortController().signal;
      signal.addEventListener("abort", () => {
        reject(signal.reason);
        try {
          controller?.error(signal.reason);
        } catch {
          // Already closed.
        }
      });
      const sent = init?.body;
      const body =
        typeof sent === "string"
          ? sent
          : sent instanceof Uint8Array
            ? new TextDecoder().decode(sent)
            : "";
      Queue.offerUnsafe(calls, {
        url: new URL(String(input)),
        headers: new Headers(init?.headers),
        body,
        json: body === "" ? {} : JSON.parse(body),
        signal,
        respond: (status = 200) =>
          resolve(
            new Response(stream, { status, headers: { "content-type": "text/event-stream" } }),
          ),
        send: (...chunks) => {
          for (const chunk of chunks) controller?.enqueue(encoder.encode(chunk));
        },
        end: () => controller?.close(),
        refuse: () => reject(new TypeError("fetch failed")),
      });
    });
  return { fetch, calls, next: Queue.take(calls) };
});

const frame = (data: unknown, event?: string) =>
  `${event === undefined ? "" : `event: ${event}\n`}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

/** Anthropic Messages stream frames. */
export const anthropicSse = {
  text: (text: string) =>
    frame(
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      "content_block_delta",
    ),
  thinking: (thinking: string) =>
    frame(
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } },
      "content_block_delta",
    ),
  start: (usage: Record<string, number>) =>
    frame({ type: "message_start", message: { usage } }, "message_start"),
  ping: frame({ type: "ping" }, "ping"),
  stop: (stopReason = "end_turn") =>
    frame({ type: "message_delta", delta: { stop_reason: stopReason } }, "message_delta") +
    frame({ type: "message_stop" }, "message_stop"),
  error: (type: string, message = "") =>
    frame({ type: "error", error: { type, message } }, "error"),
};

/** OpenAI-compatible chat completion stream frames. */
export const openAISse = {
  text: (content: string) => frame({ choices: [{ delta: { content }, finish_reason: null }] }),
  refusal: (refusal: string) => frame({ choices: [{ delta: { refusal }, finish_reason: null }] }),
  finish: (reason = "stop") => frame({ choices: [{ delta: {}, finish_reason: reason }] }),
  done: frame("[DONE]"),
};
