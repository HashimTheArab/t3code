import type { TextGeneratorKind, TextGeneratorModel } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Sse from "effect/encoding/Sse";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

/** Where a text generator is reached, with its key already read from wherever settings keep it. */
export interface TextGeneratorConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** Names the generator in errors, such as its label or host. */
  readonly label: string;
}

/** Why a model API call failed, worded for the person who configured it. */
export class TextGeneratorRequestError extends Schema.TaggedError<TextGeneratorRequestError>()(
  "TextGeneratorRequestError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/**
 * Why a front-model request failed, as a code only: vendor text and request details can echo the
 * key or the user's words. `incomplete` is a reply cut short (output limit, refusal, no end).
 */
export class FrontModelError extends Schema.TaggedError<FrontModelError>()("FrontModelError", {
  reason: Schema.Literals([
    "timeout",
    "rejected-key",
    "rate-limited",
    "unreachable",
    "failed",
    "incomplete",
  ]),
  status: Schema.optional(Schema.Number),
}) {}

export interface FrontModelRequest {
  readonly model: string;
  readonly system: string;
}

/** How far down the reasoning-parameter ladder a model's endpoint pushed us; shared per model. */
export interface ThinkingShape {
  current: number;
}

export interface TextGeneratorDriver {
  readonly kind: TextGeneratorKind;
  /** Text deltas of one reply; ending the stream early aborts the request. */
  readonly stream: (
    connection: TextGeneratorConnection,
    request: FrontModelRequest & { readonly message: string },
    shape: ThinkingShape,
  ) => Stream.Stream<string, FrontModelError, HttpClient.HttpClient>;
  /** Warms the connection and the cached system prompt without sending any of the user's words. */
  readonly prewarm: (
    connection: TextGeneratorConnection,
    request: FrontModelRequest,
    shape: ThinkingShape,
  ) => Effect.Effect<void, FrontModelError, HttpClient.HttpClient>;
  readonly generate: (
    connection: TextGeneratorConnection,
    model: string,
    prompt: string,
  ) => Effect.Effect<string, TextGeneratorRequestError, HttpClient.HttpClient>;
  readonly listModels: (
    connection: TextGeneratorConnection,
  ) => Effect.Effect<
    ReadonlyArray<TextGeneratorModel>,
    TextGeneratorRequestError,
    HttpClient.HttpClient
  >;
}

const GENERATE_TIMEOUT = "2 minutes";
const LIST_MODELS_TIMEOUT = "25 seconds";
const MAX_MODEL_PAGES = 10;

const ApiErrorBody = Schema.Struct({
  error: Schema.Struct({ message: Schema.String }),
});
const decodeApiErrorBody = Schema.decodeUnknownOption(ApiErrorBody);

const describeStatus = (label: string, status: number, message: string | undefined) => {
  const reason =
    status === 401 || status === 403
      ? "rejected the API key"
      : status === 404
        ? "couldn't find that model or endpoint"
        : status === 429
          ? "is rate-limiting requests"
          : `returned HTTP ${status}`;
  const detail = message?.trim().slice(0, 300);
  return `${label} ${reason}${detail ? `: ${detail}` : "."}`;
};

const endpoint = (connection: TextGeneratorConnection, path: string) =>
  `${connection.baseUrl.replace(/\/+$/, "")}${path}`;

const execute = <E, R>(
  http: HttpClient.HttpClient.With<E, R>,
  request: HttpClientRequest.HttpClientRequest,
) =>
  http.execute(request).pipe(
    // A redirect could carry the key to another origin.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );

/** Sends a request and decodes a 2xx JSON body; anything else becomes a readable error. */
const sendJson = Effect.fn("TextGenerator.sendJson")(function* <S extends Schema.Top>(
  label: string,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
) {
  const http = yield* HttpClient.HttpClient;
  const response: HttpClientResponse.HttpClientResponse = yield* execute(http, request).pipe(
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `Couldn't reach ${label}. Check the base URL and your connection.`,
          cause,
        }),
    ),
  );
  const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
  if (response.status < 200 || response.status >= 300) {
    const message = decodeApiErrorBody(body).pipe((option) =>
      option._tag === "Some" ? option.value.error.message : undefined,
    );
    return yield* new TextGeneratorRequestError({
      detail: describeStatus(label, response.status, message),
    });
  }
  return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `${label} returned a reply T3 Code couldn't read.`,
          cause,
        }),
    ),
  );
});

