import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  speechVoiceDownloadInstalled,
  linkEnvironmentSpeechModels,
  removeEnvironmentSpeechModel,
  selectEnvironmentSpeechModel,
  updateEnvironmentSpeechAcceleration,
  updateEnvironmentSpeechModelUnloadTimeout,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { openRouterIcon } from "@t3tools/client-runtime/provider-clients";
import type { SpeechOutput } from "@t3tools/client-runtime/voice-conversation";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  CLOUD_SPEECH_LABELS,
  CloudSpeechProvider,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type EnvironmentId,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechStatus,
  type EnvironmentSpeechVoice,
  type ProjectId,
  ProviderDriverKind,
  type SpeechAcceleration,
  type SpeechBenchmarkTier,
  type SpeechCustomWords,
  type SpeechModelUnloadTimeout,
  VOICE_CONVERSATION_AUTOMATIC,
  VOICE_CONVERSATION_CAPTIONS_ONLY,
  type VoiceConversationListen,
  type VoiceShortcutAction,
  type VoiceShortcutMode,
  isModifierPairShortcut,
  type SnapShotKeyChord,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { resolveSpeechPostProcessingModelSelection } from "@t3tools/shared/serverSettings";
import {
  cloudSpeechLanguages,
  PHONON_VOICE,
  recommendSpeechModels,
  type SpeechRecommendationRole,
} from "@t3tools/shared/speech";
import {
  ArrowDownUpIcon,
  AudioLinesIcon,
  CheckIcon,
  DownloadIcon,
  LanguagesIcon,
  KeyRoundIcon,
  LaptopIcon,
  MonitorIcon,
  MicOffIcon,
  MicIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SquareIcon,
  StarIcon,
  Trash2Icon,
  UnlinkIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import * as Option from "effect/Option";
import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { supportsAppleSpeechLocale, useAppleSpeechLocales } from "../../speech/appleSpeech";
import { cn } from "~/lib/utils";
import {
  listAudioInputs,
  updateMicrophoneOrder,
  type BrowserMicrophone,
} from "../../speech/browserMicrophones";
import {
  microphoneOrder,
  preferredMicrophoneId,
  rememberMicrophones,
} from "../../speech/microphoneOrder";
import { preferredSpeechLanguages } from "../../speech/preferredSpeechLanguages";
import {
  chooseAudioDestination,
  chooseTranscriptCleanup,
  useCleanupGrant,
} from "../../speech/voiceConsent";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { createDeviceSpeechOutput, subscribeInstalledVoices } from "../../speech/deviceSpeech";
import { elevenLabsFallbackReason, elevenLabsSpeechOutput } from "../../speech/elevenLabsVoice";
import {
  clearPhononSlowVerdict,
  phonon,
  PHONON_BYTES,
  PHONON_SLOW_KEY,
  phononFallbackReason,
  phononRunnable,
  phononSpeaks,
  phononSpeechOutput,
  PhononSlowVerdict,
  servesPhononRelease,
} from "../../speech/phononVoice";
import {
  agentVoice,
  desktopVoiceShortcuts,
  useVoiceConversationActive,
} from "../../speech/useVoiceConversation";
import { useSnapShotShortcutRecorder } from "./useSnapShotShortcutRecorder";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { unlockNotificationAudio } from "../../threadNotifications";
import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import { useTextGenerationTargets } from "../../textGenerators";
import {
  useEnvironment,
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { isLoopbackHostname } from "../../environments/primary/target";
import {
  destinationHost,
  DIRECT_RELAY_TURNS,
  FRONT_MODEL_RECOMMENDED_MS,
  frontModelKey,
  frontModelReasonText,
  type FrontModelRuntime,
  frontModelRuntimes,
  typicalTime,
  useFrontModelEligibility,
  useVoiceTurns,
} from "../../speech/frontModel";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import {
  useEnvironmentSpeechInput,
  APPLE_SPEECH_LABEL,
  useVoiceTranscriptionDestination,
} from "../../speech/useEnvironmentSpeechInput";
import { ComposerSpeechRecordingPill } from "../chat/ComposerSpeechButton";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderPackageIcon } from "../chat/ProviderPackageIcon";
import { TraitsPicker } from "../chat/TraitsPicker";
import { ReasonedControl } from "../chat/VoiceConversationStrip";
import { VoiceInputSetup } from "../chat/VoiceInputSetup";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { MicrophoneOrderList } from "./MicrophoneOrderList";
import { MicrophoneTest } from "./MicrophoneTest";
import { CloudVoiceConfiguration } from "./CloudVoiceConfiguration";
import { ElevenLabsRow } from "./ElevenLabsVoiceSettings";
import { ModelBenchmarks, orderSpeechLanguages } from "./SpeechModelComparison";
import { languageLabel, SpeechLanguageSelect } from "./SpeechLanguageSelect";
import { filterSpeechModels, type SpeechModelSort } from "./speechModelBrowser";
import { AdvancedSettings } from "./AdvancedSettings";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const OFF = "off";
const DEVICE = "device";
function CloudSpeechLogo({ provider }: { provider: CloudSpeechProvider }) {
  if (provider === "openrouter")
    return <ProviderPackageIcon icon={openRouterIcon} aria-hidden className="size-4 shrink-0" />;
  return (
    <ProviderInstanceIcon
      driverKind={ProviderDriverKind.make(provider === "openai" ? "codex" : "grok")}
      displayName={CLOUD_SPEECH_LABELS[provider]}
      iconClassName="size-4"
    />
  );
}
const formatSize = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
const SHORTCUT_MODES: Record<VoiceShortcutMode, { label: string; hint: string }> = {
  auto: {
    label: msg("Auto", { $context: "dictation shortcut mode" }),
    hint: msg("Tap to toggle, hold to talk"),
  },
  hold: {
    label: msg("Hold", { $context: "dictation shortcut mode: record while the key is held" }),
    hint: msg("Record while held"),
  },
  toggle: {
    label: msg("Toggle", { $context: "dictation shortcut mode: tap to start and stop" }),
    hint: msg("Tap to start, tap to stop"),
  },
};
const LISTEN_MODES: Record<VoiceConversationListen, { label: string; hint: string }> = {
  "hands-free": {
    label: msg("Hands-free"),
    hint: msg("Sends what you say when you stop talking"),
  },
  "push-to-talk": {
    label: msg("Push-to-talk"),
    hint: msg("Sends only while you hold the dictation shortcut or the talk button"),
  },
};
const CONVERSATION_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const UNLOAD_LABELS: Record<SpeechModelUnloadTimeout, string> = {
  never: msg("Never", { $context: "unload the speech model" }),
  immediately: msg("Immediately"),
  min_2: msg("After 2 minutes"),
  min_5: msg("After 5 minutes"),
  min_10: msg("After 10 minutes"),
  min_15: msg("After 15 minutes"),
  hour_1: msg("After 1 hour"),
};
const normalizeTerm = (value: string) => value.replace(/\s+/g, " ").trim().normalize("NFC");
const spellingsOf = (words: SpeechCustomWords) =>
  new Set(
    words.flatMap(({ term, aliases }) =>
      [term, ...aliases].map((spelling) => spelling.toLocaleLowerCase()),
    ),
  );

type ModelCardProps = {
  readonly model: EnvironmentSpeechModel;
  readonly comparisonLanguages: readonly string[];
  readonly recommendation: SpeechRecommendationRole | undefined;
  readonly benchmarkTier: SpeechBenchmarkTier | undefined;
  readonly busy: boolean;
  readonly canCancel: boolean;
  readonly onDownload: () => void;
  readonly onSelect: () => void;
  readonly onCancel: () => void;
  readonly onDelete: () => void;
  readonly testControls?: ReactNode;
  /** Keeps the controls under the text, so a live test never squeezes the model's details. */
  readonly stacked?: boolean;
  readonly children?: ReactNode;
};

function ModelBadge(props: { icon: ReactNode; label: string; tooltip: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge variant="outline" />}>
        {props.icon}
        {props.label}
      </TooltipTrigger>
      <TooltipPopup side="top">{props.tooltip}</TooltipPopup>
    </Tooltip>
  );
}

