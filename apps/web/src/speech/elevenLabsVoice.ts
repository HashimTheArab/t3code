import {
  createElevenLabsSource,
  createFallbackSpeechOutput,
  createRenderedSpeechOutput,
  ElevenLabsSpeechError,
  type ElevenLabsSpeechReason,
  type Mp3Decoder,
  PCM_SAMPLE_RATE,
  type SpeechOutput,
} from "@t3tools/client-runtime/voice-conversation";
import { getEnvironmentSpeechStreamUrl } from "@t3tools/client-runtime/voice-input";
import {
  ELEVENLABS_STREAM_PATH,
  type ElevenLabsChoice,
  ElevenLabsError,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { readEnvironment } from "../state/environments";
import { readPreparedConnection } from "../state/session";
import { createPcmPlayer } from "./pcmPlayer";
import { PcmResampler } from "./pcmResampler";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

const MP3 = { codec: "mp3", sampleRate: 44_100, numberOfChannels: 1 } as const; // the relay's format
const MPEG1_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES = {
  3: [44_100, 48_000, 32_000],
  2: [22_050, 24_000, 16_000],
  0: [11_025, 12_000, 8_000],
};

/** Bytes in the Layer III frame whose header starts at `at`, or 0 when none starts there. */
function frameLength(bytes: Uint8Array, at: number) {
  if (bytes[at] !== 0xff || (bytes[at + 1]! & 0xe6) !== 0xe2) return 0;
  const version = (bytes[at + 1]! >> 3) & 3;
  const rate = RATES[version as keyof typeof RATES]?.[(bytes[at + 2]! >> 2) & 3];
  const kbps = (version === 3 ? MPEG1_KBPS : MPEG2_KBPS)[bytes[at + 2]! >> 4];
  if (rate === undefined || !kbps) return 0;
  const padding = (bytes[at + 2]! >> 1) & 1;
  return Math.floor(((version === 3 ? 144 : 72) * kbps * 1000) / rate) + padding;
}

/** Cuts a byte stream into whole mp3 frames, skipping a leading ID3v2 tag and anything unsynced. */
export function createMp3FrameSplitter() {
  let pending = new Uint8Array(0);
  let skip = -1; // bytes of ID3 still to drop; -1 until the stream's start is read
  return (chunk: Uint8Array): Uint8Array[] => {
    const joined = new Uint8Array(pending.length + chunk.length);
    joined.set(pending);
    joined.set(chunk, pending.length);
    let at = 0;
    if (skip < 0) {
      if (joined.length < 10) {
        pending = joined;
        return [];
      }
      const tagged = joined[0] === 0x49 && joined[1] === 0x44 && joined[2] === 0x33; // "ID3"
      const size = ((joined[6]! << 21) | (joined[7]! << 14) | (joined[8]! << 7) | joined[9]!) >>> 0;
      skip = tagged ? 10 + size + (joined[5]! & 0x10 ? 10 : 0) : 0;
    }
    const dropped = Math.min(skip, joined.length);
    skip -= dropped;
    at = dropped;
    const frames: Uint8Array[] = [];
    while (at + 4 <= joined.length) {
      const length = frameLength(joined, at);
      if (length === 0) {
        at += 1;
        continue;
      }
      if (at + length > joined.length) break;
      frames.push(joined.slice(at, at + length));
      at += length;
    }
    pending = joined.slice(at);
    return frames;
  };
}

let mp3Supported: boolean | undefined; // undefined until the first conversation asks

let probe: Promise<boolean> | undefined;

/** Checks once whether this page decodes the relay's mp3; a refusal then fails before any text is sent. */
export function probeMp3Support(): Promise<boolean> {
  probe ??=
    typeof AudioDecoder === "undefined"
      ? Promise.resolve(false)
      : AudioDecoder.isConfigSupported(MP3).then(
          (result) => result.supported === true,
          () => false,
        );
  void probe.then((supported) => (mp3Supported = supported));
  return probe;
}

const toPcm16 = (samples: Float32Array) =>
  Int16Array.from(samples, (sample) => Math.max(-0x8000, Math.min(0x7fff, sample * 0x8000)));

/** WebCodecs' mp3 decoder resampled to the player's rate; throws where this page cannot decode. */
export function createMp3Decoder(output: {
  pcm(samples: Int16Array): void;
  error(): void;
}): Mp3Decoder {
  if (typeof AudioDecoder === "undefined" || mp3Supported === false) {
    throw new Error("This page cannot decode mp3");
  }
  const split = createMp3FrameSplitter();
  let resampler: PcmResampler | null = null;
  let timestamp = 0;
  const decoder = new AudioDecoder({
    output(data) {
      const samples = new Float32Array(data.numberOfFrames);
      data.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
      resampler ??= new PcmResampler(data.sampleRate, PCM_SAMPLE_RATE);
      data.close();
      output.pcm(toPcm16(resampler.push(samples)));
    },
    error: () => output.error(),
  });
  decoder.configure(MP3);
  return {
    decode(bytes) {
      for (const frame of split(bytes)) {
        decoder.decode(new EncodedAudioChunk({ type: "key", timestamp, data: frame }));
        timestamp += (1_152 / MP3.sampleRate) * 1_000_000;
      }
    },
    flush: () => decoder.flush(),
    close() {
      if (decoder.state !== "closed") decoder.close();
    },
  };
}

const isSpeechError = Schema.is(ElevenLabsSpeechError);
const isServerError = Schema.is(ElevenLabsError);

const REASONS: Record<Exclude<ElevenLabsSpeechReason, "off">, string> = {
  "missing-key": msg("{environment} has no ElevenLabs API key."),
  "unreadable-key": msg("The ElevenLabs API key on {environment} could not be read."),
  "rejected-key": msg("ElevenLabs refused the API key on {environment}."),
  "key-changed": msg("The ElevenLabs API key on {environment} changed."),
  quota: msg("The ElevenLabs account is out of quota."),
  "cap-reached": msg("This month's ElevenLabs character cap on {environment} is reached."),
  "usage-unavailable": msg(
    "{environment} cannot read its ElevenLabs usage, so it sends nothing to ElevenLabs.",
  ),
  network: msg("ElevenLabs could not be reached."),
  stalled: msg("ElevenLabs stopped responding."),
  unplayable: msg("This browser cannot play ElevenLabs audio."),
};

/**
 * Why ElevenLabs refused or stopped speaking, or null when this device turned it off. An untyped
 * error is `untyped`: the page's own playback, or a request that never reached the relay.
 */
export function elevenLabsFallbackReason(
  error: unknown,
  environmentId: EnvironmentId,
  untyped: "unplayable" | "network" = "unplayable",
) {
  const reason = isSpeechError(error) || isServerError(error) ? error.reason : untyped;
  if (reason === "off") return null;
  return m(REASONS[reason], { environment: readEnvironment(environmentId)?.label ?? "" });
}

/**
 * Speaks reply text with the chosen ElevenLabs voice through `environmentId`'s relay while
 * `allowed`, and everything else, or anything after a failure, through `device`. `close` also
 * revokes: a segment in flight then falls to `device`.
 */
export function elevenLabsSpeechOutput(input: {
  readonly environmentId: EnvironmentId;
  readonly choice: ElevenLabsChoice;
  readonly device: SpeechOutput;
  allowed(): boolean;
  onFallback(error: unknown): void;
  onFirstAudio?: () => void;
}) {
  void probeMp3Support();
  const source = createElevenLabsSource({
    voiceId: input.choice.voiceId,
    mint: (signal) => {
      const prepared = readPreparedConnection(input.environmentId);
      if (prepared === null) return Promise.reject(new Error("Not connected"));
      return runEnvironmentSpeech(getEnvironmentSpeechStreamUrl(prepared, ELEVENLABS_STREAM_PATH), {
        signal,
      });
    },
    decoder: createMp3Decoder,
    allowed: input.allowed,
    timer: (ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    now: () => performance.now(),
  });
  return createFallbackSpeechOutput({
    rendered: createRenderedSpeechOutput({
      source,
      player: createPcmPlayer(undefined, input.onFirstAudio),
      cue: input.device.cue,
    }),
    device: input.device,
    renders: (voice) => voice.reply === true && input.allowed(),
    onFallback: input.onFallback,
  });
}
