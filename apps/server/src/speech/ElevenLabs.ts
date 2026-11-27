import {
  ElevenLabsError,
  type ElevenLabsErrorReason,
  ElevenLabsStreamCommand,
  ElevenLabsStreamEvent,
  ElevenLabsUsage,
  type ElevenLabsVoice,
  ElevenLabsVoiceId,
  isSecretReference,
  NonNegativeInt,
  SettingsSecretValue,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as ServerConfig from "../config.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { executeVendorRequest, isApiKey } from "./CloudSpeech.ts";

const DIALOGUE_PATH =
  "/v1/text-to-dialogue/stream-input?model_id=eleven_v4_turbo&output_format=mp3_44100_128";
const READY: ElevenLabsStreamEvent = {
  type: "ready",
  codec: "mp3",
  sampleRate: 44_100,
  channels: 1,
};
// Slots are refused, never taken over, so a second client cannot cut off the first one's reply.
const MAX_STREAMS = 3;
// Under ElevenLabs' 20 s, so the upstream socket never needs a keep-alive.
const IDLE_MS = 15_000;
// Neither ElevenLabs nor the client's socket moved within an active segment.
const PROGRESS_MS = 10_000;
const SEGMENT_DEADLINE_MS = 180_000;
const VOICE_PAGES = 10;
const USAGE_FILE = "elevenlabs-usage.json";

const fail = (reason: ElevenLabsErrorReason) => Effect.fail(new ElevenLabsError({ reason }));
const sameSource = Schema.toEquivalence(SettingsSecretValue);
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(ElevenLabsStreamCommand));
const isVoiceId = Schema.is(ElevenLabsVoiceId);

const VendorDetail = Schema.Struct({
  detail: Schema.Struct({
    code: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(Schema.String),
  }),
});
const decodeVendorDetail = Schema.decodeUnknownOption(Schema.fromJsonString(VendorDetail));

/** The reason for a refused HTTP request or socket handshake. */
function statusReason(status: number, body: string): ElevenLabsErrorReason {
  if (status === 401) {
    const detail = Option.getOrUndefined(decodeVendorDetail(body))?.detail;
    return detail?.code === "quota_exceeded" || detail?.status === "quota_exceeded"
      ? "quota"
      : "rejected-key";
  }
  if (status === 403) return "rejected-key";
  if (status === 402 || status === 429) return "quota";
  return "network";
}

/** The reason for an error message or close reason inside an open socket. */
function vendorReason(text: string): ElevenLabsErrorReason {
  if (/quota|credit/i.test(text)) return "quota";
  if (/auth|api[ _-]?key|permission/i.test(text)) return "rejected-key";
  return "network";
}

const VoicesPage = Schema.Struct({
  voices: Schema.Array(
    Schema.Struct({
      voice_id: Schema.String,
      name: Schema.String,
      labels: Schema.optionalKey(
        Schema.NullOr(Schema.Struct({ language: Schema.optionalKey(Schema.String) })),
      ),
      verified_languages: Schema.optionalKey(
        Schema.NullOr(Schema.Array(Schema.Struct({ language: Schema.String }))),
      ),
    }),
  ),
  has_more: Schema.optionalKey(Schema.Boolean),
  next_page_token: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const VendorMessage = Schema.Struct({
  audio: Schema.optionalKey(Schema.NullOr(Schema.String)),
  is_final_audio_for_turn: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  is_final: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  error: Schema.optionalKey(Schema.Unknown),
  message: Schema.optionalKey(Schema.Unknown),
});
const decodeVendorMessage = Schema.decodeUnknownOption(Schema.fromJsonString(VendorMessage));

const PersistedUsage = Schema.Struct({
  version: Schema.Literal(1),
  month: ElevenLabsUsage.fields.month,
  characters: NonNegativeInt,
});
const decodePersistedUsage = Schema.decodeUnknownOption(Schema.fromJsonString(PersistedUsage));
const encodePersistedUsage = Schema.encodeSync(Schema.fromJsonString(PersistedUsage));
const encodeEvent = Schema.encodeSync(Schema.fromJsonString(ElevenLabsStreamEvent));
const VendorRequest = Schema.Union([
  Schema.Struct({ voices: Schema.Array(Schema.String) }),
  Schema.Struct({
    inputs: Schema.Array(
      Schema.Struct({ text: Schema.String, voice_id: Schema.String, new_turn: Schema.Boolean }),
    ),
  }),
  Schema.Struct({ flush: Schema.Literal(true) }),
]);
const encodeVendorRequest = Schema.encodeSync(Schema.fromJsonString(VendorRequest));
const encodeUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

type Credential = { readonly source: SettingsSecretValue; readonly key: string };
type Ending = ElevenLabsErrorReason | "closed" | "idle" | "invalid";

/** A `ws` client whose refused handshake leaves its status and body for the caller. */
const handshakeConstructor =
  (refusal: { status?: number; body?: string }): Socket.WebSocketConstructor["Service"] =>
  (url, options) => {
    const headers = typeof options === "object" && !Array.isArray(options) ? options.headers : {};
    const socket = new NodeWS.WebSocket(url, { headers, maxPayload: 4 << 20 });
    // Effect stops listening before closing a socket that is still connecting.
    socket.on("error", () => undefined);
    socket.on("unexpected-response", (_request, response) => {
      refusal.status = response.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        if (size < 4096) chunks.push(chunk);
        size += chunk.length;
      });
      response.on("end", () => {
        refusal.body = Buffer.concat(chunks).toString("utf8");
        socket.close();
      });
      response.on("error", () => socket.close());
    });
    return socket;
  };

