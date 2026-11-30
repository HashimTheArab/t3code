import {
  SPEECH_MAX_OPTIONS_BYTES,
  type SpeechCustomWords,
  type SpeechBenchmarkTier,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import recommendationPolicy from "./speechRecommendationPolicy.json" with { type: "json" };

const decodeOptions = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechTranscriptionOptions));
const encodeOptions = Schema.encodeSync(Schema.fromJsonString(SpeechTranscriptionOptions));

export type SpeechRecommendationRole = "recommended" | "faster" | "accurate";
type RecommendationModel = {
  readonly id: string;
  readonly languages: readonly string[];
  readonly benchmark?: {
    readonly accuracy: Readonly<Record<string, { readonly errorPercent: number }>>;
    readonly secondsPer30s: {
      readonly cpu?: number | null;
      readonly accelerated: number | null;
    };
  };
};

/** Reference accuracy/speed picks; no preference or incomplete measurements get no badge. */
export function recommendSpeechModels(
  models: readonly RecommendationModel[],
  languages: readonly string[],
  tier: SpeechBenchmarkTier | undefined,
) {
  const wanted = [...new Set(languages)];
  const roles = new Map<string, SpeechRecommendationRole>();
  if (wanted.length === 0 || tier === undefined) return roles;
  const policy = recommendationPolicy;
  const scored = models.flatMap((model) => {
    if (!wanted.every((language) => model.languages.includes(language))) return [];
    const errors = wanted.map((language) => model.benchmark?.accuracy[language]?.errorPercent);
    const wait = model.benchmark?.secondsPer30s[tier];
    if (
      wait == null ||
      !Number.isFinite(wait) ||
      wait < 0 ||
      errors.some((error) => error === undefined || !Number.isFinite(error) || error < 0)
    )
      return [];
    const measured = errors as number[];
    const error = Math.exp(
      measured.reduce((sum, value) => sum + Math.log(value), 0) / measured.length,
    );
    return [
      {
        id: model.id,
        error,
        worst: Math.max(...measured),
        wait,
        cost: error + policy.waitWeight * Math.max(0, wait - policy.freeWaitSeconds),
      },
    ];
  });
  if (scored.length === 0) return roles;
  const useful = scored.filter((model) => model.worst < policy.maxLanguageErrorPercent);
  const pool = useful.length ? useful : scored;
  const lowest = (items: typeof scored, score: (item: (typeof scored)[number]) => number) =>
    items.reduce<(typeof scored)[number] | undefined>(
      (best, item) => (best === undefined || score(item) < score(best) ? item : best),
      undefined,
    );
  const withinBudget = pool.filter((model) => model.wait <= policy.overallMaxWaitSeconds);
  const best = (
    useful.length
      ? lowest(withinBudget.length ? withinBudget : pool, (model) => model.cost)
      : lowest(pool, (model) => model.worst + model.error / 1000)
  )!;
  const quicker = pool.filter((model) => model.wait < best.wait);
  const fast = useful.length
    ? (lowest(
        quicker.filter((model) => model.wait <= policy.fastMaxWaitSeconds),
        (model) => model.error,
      ) ?? lowest(quicker, (model) => model.wait + model.error / 1000))
    : undefined;
  const accurate = useful.length
    ? lowest(
        pool.filter(
          (model) => model.error < best.error && model.wait <= policy.accurateMaxWaitSeconds,
        ),
        (model) => model.error,
      )
    : undefined;
  for (const [model, role] of [
    [best, "recommended"],
    [fast, "faster"],
    [accurate, "accurate"],
  ] as const) {
    if (model && !roles.has(model.id)) roles.set(model.id, role);
  }
  return roles;
}

// Only offer explicit hints understood by all cloud APIs; other languages can still be detected.
export const cloudSpeechLanguages = {
  supportsLanguageDetection: true,
  languages:
    "ar bg ca cs da de el en es fa fi fr hi hr hu id it ja ko mk ms nl pl pt ro ru sk sv th tr uk ur vi zh".split(
      " ",
    ),
};

