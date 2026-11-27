import { useAtomValue } from "@effect/atom-react";
import type { FrontModelReason } from "@t3tools/client-runtime/voice-conversation";
import type {
  EnvironmentId,
  FrontModelEligibility,
  FrontModelRouteKind,
  FrontModelRuntimeSelection,
  FrontModelUnavailable,
  ServerProvider,
  TextGeneratorConfig,
  VoiceSessionClientMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { useLocalStorage, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { m, type MessageResolver } from "../i18n/messages";
import { serverEnvironment } from "../state/server";
import { textGeneratorDisplayName, textGeneratorRefreshAtom } from "../textGenerators";

/** A runtime row in Settings: offered, refused with the server's reason, or a saved choice now gone. */
export interface FrontModelRuntime {
  readonly key: string; // `frontModelKey` of its selection, or of its instance when refused
  readonly name: string; // the instance or generator name, a generator's model appended
  /** Eligible rows and a saved choice; a refused row has none to choose. */
  readonly selection: FrontModelRuntimeSelection | null;
  /** The server's origin for this runtime; null when it would send nowhere now. */
  readonly destination: string | null;
  readonly route: FrontModelRouteKind | null;
  readonly refused?: FrontModelUnavailable; // listed, disabled, with this reason
  readonly missing?: true; // the saved choice, no longer listed
}

export const frontModelKey = (selection: {
  readonly kind: FrontModelRuntimeSelection["kind"];
  readonly instanceId: string;
  readonly model?: string;
}) => JSON.stringify([selection.kind, selection.instanceId, selection.model ?? null]);

/**
 * Settings' runtimes from the server's eligibility `rows`: eligible ones first, then refused
 * ones with their reason, then a `chosen` selection no eligible row runs, marked missing.
 * Rows that are only off or gone are left out.
 */
export function frontModelRuntimes(input: {
  readonly rows: ReadonlyArray<FrontModelEligibility>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly textGenerators: Readonly<Record<string, TextGeneratorConfig>>;
  readonly chosen?: FrontModelRuntimeSelection | null; // the saved one
  readonly resolve?: MessageResolver;
}): ReadonlyArray<FrontModelRuntime> {
  const resolve = input.resolve ?? m;
  const nameOf = (kind: FrontModelRuntimeSelection["kind"], instanceId: string) => {
    if (kind === "textGenerator") {
      const config = input.textGenerators[instanceId];
      return config === undefined ? instanceId : textGeneratorDisplayName(config, resolve);
    }
    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) return instanceId;
    return provider.displayName ?? (provider.driver === "codex" ? "Codex" : "Claude");
  };
  const withModel = (name: string, selection: FrontModelRuntimeSelection) =>
    selection.kind === "textGenerator" ? `${name} · ${selection.model}` : name;
  const rows = input.rows.toSorted(
    (a, b) => Number(a.kind === "textGenerator") - Number(b.kind === "textGenerator"),
  );
  const offered = rows.flatMap(({ kind, instanceId, status }): FrontModelRuntime[] =>
    status.eligible
      ? [
          {
            key: frontModelKey(status.selection),
            name: withModel(nameOf(kind, instanceId), status.selection),
            selection: status.selection,
            destination: status.destination,
            route: status.route,
          },
        ]
      : [],
  );
  const refused = rows.flatMap(({ kind, instanceId, status }): FrontModelRuntime[] =>
    status.eligible || status.unavailable === "not-configured"
      ? []
      : [
          {
            key: frontModelKey({ kind, instanceId }),
            name: nameOf(kind, instanceId),
            selection: null,
            destination: null,
            route: null,
            refused: status.unavailable,
          },
        ],
  );
  const { chosen } = input;
  if (
    chosen === undefined ||
    chosen === null ||
    offered.some(({ key }) => key === frontModelKey(chosen))
  )
    return [...offered, ...refused];
  // A generator's grant does not depend on its model, so a saved model still runs where the
  // generator's suggested one would.
  const generator = offered.find(
    ({ selection }) =>
      chosen.kind === "textGenerator" &&
      selection?.kind === "textGenerator" &&
      selection.instanceId === chosen.instanceId,
  );
  if (generator !== undefined) {
    const name = withModel(nameOf(chosen.kind, chosen.instanceId), chosen);
    return [
      ...offered,
      { ...generator, key: frontModelKey(chosen), name, selection: chosen },
      ...refused,
    ];
  }
  // Still saved, so it stays visible and clearable; it sends nowhere until it is offered again.
  const instanceKey = frontModelKey({ kind: chosen.kind, instanceId: chosen.instanceId });
  const reason = refused.find(({ key }) => key === instanceKey)?.refused;
  return [
    ...offered,
    ...refused.filter(({ key }) => key !== instanceKey),
    {
      key: frontModelKey(chosen),
      name: withModel(nameOf(chosen.kind, chosen.instanceId), chosen),
      selection: chosen,
      destination: null,
      route: null,
      missing: true,
      ...(reason === undefined ? {} : { refused: reason }),
    },
  ];
}

/** Why a front model cannot run, in words for Settings and the conversation strip. */
export function frontModelReasonText(reason: FrontModelReason | null, resolve: MessageResolver) {
  switch (reason) {
    case "usage-limit":
      return resolve(
        msg("Voice replies hit a usage limit, so your words go straight to the agent."),
      );
    case "auth-failed":
      return resolve(
        msg("Voice replies could not sign in, so your words go straight to the agent."),
      );
    case "consent-required":
      return resolve(msg("Voice replies need your permission. Allow them in Settings → Voice."));
    case "policy-blocked":
      return resolve(msg("Your organization's policy blocks the voice reply model."));
    case "not-configured":
      return resolve(msg("The voice reply model is not available for this thread."));
    case "checking":
      return resolve(msg("Still checking this provider. Try again in a moment."));
    case "update-required":
      return resolve(msg("This provider's CLI needs an update for voice replies."));
    case "model-missing":
      return resolve(msg("No fast chat model is available here for voice replies."));
    case "project-disabled":
      return resolve(msg("This provider is turned off for the thread's project."));
    case "claude-api-key":
      return resolve(
        msg("Claude uses an API key; voice replies need a Claude sign-in or a custom endpoint."),
      );
    case "cloud-account":
      return resolve(msg("Voice replies don't run on Bedrock, Vertex or other cloud accounts."));
    case "endpoint-unconfirmed":
      return resolve(
        msg(
          "Claude's custom endpoint changed since it was last checked. Refresh Claude in Settings → Providers.",
        ),
      );
    case "endpoint-token-missing":
      return resolve(
        msg("Claude's custom endpoint has no ANTHROPIC_AUTH_TOKEN, which voice replies need."),
      );
    case "codex-api-key":
      return resolve(msg("Codex uses an API key; voice replies need a ChatGPT sign-in."));
    case "codex-custom-provider":
      return resolve(
        msg("Codex uses a custom model provider; voice replies need a ChatGPT sign-in."),
      );
    case "key-missing":
      return resolve(msg("This model API has no readable API key."));
    case "destination-changed":
      return resolve(
        msg(
          "The voice reply model now sends to another host. Retry to start a new voice conversation there.",
        ),
      );
    case "engine-unavailable":
      return resolve(msg("This server needs an update for voice replies."));
    case null:
      return resolve(msg("Voice replies stopped working."));
  }
}

// Asked again whenever the providers snapshot or the generators change, since either moves rows,
// and on a generator refresh, since a replaced key looks the same redacted.
const frontModelsAtom = Atom.family((key: string) => {
  const [environmentId, , textGenerators] = JSON.parse(key) as [
    EnvironmentId,
    unknown,
    Record<string, unknown>,
  ];
  return Atom.make((get) => {
    for (const id of Object.keys(textGenerators)) get(textGeneratorRefreshAtom(environmentId, id));
    return serverEnvironment.voiceFrontModels
      .run(get.registry, { environmentId, input: {} })
      .pipe(Effect.orElseSucceed((): ReadonlyArray<FrontModelEligibility> => []));
  }).pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`voice-front-models:${key}`));
});

/**
 * The server's front-model eligibility while mounted, or an empty list on a server that cannot
 * list it. Null while it loads.
 */
export function useFrontModelEligibility(input: {
  readonly environmentId: EnvironmentId | null;
  readonly supported: boolean;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly textGenerators: Readonly<Record<string, TextGeneratorConfig>>;
}): ReadonlyArray<FrontModelEligibility> | null {
  const key =
    input.environmentId === null || !input.supported
      ? null
      : JSON.stringify([input.environmentId, input.providers, input.textGenerators]);
  const result = useAtomValue(key === null ? NO_ROWS : frontModelsAtom(key));
  return AsyncResult.getOrElse(result, () => null);
}
const NO_ROWS = Atom.make(AsyncResult.success<ReadonlyArray<FrontModelEligibility>>([]));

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
