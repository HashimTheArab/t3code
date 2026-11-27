import {
  ElevenLabsError,
  type ElevenLabsErrorReason,
  ElevenLabsStreamCommand,
  ElevenLabsStreamEvent,
  ElevenLabsUsage,
  type ElevenLabsVoice,
  ElevenLabsVoiceId,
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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { executeVendorRequest, resolveCloudKey } from "./CloudSpeech.ts";

const DIALOGUE_PATH =
  "/v1/text-to-dialogue/stream-input?model_id=eleven_v4_turbo&output_format=mp3_44100_128";
// Under ElevenLabs' 20 s without text, so the upstream socket never needs a keep-alive; a
// segment that long without activity has stalled.
const IDLE_MS = 15_000;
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
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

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
  const ledgerLock = yield* Semaphore.make(1);

  const current = settings.getSettings.pipe(Effect.catch(() => fail("network")));

  // `fresh` asks a vault again, as before a new upload; a recheck reads what the vault last said.
  const credential = Effect.fn("ElevenLabs.credential")(function* (fresh: boolean) {
    const source = (yield* current).cloudSpeechCredentials.elevenlabs;
    if (!source) return yield* fail("missing-key");
    const key = Option.getOrUndefined(yield* resolveCloudKey(resolver, source, fresh));
    if (!key) return yield* fail("unreadable-key");
    return { source, key } satisfies Credential;
  });
  // A changed setting, or a vault answering differently for the same reference, ends the request.
  const verify = Effect.fn("ElevenLabs.verify")(function* (held: Credential) {
    const now = yield* credential(false);
    if (!sameSource(held.source, now.source) || now.key !== held.key)
      return yield* fail("key-changed");
  });

  const month = DateTime.now.pipe(Effect.map((now) => DateTime.formatIso(now).slice(0, 7)));
  // Months only roll forward: a clock behind the stored month must not reopen a spent one.
  const thisMonth = Effect.gen(function* () {
    const now = yield* month;
    const read = yield* Effect.result(fs.readFileString(usagePath));
    if (Result.isFailure(read) && read.failure.reason._tag === "NotFound")
      return { month: now, characters: 0 };
    const stored = Result.isSuccess(read)
      ? Option.getOrUndefined(decodePersistedUsage(read.success))
      : undefined;
    if (!stored || stored.month > now) return yield* fail("usage-unavailable");
    return { month: now, characters: stored.month === now ? stored.characters : 0 };
  });
  const usage = ledgerLock.withPermits(1)(thisMonth).pipe(Effect.withSpan("ElevenLabs.usage"));
  const cap = current.pipe(Effect.map((value) => value.elevenLabsMonthlyCharacterCap));
  const store = (stored: ElevenLabsUsage) =>
    writeFileStringAtomically({
      filePath: usagePath,
      contents: `${encodePersistedUsage({ version: 1, ...stored })}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch(() => fail("usage-unavailable")),
    );
  /** Durably counts `characters` against this month's cap before any of them is sent. */
  const debit = (characters: number) =>
    ledgerLock.withPermits(1)(
      Effect.gen(function* () {
        const used = yield* thisMonth;
        const total = used.characters + characters;
        if (total > (yield* cap)) return yield* fail("cap-reached");
        yield* store({ month: used.month, characters: total });
        return { month: used.month, characters, total };
      }),
    );
  // A failed refund keeps the charge: the cap errs towards spending less.
  const refund = (debited: { readonly month: string; readonly characters: number }) =>
    ledgerLock
      .withPermits(1)(
        Effect.gen(function* () {
          const used = yield* thisMonth;
          if (used.month !== debited.month) return;
          yield* store({
            month: used.month,
            characters: Math.max(0, used.characters - debited.characters),
          });
        }),
      )
      .pipe(Effect.ignore);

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
    // Mid-segment, any frame from either side or audio the client took is activity. Between
    // segments the deadline runs from the last text sent, as ElevenLabs' own timeout does.
    let lastActivity = yield* Clock.currentTimeMillis;
    let lastInput = lastActivity;
    const touch = Effect.map(Clock.currentTimeMillis, (now) => {
      lastActivity = now;
    });
    // A client that is gone ends the stream; its own reader reports it too.
    const toClient = (chunk: string | Uint8Array) =>
      writer.write(chunk).pipe(Effect.catch(() => Effect.andThen(end("closed"), Effect.never)));
    const send = (event: ElevenLabsStreamEvent) => toClient(encodeEvent(event));
    let voiceId: string | undefined;
    let held: Credential | undefined;
    let upstream: Socket.Writer | undefined;
    let inFlight = false;

    const pump = Effect.fnUntraced(function* (pull: Socket.Reader["pull"]) {
      while (true) {
        const frames = yield* pull;
        for (const frame of frames) {
          const text = typeof frame === "string" ? frame : new TextDecoder().decode(frame);
          const message = Option.getOrUndefined(decodeVendorMessage(text));
          if (!message) return yield* fail("network");
          if (message.error !== undefined && message.error !== null)
            return yield* fail(vendorReason(encodeJson([message.error, message.message])));
          yield* touch;
          if (message.audio) {
            yield* toClient(Buffer.from(message.audio, "base64"));
            // Waiting here stops reading ElevenLabs, whose socket then pauses at its buffer limit.
            yield* drained;
            yield* touch;
          }
          if (message.is_final_audio_for_turn && inFlight) {
            inFlight = false;
            yield* send({ type: "segment-end" });
            // The watchdog may be asleep on a later, mid-segment deadline.
            if ((yield* Clock.currentTimeMillis) - lastInput >= IDLE_MS) return yield* end("idle");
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
      const debited = yield* debit(Array.from(text).length);
      const key = held;
      // The key or the cap may have changed while the count was written or the socket opened.
      const admit = Effect.gen(function* () {
        yield* verify(key);
        if (debited.total > (yield* cap)) return yield* fail("cap-reached");
      });
      const target = yield* Effect.gen(function* () {
        yield* admit;
        if (upstream) return upstream;
        const opened = yield* dial(key.key);
        yield* admit;
        yield* opened.write(encodeJson({ voices: [voiceId] }));
        upstream = opened;
        yield* send({ type: "ready" });
        return opened;
      }).pipe(Effect.onError(() => refund(debited)));
      yield* target.write(encodeJson({ inputs: [{ text, voice_id: voiceId, new_turn: true }] }));
      yield* touch;
      lastInput = lastActivity;
      // Without a flush ElevenLabs holds a short clause until about 40 characters arrive.
      yield* target.write(encodeJson({ flush: true }));
    });

    const receive = Effect.fnUntraced(function* () {
      while (true) {
        const frames = yield* reader.value.pull;
        yield* touch;
        for (const frame of frames) {
          const command =
            typeof frame === "string" ? Option.getOrUndefined(decodeCommand(frame)) : undefined;
          if (!command || inFlight) return yield* end("invalid");
          if (command.type === "start") {
            if (voiceId) return yield* end("invalid");
            voiceId = command.voiceId;
            continue;
          }
          inFlight = true;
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

    // Deadlines only move later, so the watchdog just sleeps until the nearer one.
    const watch = Effect.gen(function* () {
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        const sinceInput = now - lastInput;
        if (!inFlight && sinceInput >= IDLE_MS) return yield* end("idle");
        if (inFlight && now - lastActivity >= IDLE_MS) return yield* end("stalled");
        const from = inFlight && sinceInput >= IDLE_MS ? lastActivity : lastInput;
        yield* Effect.sleep(Duration.millis(from + IDLE_MS - now));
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
