import {
  AuthOrchestrationOperateScope,
  type CloudSpeechError,
  type ServerSettingsError,
  SPEECH_STREAM_PATH,
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  SpeechStreamCommand,
  SPEECH_MAX_OPTIONS_BYTES,
  type SpeechStreamEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as SpeechService from "./SpeechService.ts";

// A recording client streams audio continuously; behind a proxy a vanished
// client never closes the server side, so silence is the only sign it is gone.
const SPEECH_SOCKET_IDLE_TIMEOUT = "15 seconds";

const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(SpeechStreamCommand));

/** One socket owns one stream. Audio is processed and acknowledged in arrival order. */
export const runSpeechSocket = Effect.fn("speech.runSocket")(function* (
  socket: Socket.Socket,
  speech: Pick<SpeechService.SpeechService["Service"], "startStream" | "startEndpointingStream">,
  cloud: Pick<CloudSpeech.CloudSpeech["Service"], "transcribe">,
) {
  // Forked first so it closes last: on teardown native cleanup runs only after the
  // frame processor has stopped and the transport has closed.
  const streamScope = yield* Scope.fork(yield* Scope.Scope);
  // Allocated before the transport closer so teardown closes the transport before waiting on it.
  const terminalScope = yield* Scope.fork(yield* Scope.Scope);
  const writer = yield* socket.writer;
  const send = (event: SpeechStreamEvent) => writer.write(JSON.stringify(event));
  let stream: SpeechService.SpeechStream | undefined;
  let conversation: SpeechService.EndpointingStream | undefined;
  let acknowledged = 0;
  let endpointed = false;
  // A cloud utterance uploads only on the client's consent-checked `finish`, never at the endpoint.
  let cloudStream = false;
  // Transcribes the utterance after an endpoint while the processor keeps acknowledging audio.
  let terminal: Fiber.Fiber<unknown, unknown> | undefined;
  let ended = false;
  // A client that reads a terminal event may open the next stream at once, so the slot goes first.
  const release = Scope.close(streamScope, Exit.void);
  const fail = Effect.fn("speech.failSocket")(function* (message: string, code?: "busy") {
    if (ended) return;
    ended = true;
    if (terminal) yield* Fiber.interrupt(terminal);
    yield* release;
    yield* send({ type: "error", message, ...(code ? { code } : {}) });
    yield* writer.write(new Socket.CloseEvent(1008, "Speech stream ended"));
  });
  const end = Effect.fn("speech.endSocket")(function* (event: SpeechStreamEvent) {
    if (ended) return;
    ended = true;
    yield* release;
    yield* send(event);
    yield* writer.write(new Socket.CloseEvent(1000));
  });
  const finished = (text: string) => end({ type: "finished", text });
  const answer = (
    effect: Effect.Effect<
      void,
      | SpeechService.SpeechError
      | CloudSpeechError
      | ServerSettingsError
      | Schema.SchemaError
      | Socket.SocketError
    >,
  ) =>
    effect.pipe(
      Effect.catchTags({
        SpeechBusyError: (cause) =>
          Effect.logInfo("live transcription refused while speech is busy", { cause }).pipe(
            Effect.andThen(fail("Speech transcription is busy. Try again in a moment.", "busy")),
          ),
        CloudSpeechError: (cause) =>
          Effect.logInfo("cloud transcription failed", { cause }).pipe(
            Effect.andThen(fail(cause.message)),
          ),
      }),
      Effect.catch((cause) =>
        Effect.logError("live transcription operation failed", { cause }).pipe(
          Effect.andThen(fail("Live transcription failed. Please try recording again.")),
        ),
      ),
    );
  // Silence only counts while every received frame, and any transcription, is unanswered.
  let unanswered = 0;
  const activity = yield* Queue.sliding<void>(1);
  const transcribeUtterance = Effect.fn("speech.transcribeUtterance")(
    function* (utterance: SpeechService.EndpointingStream) {
      yield* finished(
        yield* utterance.finish().pipe(Effect.ensuring(Effect.sync(() => (terminal = undefined)))),
      );
    },
    answer,
    Effect.ensuring(
      Effect.suspend(() => {
        unanswered--;
        return Queue.offer(activity, undefined);
      }),
    ),
  );
  const receive = (data: string | Uint8Array) => {
    if (ended) return Effect.void;
    return Effect.gen(function* () {
      if (typeof data === "string") {
        if (new TextEncoder().encode(data).byteLength > SPEECH_MAX_OPTIONS_BYTES)
          return yield* fail("Invalid speech stream command.");
        const command = yield* decodeCommand(data);
        if (command.type === "start") {
          if (stream || conversation) return yield* fail("Speech stream already started.");
          if (command.endpointing) {
            const { options, cloud: vendor } = command;
            const started = yield* speech
              .startEndpointingStream(
                options,
                vendor &&
                  ((pcm) =>
                    cloud.transcribe(
                      vendor.provider,
                      new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength),
                      options,
                      vendor.model,
                    )),
              )
              .pipe(Scope.provide(streamScope));
            // Without Silero the client records the utterance itself, so the slot is freed first.
            if (!started) return yield* end({ type: "ready" });
            conversation = started;
            cloudStream = vendor !== undefined;
            yield* send({
              type: "ready",
              endpointing: true,
              ...(cloudStream ? { cloud: true as const } : {}),
            });
            return;
          }
          stream = yield* speech.startStream(command.options).pipe(Scope.provide(streamScope));
          yield* send({ type: "ready" });
          return;
        }
        // After an endpoint the utterance is already being transcribed.
        if (endpointed) return;
        if (conversation) return yield* finished(yield* conversation.finish(command.endSample));
        if (!stream) return yield* fail("Start speech transcription before finishing.");
        yield* finished(yield* stream.finish);
      } else {
        if (data.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES)
          return yield* fail("Speech audio chunk is too large.");
        if (conversation) {
          const events = yield* conversation.feed(data);
          for (const event of events) yield* send(event);
          // Post-endpoint audio is acknowledged and discarded until the transcript closes the socket.
          if (ended) return;
          yield* send({ type: "update", revision: ++acknowledged, text: null });
          if (!cloudStream && events.some((event) => event.type === "endpoint")) {
            endpointed = true;
            unanswered++;
            terminal = yield* transcribeUtterance(conversation).pipe(Effect.forkIn(terminalScope));
          }
          return;
        }
        if (!stream) return yield* fail("Start speech transcription before sending audio.");
        const update = yield* stream.feed(data);
        yield* send({ type: "update", ...update });
      }
    }).pipe(answer);
  };
  const reader = yield* socket.reader;
  const idle = Effect.gen(function* () {
    while (true) {
      const heard = yield* Queue.take(activity).pipe(
        Effect.timeoutOption(SPEECH_SOCKET_IDLE_TIMEOUT),
      );
      if (Option.isNone(heard) && unanswered === 0) return;
    }
  });
  const pending = yield* Queue.bounded<string | Uint8Array>(2);
  yield* Effect.forever(
    Queue.take(pending).pipe(
      Effect.flatMap(receive),
      Effect.andThen(() => {
        unanswered--;
        return Queue.offer(activity, undefined);
      }),
    ),
  ).pipe(Effect.forkScoped);
  // Runs before the processor is interrupted: interrupting waits out stream cleanup in
  // progress on it, and the transport must not wait with it.
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      ended = true;
      return writer.write(new Socket.CloseEvent(1001)).pipe(Effect.ignore);
    }),
  );
  const read = Effect.gen(function* () {
    while (true) {
      const frames = yield* reader.pull;
      unanswered += frames.length;
      yield* Queue.offer(activity, undefined);
      yield* Effect.forEach(frames, (frame) => Queue.offer(pending, frame), {
        discard: true,
      });
    }
  });
  yield* Effect.raceFirst(read, idle).pipe(
    Effect.timeoutOrElse({
      duration: "10 minutes",
      // The socket read loop is already interrupted here; its writer can no longer send.
      orElse: () => Effect.void,
    }),
    Effect.ignore,
  );
});

export const speechStreamRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const speech = yield* SpeechService.SpeechService;
    const cloud = yield* CloudSpeech.CloudSpeech;
    return HttpRouter.add(
      "GET",
      SPEECH_STREAM_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope))
          return HttpServerResponse.empty({ status: 403 });
        const socket = yield* request.upgrade;
        const { sessionId, proofKeyThumbprint } = session.success;
        yield* Effect.raceFirst(
          runSpeechSocket(socket, speech, cloud).pipe(Effect.scoped),
          sessions.awaitInvalidation(sessionId, proofKeyThumbprint).pipe(
            Effect.catchTags({
              SessionCredentialVerificationError: (cause) =>
                Effect.logError("speech socket session check failed", { cause }),
            }),
          ),
        );
        return HttpServerResponse.empty();
      }),
    );
  }),
);