const withTimeout =
  (label: string, duration: typeof GENERATE_TIMEOUT | typeof LIST_MODELS_TIMEOUT) =>
  <A, R>(effect: Effect.Effect<A, TextGeneratorRequestError, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} took too long to respond.` }),
          ),
      }),
    );

/** One reply's whole budget from dispatch, keepalives included. */
export const FRONT_MODEL_TURN_DEADLINE = Duration.seconds(30);
/** Raw response bytes one reply may take, so an endpoint that ignores limits stays bounded. */
export const FRONT_MODEL_TURN_BYTES = 256 * 1024;
const ERROR_BODY_BYTES = 8 * 1024;

const frontModelError = (reason: FrontModelError["reason"], status?: number) =>
  new FrontModelError({ reason, ...(status === undefined ? {} : { status }) });

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The first bytes of a body. */
const readHead = (response: HttpClientResponse.HttpClientResponse) => {
  let bytes = 0;
  return response.stream.pipe(
    Stream.takeWhile((chunk) => {
      const before = bytes;
      bytes += chunk.length;
      return before < ERROR_BODY_BYTES;
    }),
    Stream.decodeText,
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
    Effect.map((text) => parseJson(text.slice(0, ERROR_BODY_BYTES))),
    Effect.orElseSucceed((): unknown => undefined),
  );
};

/** Decided from the status line, so a stalled error body cannot hide the reason. */
const statusReason = (status: number): FrontModelError["reason"] =>
  status === 401 || status === 403
    ? "rejected-key"
    : status === 429 || status === 529
      ? "rate-limited"
      : "failed";

type Attempt =
  | { readonly retry: true }
  | { readonly events: Stream.Stream<Sse.Event, FrontModelError> };

class NextShape extends Schema.TaggedError<NextShape>()("NextShape", {}) {}

/**
 * Sends one request on a client bound to the caller's scope, so closing it aborts the fetch and
 * the body. `retry` answers a 400 that `rejectsParameter` reads as naming a reasoning parameter.
 */
const open = Effect.fnUntraced(function* (
  request: HttpClientRequest.HttpClientRequest,
  rejectsParameter?: (body: unknown) => boolean,
) {
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const response = yield* execute(http, request).pipe(
    Effect.mapError(() => frontModelError("unreachable")),
  );
  if (response.status >= 200 && response.status < 300) {
    let bytes = 0;
    return {
      events: response.stream.pipe(
        Stream.mapError(() => frontModelError("unreachable")),
        Stream.mapEffect((chunk) =>
          (bytes += chunk.length) > FRONT_MODEL_TURN_BYTES
            ? Effect.fail(frontModelError("incomplete"))
            : Effect.succeed(chunk),
        ),
        Stream.decodeText,
        Stream.pipeThroughChannel(Sse.decode()),
        Stream.mapError((error) =>
          error._tag === "FrontModelError" ? error : frontModelError("failed"),
        ),
      ),
    } satisfies Attempt;
  }
  if (response.status === 400 && rejectsParameter?.(yield* readHead(response))) {
    return { retry: true } satisfies Attempt;
  }
  return yield* frontModelError(statusReason(response.status), response.status);
});

/** Reads a vendor's SSE events: `read` yields text or ends the reply; `finish` judges its end. */
interface ReplyReader {
  read(event: Sse.Event): {
    readonly text?: string;
    readonly done?: boolean;
    readonly error?: FrontModelError;
  };
  /** After the last event: an error unless the reply ended as complete. */
  finish(): FrontModelError | undefined;
}

/**
 * One reply's deltas over the attempts a model needs: each attempt closes before the next opens,
 * and the deadline covers all of them.
 */
const replyStream = (
  send: (shape: number) => HttpClientRequest.HttpClientRequest,
  shape: ThinkingShape,
  lastShape: number,
  rejectsParameter: ((body: unknown) => boolean) | undefined,
  reader: () => ReplyReader,
): Stream.Stream<string, FrontModelError, HttpClient.HttpClient> => {
  const once = (at: number) =>
    Stream.unwrap(
      open(send(at), at < lastShape ? rejectsParameter : undefined).pipe(
        Effect.map((opened): Stream.Stream<string, FrontModelError | NextShape> => {
          if ("retry" in opened) return Stream.fail(new NextShape());
          const parse = reader();
          return opened.events.pipe(
            Stream.mapEffect((event) => {
              const read = parse.read(event);
              return read.error ? Effect.fail(read.error) : Effect.succeed(read);
            }),
            Stream.takeUntil((read) => read.done === true),
            Stream.filterMap((read) => (read.text ? Result.succeed(read.text) : Result.failVoid)),
            Stream.concat(
              Stream.suspend(() => {
                const failure = parse.finish();
                return failure === undefined ? Stream.empty : Stream.fail(failure);
              }),
            ),
          );
        }),
      ),
    );
  const attempt = (at: number): Stream.Stream<string, FrontModelError, HttpClient.HttpClient> =>
    once(at).pipe(
      // The failed attempt's scope has closed, so its request is aborted before the next starts.
      Stream.catchTag("NextShape", () => {
        if (shape.current === at) shape.current = at + 1;
        return attempt(shape.current);
      }),
    );
  return attempt(shape.current).pipe(
    Stream.interruptWhen(
      Effect.sleep(FRONT_MODEL_TURN_DEADLINE).pipe(
        Effect.andThen(Effect.fail(frontModelError("timeout"))),
      ),
    ),
  );
};

const sortModels = (models: Iterable<TextGeneratorModel>) =>
  [...models].sort((left, right) => left.id.localeCompare(right.id));

const readModel = (entry: { readonly id: string; readonly name?: string | undefined }) => {
  const id = entry.id.trim();
  return id ? { id, name: entry.name?.trim() || id } : undefined;
};

const ChatCompletion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.NullOr(Schema.String),
      message: Schema.Struct({ content: Schema.NullOr(Schema.String) }),
    }),
  ),
});
const OpenAIModelList = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optional(Schema.String) })),
});

const OpenAIChunk = Schema.Struct({
  error: Schema.optional(Schema.Unknown),
  choices: Schema.optional(
    Schema.Array(
      Schema.Struct({
        finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
        delta: Schema.optional(
          Schema.Struct({
            content: Schema.optional(Schema.NullOr(Schema.String)),
            refusal: Schema.optional(Schema.NullOr(Schema.String)),
          }),
        ),
      }),
    ),
  ),
});
const decodeOpenAIChunk = Schema.decodeUnknownOption(OpenAIChunk);

// Complete only with a `stop` finish, no refusal, and `[DONE]`: a stop can precede a late error.
const openAIReader = (): ReplyReader => {
  let finish: string | null | undefined;
  let refused = false;
  let done = false;
  return {
    read(event) {
      if (event.data.trim() === "[DONE]") {
        done = true;
        return { done };
      }
      const chunk = decodeOpenAIChunk(parseJson(event.data));
      if (chunk._tag === "None") return {};
      if (chunk.value.error !== undefined) return { error: frontModelError("failed") };
      const choice = chunk.value.choices?.[0];
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (choice?.delta?.refusal) refused = true;
      return choice?.delta?.content ? { text: choice.delta.content } : {};
    },
    finish: () =>
      done && finish === "stop" && !refused ? undefined : frontModelError("incomplete"),
  };
};

const openAICompatible: TextGeneratorDriver = {
  kind: "openaiCompatible",
  // No reasoning or token parameters: unknown hosts reject them, and the byte budget bounds output.
  stream: (connection, request) =>
    replyStream(
      () => {
        const sent = HttpClientRequest.post(endpoint(connection, "/chat/completions")).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            model: request.model,
            stream: true,
            messages: [
              { role: "system", content: request.system },
              { role: "user", content: request.message },
            ],
          }),
        );
        return connection.apiKey ? HttpClientRequest.bearerToken(sent, connection.apiKey) : sent;
      },
      { current: 0 },
      0,
      undefined,
      openAIReader,
    ),
  prewarm: () => Effect.void,
  generate: (connection, model, prompt) => {
    const { label } = connection;
    let request = HttpClientRequest.post(endpoint(connection, "/chat/completions")).pipe(
      HttpClientRequest.bodyJsonUnsafe({ model, messages: [{ role: "user", content: prompt }] }),
    );
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(label, request, ChatCompletion).pipe(
      Effect.flatMap((completion) => {
        const choice = completion.choices[0];
        const text = choice?.message.content?.trim();
        if (choice?.finish_reason === "length") {
          return Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} reached its output limit.` }),
          );
        }
        return text
          ? Effect.succeed(text)
          : Effect.fail(new TextGeneratorRequestError({ detail: `${label} returned no text.` }));
      }),
      withTimeout(label, GENERATE_TIMEOUT),
    );
  },
  listModels: (connection) => {
    const { label } = connection;
    let request = HttpClientRequest.get(endpoint(connection, "/models"));
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(label, request, OpenAIModelList).pipe(
      Effect.map((list) => sortModels(list.data.flatMap((entry) => readModel(entry) ?? []))),
      withTimeout(label, LIST_MODELS_TIMEOUT),
    );
  },
};

