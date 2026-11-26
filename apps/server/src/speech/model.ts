import type { EnvironmentSpeechModel } from "@t3tools/contracts";
import catalog from "./catalog.json" with { type: "json" };

export type SpeechModel = {
  readonly id: string;
  readonly revision: string;
  readonly name: string;
  readonly description: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
  readonly languages: readonly string[];
  readonly accuracy: number;
  readonly speed: number;
  readonly benchmark: NonNullable<EnvironmentSpeechModel["benchmark"]>;
  readonly recommended: boolean;
  readonly supportsStreaming: boolean;
  readonly supportsLanguageDetection: boolean;
  readonly supportsTranslation: boolean;
};

// Scores remain required by the wire schema but are not displayed.
export const SPEECH_MODELS: readonly SpeechModel[] = catalog.models.map((model) => ({
  ...model,
  accuracy: 0,
  speed: 0,
}));

export const DEFAULT_SPEECH_MODEL_ID = "handy-computer/parakeet-unified-en-0.6b-gguf";
export const getSpeechModel = (modelId: string): SpeechModel | undefined =>
  SPEECH_MODELS.find((model) => model.id === modelId);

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
  filename: `phonon-31m-en.${path === "LICENSE" ? "LICENSE.txt" : path}`,
  size,
  sha256,
});

// Synthesized by clients; the environment only downloads, verifies and serves the files.
// Only the 31m English weights are Apache-2.0; Phonon's 40m models are CC BY-NC and stay out.
export const SPEECH_VOICES: readonly SpeechVoice[] = [
  {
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
      // Apache-2.0 4(a): recipients of the files get the licence from the same environment.
      phononFile(
        "LICENSE",
        11_357,
        "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
      ),
    ],
  },
];

export const getSpeechVoice = (voiceId: string): SpeechVoice | undefined =>
  SPEECH_VOICES.find((voice) => voice.id === voiceId);

export { effectiveSpeechLanguage } from "@t3tools/shared/speech";