function ModelCard(props: ModelCardProps) {
  const gt = useGT();
  const locale = useLocale();
  const { model } = props;
  const downloading = model.state === "downloading" || model.state === "verifying";
  const progress = model.downloaded === undefined ? 0 : (model.downloaded / model.size) * 100;
  return (
    <div className="@container/model px-3 py-3">
      <div
        className={cn(
          "flex flex-col gap-2.5",
          !props.stacked &&
            "@min-[28rem]/model:flex-row @min-[28rem]/model:items-start @min-[28rem]/model:gap-4",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium leading-5">{model.name}</span>
            {props.recommendation ? (
              <ModelBadge
                icon={<StarIcon className="mr-1 size-3" />}
                label={
                  props.recommendation === "recommended"
                    ? gt("Recommended")
                    : props.recommendation === "faster"
                      ? gt("Faster", { $context: "speech model badge, quicker than Recommended" })
                      : gt("More accurate")
                }
                tooltip={
                  props.recommendation === "recommended"
                    ? gt(
                        "Balanced accuracy and speed for your selected languages on Handy’s reference benchmarks.",
                      )
                    : props.recommendation === "faster"
                      ? gt("Quicker than Recommended on this reference tier, with useful accuracy.")
                      : gt(
                          "Higher accuracy with a longer reference processing budget for your selected languages.",
                        )
                }
              />
            ) : null}
            {model.supportsStreaming ? (
              <ModelBadge
                icon={<AudioLinesIcon className="mr-1 size-3" />}
                label={gt("Live preview")}
                tooltip={gt(
                  "Shows words in your draft as you speak, before the recording finishes.",
                )}
              />
            ) : null}
            {model.supportsTranslation ? (
              <ModelBadge
                icon={<LanguagesIcon className="mr-1 size-3" />}
                label={gt("Translate")}
                tooltip={gt(
                  "Can write English text from speech in another language. Turn on Translate to English to use it.",
                )}
              />
            ) : null}
          </div>
          {model.description ? (
            <p className="mt-0.5 text-xs leading-normal text-muted-foreground">
              {model.description}
            </p>
          ) : null}
          {model.linkedFrom ? (
            <p className="mt-0.5 break-all text-2xs text-muted-foreground">
              <T>
                Using your file at <Var>{model.linkedFrom}</Var>
              </T>
            </p>
          ) : null}
          <ModelBenchmarks
            model={model}
            languages={props.comparisonLanguages}
            tier={props.benchmarkTier}
            facts={[
              ...(model.languages.length > 1
                ? [
                    gt("{count, plural, one {{count} language} other {{count} languages}}", {
                      count: model.languages.length,
                    }),
                  ]
                : model.benchmark
                  ? []
                  : [languageLabel(model.languages[0] ?? "", locale)]),
              formatSize(model.size),
            ]}
          />
          {downloading ? (
            <div className="mt-2">
              <div
                role="progressbar"
                aria-label={gt("{name} download progress", { name: model.name })}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(progress)}
                className="h-1 overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full bg-primary transition-[width] duration-200"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <p className="mt-1 text-2xs text-muted-foreground">
                {model.state === "verifying"
                  ? gt("Verifying download…")
                  : gt("{percent}% downloaded", { percent: Math.round(progress) })}
              </p>
            </div>
          ) : null}
        </div>
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
          {props.testControls}
          {downloading ? (
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={gt("Cancel {name} download", { name: model.name })}
              disabled={!props.canCancel}
              onClick={props.onCancel}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : model.state === "downloadable" ? (
            <Button size="sm" variant="outline" disabled={props.busy} onClick={props.onDownload}>
              <DownloadIcon />
              <T>Download</T>
            </Button>
          ) : model.active ? (
            <Button size="sm" variant="secondary" disabled>
              <CheckIcon />
              <T>Selected</T>
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={props.busy} onClick={props.onSelect}>
              <T>Use model</T>
            </Button>
          )}
          {model.state === "installed" ? (
            <Button
              size="icon-sm"
              variant="outline"
              disabled={props.busy}
              aria-label={
                model.linkedFrom
                  ? gt("Stop using your {name} file; the file stays on disk", { name: model.name })
                  : gt("Delete {name}", { name: model.name })
              }
              onClick={props.onDelete}
            >
              {model.linkedFrom ? <UnlinkIcon /> : <Trash2Icon />}
            </Button>
          ) : null}
        </div>
      </div>
      {props.children}
    </div>
  );
}

function DictionaryEditor(props: {
  readonly label: string;
  readonly words: SpeechCustomWords;
  readonly disabled?: boolean;
  readonly onChange: (words: SpeechCustomWords) => void;
}) {
  const gt = useGT();
  const { words, label, disabled = false, onChange } = props;
  const [termDraft, setTermDraft] = useState("");
  const [aliasDraft, setAliasDraft] = useState<{ term: string; value: string } | null>(null);
  const spellings = spellingsOf(words);
  const seen = new Set(spellings);
  const newTerms = termDraft
    .split(/[,\n]/)
    .map(normalizeTerm)
    .filter((term) => {
      const key = term.toLocaleLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const canAddTerm =
    !disabled &&
    newTerms.length > 0 &&
    newTerms.every((term) => term.length <= 50) &&
    words.length + newTerms.length <= 100;
  const addTerm = () => {
    if (!canAddTerm) return;
    onChange([...words, ...newTerms.map((term) => ({ term, aliases: [] }))]);
    setTermDraft("");
  };
  const addAlias = () => {
    if (!aliasDraft) return;
    const value = normalizeTerm(aliasDraft.value);
    if (!value || value.length > 50 || spellings.has(value.toLocaleLowerCase())) return;
    onChange(
      words.map((entry) =>
        entry.term === aliasDraft.term && entry.aliases.length < 8
          ? { term: entry.term, aliases: [...entry.aliases, value] }
          : entry,
      ),
    );
    setAliasDraft(null);
  };
  return (
    <>
      <div className="flex items-start gap-2">
        {/* One line while empty, so a wrapped placeholder never makes the field taller than Add. */}
        <div className="min-w-0 flex-1 [&_textarea]:placeholder-shown:whitespace-nowrap">
          <Textarea
            value={termDraft}
            rows={1}
            maxLength={5_100}
            disabled={disabled}
            placeholder={gt("Add words, separated by commas")}
            aria-label={gt("Add a word or phrase to the {label}", { label })}
            onChange={(event) => setTermDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key !== "Enter" || event.shiftKey) return;
              event.preventDefault();
              addTerm();
            }}
          />
        </div>
        <Button type="button" variant="outline" disabled={!canAddTerm} onClick={addTerm}>
          <PlusIcon />
          <T>Add</T>
        </Button>
      </div>
      {words.length > 0 ? (
        <ul
          aria-label={`${label} entries`}
          className="mt-2.5 flex flex-col gap-1.5 @min-[32rem]/settings-row:flex-row @min-[32rem]/settings-row:flex-wrap"
        >
          {words.map(({ term, aliases }) => (
            <li
              key={term}
              className="flex items-center gap-1 rounded-md border border-border/60 bg-muted/30 py-0.5 pl-2 pr-0.5 text-xs"
            >
              <span className="font-medium">{term}</span>
              {aliases.length > 0 ? (
                <span className="text-muted-foreground">← {aliases.join(", ")}</span>
              ) : null}
              {aliasDraft?.term === term ? (
                <Input
                  autoFocus
                  value={aliasDraft.value}
                  maxLength={50}
                  aria-label={gt("Alias for {term}", { term })}
                  placeholder={gt("Misspelling")}
                  className="ms-auto w-32"
                  onChange={(event) => setAliasDraft({ term, value: event.target.value })}
                  onBlur={() => setAliasDraft(null)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === "Escape") {
                      event.stopPropagation();
                      // Unmounting the focused input lets the dialog move focus to a control whose
                      // tooltip would swallow the next Esc; the surface keeps Esc closing Settings.
                      event.currentTarget.closest<HTMLElement>("[data-app-modal]")?.focus();
                      setAliasDraft(null);
                    }
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    addAlias();
                  }}
                />
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  className="ms-auto"
                  disabled={disabled || aliases.length >= 8}
                  aria-label={gt("Add an alias for {term}", { term })}
                  onClick={() => setAliasDraft({ term, value: "" })}
                >
                  <T>Alias</T>
                </Button>
              )}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                disabled={disabled}
                aria-label={gt("Remove {term}", { term })}
                onClick={() => onChange(words.filter((entry) => entry.term !== term))}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/** Vocabulary stored on the environment with the project, read by everyone who dictates there. */
function ProjectDictionaryRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const scope = useOptionalSettingsScope();
  const words = useScopedSettings((settings) => settings.speechProjectCustomWords);
  const updateScopedSettings = useUpdateScopedSettings();
  if (scope === null) return null;
  const isProjectScope = scope.scope.kind === "project" || scope.scope.kind === "checkout";
  return (
    <SettingsRow
      serverScoped
      settingKeys={["speechProjectCustomWords"]}
      {...setting("speech-project-dictionary")}
      title={isProjectScope ? gt("Project dictionary") : gt("Shared dictionary")}
      description={
        isProjectScope
          ? gt("Used by everyone who dictates in {label}.", { label: scope.scope.label })
          : gt("Used by everyone who dictates on this environment.")
      }
    >
      <div className="mt-3 pb-2">
        <DictionaryEditor
          label={isProjectScope ? gt("project dictionary") : gt("shared dictionary")}
          words={words}
          disabled={scope.connectedEnvironments.length === 0}
          onChange={(next) => updateScopedSettings({ speechProjectCustomWords: next })}
        />
      </div>
    </SettingsRow>
  );
}

/** Cleanup runs on the draft's environment, so its model is an environment setting there. */
function CleanupModelRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { environment, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const targets = useTextGenerationTargets({
    environmentId: environment?.environmentId ?? null,
    settings,
    providers: providers.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [
      settings.speechPostProcessingModelSelection,
      settings.textGenerationModelSelection,
    ],
  });
  const textGenerationProviders = targets.providers;
  const instanceEntries = targets.entries;
  const hasProvider = instanceEntries.some((entry) => entry.enabled && entry.isAvailable);
  const dedicated = settings.speechPostProcessingModelSelection !== null;
  const selection = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection: resolveSpeechPostProcessingModelSelection(
        settings,
        textGenerationProviders,
      ),
    },
    textGenerationProviders,
  );
  const modelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    textGenerationProviders,
    selection.instanceId,
    selection.model,
  );
  const instanceEntry = instanceEntries.find((entry) => entry.instanceId === selection.instanceId);
  const modelDisabledReason = useScopedModelDisabledReason(settings, instanceEntries, true);
  const setModel = (next: ReturnType<typeof createModelSelection>) => {
    const reason = modelDisabledReason(next.instanceId, next.model);
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt("Cleanup model not saved"),
        description: reason,
      });
      return;
    }
    updateSettings({ speechPostProcessingModelSelection: next });
  };
  return (
    <SettingsRow
      serverScoped
      settingKeys={["speechPostProcessingModelSelection"]}
      {...setting("speech-post-processing-model")}
      title={gt("Cleanup model")}
      description={gt(
        "Model for transcript cleanup, such as a cheaper or faster one. When disabled, use the text generation model configured for this environment.",
      )}
      control={
        connectedEnvironments.length === 0 ? (
          <span className="text-sm text-muted-foreground">
            <T>Connect an environment first.</T>
          </span>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
            {dedicated && (!hasProvider || !instanceEntry) ? (
              <span className="text-sm text-muted-foreground">
                <T>No text generation providers available.</T>
              </span>
            ) : null}
            {dedicated && hasProvider && instanceEntry ? (
              <>
                <ProviderModelPicker
                  environmentId={environment?.environmentId ?? null}
                  activeInstanceId={selection.instanceId}
                  model={selection.model}
                  lockedProvider={null}
                  instanceEntries={instanceEntries}
                  modelOptionsByInstance={modelOptionsByInstance}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  getModelDisabledReason={modelDisabledReason}
                  onInstanceModelChange={(instanceId, model) =>
                    setModel(pickModelSelection(selection, instanceId, model))
                  }
                />
                <TraitsPicker
                  provider={instanceEntry.driverKind}
                  models={instanceEntry.models}
                  model={selection.model}
                  modelOptions={selection.options ?? []}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    setModel(createModelSelection(selection.instanceId, selection.model, options))
                  }
                />
              </>
            ) : null}
            <Switch
              checked={dedicated}
              disabled={!dedicated && !hasProvider}
              onCheckedChange={(checked) =>
                updateSettings({
                  speechPostProcessingModelSelection: checked
                    ? createModelSelection(
                        settings.textGenerationModelSelection.instanceId,
                        settings.textGenerationModelSelection.model,
                        settings.textGenerationModelSelection.options,
                      )
                    : null,
                })
              }
              aria-label={gt("Use a separate cleanup model")}
            />
          </div>
        )
      }
    />
  );
}