const ANTHROPIC_VERSION = "2023-06-01";
const AnthropicMessage = Schema.Struct({
  stop_reason: Schema.NullOr(Schema.String),
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  ),
});
const AnthropicModelPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ id: Schema.String, display_name: Schema.optional(Schema.String) }),
  ),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
});

const anthropicRequest = (request: HttpClientRequest.HttpClientRequest, apiKey: string) =>
  request.pipe(
    HttpClientRequest.setHeader("x-api-key", apiKey),
    HttpClientRequest.setHeader("anthropic-version", ANTHROPIC_VERSION),
  );

// Reasoning off, else the lowest effort, else neither: each model accepts a different subset.
const ANTHROPIC_SHAPES = [
  { thinking: { type: "disabled" }, output_config: { effort: "low" } },
  { output_config: { effort: "low" } },
  {},
] as const;
const FRONT_MODEL_MAX_TOKENS = 1_500; // two sentences plus a 4,000-character rewrite

const AnthropicApiError = Schema.Struct({
  error: Schema.Struct({ type: Schema.String, message: Schema.String }),
});
const decodeAnthropicApiError = Schema.decodeUnknownOption(AnthropicApiError);
// Only a match on the vendor's text, never shown: a 400 for another reason keeps the shape.
const rejectsReasoningParameter = (body: unknown) => {
  const error = decodeAnthropicApiError(body);
  return (
    error._tag === "Some" &&
    error.value.error.type === "invalid_request_error" &&
    /thinking|effort|output_config/i.test(error.value.error.message)
  );
};