/** Resolve the language the model can produce from the requested language. */
export function effectiveSpeechLanguage(
  model: { readonly languages: readonly string[]; readonly supportsLanguageDetection: boolean },
  intent: string,
): string {
  if (model.languages.length === 1) return model.languages[0]!;
  if (intent !== "auto" && model.languages.includes(intent)) return intent;
  if (model.supportsLanguageDetection) return "auto";
  return model.languages.find((language) => language === "en") ?? model.languages[0] ?? "auto";
}

/** The final byte count can arrive before the download finishes writing to disk. */
export function speechModelDownloadPercent(downloaded: number, size: number) {
  return Math.min(99, Math.floor((downloaded * 100) / size));
}

/**
 * The model first-run setup offers: the selected one, else the benchmark pick, else any that the
 * server would really transcribe the person's language with. Without a language hint,
 * offer only the selected model, without a recommendation.
 */
export function chooseSetupSpeechModel<
  Model extends RecommendationModel & {
    readonly supportsLanguageDetection: boolean;
  },
>(
  models: readonly Model[],
  input: {
    readonly selectedModelId: string;
    readonly intent: string;
    readonly preferred: readonly string[];
    readonly benchmarkTier: SpeechBenchmarkTier | undefined;
  },
) {
  if (input.intent === "auto" && input.preferred.length === 0) {
    const model = models.find(({ id }) => id === input.selectedModelId);
    return model && { model, language: null, recommended: false };
  }
  for (const language of input.intent === "auto" ? input.preferred : [input.intent]) {
    const capable = models.filter((model) => {
      const effective = effectiveSpeechLanguage(model, input.intent);
      return effective === language || (effective === "auto" && model.languages.includes(language));
    });
    const recommendedId = recommendSpeechModels(capable, [language], input.benchmarkTier)
      .keys()
      .next().value;
    const model =
      capable.find(({ id }) => id === input.selectedModelId) ??
      capable.find(({ id }) => id === recommendedId) ??
      capable[0];
    if (model) return { model, language, recommended: model.id === recommendedId };
  }
  return undefined;
}

const vocabularyKey = (value: string) => value.trim().normalize("NFC").toLocaleLowerCase();

/** Hints first, so they survive the 100-term cap that cloud providers such as xAI enforce. */
export const speechRecognitionWords = (
  hints: readonly string[] | undefined,
  terms: readonly string[],
): string[] => [...(hints ?? []), ...terms].slice(0, 100);

/**
 * How a recording treats the project's dictionary and name: `share` also sends them to a cloud
 * vendor, `private` keeps them on the host, `withhold` leaves them out of the request (a server
 * that would send every term to its vendor).
 */
export type ProjectVocabularySharing = "share" | "private" | "withhold";

/**
 * Project spellings win over personal ones. The cue and the project name only steer
 * recognition, so they travel apart from the dictionary. `dictionary` keeps the project's words
 * for host-side cleanup whatever reaches transcription.
 */
export function resolveSpeechVocabulary(input: {
  readonly personal: SpeechCustomWords;
  readonly project: SpeechCustomWords;
  readonly cue?: string | undefined;
  readonly projectName?: string | null | undefined;
  readonly sharing: ProjectVocabularySharing;
}) {
  const merge = (project: SpeechCustomWords) => {
    const seen = new Set<string>();
    return [
      ...project.map((entry) => ({ entry, personal: false })),
      ...input.personal.map((entry) => ({ entry, personal: true })),
    ]
      .flatMap(({ entry: { term, aliases }, personal }) => {
        if (seen.has(vocabularyKey(term))) return [];
        seen.add(vocabularyKey(term));
        const uniqueAliases = aliases.filter((alias) => {
          if (seen.has(vocabularyKey(alias))) return false;
          seen.add(vocabularyKey(alias));
          return true;
        });
        return [{ entry: { term, aliases: uniqueAliases }, personal }];
      })
      .slice(0, 100);
  };
  const dictionary = merge(input.project).map(({ entry }) => entry);
  const sent = input.sharing === "withhold" ? merge([]) : merge(input.project);
  const known = new Set(
    sent.flatMap(({ entry: { term, aliases } }) => [term, ...aliases].map(vocabularyKey)),
  );
  // A hint that is already a dictionary entry keeps that entry and its aliases in place.
  const hint = (raw: string | null | undefined) => {
    const term = (raw ?? "").replace(/\s+/g, " ").trim();
    if (term.length === 0 || term.length > 50 || known.has(vocabularyKey(term))) return [];
    known.add(vocabularyKey(term));
    return [term];
  };
  const cue = hint(input.cue);
  const name = input.sharing === "withhold" ? [] : hint(input.projectName);
  const shared = input.sharing === "share";
  const speechHints = [...cue, ...name];
  return {
    dictionary,
    /** The recording's `SpeechTranscriptionOptions` vocabulary fields. */
    transcription: {
      speechCustomWords: sent.map(({ entry }) => entry),
      ...(speechHints.length > 0 ? { speechHints } : {}),
      speechKeyterms: speechRecognitionWords(
        shared ? speechHints : cue,
        sent.flatMap(({ entry, personal }) => (shared || personal ? [entry.term] : [])),
      ),
    },
  };
}

