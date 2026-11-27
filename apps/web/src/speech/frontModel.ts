import {
  FRONT_MODEL_SUBSCRIPTION_ORIGINS,
  type FrontModelRuntimeSelection,
  type ProviderInstanceId,
  type ServerProvider,
  type TextGeneratorConfig,
  type VoiceSessionClientMessage,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { useLocalStorage, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { m, type MessageResolver } from "../i18n/messages";
import { textGeneratorDisplayName } from "../textGenerators";

/** A model a conversation's front model can run on, and where it sends the user's words. */
export interface FrontModelRuntime {
  readonly selection: FrontModelRuntimeSelection;
  readonly key: string; // `frontModelKey`
  readonly label: string;
  readonly destination: string; // the origin consent is recorded for
  /** `plan`: the user's subscription limits; `key`: billed to an API key. */
  readonly billing: "plan" | "key";
  readonly unavailable?: true; // the saved choice, no longer offered here
}

export const frontModelKey = (selection: FrontModelRuntimeSelection) =>
  JSON.stringify([
    selection.kind,
    selection.instanceId,
    selection.kind === "textGenerator" ? selection.model : null,
  ]);

const subscriptionOrigin = (driver: string): string | undefined =>
  Object.hasOwn(FRONT_MODEL_SUBSCRIPTION_ORIGINS, driver)
    ? FRONT_MODEL_SUBSCRIPTION_ORIGINS[driver as keyof typeof FRONT_MODEL_SUBSCRIPTION_ORIGINS]
    : undefined;

// Fast models answer within a second; the server's own key test picks the same way. Model lists
// name no capabilities, so names that cannot chat are skipped.
const QUICK_MODEL = /haiku|mini|flash|nano/i;
const NOT_CHAT = /transcribe|whisper|tts|embed|moderation|image|dall-e|realtime/i;

/**
 * The runtimes an environment offers: its signed-in Claude and Codex instances, then its enabled
 * text generators on their quickest listed chat model. A `chosen` selection not among them comes
 * last, marked unavailable. The server still checks policy and the thread's project at every start.
 */
export function frontModelRuntimes(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly textGenerators: Readonly<Record<string, TextGeneratorConfig>>;
  readonly generatorModels: ReadonlyMap<string, ReadonlyArray<string>>; // once listed
  readonly chosen?: FrontModelRuntimeSelection | null; // the saved one
  readonly resolve?: MessageResolver;
}): ReadonlyArray<FrontModelRuntime> {
  const resolve = input.resolve ?? m;
  const subscriptions = input.providers.flatMap((provider): FrontModelRuntime[] => {
    const destination = subscriptionOrigin(provider.driver);
    if (
      destination === undefined ||
      !provider.enabled ||
      !provider.installed ||
      provider.auth.status !== "authenticated"
    ) {
      return [];
    }
    const selection = { kind: "providerInstance", instanceId: provider.instanceId } as const;
    return [
      {
        selection,
        key: frontModelKey(selection),
        label: provider.displayName ?? (provider.driver === "codex" ? "Codex" : "Claude"),
        destination,
        billing: "plan",
      },
    ];
  });
  const generators = Object.entries(input.textGenerators).flatMap(
    ([id, config]): FrontModelRuntime[] => {
      const destination = URL.parse(config.baseUrl)?.origin;
      const models = (input.generatorModels.get(id) ?? []).filter((name) => !NOT_CHAT.test(name));
      const model = models.find((candidate) => QUICK_MODEL.test(candidate)) ?? models[0];
      if (!config.enabled || destination === undefined || model === undefined) return [];
      const selection = {
        kind: "textGenerator",
        instanceId: id as ProviderInstanceId,
        model,
      } as const;
      return [
        {
          selection,
          key: frontModelKey(selection),
          label: `${textGeneratorDisplayName(config, resolve)} · ${model}`,
          destination,
          billing: "key",
        },
      ];
    },
  );
  const offered = [...subscriptions, ...generators];
  const { chosen } = input;
  if (
    chosen === undefined ||
    chosen === null ||
    offered.some(({ key }) => key === frontModelKey(chosen))
  )
    return offered;
  // Still where a conversation sends the user's words, so it stays visible and clearable.
  const provider = input.providers.find(({ instanceId }) => instanceId === chosen.instanceId);
  const config =
    chosen.kind === "textGenerator" ? input.textGenerators[chosen.instanceId] : undefined;
  const destination =
    chosen.kind === "textGenerator"
      ? config === undefined
        ? undefined
        : URL.parse(config.baseUrl)?.origin
      : subscriptionOrigin(provider?.driver ?? chosen.instanceId);
  const name =
    chosen.kind === "textGenerator"
      ? `${config === undefined ? chosen.instanceId : textGeneratorDisplayName(config, resolve)} · ${chosen.model}`
      : (provider?.displayName ?? chosen.instanceId);
  return [
    ...offered,
    {
      selection: chosen,
      key: frontModelKey(chosen),
      label: name,
      destination: destination ?? chosen.instanceId,
      billing: chosen.kind === "textGenerator" ? "key" : "plan",
      unavailable: true,
    },
  ];
}

export const destinationHost = (origin: string) => URL.parse(origin)?.host ?? origin;

// Per-turn timings on this device, newest last: `model` from the hand-off to the first clause,
// `response` from the end of speech to the first audio, or in direct relay to the send.
const TURNS_KEPT = 20;
const VOICE_TURNS_KEY = "t3code:voice-turns:v1";
const VoiceTurn = Schema.Struct({
  model: Schema.optionalKey(Schema.Finite),
  response: Schema.optionalKey(Schema.Finite),
});
type VoiceTurn = typeof VoiceTurn.Type;
const VoiceTurns = Schema.Record(Schema.String, Schema.Array(VoiceTurn));

/** The key direct-relay turns are kept under; front-model turns use `frontModelKey`. */
export const DIRECT_RELAY_TURNS = "direct";

export function recordVoiceTurn(key: string, turn: VoiceTurn) {
  if (turn.model === undefined && turn.response === undefined) return;
  writeLocalStorageValue(
    VOICE_TURNS_KEY,
    (all) => ({ ...all, [key]: [...(all[key] ?? []), turn].slice(-TURNS_KEPT) }),
    {},
    VoiceTurns,
  );
}

/** Records a front-model turn from the trace the controller sends. */
export function recordTrace(key: string, message: VoiceSessionClientMessage) {
  if (message.type !== "trace") return;
  const { transcriptMs, firstClauseMs, firstAudioMs } = message;
  recordVoiceTurn(key, {
    ...(transcriptMs === undefined || firstClauseMs === undefined
      ? {}
      : { model: firstClauseMs - transcriptMs }),
    ...(firstAudioMs === undefined ? {} : { response: firstAudioMs }),
  });
}

export interface TypicalTime {
  readonly ms: number; // the median
  readonly turns: number;
}

/** The median of the turns that measured `field`, or null before any did. */
export function typicalTime(
  turns: ReadonlyArray<VoiceTurn> | undefined,
  field: keyof VoiceTurn,
): TypicalTime | null {
  const values = (turns ?? [])
    .flatMap((turn) => (turn[field] === undefined ? [] : [turn[field]]))
    .toSorted((a, b) => a - b);
  if (values.length === 0) return null;
  const middle = Math.floor(values.length / 2);
  const ms =
    values.length % 2 === 1 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
  return { ms, turns: values.length };
}

/** This device's recorded turns, by runtime key and `DIRECT_RELAY_TURNS`. */
export function useVoiceTurns(): Readonly<Record<string, ReadonlyArray<VoiceTurn>>> {
  return useLocalStorage(VOICE_TURNS_KEY, {}, VoiceTurns)[0];
}

/** A front model is recommended only once it reaches its first words this fast here. */
export const FRONT_MODEL_RECOMMENDED_MS = 900;