const AnthropicStreamEvent = Schema.Struct({
  type: Schema.String,
  delta: Schema.optional(
    Schema.Struct({
      type: Schema.optional(Schema.String),
      text: Schema.optional(Schema.String),
      stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  error: Schema.optional(Schema.Struct({ type: Schema.optional(Schema.String) })),
});
const decodeAnthropicStreamEvent = Schema.decodeUnknownOption(AnthropicStreamEvent);

const anthropicStreamError = (type: string | undefined) =>
  type === "overloaded_error" || type === "rate_limit_error"
    ? frontModelError("rate-limited")
    : type === "authentication_error" || type === "permission_error"
      ? frontModelError("rejected-key")
      : frontModelError("failed");

const anthropicReader = (): ReplyReader => {
  let stopReason: string | null | undefined;
  let stopped = false;
  return {
    read(event) {
      const parsed = decodeAnthropicStreamEvent(parseJson(event.data));
      if (parsed._tag === "None") return {};
      const { type, delta, error } = parsed.value;
      if (type === "error") return { error: anthropicStreamError(error?.type) };
      if (type === "content_block_delta" && delta?.type === "text_delta" && delta.text) {
        return { text: delta.text };
      }
      if (type === "message_delta" && delta?.stop_reason !== undefined) {
        stopReason = delta.stop_reason;
      }
      if (type === "message_stop") {
        stopped = true;
        return { done: true };
      }
      return {};
    },
    finish: () =>
      stopped && (stopReason === "end_turn" || stopReason === "stop_sequence")
        ? undefined
        : frontModelError("incomplete"),
  };
};

const anthropicFrontModelRequest = (
  connection: TextGeneratorConnection,
  request: FrontModelRequest,
  shape: number,
  body: { readonly max_tokens: number; readonly stream?: true; readonly message: string },
) =>
  anthropicRequest(
    HttpClientRequest.post(endpoint(connection, "/messages")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        model: request.model,
        max_tokens: body.max_tokens,
        ...(body.stream ? { stream: true } : {}),
        // The thinking shape is part of the cached prefix, so a pre-warm sends the same one.
        ...ANTHROPIC_SHAPES[shape],
        system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: body.message }],
      }),
    ),
    connection.apiKey,
  );