/** Binary requests contain a four-byte JSON length, UTF-8 options, then unencoded PCM. */
export function encodeSpeechPcmRequest(
  pcm: Uint8Array,
  options: SpeechTranscriptionOptions,
): Uint8Array<ArrayBuffer> {
  const metadata = new TextEncoder().encode(encodeOptions(options));
  if (metadata.byteLength > SPEECH_MAX_OPTIONS_BYTES)
    throw new Error("Speech options are too large.");
  const body = new Uint8Array(4 + metadata.byteLength + pcm.byteLength);
  new DataView(body.buffer).setUint32(0, metadata.byteLength, true);
  body.set(metadata, 4);
  body.set(pcm, 4 + metadata.byteLength);
  return body;
}

export function decodeSpeechPcmRequest(body: Uint8Array) {
  if (body.byteLength < 4) throw new Error("Missing speech options.");
  const length = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true);
  if (length > SPEECH_MAX_OPTIONS_BYTES || 4 + length >= body.byteLength)
    throw new Error("Invalid speech options length.");
  const options = decodeOptions(
    new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(4, 4 + length)),
  );
  return { pcm: body.subarray(4 + length), options };
}

/** `path` is the file in the repository; `filename` is the local name, prefixed so files cannot collide. */
export type SpeechVoiceFile = {
  readonly id: string;
  readonly revision: string;
  readonly path: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
};

export type SpeechVoice = {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly license: string;
  readonly languages: readonly string[];
  readonly files: readonly SpeechVoiceFile[];
};

const PHONON_ID = "gradium/phonon-31m-en";
const PHONON_REVISION = "8f7a37c94a4c58b04c8287300c53f11d2e208eae";
const phononFile = (path: string, size: number, sha256: string): SpeechVoiceFile => ({
  id: PHONON_ID,
  revision: PHONON_REVISION,
  path,
  filename: `phonon-31m-en.${path}`,
  size,
  sha256,
});

// The one release the environment serves and the renderer verifies before loading.
// Only the 31m English weights are Apache-2.0; Phonon's 40m models are CC BY-NC and stay out.
export const PHONON_VOICE: SpeechVoice = {
  id: PHONON_ID,
  name: "Phonon English",
  description: "Natural English voice that runs on your device",
  license: "Apache-2.0",
  languages: ["en"],
  files: [
    phononFile(
      "model.q8.gguf",
      64_512_352,
      "a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae",
    ),
    phononFile(
      "tokenizer.json",
      277_967,
      "691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936",
    ),
    phononFile(
      "config.json",
      4_634,
      "b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85",
    ),
    phononFile(
      "default-voice.safetensors",
      256_136,
      "dc537478eaadc1a5257fcda2e3501ab81e14c111a5d95a5838f350db2afd0f1a",
    ),
  ],
};

// Smart Turn v3.2 by Daily (pipecat-ai/smart-turn), BSD-2-Clause; acquired and verified by the model
// store, and run by the release checks on packaged builds.
export const SMART_TURN = {
  id: "pipecat-ai/smart-turn-v3",
  revision: "f766f81d3cfdf7737ac64aad813d91bbfd56bf93",
  filename: "smart-turn-v3.2-cpu.onnx",
  size: 8_679_182,
  sha256: "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f",
};