export class ElevenLabs extends Context.Service<
  ElevenLabs,
  {
    readonly usage: Effect.Effect<ElevenLabsUsage, ElevenLabsError>;
    readonly voices: Effect.Effect<ReadonlyArray<ElevenLabsVoice>, ElevenLabsError>;
    /**
     * Relays one reply until the client closes, idles or fails. `drained` waits until the
     * client's socket has room for more audio.
     */
    readonly relay: (
      client: Socket.Socket,
      drained: Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/speech/ElevenLabs") {}

export const make = Effect.fn("ElevenLabs.make")(function* (
  origins: { readonly api: string; readonly socket: string } = {
    api: "https://api.elevenlabs.io",
    socket: "wss://api.elevenlabs.io",
  },
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const execute = executeVendorRequest(yield* HttpClient.HttpClient);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const usagePath = path.join(stateDir, USAGE_FILE);
  const slots = yield* Semaphore.make(MAX_STREAMS);
  const ledgerLock = yield* Semaphore.make(1);

  const current = settings.getSettings.pipe(Effect.catch(() => fail("network")));

  // `fresh` asks a vault again, as before a new upload; a recheck reads what the vault last said.
  const credential = Effect.fn("ElevenLabs.credential")(function* (fresh: boolean) {
    const source = (yield* current).cloudSpeechCredentials.elevenlabs;
    if (!source) return yield* fail("missing-key");
    if (fresh && isSecretReference(source)) yield* resolver.invalidate([source]);
    const key = yield* requireSettingsSecret(resolver, source).pipe(
      Effect.catch(() => fail("unreadable-key")),
    );
    if (!isApiKey(key)) return yield* fail("unreadable-key");
    return { source, key } satisfies Credential;
  });
  // A changed setting, or a vault answering differently for the same reference, ends the request.
  const verify = Effect.fn("ElevenLabs.verify")(function* (held: Credential) {
    const now = yield* credential(false);
    if (!sameSource(held.source, now.source) || now.key !== held.key)
      return yield* fail("key-changed");
  });

  // Undefined until read; null when no file exists. Only a durable write changes it.
  let ledger: { month: string; characters: number } | null | "unavailable" | undefined;
  const month = DateTime.now.pipe(Effect.map((now) => DateTime.formatIso(now).slice(0, 7)));
  const load = Effect.gen(function* () {
    if (ledger !== undefined && ledger !== "unavailable") return ledger;
    const read = yield* Effect.result(fs.readFileString(usagePath));
    if (Result.isFailure(read) && read.failure.reason._tag === "NotFound") return (ledger = null);
    const decoded = Result.isSuccess(read) ? decodePersistedUsage(read.success) : Option.none();
    if (Option.isSome(decoded)) return (ledger = decoded.value);
    if (ledger !== "unavailable")
      yield* Effect.logWarning("ElevenLabs usage file is unreadable; paid speech is paused");
    return (ledger = "unavailable");
  });
  // Months only roll forward: a clock behind the stored month must not reopen a spent one.
  const thisMonth = Effect.gen(function* () {
    const stored = yield* load;
    if (stored === "unavailable") return yield* fail("usage-unavailable");
    const now = yield* month;
    if (stored && stored.month > now) return yield* fail("usage-unavailable");
    return { month: now, characters: stored?.month === now ? stored.characters : 0 };
  });
  const usage = ledgerLock.withPermits(1)(thisMonth).pipe(Effect.withSpan("ElevenLabs.usage"));
  const cap = current.pipe(Effect.map((value) => value.elevenLabsMonthlyCharacterCap));
  /** Durably counts `characters` against this month's cap before any of them is sent. */
  const debit = (characters: number) =>
    ledgerLock.withPermits(1)(
      Effect.gen(function* () {
        const used = yield* thisMonth;
        const total = used.characters + characters;
        if (total > (yield* cap)) return yield* fail("cap-reached");
        const next = { month: used.month, characters: total };
        yield* writeFileStringAtomically({
          filePath: usagePath,
          contents: `${encodePersistedUsage({ version: 1, ...next })}\n`,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.catch(() => fail("usage-unavailable")),
        );
        ledger = next;
        return total;
      }),
    );

  const voices = Effect.gen(function* () {
    const held = yield* credential(true);
    const found: ElevenLabsVoice[] = [];
    let token: string | undefined;
    for (let page = 0; page < VOICE_PAGES; page++) {
      const url = new URL("/v2/voices", origins.api);
      url.searchParams.set("page_size", "100");
      if (token) url.searchParams.set("next_page_token", token);
      const response = yield* execute(
        HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("xi-api-key", held.key)),
      ).pipe(Effect.catch(() => fail("network")));
      if (response.status < 200 || response.status >= 300) {
        const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        return yield* fail(statusReason(response.status, body));
      }
      const body = yield* HttpClientResponse.schemaBodyJson(VoicesPage)(response).pipe(
        Effect.catch(() => fail("network")),
      );
      for (const voice of body.voices) {
        if (!isVoiceId(voice.voice_id)) continue;
        const language = voice.labels?.language || voice.verified_languages?.[0]?.language;
        found.push({ id: voice.voice_id, name: voice.name, ...(language ? { language } : {}) });
      }
      if (!body.has_more || !body.next_page_token) break;
      token = body.next_page_token;
    }
    // A key changed or cleared while a page was pending must not publish that account's voices.
    yield* verify(held);
    return found;
  }).pipe(
    Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => fail("network") }),
    Effect.withSpan("ElevenLabs.voices"),
  );

  const relay = Effect.fn("ElevenLabs.relay")(function* (
    client: Socket.Socket,
    drained: Effect.Effect<void>,
  ) {
    const writer = yield* client.writer;
    const reader = yield* client.reader.pipe(Effect.option);
    if (Option.isNone(reader)) return;
    // Closed first on every ending, so nothing reaches ElevenLabs once the outcome is known.
    const work = yield* Scope.fork(yield* Scope.Scope);
    const outcome = yield* Deferred.make<Ending>();
    const end = (ending: Ending) => Deferred.succeed(outcome, ending).pipe(Effect.asVoid);
    // Deadlines run from these instants, so the watchdog's own timing never moves them.
    let lastActivity = yield* Clock.currentTimeMillis;
    let lastProgress = lastActivity;
    const wake = yield* Queue.sliding<void>(1);
    const poke = Queue.offer(wake, undefined).pipe(Effect.asVoid);
    const progressed = Effect.map(Clock.currentTimeMillis, (now) => {
      lastProgress = now;
    });
    // A client that is gone ends the stream; its own reader reports it too.
    const toClient = (chunk: string | Uint8Array) =>
      writer.write(chunk).pipe(Effect.catch(() => Effect.andThen(end("closed"), Effect.never)));
    const send = (event: ElevenLabsStreamEvent) => toClient(encodeEvent(event));
    let voiceId: string | undefined;
    let held: Credential | undefined;
    let upstream: Socket.Writer | undefined;
    // `speaking` once the text is on its way; admission has only the segment deadline.
    let inFlight: { id: number; deadline: number; speaking: boolean } | undefined;

    const pump = Effect.fnUntraced(function* (pull: Socket.Reader["pull"]) {
      while (true) {
        const frames = yield* pull;
        for (const frame of frames) {
          const text = typeof frame === "string" ? frame : new TextDecoder().decode(frame);
          const message = Option.getOrUndefined(decodeVendorMessage(text));
          if (!message) return yield* fail("network");
          if (message.error !== undefined && message.error !== null)
            return yield* fail(vendorReason(encodeUnknown([message.error, message.message])));
          yield* progressed;
          if (message.audio) {
            yield* toClient(Buffer.from(message.audio, "base64"));
            // Waiting here stops reading ElevenLabs, whose socket then pauses at its buffer limit.
            yield* drained;
            yield* progressed;
          }
          if (message.is_final_audio_for_turn && inFlight?.speaking) {
            const { id } = inFlight;
            inFlight = undefined;
            lastActivity = yield* Clock.currentTimeMillis;
            yield* poke;
            yield* send({ type: "segment-end", id });
          }
          // Nothing asks ElevenLabs to finish, so a final frame means it ended the stream itself.
          if (message.is_final) return yield* fail("network");
        }
      }
    });

    const dial = Effect.fnUntraced(function* (key: string) {
      const refusal: { status?: number; body?: string } = {};
      const socket = yield* Socket.makeWebSocket(`${origins.socket}${DIALOGUE_PATH}`, {
        openTimeout: "10 seconds",
        headers: { "xi-api-key": key },
      }).pipe(Effect.provideService(Socket.WebSocketConstructor, handshakeConstructor(refusal)));
      const opened = yield* socket.reader.pipe(
        Effect.catch(() =>
          fail(
            refusal.status === undefined
              ? "network"
              : statusReason(refusal.status, refusal.body ?? ""),
          ),
        ),
        Scope.provide(work),
      );
      yield* opened.pull.pipe(
        pump,
        Effect.catchTags({
          SocketError: ({ reason }) =>
            end(
              reason._tag === "SocketCloseError" && reason.closeReason
                ? vendorReason(reason.closeReason)
                : "network",
            ),
          ElevenLabsError: (error) => end(error.reason),
        }),
        Effect.forkIn(work),
      );
      return yield* socket.writer.pipe(Scope.provide(work));
    });

    const speak = Effect.fnUntraced(function* (text: string) {
      if (!voiceId) return yield* end("invalid");
      if (held) yield* verify(held);
      else held = yield* credential(true);
      if (!upstream) {
        const free = yield* slots.takeIfAvailable(1);
        if (!free) return yield* fail("busy");
        yield* Scope.addFinalizer(work, slots.release(1));
      }
      const total = yield* debit(Array.from(text).length);
      // The key or the cap may have changed while the count was written.
      yield* verify(held);
      if (total > (yield* cap)) return yield* fail("cap-reached");
      if (!upstream) {
        const opened = yield* dial(held.key);
        yield* verify(held);
        yield* opened.write(encodeVendorRequest({ voices: [voiceId] }));
        upstream = opened;
        yield* send(READY);
      }
      if (inFlight) inFlight.speaking = true;
      yield* progressed;
      yield* poke;
      yield* upstream.write(
        encodeVendorRequest({ inputs: [{ text, voice_id: voiceId, new_turn: true }] }),
      );
      // Without a flush ElevenLabs holds a short clause until about 40 characters arrive.
      yield* upstream.write(encodeVendorRequest({ flush: true }));
    });

    const receive = Effect.fnUntraced(function* () {
      while (true) {
        const frames = yield* reader.value.pull;
        lastActivity = yield* Clock.currentTimeMillis;
        yield* poke;
        for (const frame of frames) {
          const command =
            typeof frame === "string" ? Option.getOrUndefined(decodeCommand(frame)) : undefined;
          if (!command || inFlight) return yield* end("invalid");
          if (command.type === "start") {
            if (voiceId) return yield* end("invalid");
            voiceId = command.voiceId;
            continue;
          }
          inFlight = {
            id: command.id,
            deadline: lastActivity + SEGMENT_DEADLINE_MS,
            speaking: false,
          };
          yield* speak(command.text).pipe(
            Effect.catchTags({
              ElevenLabsError: (error) => end(error.reason),
              SocketError: () => end("network"),
            }),
            Effect.forkIn(work),
          );
        }
      }
    });

    // Idle applies between segments only; a segment in flight has progress and completion limits.
    const watch = Effect.gen(function* () {
      while (true) {
        const segment = inFlight;
        const due = !segment
          ? lastActivity + IDLE_MS
          : segment.speaking
            ? Math.min(lastProgress + PROGRESS_MS, segment.deadline)
            : segment.deadline;
        const now = yield* Clock.currentTimeMillis;
        if (now >= due) return yield* end(segment ? "stalled" : "idle");
        yield* Queue.take(wake).pipe(Effect.timeoutOption(Duration.millis(due - now)));
      }
    });

    yield* receive().pipe(
      Effect.catch(() => end("closed")),
      Effect.forkIn(work),
    );
    yield* watch.pipe(Effect.forkIn(work));
    const ending = yield* Deferred.await(outcome);
    yield* Scope.close(work, Exit.void);
    if (ending === "closed") return;
    if (ending !== "idle" && ending !== "invalid")
      yield* writer.write(encodeEvent({ type: "error", reason: ending })).pipe(Effect.ignore);
    yield* writer.write(new Socket.CloseEvent(ending === "idle" ? 1000 : 1008)).pipe(Effect.ignore);
  });

  return ElevenLabs.of({ usage, voices, relay });
});

export const layer = Layer.effect(ElevenLabs, make());