function useVoiceModels(prepared: PreparedConnection | null) {
  const gt = useGT();
  const canManage = useEnvironmentScope(prepared?.environmentId ?? null, AuthSettingsWriteScope);
  const [models, setModels] = useState<readonly EnvironmentSpeechModel[]>([]);
  const [voices, setVoices] = useState<readonly EnvironmentSpeechVoice[]>([]);
  const [status, setStatus] = useState<EnvironmentSpeechStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [requestedDownload, setRequestedDownload] = useState<string | null>(null);
  const [actionConnection, setActionConnection] = useState(prepared);
  if (actionConnection !== prepared) {
    setActionConnection(prepared);
    setBusy(false);
    setRequestedDownload(null);
    setModels([]);
    setVoices([]);
    setStatus(null);
  }
  const epoch = useRef(0);
  const refreshRevision = useRef(0);
  const refresh = useStableCallback(
    async (connection: PreparedConnection, mode: "foreground" | "progress") => {
      const current = epoch.current;
      const revision = ++refreshRevision.current;
      try {
        const [nextStatus, nextModels] = await Promise.all([
          runEnvironmentSpeech(getEnvironmentSpeechStatus(connection)),
          runEnvironmentSpeech(getEnvironmentSpeechModels(connection, mode === "foreground")),
        ]);
        if (current !== epoch.current || revision !== refreshRevision.current) return;
        setStatus(nextStatus);
        setVoices(nextModels.voices ?? []);
        setModels((previous) => {
          if (mode === "foreground") return nextModels.models;
          const benchmarks = new Map(previous.map((model) => [model.id, model.benchmark]));
          return nextModels.models.map((model) => {
            const benchmark = benchmarks.get(model.id);
            return benchmark ? { ...model, benchmark } : model;
          });
        });
      } catch (error) {
        if (mode === "progress") return;
        if (current !== epoch.current || revision !== refreshRevision.current) return;
        toastManager.add({
          type: "error",
          title: gt("Could not load transcription models"),
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : String(error),
        });
      }
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the environment's model catalog when its connection becomes available
  useEffect(() => {
    epoch.current += 1;
    if (prepared) void refresh(prepared, "foreground");
    return () => {
      epoch.current += 1;
    };
  }, [prepared, refresh]);
  const downloading =
    requestedDownload !== null ||
    [...models, ...voices].some(
      (model) => model.state === "downloading" || model.state === "verifying",
    );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls progress while a local request or the environment reports an active download
  useEffect(() => {
    if (!prepared || !downloading) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      await refresh(prepared, "progress");
      if (!cancelled) timer = window.setTimeout(() => void poll(), 1_000);
    };
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [downloading, prepared, refresh]);

  /**
   * The work's result; undefined when it could not run or failed (toasted). It still returns after
   * the connection changed or Settings closed, so a caller acting on it checks its own source.
   */
  const run = async <T,>(
    label: string,
    work: () => Promise<T>,
    downloadId?: string,
  ): Promise<T | undefined> => {
    if (!prepared || !canManage) return undefined;
    const current = epoch.current;
    if (downloadId) setRequestedDownload(downloadId);
    else setBusy(true);
    let result: T | undefined;
    try {
      result = await work();
    } catch (error) {
      if (current === epoch.current)
        toastManager.add({
          type: "error",
          title: label,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : String(error),
        });
    }
    if (current !== epoch.current) return result;
    if (downloadId) setRequestedDownload(null);
    else setBusy(false);
    await refresh(prepared, "foreground");
    return result;
  };
  return {
    models,
    voices,
    canManage,
    status,
    run,
    controlsDisabled: busy || downloading || !canManage,
    canCancel: canManage && !busy,
    requestedDownload,
  };
}

type VoiceModels = ReturnType<typeof useVoiceModels>;

function AdvancedSpeechSettings({
  prepared,
  catalog,
}: {
  prepared: PreparedConnection;
  catalog: VoiceModels;
}) {
  const messages = useMessages();
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useClientSettings();
  const { run, controlsDisabled, status } = catalog;
  if (!status?.supported) return null;
  const supported = status;
  return (
    <AdvancedSettings targetIds={[setting("speech-streaming").id, setting("speech-hardware").id]}>
      <SettingsRow
        {...setting("speech-streaming")}
        title={gt("Streaming transcription")}
        description={
          supported.supportsStreaming
            ? gt(
                "Transcribe while recording. Turn off to transcribe after stopping, which may help when live transcription falls behind.",
              )
            : gt("This model doesn’t support native streaming.")
        }
        control={
          <Switch
            aria-label={gt("Streaming transcription")}
            disabled={!supported.supportsStreaming}
            checked={settings.speechStreaming}
            onCheckedChange={(checked) => void updateClientSettings({ speechStreaming: checked })}
          />
        }
      />
      <SettingsRow
        {...setting("speech-hardware")}
        title={gt("Hardware")}
        description={gt("Auto uses the environment’s GPU when it has one.")}
        control={
          <Select
            value={supported.acceleration}
            disabled={controlsDisabled}
            onValueChange={(value) => {
              if (value)
                void run(gt("Could not change transcription hardware"), () =>
                  runEnvironmentSpeech(
                    updateEnvironmentSpeechAcceleration(prepared, value as SpeechAcceleration),
                  ),
                );
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Transcription hardware")} className="max-w-72">
              <SelectValue>
                {supported.acceleration === "auto"
                  ? gt("Auto")
                  : supported.acceleration === "cpu"
                    ? gt("CPU")
                    : (supported.gpuDevices.find(
                        (device) => `gpu:${device.id}` === supported.acceleration,
                      )?.name ?? gt("Selected GPU"))}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="auto">
                <T>Auto</T>
              </SelectItem>
              <SelectItem value="cpu">
                <T>CPU</T>
              </SelectItem>
              {supported.gpuDevices.map((device) => (
                <SelectItem key={device.id} value={`gpu:${device.id}`}>
                  {device.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt("Unload model")}
        description={gt("Release the model’s memory on the environment after it sits idle.")}
        control={
          <Select
            value={supported.modelUnloadTimeout}
            disabled={controlsDisabled}
            onValueChange={(value) => {
              if (value)
                void run(gt("Could not change when the model unloads"), () =>
                  runEnvironmentSpeech(
                    updateEnvironmentSpeechModelUnloadTimeout(
                      prepared,
                      value as SpeechModelUnloadTimeout,
                    ),
                  ),
                );
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Unload model")} className="max-w-72">
              <SelectValue>{messages(UNLOAD_LABELS[supported.modelUnloadTimeout])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {(Object.keys(UNLOAD_LABELS) as SpeechModelUnloadTimeout[]).map((timeout) => (
                <SelectItem key={timeout} value={timeout}>
                  {messages(UNLOAD_LABELS[timeout])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </AdvancedSettings>
  );
}

function SpeechModelBrowser(props: {
  prepared: PreparedConnection;
  catalog: VoiceModels;
  testEnvironmentId: EnvironmentId;
  projectId: ProjectId | null;
  projectName: string | null;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const locale = useLocale();
  const {
    prepared,
    catalog: { status, models, run, controlsDisabled, canCancel, requestedDownload },
  } = props;
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SpeechModelSort>("recommended");
  const [downloadedOnly, setDownloadedOnly] = useState(false);
  const [existingPath, setExistingPath] = useState("");
  const canReadFiles = useEnvironmentScope(prepared.environmentId, AuthFilesystemReadScope);
  const [languageSearch, setLanguageSearch] = useState("");
  const [selection, setSelection] = useState<string[] | null>(null);
  const [preferred] = useState(preferredSpeechLanguages);
  const supportedLanguages = [...new Set(models.flatMap((model) => model.languages))];
  const defaultLanguage = preferred.find((code) => supportedLanguages.includes(code));
  const selectedLanguages = selection ?? (defaultLanguage ? [defaultLanguage] : []);
  const languages = orderSpeechLanguages(supportedLanguages, preferred, locale);
  const needle = languageSearch.trim().toLocaleLowerCase();
  const visibleLanguages = languages.filter(
    (code) =>
      !needle ||
      code.includes(needle) ||
      languageLabel(code, locale).toLocaleLowerCase().includes(needle),
  );
  const accuracyLanguage = selectedLanguages[0] ?? "en";
  const sortLabels: Record<SpeechModelSort, string> = {
    recommended: gt("Recommended"),
    size: gt("Smallest"),
    accuracy: gt("Most accurate"),
    speed: gt("Fastest"),
  };
  const languagesLabel =
    selectedLanguages.length === 0
      ? gt("All languages")
      : selectedLanguages.map((code) => languageLabel(code, locale)).join(", ");
  const benchmarkTier = status?.supported ? status.benchmarkTier : undefined;
  const recommendations = recommendSpeechModels(models, selectedLanguages, benchmarkTier);
  const sortedModels = filterSpeechModels(
    models,
    {
      search,
      languages: selectedLanguages,
      downloadedOnly,
      sort,
      accuracyLanguage,
      benchmarkTier,
    },
    recommendations,
  );
  const activeModel = models.find((model) => model.active);
  const renderedModels =
    activeModel && !sortedModels.includes(activeModel)
      ? [activeModel, ...sortedModels]
      : sortedModels;

  if (!status) return null;
  if (!status.supported)
    return (
      <SettingsRow
        {...setting("speech-models")}
        title={gt("Models")}
        description={gt("This environment can’t transcribe audio: {reason}.", {
          reason: status.reason,
        })}
      />
    );
  return (
    <SettingsRow
      {...setting("speech-models")}
      title={gt("Models")}
      description={gt(
        "Grades and seconds per 30 s use Handy’s reference {tier}, not your hardware. Select languages for balanced recommendations.",
        { tier: status.benchmarkTier === "cpu" ? "CPU" : "GPU" },
      )}
      className="@container/voice-models"
    >
      <div className="mt-3 flex min-w-0 gap-2">
        <InputGroup className="min-w-0 flex-1 **:[input]:h-9 sm:**:[input]:h-8">
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          {/* Native search inputs clear on Escape even during IME composition. */}
          <InputGroupInput
            type="text"
            role="searchbox"
            aria-label={gt("Search transcription models")}
            placeholder={gt("Search models")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.defaultPrevented) return;
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              const composing = event.nativeEvent.isComposing || event.keyCode === 229;
              if (!composing && !search && !event.repeat) return;
              event.stopPropagation();
              if (composing) return;
              event.preventDefault();
              setSearch("");
            }}
          />
        </InputGroup>
        <Menu onOpenChange={(open) => (open ? undefined : setLanguageSearch(""))}>
          <MenuTrigger
            render={<Button variant="outline" className="max-w-56" />}
            aria-label={gt("Filter by language: {languagesLabel}", { languagesLabel })}
          >
            <LanguagesIcon />
            <span className="hidden truncate @min-[34rem]/voice-models:inline">
              {languagesLabel}
            </span>
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuSearchInput
              autoFocus
              aria-label={gt("Search languages")}
              placeholder={gt("Search languages")}
              value={languageSearch}
              onChange={(e) => setLanguageSearch(e.target.value)}
            />
            <div
              role="group"
              aria-label={gt("Browse models by language")}
              className="max-h-72 overflow-y-auto"
            >
              {needle ? null : (
                <MenuCheckboxItem
                  checked={selectedLanguages.length === 0}
                  onCheckedChange={() => setSelection([])}
                >
                  <T>All languages</T>
                </MenuCheckboxItem>
              )}
              {visibleLanguages.map((code) => (
                <MenuCheckboxItem
                  key={code}
                  checked={selectedLanguages.includes(code)}
                  onCheckedChange={() =>
                    setSelection(
                      selectedLanguages.includes(code)
                        ? selectedLanguages.filter((language) => language !== code)
                        : [...selectedLanguages, code],
                    )
                  }
                >
                  {languageLabel(code, locale)}
                </MenuCheckboxItem>
              ))}
              {visibleLanguages.length === 0 && (
                <p className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>No languages match.</T>
                </p>
              )}
            </div>
          </MenuPopup>
        </Menu>
        <Menu>
          <MenuTrigger
            render={<Button variant="outline" />}
            aria-label={
              downloadedOnly
                ? gt("Sort and filter models: {sort}, downloaded only", { sort: sortLabels[sort] })
                : gt("Sort and filter models: {sort}", { sort: sortLabels[sort] })
            }
          >
            <ArrowDownUpIcon />
            <span className="hidden @min-[34rem]/voice-models:inline">{sortLabels[sort]}</span>
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>
                <T>Sort by</T>
              </MenuGroupLabel>
              <MenuRadioGroup
                value={sort}
                onValueChange={(value) => setSort(value as SpeechModelSort)}
              >
                {(Object.keys(sortLabels) as SpeechModelSort[]).map((value) => (
                  <MenuRadioItem key={value} value={value} closeOnClick>
                    <span className="flex items-center justify-between gap-3">
                      {value === "accuracy"
                        ? gt("Most accurate in {language}", {
                            language: languageLabel(accuracyLanguage, locale),
                          })
                        : sortLabels[value]}
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuGroup>
            <MenuSeparator />
            <MenuCheckboxItem checked={downloadedOnly} onCheckedChange={setDownloadedOnly}>
              <T>Downloaded only</T>
            </MenuCheckboxItem>
          </MenuPopup>
        </Menu>
      </div>
      <div
        className="mt-2 mb-2 max-h-96 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/60"
        role="region"
        aria-label={gt("Transcription models")}
        tabIndex={0}
      >
        {sortedModels.length === 0 && (
          <p className="px-3 py-3 text-sm text-muted-foreground">
            <T>No models match.</T>
          </p>
        )}
        {renderedModels.map((model) => {
          const card: ModelCardProps = {
            model:
              model.id === requestedDownload && model.state === "downloadable"
                ? { ...model, state: "downloading" }
                : model,
            busy: controlsDisabled,
            canCancel,
            comparisonLanguages: selectedLanguages,
            recommendation: recommendations.get(model.id),
            benchmarkTier: status.benchmarkTier,
            onDownload: () =>
              void run(
                gt("Could not download the model"),
                () => runEnvironmentSpeech(downloadEnvironmentSpeechModel(prepared, model.id)),
                model.id,
              ),
            onSelect: () =>
              void run(gt("Could not select the model"), () =>
                runEnvironmentSpeech(selectEnvironmentSpeechModel(prepared, model.id)),
              ),
            onCancel: () =>
              void run(gt("Could not cancel the download"), () =>
                runEnvironmentSpeech(cancelEnvironmentSpeechModelDownload(prepared, model.id)),
              ),
            onDelete: () =>
              void run(gt("Could not delete the model"), () =>
                runEnvironmentSpeech(removeEnvironmentSpeechModel(prepared, model.id)),
              ),
          };
          return model.active ? (
            <TranscriptionTest
              key={model.id}
              card={card}
              hidden={!sortedModels.includes(model)}
              environmentId={props.testEnvironmentId}
              projectId={props.projectId}
              projectName={props.projectName}
            />
          ) : (
            <ModelCard key={model.id} {...card} />
          );
        })}
      </div>
      {status.supportsModelLinking && canReadFiles ? (
        <form
          className="mb-2 flex flex-col items-start gap-2 @min-[28rem]/voice-models:flex-row @min-[28rem]/voice-models:items-center"
          onSubmit={(event) => {
            event.preventDefault();
            void run(gt("Could not use a model from that path"), async () => {
              await runEnvironmentSpeech(linkEnvironmentSpeechModels(prepared, existingPath));
              setExistingPath("");
            });
          }}
        >
          <div className="w-full min-w-0 flex-1">
            <Input
              size="compact"
              aria-label={gt("Path to a model file or folder already on this environment")}
              placeholder={gt("Already downloaded elsewhere? Paste the model file or folder path")}
              value={existingPath}
              onChange={(e) => setExistingPath(e.target.value)}
            />
          </div>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={controlsDisabled || !existingPath.trim()}
          >
            <T>Use existing</T>
          </Button>
        </form>
      ) : null}
    </SettingsRow>
  );
}

function TranscriptionTest(props: {
  readonly card: ModelCardProps;
  readonly hidden: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly projectName: string | null;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const [transcript, setTranscript] = useState<string | null>(null);
  const draft = transcript ?? "";
  const [showTranscript, setShowTranscript] = useState(false);
  const draftRef = useRef(draft);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed draft to the asynchronous transcription controller
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const speech = useEnvironmentSpeechInput({
    environmentId: props.environmentId,
    projectId: props.projectId,
    projectName: props.projectName,
    ownerKey: JSON.stringify([props.environmentId, props.projectId]),
    cleanup: false,
    readDraft: () => ({
      text: draftRef.current,
      selection: { start: draftRef.current.length, end: draftRef.current.length },
    }),
    commitDraft: (text) => setTranscript(text),
  });
  return (
    <SettingsSearchTarget {...setting("transcription-test")} hidden={props.hidden}>
      <ModelCard
        {...props.card}
        stacked={showTranscript}
        testControls={
          <div className="order-last flex min-w-0 max-w-full basis-full items-center gap-1 @min-[28rem]/model:order-none @min-[28rem]/model:basis-auto">
            <ComposerSpeechRecordingPill
              state={speech.state}
              progress={null}
              level={speech.level}
              onStart={() => void speech.start()}
              onStop={() => void speech.stop()}
              onCancel={() => speech.cancel()}
              onSkipPostProcessing={() => speech.skipPostProcessing()}
            />
            {speech.available ? (
              speech.state.phase === "idle" ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setShowTranscript(true);
                    void speech.start();
                  }}
                >
                  <MicIcon />
                  <T>Test model</T>
                </Button>
              ) : null
            ) : (
              <span className="text-xs text-muted-foreground">
                {speech.status?.supported === false
                  ? speech.status.reason
                  : gt("Waiting for the environment to connect")}
              </span>
            )}
          </div>
        }
      >
        {showTranscript ? (
          <div className="mt-3 flex items-start gap-3 rounded-lg border border-border/60 bg-muted/30 py-1 ps-3 pe-1">
            <div className="min-w-0 flex-1 py-1.5">
              {speech.preview || transcript !== null ? null : (
                <p className="text-xs text-muted-foreground">
                  <T>
                    Say a sentence. Cleanup is skipped, so you see exactly what the model heard.
                  </T>
                </p>
              )}
              {speech.preview || transcript !== null ? (
                <p
                  role="status"
                  aria-label={gt("Test transcript")}
                  className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed"
                >
                  {speech.preview ? (
                    <>
                      {speech.preview.committed}
                      <span className="text-muted-foreground">{speech.preview.tentative}</span>
                    </>
                  ) : (
                    transcript || gt("No speech recognized. Try again.")
                  )}
                </p>
              ) : null}
            </div>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt("Close model test")}
              onClick={() => {
                speech.cancel();
                setShowTranscript(false);
              }}
            >
              <XIcon />
            </Button>
          </div>
        ) : null}
      </ModelCard>
      <VoiceInputSetup
        environmentId={speech.transcriptionEnvironmentId}
        open={speech.setup.open}
        step={speech.setup.step}
        status={speech.status}
        model={speech.setup.model}
        language={speech.setup.language}
        downloading={speech.setup.downloading}
        error={speech.setup.error}
        onOpenChange={speech.setup.setOpen}
        onRetryCatalog={speech.setup.retryCatalog}
        onDownload={() => void speech.setup.download()}
        onCancelDownload={() => void speech.setup.cancelDownload()}
        onStartRecording={() => void speech.setup.startRecording()}
      />
    </SettingsSearchTarget>
  );
}

const percent = (part: number, whole: number) => Math.min(100, Math.floor((part / whole) * 100));

// Outlives the panel, so a download started in Settings still copies after it closes.
const phononInstall = {
  source: null as EnvironmentId | null,
  run: null as { cancelled: boolean } | null, // the environment download a Cancel or new source marks
};

/** Phonon's device copy, from the source environment: download, progress, cancel and remove. */
function PhononRow(props: {
  readonly environmentId: EnvironmentId | null;
  /** The panel's catalog, read from `catalogSource`; shared when it is this row's source. */
  readonly catalog: VoiceModels;
  readonly catalogSource: EnvironmentId | null;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const device = useSyncExternalStore(phonon.subscribe, phonon.device);
  const [slow] = useLocalStorage(PHONON_SLOW_KEY, null, PhononSlowVerdict);
  const environment = useEnvironments().environments.find(
    (candidate) => candidate.environmentId === props.environmentId,
  );
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const connection = Option.getOrNull(usePreparedConnection(props.environmentId));
  const prepared = canOperate ? connection : null;
  const shared = prepared !== null && prepared.environmentId === props.catalogSource;
  const own = useVoiceModels(shared ? null : prepared);
  const catalog = shared ? props.catalog : own;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads this device's Cache Storage copy when Settings opens
  useEffect(() => void phonon.refresh(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a changed source stops a pending copy from the old one; closing Settings does not
  useEffect(() => {
    if (phononInstall.source === props.environmentId) return;
    phononInstall.source = props.environmentId;
    if (phononInstall.run) phononInstall.run.cancelled = true;
  }, [props.environmentId]);
  const listed = catalog.voices.find((voice) => voice.id === PHONON_VOICE.id);
  const release = listed && servesPhononRelease(listed) ? listed : undefined;
  const copy = device.copy ?? "none";
  const complete = copy === "complete";
  const job = device.job;
  const environmentDownloading =
    !complete &&
    (catalog.requestedDownload === PHONON_VOICE.id ||
      listed?.state === "downloading" ||
      listed?.state === "verifying");
  // A copy or a running job stays manageable after the source changes or goes offline.
  if (job === null && copy === "none" && listed === undefined) return null;
  const label = environment?.label ?? connection?.label ?? gt("the environment");
  const size = formatSize(PHONON_BYTES);
  const onEnvironment = release?.state === "installed";
  // A stopped download keeps its verified files, which Remove frees without finishing it.
  const removableFromEnvironment =
    onEnvironment || (listed?.state === "downloadable" && (listed.downloaded ?? 0) > 0);

  const download = async () => {
    if (prepared === null || release === undefined) return;
    const bound = prepared;
    if (!onEnvironment) {
      const run = { cancelled: false };
      phononInstall.run = run;
      const result = await catalog.run(
        gt("Could not download Phonon"),
        () => runEnvironmentSpeech(downloadEnvironmentSpeechModel(bound, PHONON_VOICE.id)),
        PHONON_VOICE.id,
      );
      if (run.cancelled || !result || !speechVoiceDownloadInstalled(result, PHONON_VOICE.id)) {
        return;
      }
    }
    await phonon.download(bound, label).catch((error: unknown) =>
      toastManager.add({
        type: "error",
        title: gt("Could not download Phonon"),
        description: thrownErrorMessage(error, m),
      }),
    );
  };
  const remove = () =>
    void phonon.remove().catch((error: unknown) =>
      toastManager.add({
        type: "error",
        title: gt("Could not remove Phonon"),
        description: thrownErrorMessage(error, m),
      }),
    );

  const cancelEnvironment = () => {
    if (prepared === null) return;
    const bound = prepared;
    if (phononInstall.run) phononInstall.run.cancelled = true;
    void catalog.run(gt("Could not cancel the download"), () =>
      runEnvironmentSpeech(cancelEnvironmentSpeechModelDownload(bound, PHONON_VOICE.id)),
    );
  };

  const description =
    job !== null
      ? gt("Copying from {environment} to this device… {percent}%", {
          environment: job.label,
          percent: percent(job.copied, PHONON_BYTES),
        })
      : environmentDownloading
        ? gt("Downloading to {environment}… {percent}%", {
            environment: label,
            percent: percent(listed?.downloaded ?? 0, PHONON_BYTES),
          })
        : complete
          ? slow !== null
            ? gt(
                "Too slow on this device ({factor}× real time), so replies use a device voice. Retry measures again.",
                { factor: slow.realtime.toFixed(1) },
              )
            : gt("{size} on this device. English replies use it when the voice is Automatic.", {
                size,
              })
          : copy === "partial"
            ? gt("The copy on this device is incomplete. Download repairs it.")
            : listed !== undefined && release === undefined
              ? gt("{environment} serves a different Phonon release.", { environment: label })
              : onEnvironment
                ? gt("{size}. Copies from {environment} to this device.", {
                    size,
                    environment: label,
                  })
                : catalog.canManage
                  ? gt("{size}. {environment} downloads it, then this device keeps a copy.", {
                      size,
                      environment: label,
                    })
                  : gt("{size}. Ask the owner of {environment} to download Phonon.", {
                      size,
                      environment: label,
                    });
  const downloadReason =
    prepared === null
      ? gt("Connect to {environment} to download Phonon", { environment: label })
      : release === undefined
        ? gt("{environment} serves a different Phonon release.", { environment: label })
        : !onEnvironment && !catalog.canManage
          ? gt("Ask the owner of {environment} to download Phonon.", { environment: label })
          : !onEnvironment && catalog.controlsDisabled
            ? gt("{environment} is busy with another download", { environment: label })
            : null;

  return (
    <SettingsRow
      {...setting("voice-phonon")}
      title={gt("Phonon (local, English)")}
      description={description}
      control={
        <div className="flex items-center gap-1.5">
          {job !== null || environmentDownloading ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={job === null && !catalog.canCancel}
              onClick={() => (job === null ? cancelEnvironment() : job.cancel())}
            >
              {gt("Cancel", { $context: "stop a download" })}
            </Button>
          ) : (
            <>
              {complete && slow !== null ? (
                <Button type="button" variant="outline" size="sm" onClick={clearPhononSlowVerdict}>
                  {gt("Retry", { $context: "measure the local voice's speed again" })}
                </Button>
              ) : null}
              {complete ? null : (
                <ReasonedControl
                  label={gt("Download Phonon")}
                  reason={downloadReason}
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        if (downloadReason === null) void download();
                      }}
                    />
                  }
                >
                  <DownloadIcon />
                  {gt("Download", { $context: "button: download the local voice" })}
                </ReasonedControl>
              )}
              {copy !== "none" ? (
                <Button type="button" variant="outline" size="sm" onClick={remove}>
                  {gt("Remove", { $context: "delete the local voice from this device" })}
                </Button>
              ) : null}
              {removableFromEnvironment && catalog.canManage && prepared !== null ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={catalog.controlsDisabled}
                  onClick={() => {
                    const bound = prepared;
                    void catalog.run(
                      gt("Could not remove Phonon from {environment}", { environment: label }),
                      () =>
                        runEnvironmentSpeech(removeEnvironmentSpeechModel(bound, PHONON_VOICE.id)),
                    );
                  }}
                >
                  {gt("Remove from {environment}", { environment: label })}
                </Button>
              ) : null}
            </>
          )}
        </div>
      }
    />
  );
}

// Phonon is English only, so its Test voice sample stays English in every UI language.
const PHONON_SAMPLE = "This is how replies will sound.";

const FRONT_MODEL_OFF = "off";
const EMPTY_ENVIRONMENT_IDS: readonly EnvironmentId[] = [];
const ENGINE_BUILT_IN = "built-in";
const seconds = (ms: number) => (ms / 1000).toFixed(1);

/** Where a pipeline step runs and what of it leaves this machine, under its row. */
function PipelineFacts(props: { readonly runs: string; readonly leaves: string | null }) {
  const gt = useGT();
  return (
    <span className="flex flex-col gap-0.5" data-voice-pipeline-facts="true">
      <span>{gt("Runs on: {place}", { place: props.runs })}</span>
      <span>{props.leaves ?? gt("Nothing leaves this machine.")}</span>
    </span>
  );
}

/** The transcription destination as the pipeline names it. */
interface SpeechPlace {
  readonly runs: string;
  /** Null when audio stays on this machine. */
  readonly leaves: string | null;
  /** Where turn detection runs: with the transcriber, except on this device. */
  readonly endpoints: string;
}

function useSpeechPlace(
  destination: ReturnType<typeof useVoiceTranscriptionDestination>,
): SpeechPlace | null {
  const gt = useGT();
  const connection = Option.getOrNull(usePreparedConnection(destination.environmentId));
  const here = gt("this device");
  if (destination.device === true) return { runs: here, leaves: null, endpoints: here };
  // An SSH tunnel listens on loopback, but its server is the remote machine.
  const local =
    connection !== null &&
    connection.target._tag !== "SshConnectionTarget" &&
    isLoopbackHostname(URL.parse(connection.httpBaseUrl)?.hostname ?? "");
  const server = local ? here : (destination.label ?? gt("your server"));
  const serverLeaves = local ? null : gt("Your voice, to {server}.", { server });
  if (destination.cloudProvider !== undefined) {
    const provider = CLOUD_SPEECH_LABELS[destination.cloudProvider];
    return {
      runs: provider,
      leaves: gt("Your voice, to {provider}.", { provider }),
      endpoints: server,
    };
  }
  if (destination.environmentId === null) return null;
  return { runs: server, leaves: serverLeaves, endpoints: server };
}

/**
 * The front model row: Off, or a runtime of `environmentId` with the server's disclosure, measured
 * time here and revocable consent per destination. Refused runtimes are listed disabled with why.
 */
function FrontModelRow(props: {
  readonly environmentId: EnvironmentId | null;
  readonly runtimes: ReadonlyArray<FrontModelRuntime>;
  readonly chosen: FrontModelRuntime | null;
  readonly consent: Readonly<Record<string, boolean>>;
  /** Destinations that may also get the project's names; an older grant lacks this. */
  readonly projectTerms: Readonly<Record<string, boolean>>;
  readonly turns: ReturnType<typeof useVoiceTurns>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const settings = useClientSettings();
  const updateSettings = useUpdateEnvironmentSettings(props.environmentId);
  const { chosen, runtimes, consent, projectTerms, turns, environmentId } = props;
  // One grant covers both, so Allow and Revoke always write the two together.
  const grant = (origin: string, allowed: boolean) =>
    updateSettings({
      voiceFrontModelConsent: { [origin]: allowed },
      voiceFrontModelProjectTerms: { [origin]: allowed },
    });
  const measured = (runtime: FrontModelRuntime) => typicalTime(turns[runtime.key], "model");
  const recommended =
    runtimes.find((runtime) => {
      const time = measured(runtime);
      return (
        runtime.destination !== null &&
        consent[runtime.destination] === true &&
        time !== null &&
        time.ms <= FRONT_MODEL_RECOMMENDED_MS
      );
    })?.key ?? FRONT_MODEL_OFF;
  const choose = (key: string) => {
    if (environmentId === null) return;
    const selection = runtimes.find((candidate) => candidate.key === key)?.selection ?? null;
    const others = Object.fromEntries(
      Object.entries(settings.voiceFrontModels).filter(([id]) => id !== environmentId),
    );
    void updateClientSettings({
      voiceFrontModels: selection === null ? others : { ...others, [environmentId]: selection },
    });
  };
  const optionLabel = (runtime: FrontModelRuntime) => {
    if (runtime.missing === true) return gt("{name} (unavailable)", { name: runtime.name });
    switch (runtime.route) {
      case "subscription":
        return gt("{name} (your plan)", { name: runtime.name });
      case "endpoint":
        return gt("{name} via {host}", {
          name: runtime.name,
          host: destinationHost(runtime.destination ?? ""),
        });
      case "key":
        return gt("{name} (API key)", { name: runtime.name });
      case null:
        return runtime.name;
    }
  };
  const refusal = (runtime: FrontModelRuntime) =>
    runtime.refused === undefined
      ? gt("Not offered here now. Choose Off to stop using it.")
      : frontModelReasonText(runtime.refused, messages);
  const optionHint = (runtime: FrontModelRuntime) => {
    if (runtime.destination === null) return refusal(runtime);
    const time = measured(runtime);
    return time === null
      ? gt("Not measured on this device yet")
      : gt("Typically {seconds} s to its first words here", { seconds: seconds(time.ms) });
  };
  const recommendedTag = (
    <Badge variant="outline" size="sm">
      {gt("Recommended")}
    </Badge>
  );
  const destination = chosen?.destination ?? null;
  const allowed = destination !== null && consent[destination] === true;
  // Allowed before project names were disclosed: the conversation runs without them until renewed.
  const renewed = allowed && projectTerms[destination] === true;
  // Grants live on the server for every device, so each stays revocable whatever is chosen here.
  // Named by full origin: http and https on one host are two grants.
  const granted = Object.keys(consent).filter((origin) => consent[origin] === true);
  const grants =
    granted.length === 0 ? null : (
      <ul aria-label={gt("Allowed front model destinations")} className="flex flex-col gap-1">
        {granted.map((origin) => (
          <li key={origin} className="flex items-center gap-1.5">
            <span>{gt("Allowed: {origin}", { origin })}</span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label={gt("Revoke {origin}", { origin })}
              onClick={() => grant(origin, false)}
            >
              {gt("Revoke", { $context: "withdraw consent for voice replies" })}
            </Button>
          </li>
        ))}
      </ul>
    );
  return (
    <SettingsRow
      {...setting("voice-front-model")}
      title={gt("Front model", {
        $context: "the model that answers first in a voice conversation",
      })}
      description={gt(
        "Answers you at once and passes your words on to the agent. Off sends your words straight to the agent.",
      )}
      status={
        chosen === null ? (
          grants
        ) : destination === null ? (
          <span className="flex flex-col gap-0.5">
            <span>{refusal(chosen)}</span>
            {grants}
          </span>
        ) : (
          <span className="flex flex-col gap-0.5">
            <PipelineFacts
              runs={destinationHost(destination)}
              leaves={gt(
                "What you say, a short summary of this thread, and names from this project (file, folder and exported code names, the branch, the project dictionary) go to {destination}.",
                { destination },
              )}
            />
            {chosen.route === "subscription" ? (
              <span>{gt("Uses your plan's limits; no per-token charge.")}</span>
            ) : chosen.route === "key" ? (
              <span>{gt("Billed per token to this API key.")}</span>
            ) : null}
            <span data-voice-front-model-consent="true">
              {renewed
                ? gt("You allowed {destination}.", { destination })
                : allowed
                  ? gt("You allowed {destination} without project names.", { destination })
                  : gt("Nothing goes to {destination} until you allow it here.", { destination })}
            </span>
            {grants}
          </span>
        )
      }
      control={
        <div className="flex min-w-0 items-center gap-1.5">
          <Select
            value={chosen?.key ?? FRONT_MODEL_OFF}
            onValueChange={(value) => {
              if (value !== null) choose(value);
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={gt("Front model")}
              className="min-w-0 @min-[32rem]/settings-row:max-w-64"
            >
              <SelectValue>
                <span className="truncate">
                  {chosen === null ? gt("Off: send my words directly") : optionLabel(chosen)}
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={FRONT_MODEL_OFF}>
                <span className="flex flex-col">
                  <span className="flex items-center gap-1.5">
                    {gt("Off: send my words directly")}
                    {recommended === FRONT_MODEL_OFF ? recommendedTag : null}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {gt("Nothing leaves this machine for it")}
                  </span>
                </span>
              </SelectItem>
              {runtimes.map((runtime) => (
                <SelectItem
                  key={runtime.key}
                  value={runtime.key}
                  disabled={runtime.selection === null}
                >
                  <span className="flex flex-col">
                    <span className="flex items-center gap-1.5">
                      {optionLabel(runtime)}
                      {recommended === runtime.key ? recommendedTag : null}
                    </span>
                    <span className="text-xs text-muted-foreground">{optionHint(runtime)}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {destination === null || renewed ? null : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => grant(destination, true)}
            >
              {gt("Allow", { $context: "consent to voice replies" })}
            </Button>
          )}
        </div>
      }
    />
  );
}

const sameChord = (left: SnapShotKeyChord | null, right: SnapShotKeyChord | null) =>
  JSON.stringify(left) === JSON.stringify(right);

function VoiceShortcutRecorder(props: {
  readonly action: VoiceShortcutAction;
  readonly label: string;
}) {
  const gt = useGT();
  const shortcuts = useClientSettings((settings) => settings.voiceConversationShortcuts);
  const [error, setError] = useState<string | null>(null);
  const chord = shortcuts[props.action];
  const chordKey = JSON.stringify(chord);
  const [taken, setTaken] = useState<string | null>(null); // the saved chord another app held
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the OS whether the saved chord is still free each time Settings shows it
  useEffect(() => {
    if (chord === null) return;
    let live = true;
    void desktopVoiceShortcuts()
      ?.checkVoiceShortcut(chord)
      .then(
        (free) => {
          if (live && !free) setTaken(JSON.stringify(chord));
        },
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [chord]);
  const save = (next: SnapShotKeyChord | null) => {
    setError(null);
    void updateClientSettings({
      voiceConversationShortcuts: { ...shortcuts, [props.action]: next },
    });
  };
  const recorder = useSnapShotShortcutRecorder({
    shortcut: chord,
    label: gt("{action} shortcut", { action: props.label }),
    allowModifierPairs: false,
    onStart: () => setError(null),
    onError: setError,
    onRecord: (next) => {
      if (isModifierPairShortcut(next)) return; // narrows the type; the recorder refuses pairs
      const other = Object.entries(shortcuts).find(
        ([action, used]) => action !== props.action && sameChord(used, next),
      );
      if (other) return setError(gt("Another voice shortcut already uses this."));
      save(next);
    },
  });
  const message = recorder.recording
    ? gt("Press your shortcut. Esc cancels.")
    : (error ??
      (chord !== null && taken === chordKey ? gt("Taken by another app or shortcut.") : null));
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm">{props.label}</span>
        <div className="flex items-center gap-1">
          {recorder.input}
          {chord === null ? null : (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={gt("Clear {action} shortcut", { action: props.label })}
              onClick={() => save(null)}
            >
              {gt("Clear", { $context: "removes a keyboard shortcut" })}
            </Button>
          )}
        </div>
      </div>
      {message === null ? null : (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      )}
    </div>
  );
}

/** Desktop only: chords that reach a conversation while T3 Code is behind another app. */
function VoiceShortcutSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  return (
    <SettingsRow
      {...setting("voice-conversation-shortcuts")}
      title={gt("Global shortcuts")}
      description={gt(
        "Work from any app, only while a conversation is open. Press Talk to start talking and again to send. Stop agent brings T3 Code forward with its Stop button focused; it never stops the agent itself.",
      )}
    >
      <div className="flex flex-col gap-2 pb-3">
        <VoiceShortcutRecorder
          action="talk"
          label={gt("Talk", { $context: "global shortcut that starts and sends speech" })}
        />
        <VoiceShortcutRecorder action="stopAudio" label={gt("Stop audio")} />
        <VoiceShortcutRecorder
          action="stopAgent"
          label={gt("Stop agent", { $context: "global shortcut that focuses the Stop button" })}
        />
      </div>
    </SettingsRow>
  );
}

/** Listening mode and the voice and rate replies are read with. */
function ConversationSettings(props: {
  readonly phononSource: EnvironmentId | null;
  readonly catalog: VoiceModels;
  readonly catalogSource: EnvironmentId | null;
  readonly destination: ReturnType<typeof useVoiceTranscriptionDestination>;
  /** Whose runtimes the front model row offers. */
  readonly frontModelSource: EnvironmentId | null;
  /** The Settings scope's environments; ElevenLabs is set up for exactly one. */
  readonly scopeEnvironmentIds: readonly EnvironmentId[];
}) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const settings = useClientSettings();
  const speechPlace = useSpeechPlace(props.destination);
  const frontModelEnvironment = useEnvironment(props.frontModelSource);
  const serverSettings = frontModelEnvironment?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const frontModelProviders =
    useEnvironmentProviders().get(props.frontModelSource ?? ("" as EnvironmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const choice =
    props.frontModelSource === null
      ? null
      : (settings.voiceFrontModels[props.frontModelSource] ?? null);
  // A server that cannot list runtimes offers none; a saved choice still shows, as unavailable.
  const eligibility = useFrontModelEligibility({
    environmentId: props.frontModelSource,
    supported: frontModelEnvironment?.serverConfig?.environment.capabilities.voiceSessions === true,
    providers: frontModelProviders,
    textGenerators: serverSettings.textGenerators,
  });
  const runtimes = frontModelRuntimes({
    rows: eligibility ?? [],
    chosen: choice,
    providers: frontModelProviders,
    textGenerators: serverSettings.textGenerators,
    resolve: messages,
  });
  const chosenRuntime =
    choice === null
      ? null
      : (runtimes.find((runtime) => runtime.key === frontModelKey(choice)) ?? null);
  const turns = useVoiceTurns();
  const typical = typicalTime(turns[chosenRuntime?.key ?? DIRECT_RELAY_TURNS], "response");
  const conversationActive = useVoiceConversationActive();
  const runnable = phononRunnable();
  const phononDevice = useSyncExternalStore(phonon.subscribe, phonon.device);
  const [slow] = useLocalStorage(PHONON_SLOW_KEY, null, PhononSlowVerdict);
  // A remembered slow verdict sends English replies to a device voice too.
  const phononReady = runnable && phononDevice.copy === "complete" && slow === null;
  const [voices, setVoices] = useState<ReadonlyArray<SpeechSynthesisVoice>>([]);
  const [testing, setTesting] = useState<AbortController | null>(null);
  // Why the last Test voice fell back from Phonon to a device voice, shown as the strip shows it.
  const [testNotice, setTestNotice] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the speech engine's installed voices while settings are open
  useEffect(() => subscribeInstalledVoices(setVoices), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops a test playback when settings close
  useEffect(() => () => testing?.abort(), [testing]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a conversation that starts takes the page's player from a running Test voice
  useEffect(() => {
    if (conversationActive) testing?.abort();
  }, [conversationActive, testing]);
  const chosen = settings.voiceConversationVoice;
  const captionsOnly = chosen === VOICE_CONVERSATION_CAPTIONS_ONLY;
  const elevenLabsTarget =
    props.scopeEnvironmentIds.length === 1 ? props.scopeEnvironmentIds[0]! : null;
  const elevenLabsEnvironment = useEnvironment(elevenLabsTarget);
  // What a conversation on the target speaks with: Test voice and the pipeline say the same.
  const elevenLabs =
    elevenLabsTarget !== null &&
    elevenLabsEnvironment?.serverConfig?.environment.capabilities.elevenLabsVoice === true
      ? (settings.voiceElevenLabs[elevenLabsTarget] ?? null)
      : null;
  const automaticLabel = phononReady
    ? gt("Automatic (Phonon)", {
        $context: "voice choice: Phonon for English, else the best installed voice",
      })
    : gt("Automatic", {
        $context: "voice choice: best installed voice for the language",
      });
  const chosenLabel =
    chosen === VOICE_CONVERSATION_AUTOMATIC
      ? automaticLabel
      : captionsOnly
        ? gt("Captions only")
        : (voices.find((voice) => voice.voiceURI === chosen)?.name ??
          gt("Unavailable voice: the automatic one is used"));
  const elevenLabsLeaves =
    elevenLabs === null || captionsOnly
      ? null
      : gt("The text read aloud from replies, from {environment} to ElevenLabs.", {
          environment: elevenLabsEnvironment?.label ?? "",
        });
  const testsPhonon =
    phononReady && chosen === VOICE_CONVERSATION_AUTOMATIC && phononSpeaks(agentVoice());
  const testSample = testsPhonon ? PHONON_SAMPLE : gt("This is how replies will sound.");
  const testVoice = () => {
    const controller = new AbortController();
    unlockNotificationAudio(); // in the click: the page player needs a running context
    setTesting(controller);
    setTestNotice(null);
    const { rate, ...voice } = agentVoice();
    const device = createDeviceSpeechOutput();
    let output: SpeechOutput = device;
    if (testsPhonon) {
      output = phononSpeechOutput(phonon.open(), device, {
        renders: () => true,
        onFallback: (error) => {
          if (!controller.signal.aborted)
            setTestNotice(phononFallbackReason(error) ?? phononFallbackReason(null));
        },
      });
    }
    if (elevenLabs !== null && elevenLabsTarget !== null) {
      output = elevenLabsSpeechOutput({
        environmentId: elevenLabsTarget,
        choice: elevenLabs,
        device: output,
        allowed: () => getClientSettings().voiceElevenLabs[elevenLabsTarget] !== undefined,
        onFallback: (error) => {
          if (!controller.signal.aborted)
            setTestNotice(elevenLabsFallbackReason(error, elevenLabsTarget));
        },
      });
    }
    void output
      .speak(testSample, { voice: { ...voice, reply: true }, rate, signal: controller.signal })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          toastManager.add({ type: "error", title: thrownErrorMessage(error) });
      })
      .finally(() => {
        output.close?.();
        setTesting((current) => (current === controller ? null : current));
      });
  };
  return (
    <SettingsSection id="voice-conversations" title={gt("Conversations")}>
      <SettingsRow
        {...setting("voice-engine")}
        title={gt("Engine", { $context: "what runs a voice conversation" })}
        description={gt(
          "Built-in runs the four steps below. Realtime voice models will plug in here later.",
        )}
        control={
          <Select value={ENGINE_BUILT_IN}>
            <SelectTrigger size="sm" aria-label={gt("Voice engine")}>
              <SelectValue>
                {gt("Built-in", { $context: "the voice engine T3 Code ships" })}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={ENGINE_BUILT_IN}>
                {gt("Built-in", { $context: "the voice engine T3 Code ships" })}
              </SelectItem>
              <SelectItem value="gpt-live" disabled>
                {gt("GPT-Live (coming later)")}
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        {...setting("voice-conversation-listen")}
        title={gt("Hearing you finish")}
        description={`${messages(LISTEN_MODES[settings.voiceConversationListen].hint)}.`}
        status={
          <PipelineFacts
            runs={
              settings.voiceConversationListen === "push-to-talk"
                ? gt("this device")
                : (speechPlace?.endpoints ?? gt("this device"))
            }
            leaves={
              settings.voiceConversationListen === "push-to-talk"
                ? null
                : (speechPlace?.leaves ?? null)
            }
          />
        }
        control={
          <Select
            value={settings.voiceConversationListen}
            onValueChange={(value) => {
              if (value)
                void updateClientSettings({
                  voiceConversationListen: value as VoiceConversationListen,
                });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Listening mode")}>
              <SelectValue>
                {messages(LISTEN_MODES[settings.voiceConversationListen].label)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {(Object.keys(LISTEN_MODES) as VoiceConversationListen[]).map((mode) => (
                <SelectItem key={mode} value={mode}>
                  <span className="flex flex-col">
                    {messages(LISTEN_MODES[mode].label)}
                    <span className="text-xs text-muted-foreground">
                      {messages(LISTEN_MODES[mode].hint)}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        {...setting("voice-conversation-transcription")}
        title={gt("Speech to text")}
        description={gt("Turns what you say into the words that are sent.")}
        status={
          speechPlace === null ? (
            gt("Choose where speech is transcribed below.")
          ) : (
            <PipelineFacts runs={speechPlace.runs} leaves={speechPlace.leaves} />
          )
        }
        control={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              document.getElementById("voice-transcription")?.scrollIntoView({ block: "start" })
            }
          >
            {gt("Change", { $context: "jump to where speech is transcribed" })}
          </Button>
        }
      />
      <FrontModelRow
        environmentId={props.frontModelSource}
        runtimes={runtimes}
        chosen={chosenRuntime}
        consent={serverSettings.voiceFrontModelConsent}
        projectTerms={serverSettings.voiceFrontModelProjectTerms}
        turns={turns}
      />
      <SettingsRow
        {...setting("voice-conversation-voice")}
        title={gt("Voice", { $context: "the voice replies are read aloud with" })}
        status={
          captionsOnly ? (
            gt("Replies show as captions only.")
          ) : (
            <span className="flex flex-col gap-0.5">
              {elevenLabs === null ? (
                <PipelineFacts runs={gt("this device")} leaves={null} />
              ) : (
                <>
                  <PipelineFacts runs="ElevenLabs" leaves={elevenLabsLeaves} />
                  <span>
                    {gt(
                      "Test voice uses {count, plural, one {{count} ElevenLabs character} other {{count} ElevenLabs characters}}.",
                      { count: Array.from(testSample).length },
                    )}
                  </span>
                </>
              )}
              {testNotice === null ? null : <span data-voice-test-notice="true">{testNotice}</span>}
            </span>
          )
        }
        description={
          phononReady
            ? gt("English replies are read by Phonon, others by a voice installed on this device.")
            : gt("Replies are read by a voice installed on this device.")
        }
        control={
          <div className="flex min-w-0 items-center gap-1.5">
            <Select
              value={chosen}
              onValueChange={(value) => {
                if (value !== null) void updateClientSettings({ voiceConversationVoice: value });
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt("Reply voice")}
                className="min-w-0 @min-[32rem]/settings-row:max-w-64"
              >
                <SelectValue>
                  <span className="truncate">{chosenLabel}</span>
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value={VOICE_CONVERSATION_AUTOMATIC}>{automaticLabel}</SelectItem>
                <SelectItem value={VOICE_CONVERSATION_CAPTIONS_ONLY}>
                  {gt("Captions only")}
                </SelectItem>
                {voices.map((voice) => (
                  <SelectItem key={voice.voiceURI} value={voice.voiceURI}>
                    <span className="flex min-w-0 gap-2">
                      <span className="truncate">{voice.name}</span>
                      <span className="text-muted-foreground">{voice.lang}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <ReasonedControl
              label={testing ? gt("Stop test voice") : gt("Test voice")}
              reason={
                captionsOnly
                  ? gt("Captions only has no voice to test")
                  : conversationActive && !testing
                    ? gt("A voice conversation is using the speaker")
                    : null
              }
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={testing ? gt("Stop test voice") : gt("Test voice")}
                  onClick={() => {
                    if (testing) testing.abort();
                    else if (!captionsOnly && !conversationActive) testVoice();
                  }}
                />
              }
            >
              {testing ? <SquareIcon /> : <PlayIcon />}
            </ReasonedControl>
          </div>
        }
      />
      <ElevenLabsRow
        environmentId={elevenLabsTarget}
        several={props.scopeEnvironmentIds.length > 1}
      />
      {runnable ? (
        <PhononRow
          environmentId={props.phononSource}
          catalog={props.catalog}
          catalogSource={props.catalogSource}
        />
      ) : null}
      <SettingsRow
        {...setting("voice-conversation-rate")}
        title={gt("Speaking rate")}
        description={
          elevenLabs !== null
            ? gt(
                "How fast device voices read replies aloud. ElevenLabs and Phonon keep their own pace.",
              )
            : phononReady
              ? gt("How fast device voices read replies aloud. Phonon keeps its own pace.")
              : gt("How fast replies are read aloud.")
        }
        control={
          <Select
            value={settings.voiceConversationRate}
            onValueChange={(value) => {
              if (value !== null) void updateClientSettings({ voiceConversationRate: value });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Speaking rate")}>
              <SelectValue>{gt("{rate}×", { rate: settings.voiceConversationRate })}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {CONVERSATION_RATES.map((rate) => (
                <SelectItem key={rate} value={rate}>
                  {gt("{rate}×", { rate })}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {desktopVoiceShortcuts() === undefined ? null : <VoiceShortcutSettings />}
      <SettingsRow
        {...setting("voice-conversation-summary")}
        title={gt("Response time and what leaves this machine")}
        description={
          typical === null
            ? gt("Not measured on this device yet. It fills in as you talk.")
            : chosenRuntime === null
              ? gt(
                  "Typically {seconds} s from when you stop talking until your words are sent, over the last {count, plural, one {{count} turn} other {{count} turns}} here.",
                  { seconds: seconds(typical.ms), count: typical.turns },
                )
              : gt(
                  "Typically {seconds} s from when you stop talking to the first spoken words, over the last {count, plural, one {{count} turn} other {{count} turns}} here.",
                  { seconds: seconds(typical.ms), count: typical.turns },
                )
        }
      >
        <ul
          aria-label={gt("What leaves this machine")}
          className="list-disc ps-5 pb-3 text-xs text-muted-foreground"
        >
          <li>{gt("What you say, as a message to the thread's agent, as typing does.")}</li>
          {speechPlace?.leaves == null ? null : <li>{speechPlace.leaves}</li>}
          {elevenLabsLeaves === null ? null : <li>{elevenLabsLeaves}</li>}
          {chosenRuntime?.destination == null ? null : (
            <li>
              {serverSettings.voiceFrontModelConsent[chosenRuntime.destination] === true &&
              serverSettings.voiceFrontModelProjectTerms[chosenRuntime.destination] !== true
                ? gt("What you say and a short summary of this thread go to {destination}.", {
                    destination: chosenRuntime.destination,
                  })
                : gt(
                    "What you say, a short summary of this thread, and names from this project (file, folder and exported code names, the branch, the project dictionary) go to {destination}.",
                    { destination: chosenRuntime.destination },
                  )}
            </li>
          )}
        </ul>
      </SettingsRow>
    </SettingsSection>
  );
}

export function VoiceSettingsPanel() {
  const messages = useMessages();
  const setting = useSearchableSetting();
  const gt = useGT();
  const cleanupEnabled = useCleanupGrant() !== null;
  const settings = useClientSettings();
  const settingsScope = useOptionalSettingsScope();
  const destination = useVoiceTranscriptionDestination();
  const appleSpeechLocales = useAppleSpeechLocales();
  const appleSpeechLanguages =
    !appleSpeechLocales.includes(settings.speechLanguage) &&
    supportsAppleSpeechLocale(appleSpeechLocales, settings.speechLanguage)
      ? [...appleSpeechLocales, settings.speechLanguage]
      : appleSpeechLocales;
  const appleSpeechAvailable = appleSpeechLocales.length > 0;
  const appleSpeechLabel = appleSpeechAvailable
    ? APPLE_SPEECH_LABEL
    : gt("Apple Speech (unavailable)");
  const canManageKey = useEnvironmentScope(destination.environmentId, AuthSettingsWriteScope);
  const [pendingCloud, setPendingCloud] = useState<{
    provider: CloudSpeechProvider;
    environmentId: EnvironmentId;
  } | null>(null);
  const { environments } = useEnvironments();
  const [microphones, setMicrophones] = useState<BrowserMicrophone[]>([]);
  const prepared = destination.cloudProvider ? null : destination.prepared;
  const catalog = useVoiceModels(prepared);
  // Hosted clients have no primary, so the selected Settings environment is the next source.
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const phononSource =
    destination.environmentId ?? settingsScope?.environment?.environmentId ?? primaryEnvironmentId;

  const refreshMicrophones = useStableCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await listAudioInputs();
      setMicrophones(devices);
      updateMicrophoneOrder((order) => rememberMicrophones(order, devices));
    } catch {
      setMicrophones([]);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to microphone device changes while settings are open
  useEffect(() => {
    queueMicrotask(() => void refreshMicrophones());
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    const onChange = () => void refreshMicrophones();
    mediaDevices.addEventListener("devicechange", onChange);
    return () => mediaDevices.removeEventListener("devicechange", onChange);
  }, [refreshMicrophones]);
  const modelStatus = catalog.status;
  const target = settingsScope?.target;
  const members = settingsScope?.scope.members;
  const project =
    members?.find(
      (member) => member.environmentId === target?.environmentId && member.id === target.projectId,
    ) ?? members?.[0];

  const order = microphoneOrder(settings);
  const selectedMicrophone = preferredMicrophoneId(order, microphones);
  const environmentChoices = environments.map((environment) => ({
    environment,
    value: JSON.stringify(["environment", environment.environmentId]),
  }));
  const cloudGroups = environments
    .filter(
      (environment) => environment.serverConfig?.environment.capabilities.cloudVoiceTranscription,
    )
    .map((environment) => ({
      environment,
      choices: CloudSpeechProvider.literals.map((provider) => ({
        environment,
        provider,
        value: JSON.stringify(["cloud", environment.environmentId, provider]),
      })),
    }));
  const cloudChoices = cloudGroups.flatMap((group) => group.choices);
  const destinationValue = destination.device
    ? DEVICE
    : destination.cloudProvider
      ? JSON.stringify(["cloud", destination.environmentId, destination.cloudProvider])
      : destination.environmentId
        ? JSON.stringify(["environment", destination.environmentId])
        : OFF;
  const cloudEnvironment = environments.find(
    (env) => env.environmentId === pendingCloud?.environmentId,
  );
  // OpenRouter users without settings access still manage their own model choice.
  const manageLabel =
    destination.cloudProvider === "openrouter" ? gt("Manage OpenRouter") : gt("Manage key");
  const chosenEnvironment = environments.find(
    (environment) => environment.environmentId === destination.environmentId,
  );
  const chosenUnsupported =
    !destination.cloudProvider &&
    chosenEnvironment?.serverConfig != null &&
    chosenEnvironment.serverConfig.environment.capabilities.voiceTranscription !== true;
  const model = prepared && modelStatus?.supported ? modelStatus : null;

  return (
    <SettingsPageContainer
      searchTargetFallbacks={{
        "speech-language":
          model || destination.cloudProvider || destination.device
            ? undefined
            : "voice-transcription-destination",
        "speech-models": prepared ? undefined : "voice-transcription-destination",
        "speech-hardware": prepared && model ? undefined : "voice-transcription-destination",
        "speech-streaming": prepared && model ? undefined : "voice-transcription-destination",
        "transcription-test": !prepared
          ? "voice-transcription-destination"
          : !model || model.state === "missing-model"
            ? "speech-models"
            : undefined,
        "speech-post-processing-model":
          cleanupEnabled && settingsScope ? undefined : "speech-post-processing",
        "speech-correction-word": cleanupEnabled ? undefined : "speech-post-processing",
      }}
    >
      <SettingsSection id="voice-input" title={gt("Input")}>
        <SettingsRow
          {...setting("voice-microphone")}
          title={gt("Microphone")}
          description={gt("Voice input uses the first connected microphone in this list.")}
          control={
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label={gt("Refresh microphones")}
                    onClick={() => void refreshMicrophones()}
                  >
                    <RefreshCwIcon />
                  </Button>
                }
              />
              <TooltipPopup>
                <T>Refresh microphones</T>
              </TooltipPopup>
            </Tooltip>
          }
        >
          <div className="mt-3 pb-2">
            <MicrophoneOrderList order={order} devices={microphones} />
          </div>
        </SettingsRow>
        <MicrophoneTest
          key={selectedMicrophone}
          microphoneId={selectedMicrophone}
          onMicrophoneAccess={() => void refreshMicrophones()}
        />
        <SettingsRow
          {...setting("dictation-shortcut-mode")}
          title={gt("Dictation shortcut")}
          description={`${messages(SHORTCUT_MODES[settings.voiceShortcutMode].hint)}.`}
          control={
            <Select
              value={settings.voiceShortcutMode}
              onValueChange={(value) => {
                if (value)
                  void updateClientSettings({ voiceShortcutMode: value as VoiceShortcutMode });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Dictation shortcut mode")}>
                <SelectValue>
                  {messages(SHORTCUT_MODES[settings.voiceShortcutMode].label)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {(Object.keys(SHORTCUT_MODES) as VoiceShortcutMode[]).map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    <span className="flex flex-col">
                      {messages(SHORTCUT_MODES[mode].label)}
                      <span className="text-xs text-muted-foreground">
                        {messages(SHORTCUT_MODES[mode].hint)}
                      </span>
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <ConversationSettings
        phononSource={phononSource}
        catalog={catalog}
        catalogSource={prepared?.environmentId ?? null}
        destination={destination}
        frontModelSource={
          settingsScope?.environment?.environmentId ??
          primaryEnvironmentId ??
          destination.environmentId
        }
        scopeEnvironmentIds={settingsScope?.scope.environmentIds ?? EMPTY_ENVIRONMENT_IDS}
      />

      <SettingsSection id="voice-transcription" title={gt("Transcription")}>
        <SettingsRow
          {...setting("voice-transcription-destination")}
          title={gt("Transcribe with")}
          description={
            destination.environmentId && chosenUnsupported
              ? gt("{label} can’t transcribe audio locally. Choose another destination.", {
                  label: chosenEnvironment.label,
                })
              : gt("Where your speech is turned into text.")
          }
          control={
            <div className="flex w-full min-w-0 items-center gap-1.5 @min-[32rem]/settings-row:w-auto">
              <Select
                value={destinationValue}
                onValueChange={(value) => {
                  if (!value) return;
                  const cloud = cloudChoices.find((choice) => choice.value === value);
                  if (cloud) {
                    setPendingCloud({
                      environmentId: cloud.environment.environmentId,
                      provider: cloud.provider,
                    });
                    return;
                  }
                  setPendingCloud(null);
                  const chosen = environmentChoices.find((choice) => choice.value === value);
                  if (value === OFF) chooseAudioDestination(null);
                  else if (value === DEVICE) chooseAudioDestination({ kind: "device" });
                  else if (chosen)
                    chooseAudioDestination({
                      kind: "environment",
                      environmentId: chosen.environment.environmentId,
                    });
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={gt("Transcribe with")}
                  className="min-w-0 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:max-w-72"
                >
                  <SelectValue>
                    <span className="flex min-w-0 items-center gap-2">
                      {destination.device ? (
                        <LaptopIcon aria-hidden className="size-4" />
                      ) : destination.cloudProvider ? (
                        <CloudSpeechLogo provider={destination.cloudProvider} />
                      ) : destination.environmentId ? (
                        <MonitorIcon aria-hidden className="size-4" />
                      ) : (
                        <MicOffIcon aria-hidden className="size-4" />
                      )}
                      <span className="truncate">
                        {destination.device
                          ? appleSpeechLabel
                          : destination.cloudProvider
                            ? CLOUD_SPEECH_LABELS[destination.cloudProvider]
                            : destination.environmentId
                              ? (chosenEnvironment?.label ?? gt("Chosen environment (unavailable)"))
                              : gt("Off")}
                        {destination.cloudProvider && (
                          <span className="text-muted-foreground">
                            {" via "}
                            {chosenEnvironment?.label ?? gt("unavailable environment")}
                          </span>
                        )}
                      </span>
                    </span>
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value={OFF}>
                    <span className="flex items-center gap-2">
                      <MicOffIcon aria-hidden className="size-4" />
                      <T>Off</T>
                    </span>
                  </SelectItem>
                  {(appleSpeechAvailable || destination.device) && (
                    <SelectGroup>
                      <SelectGroupLabel>
                        <T>On this Mac</T>
                      </SelectGroupLabel>
                      <SelectItem value={DEVICE}>
                        <span className="flex items-center gap-2">
                          <LaptopIcon aria-hidden className="size-4" />
                          {appleSpeechLabel}
                        </span>
                      </SelectItem>
                    </SelectGroup>
                  )}
                  {environmentChoices.length > 0 && (
                    <SelectGroup>
                      <SelectGroupLabel>
                        <T>On an environment</T>
                      </SelectGroupLabel>
                      {environmentChoices.map(({ environment, value }) => (
                        <SelectItem key={value} value={value}>
                          <span className="flex items-center gap-2">
                            <MonitorIcon aria-hidden className="size-4" />
                            {environment.label}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  )}
                  {cloudGroups.map(({ environment, choices }) => (
                    <SelectGroup key={environment.environmentId}>
                      <SelectGroupLabel>
                        <T>
                          Cloud via <Var>{environment.label}</Var>
                        </T>
                      </SelectGroupLabel>
                      {choices.map(({ value, provider }) => (
                        <SelectItem
                          key={value}
                          value={value}
                          aria-label={`${CLOUD_SPEECH_LABELS[provider]} via ${environment.label}`}
                        >
                          <span className="flex items-center gap-2">
                            <CloudSpeechLogo provider={provider} />
                            {CLOUD_SPEECH_LABELS[provider]}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ))}
                  {destination.environmentId &&
                  (!chosenEnvironment ||
                    (destination.cloudProvider &&
                      !cloudChoices.some((option) => option.value === destinationValue))) ? (
                    <SelectItem value={destinationValue}>
                      <T>Chosen environment (unavailable)</T>
                    </SelectItem>
                  ) : null}
                </SelectPopup>
              </Select>
              {destination.cloudProvider &&
                chosenEnvironment &&
                (canManageKey || destination.cloudProvider === "openrouter") && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                          aria-label={manageLabel}
                          onClick={() => {
                            if (destination.cloudProvider)
                              setPendingCloud({
                                provider: destination.cloudProvider,
                                environmentId: chosenEnvironment.environmentId,
                              });
                          }}
                        >
                          <KeyRoundIcon aria-hidden className="size-4" />
                        </Button>
                      }
                    />
                    <TooltipPopup>{manageLabel}</TooltipPopup>
                  </Tooltip>
                )}
            </div>
          }
        />
        {pendingCloud && cloudEnvironment && (
          <CloudVoiceConfiguration
            key={JSON.stringify(pendingCloud)}
            provider={pendingCloud.provider}
            environment={cloudEnvironment}
            active={
              destination.environmentId === pendingCloud.environmentId &&
              destination.cloudProvider === pendingCloud.provider
            }
            close={() => setPendingCloud(null)}
          />
        )}
        {(model || destination.cloudProvider || destination.device) && (
          <SettingsRow
            {...setting("speech-language")}
            title={gt("Language")}
            description={
              destination.device
                ? gt(
                    "Automatic uses your Mac’s language. The first use of a language downloads it.",
                  )
                : destination.cloudProvider
                  ? gt("The provider detects your language automatically.")
                  : model?.supportsLanguageDetection
                    ? gt("{model} detects the language automatically.", { model: model.model })
                    : model
                      ? gt("{model} uses one fixed language.", { model: model.model })
                      : gt("This model uses one fixed language.")
            }
            control={
              <SpeechLanguageSelect
                automaticLabel={
                  destination.device
                    ? gt("Auto", { $context: "automatic language detection" })
                    : undefined
                }
                model={
                  destination.device
                    ? { languages: appleSpeechLanguages, supportsLanguageDetection: true }
                    : destination.cloudProvider
                      ? cloudSpeechLanguages
                      : model
                }
              />
            }
          />
        )}
        {model?.supportsTranslation ? (
          <SettingsRow
            title={gt("Translate to English")}
            description={gt("Speak any language and get English text.")}
            control={
              <Switch
                aria-label={gt("Translate to English")}
                checked={settings.speechTranslateToEnglish}
                onCheckedChange={(checked) =>
                  void updateClientSettings({ speechTranslateToEnglish: checked })
                }
              />
            }
          />
        ) : null}
        <SettingsRow
          {...setting("speech-silence-filtering")}
          title={gt("Silence filtering")}
          description={
            destination.device
              ? gt("Apple Speech handles silence itself.")
              : destination.cloudProvider === "openai"
                ? gt("OpenAI handles silence itself.")
                : gt("Skip silence and background noise before transcribing.")
          }
          control={
            <Switch
              aria-label={gt("Silence filtering")}
              disabled={destination.device || destination.cloudProvider === "openai"}
              checked={settings.speechSilenceFiltering}
              onCheckedChange={(checked) =>
                void updateClientSettings({ speechSilenceFiltering: checked })
              }
            />
          }
        />
        <SettingsRow
          {...setting("remove-filler-words")}
          title={gt("Remove filler words")}
          description={
            destination.device
              ? gt("Not available with Apple Speech.")
              : gt("Drop “um” and “uh” from transcripts.")
          }
          control={
            <Switch
              aria-label={gt("Remove filler words")}
              disabled={destination.device}
              checked={settings.speechRemoveFillerWords}
              onCheckedChange={(checked) =>
                void updateClientSettings({ speechRemoveFillerWords: checked })
              }
            />
          }
        />
        {prepared ? (
          <SpeechModelBrowser
            key={prepared.environmentId}
            prepared={prepared}
            catalog={catalog}
            testEnvironmentId={
              project?.environmentId ?? target?.environmentId ?? prepared.environmentId
            }
            projectId={project?.id ?? null}
            projectName={project?.title ?? null}
          />
        ) : null}
        {prepared && <AdvancedSpeechSettings prepared={prepared} catalog={catalog} />}
      </SettingsSection>

      <SettingsSection id="voice-dictionary" title={gt("Dictionary")}>
        <SettingsRow
          {...setting("speech-dictionary")}
          title={gt("Your dictionary")}
          description={gt("Names and terms to spell your way, saved on this device.")}
        >
          <div className="mt-3 pb-2">
            <DictionaryEditor
              label="dictionary"
              words={settings.speechCustomWords}
              onChange={(words) => void updateClientSettings({ speechCustomWords: words })}
            />
          </div>
        </SettingsRow>
        <ProjectDictionaryRow />
      </SettingsSection>

      <SettingsSection id={setting("speech-post-processing").id} title={gt("Cleanup")}>
        <SettingsRow
          title={gt("Clean up transcripts")}
          description={gt(
            "Off by default. Sends the transcript and nearby draft text, never audio, to the cleanup model.",
          )}
          control={
            <Switch
              aria-label={gt("Clean up transcripts")}
              checked={cleanupEnabled}
              onCheckedChange={chooseTranscriptCleanup}
            />
          }
        />
        {cleanupEnabled ? (
          <SettingsRow
            title={gt("Instructions")}
            description={
              settings.speechPostProcessingPrompt.mode === "custom"
                ? gt("Your own instructions for cleanup.")
                : gt("Fix punctuation, numbers, lists, and spoken corrections.")
            }
            control={
              <Select
                value={settings.speechPostProcessingPrompt.mode}
                onValueChange={(value) => {
                  if (value === "default" || value === "custom")
                    void updateClientSettings({
                      speechPostProcessingPrompt: {
                        mode: value,
                        customInstructions:
                          value === "custom" &&
                          !settings.speechPostProcessingPrompt.customInstructions.trim()
                            ? DEFAULT_SPEECH_POST_PROCESSING_PROMPT
                            : settings.speechPostProcessingPrompt.customInstructions,
                      },
                    });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt("Cleanup instructions")}>
                  <SelectValue>
                    {settings.speechPostProcessingPrompt.mode === "custom"
                      ? gt("Custom")
                      : gt("Built-in")}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="default">
                    <T>Built-in</T>
                  </SelectItem>
                  <SelectItem value="custom">
                    <T>Custom</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            }
          >
            {settings.speechPostProcessingPrompt.mode === "custom" ? (
              <div className="mt-3 pb-2">
                <Textarea
                  aria-label={gt("Custom cleanup instructions")}
                  maxLength={10_000}
                  value={settings.speechPostProcessingPrompt.customInstructions}
                  onChange={(event) =>
                    void updateClientSettings({
                      speechPostProcessingPrompt: {
                        mode: "custom",
                        customInstructions: event.target.value,
                      },
                    })
                  }
                />
              </div>
            ) : null}
          </SettingsRow>
        ) : null}
        {cleanupEnabled && settingsScope !== null ? <CleanupModelRow /> : null}
        {cleanupEnabled ? (
          <SettingsRow
            {...setting("speech-correction-word")}
            title={gt("Correction cue")}
            description={gt("The phrase you say to fix a mistake, like “scratch that”.")}
            control={
              <Input
                key={settings.speechCorrectionWord}
                defaultValue={settings.speechCorrectionWord}
                maxLength={50}
                placeholder="sorry"
                aria-label={gt("Correction cue")}
                className="@min-[32rem]/settings-row:w-40"
                onBlur={(event) => {
                  const next = event.target.value.trim();
                  if (next !== settings.speechCorrectionWord)
                    void updateClientSettings({ speechCorrectionWord: next });
                }}
              />
            }
          />
        ) : null}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