const anthropic: TextGeneratorDriver = {
  kind: "anthropic",
  stream: (connection, request, shape) =>
    replyStream(
      (at) =>
        anthropicFrontModelRequest(connection, request, at, {
          max_tokens: FRONT_MODEL_MAX_TOKENS,
          stream: true,
          message: request.message,
        }),
      shape,
      ANTHROPIC_SHAPES.length - 1,
      rejectsReasoningParameter,
      anthropicReader,
    ),
  // `max_tokens: 0` writes the prompt cache and answers nothing; it rejects `stream`.
  prewarm: (connection, request, shape) => {
    const warm = (at: number): Effect.Effect<void, FrontModelError, HttpClient.HttpClient> =>
      open(
        anthropicFrontModelRequest(connection, request, at, { max_tokens: 0, message: "warmup" }),
        at < ANTHROPIC_SHAPES.length - 1 ? rejectsReasoningParameter : undefined,
      ).pipe(
        Effect.scoped,
        Effect.flatMap((opened) => {
          if (!("retry" in opened)) return Effect.void;
          if (shape.current === at) shape.current = at + 1;
          return warm(shape.current);
        }),
      );
    return warm(shape.current).pipe(
      Effect.timeoutOrElse({
        duration: FRONT_MODEL_TURN_DEADLINE,
        orElse: () => Effect.fail(frontModelError("timeout")),
      }),
    );
  },
  generate: (connection, model, prompt) => {
    const { label } = connection;
    const request = anthropicRequest(
      HttpClientRequest.post(endpoint(connection, "/messages")).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          model,
          max_tokens: 8192,
          messages: [{ role: "user", content: prompt }],
        }),
      ),
      connection.apiKey,
    );
    return sendJson(label, request, AnthropicMessage).pipe(
      Effect.flatMap((message) => {
        if (message.stop_reason === "max_tokens") {
          return Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} reached its output limit.` }),
          );
        }
        const text = message.content
          .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
          .join("")
          .trim();
        return text
          ? Effect.succeed(text)
          : Effect.fail(new TextGeneratorRequestError({ detail: `${label} returned no text.` }));
      }),
      withTimeout(label, GENERATE_TIMEOUT),
    );
  },
  listModels: Effect.fn("TextGenerator.anthropic.listModels")(
    function* (connection) {
      const { label } = connection;
      const models = new Map<string, TextGeneratorModel>();
      let after: string | undefined;
      for (let page = 0; page < MAX_MODEL_PAGES; page++) {
        let request = HttpClientRequest.get(endpoint(connection, "/models")).pipe(
          HttpClientRequest.setUrlParam("limit", "1000"),
        );
        if (after) request = HttpClientRequest.setUrlParam(request, "after_id", after);
        const result = yield* sendJson(
          label,
          anthropicRequest(request, connection.apiKey),
          AnthropicModelPage,
        );
        for (const entry of result.data) {
          const model = readModel({ id: entry.id, name: entry.display_name });
          if (model) models.set(model.id, model);
        }
        if (!result.has_more || !result.last_id || result.last_id === after) break;
        after = result.last_id;
      }
      return sortModels(models.values());
    },
    (effect, connection) => effect.pipe(withTimeout(connection.label, LIST_MODELS_TIMEOUT)),
  ),
};

export const TEXT_GENERATOR_DRIVERS: Readonly<Record<TextGeneratorKind, TextGeneratorDriver>> = {
  openaiCompatible: openAICompatible,
  anthropic,
};
