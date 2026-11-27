import {
  getCloudSpeechKeys,
  getElevenLabsUsage,
  getElevenLabsVoices,
  setCloudSpeechKey,
} from "@t3tools/client-runtime/voice-input";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  CLOUD_SPEECH_LABELS,
  DEFAULT_ELEVENLABS_MONTHLY_CHARACTER_CAP,
  ELEVENLABS_MAX_MONTHLY_CHARACTER_CAP,
  type ElevenLabsUsage,
  type ElevenLabsVoice,
  type EnvironmentId,
  type SettingsSecretValue,
  VOICE_CONVERSATION_CAPTIONS_ONLY,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useId, useState } from "react";

import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { elevenLabsFallbackReason } from "../../speech/elevenLabsVoice";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { type EnvironmentPresentation, useEnvironment } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  useComboboxFilter,
} from "../ui/combobox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { useCloudKeyDraft, useCloudRead } from "./CloudVoiceConfiguration";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const capOf = (environment: Pick<EnvironmentPresentation, "serverConfig"> | null) =>
  environment?.serverConfig?.settings?.elevenLabsMonthlyCharacterCap ??
  DEFAULT_ELEVENLABS_MONTHLY_CHARACTER_CAP;

/** This month's characters against the cap; a failed read never shows a count. */
function ElevenLabsUsageLine(props: {
  readonly environmentId: EnvironmentId;
  readonly usage: AsyncResult.AsyncResult<ElevenLabsUsage | null, unknown>;
  readonly cap: number;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const { usage } = props;
  if (AsyncResult.isFailure(usage)) {
    const reason = elevenLabsFallbackReason(
      Cause.squash(usage.cause),
      props.environmentId,
      "network",
    );
    return (
      <span className="flex flex-wrap items-center gap-1.5" role="status">
        <span>{gt("Usage unavailable: {reason}", { reason: reason ?? "" })}</span>
        <Button type="button" size="xs" variant="outline" onClick={props.refresh}>
          {gt("Refresh", { $context: "reload the ElevenLabs usage count" })}
        </Button>
      </span>
    );
  }
  const used = AsyncResult.isSuccess(usage) ? usage.value : null;
  if (used === null) return <span role="status">{gt("Checking usage…")}</span>;
  return (
    <span role="status">
      {gt("{used} of {cap} characters used this month", {
        used: used.characters.toLocaleString(),
        cap: props.cap.toLocaleString(),
      })}
    </span>
  );
}

/** Saves this device's ElevenLabs choice for one environment; null stops using it there. */
function chooseElevenLabs(
  environmentId: EnvironmentId,
  next: { readonly voiceId: string; readonly name: string } | null,
) {
  const others = Object.fromEntries(
    Object.entries(getClientSettings().voiceElevenLabs).filter(([id]) => id !== environmentId),
  );
  void updateClientSettings({
    voiceElevenLabs: next === null ? others : { ...others, [environmentId]: next },
  });
}

/** ElevenLabs for the Settings scope's only environment; `several` when the scope names more. */
export function ElevenLabsRow(props: {
  readonly environmentId: EnvironmentId | null;
  readonly several: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const target = props.environmentId;
  const environment = useEnvironment(target);
  const canUse = useEnvironmentScope(target, AuthOrchestrationOperateScope);
  const choice = useClientSettings((settings) =>
    target === null ? null : (settings.voiceElevenLabs[target] ?? null),
  );
  const captionsOnly = useClientSettings(
    (settings) => settings.voiceConversationVoice === VOICE_CONVERSATION_CAPTIONS_ONLY,
  );
  const [open, setOpen] = useState<EnvironmentId | null>(null); // bound to the scope it opened in
  if (props.several) {
    return (
      <SettingsRow
        {...setting("voice-elevenlabs")}
        title={CLOUD_SPEECH_LABELS.elevenlabs}
        description={gt("Choose one environment above to set up ElevenLabs.")}
      />
    );
  }
  if (target === null || environment === null) return null;
  const capable = environment.serverConfig?.environment.capabilities.elevenLabsVoice === true;
  // A saved choice can always be stopped here, also where it can no longer be set up.
  if ((!capable || !canUse) && choice === null) return null;
  return (
    <SettingsRow
      {...setting("voice-elevenlabs")}
      title={CLOUD_SPEECH_LABELS.elevenlabs}
      description={gt(
        "Replies read by an ElevenLabs voice through {environment}, under a monthly character cap.",
        { environment: environment.label },
      )}
      status={
        choice === null ? (
          gt("Off", { $context: "ElevenLabs is not used" })
        ) : (
          <span className="flex flex-col gap-0.5">
            <span>
              {gt("{voice} on {environment}", {
                voice: choice.name,
                environment: environment.label,
              })}
            </span>
            {capable ? null : (
              <span>
                {gt("{environment} cannot relay ElevenLabs speech. Update it to use ElevenLabs.", {
                  environment: environment.label,
                })}
              </span>
            )}
            {captionsOnly ? <span>{gt("Captions only is on, so nothing is spoken.")}</span> : null}
          </span>
        )
      }
      control={
        capable && canUse ? (
          <Button type="button" variant="outline" size="sm" onClick={() => setOpen(target)}>
            {choice === null ? gt("Set up…") : gt("Manage…")}
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => chooseElevenLabs(target, null)}
          >
            {gt("Stop using ElevenLabs")}
          </Button>
        )
      }
    >
      {open === null ? null : (
        <ElevenLabsVoiceDialog key={open} environmentId={open} close={() => setOpen(null)} />
      )}
    </SettingsRow>
  );
}

function VoicePicker(props: {
  readonly voices: ReadonlyArray<ElevenLabsVoice>;
  readonly value: string;
  readonly onChange: (id: string) => void;
}) {
  const gt = useGT();
  const { contains } = useComboboxFilter();
  return (
    <Combobox
      items={props.voices}
      itemToStringLabel={(voice: ElevenLabsVoice) => voice.name}
      itemToStringValue={(voice: ElevenLabsVoice) => voice.id}
      filter={(voice: ElevenLabsVoice, query) => contains(voice.name, query)}
      value={props.voices.find((voice) => voice.id === props.value) ?? null}
      onValueChange={(voice) => props.onChange(voice?.id ?? "")}
      autoHighlight
    >
      <ComboboxInput
        id="voice-elevenlabs-voice"
        aria-label={gt("ElevenLabs voice")}
        placeholder={gt("Search voices")}
        size="sm"
      />
      <ComboboxPopup>
        <ComboboxEmpty>{gt("No voice matches.")}</ComboboxEmpty>
        <ComboboxList className="max-h-64">
          {(voice: ElevenLabsVoice) => (
            <ComboboxItem key={voice.id} value={voice}>
              <span className="flex min-w-0 gap-2">
                <span className="truncate">{voice.name}</span>
                {voice.language ? (
                  <span className="text-muted-foreground">{voice.language}</span>
                ) : null}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

/**
 * The key, voice, cap and usage of one environment. Every read and write names `environmentId`,
 * so a request still pending when the scope changes settles there only.
 */
function ElevenLabsVoiceDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly close: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const id = props.environmentId;
  const environment = useEnvironment(id);
  const prepared = Option.getOrNull(usePreparedConnection(id));
  const canUse = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  const canManage = useEnvironmentScope(id, AuthSettingsWriteScope);
  const connected = environment?.connection.phase === "connected" && canUse && prepared !== null;
  const [presence, refreshKey] = useCloudRead(connected ? prepared : null, getCloudSpeechKeys);
  const saved = AsyncResult.isSuccess(presence) ? presence.value?.elevenlabs : undefined;
  const [voices, refreshVoices] = useCloudRead(
    connected && saved === true ? prepared : null,
    getElevenLabsVoices,
  );
  const [usage, refreshUsage] = useCloudRead(connected ? prepared : null, getElevenLabsUsage);
  const choice = useClientSettings((settings) => settings.voiceElevenLabs[id] ?? null);
  const updateSettings = useUpdateEnvironmentSettings(id);
  const key = useCloudKeyDraft(
    { environmentId: id, serverConfig: environment?.serverConfig ?? null },
    "elevenlabs",
  );
  const [voiceId, setVoiceId] = useState(choice?.voiceId ?? "");
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = environment?.label ?? "";
  const cap = capOf(environment);
  // A refresh after a key change hides the old account's voices until the new list arrives.
  const listed =
    AsyncResult.isSuccess(voices) && !voices.waiting ? (voices.value?.voices ?? null) : null;
  const picked = listed?.find((voice) => voice.id === voiceId) ?? null;

  const saveKey = async (value: SettingsSecretValue | null) => {
    if (!connected || !canManage || busy) return;
    setError("");
    setBusy(true);
    try {
      await runEnvironmentSpeech(setCloudSpeechKey(prepared, "elevenlabs", value));
      key.clear();
      setRemoving(false);
      refreshKey();
      if (value !== null) refreshVoices();
    } catch {
      setError(gt("Couldn’t save this change. Check your connection and try again."));
    }
    setBusy(false);
  };
  const choose = (next: { readonly voiceId: string; readonly name: string } | null) => {
    chooseElevenLabs(id, next);
    props.close();
  };
  const voicesFailure = AsyncResult.isFailure(voices)
    ? elevenLabsFallbackReason(Cause.squash(voices.cause), id, "network")
    : null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.close();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {removing
              ? gt("Remove the ElevenLabs key?")
              : gt("ElevenLabs voice on {environment}", { environment: label })}
          </DialogTitle>
          <DialogDescription>
            {removing
              ? gt("Everyone using ElevenLabs on {environment} will lose it.", {
                  environment: label,
                })
              : gt(
                  "{environment} sends the text of replies read aloud to ElevenLabs, which sees {environment}'s network address, not this device's. Anyone who can use voice on {environment} can bill this key.",
                  { environment: label },
                )}
          </DialogDescription>
        </DialogHeader>
        {removing ? null : (
          <DialogPanel>
            <div className="grid gap-4">
              {!connected ? (
                <p role="status">
                  {gt("Connect to {environment} with voice access to change ElevenLabs.", {
                    environment: label,
                  })}
                </p>
              ) : saved === undefined ? (
                AsyncResult.isFailure(presence) ? (
                  <Button size="sm" variant="outline" onClick={refreshKey}>
                    {gt("Retry loading API key")}
                  </Button>
                ) : (
                  <p role="status">{gt("Checking for an API key…")}</p>
                )
              ) : (
                <>
                  {canManage ? (
                    <form
                      id={formId}
                      className="grid gap-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (key.credential !== undefined) void saveKey(key.credential);
                      }}
                    >
                      {key.field({
                        label: saved ? gt("Replace API key") : gt("API key"),
                        hint: saved
                          ? gt("A key is saved. It is never shown again.")
                          : gt("Saved on {environment}, never on this device.", {
                              environment: label,
                            }),
                        saved,
                        busy,
                        autoFocus: !saved,
                        onChange: () => setError(""),
                      })}
                      {key.draft.trim() ? (
                        <Button type="submit" size="sm" disabled={busy || !key.credential}>
                          {gt("Save key")}
                        </Button>
                      ) : null}
                    </form>
                  ) : !saved ? (
                    <p>
                      {gt("Ask an administrator on {environment} to add an ElevenLabs API key.", {
                        environment: label,
                      })}
                    </p>
                  ) : null}
                  {saved ? (
                    <div className="grid gap-2">
                      <Label htmlFor="voice-elevenlabs-voice">{gt("Voice")}</Label>
                      {listed ? (
                        <VoicePicker voices={listed} value={voiceId} onChange={setVoiceId} />
                      ) : voicesFailure !== null ? (
                        <span className="flex flex-wrap items-center gap-1.5" role="alert">
                          <span>{voicesFailure}</span>
                          <Button type="button" size="xs" variant="outline" onClick={refreshVoices}>
                            {gt("Retry", { $context: "load ElevenLabs voices again" })}
                          </Button>
                        </span>
                      ) : (
                        <p role="status" className="text-sm text-muted-foreground">
                          {gt("Loading voices…")}
                        </p>
                      )}
                      <p className="text-sm text-muted-foreground">
                        {gt("A new voice applies from the next conversation.")}
                      </p>
                    </div>
                  ) : null}
                  <div className="grid gap-2">
                    <Label htmlFor="voice-elevenlabs-cap">{gt("Monthly character cap")}</Label>
                    <Input
                      key={cap}
                      id="voice-elevenlabs-cap"
                      type="number"
                      min={0}
                      max={ELEVENLABS_MAX_MONTHLY_CHARACTER_CAP}
                      step={1}
                      defaultValue={cap}
                      disabled={!canManage}
                      size="sm"
                      onBlur={(event) => {
                        const next = event.target.valueAsNumber; // NaN when empty
                        const valid =
                          Number.isInteger(next) &&
                          next >= 0 &&
                          next <= ELEVENLABS_MAX_MONTHLY_CHARACTER_CAP;
                        if (!valid) event.target.value = String(cap);
                        else if (next !== cap)
                          updateSettings({ elevenLabsMonthlyCharacterCap: next });
                      }}
                    />
                    <p className="text-sm text-muted-foreground">
                      <ElevenLabsUsageLine
                        environmentId={id}
                        usage={usage}
                        cap={cap}
                        refresh={refreshUsage}
                      />
                    </p>
                  </div>
                </>
              )}
            </div>
          </DialogPanel>
        )}
        {error ? (
          <p className="px-6 text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          {connected && canManage && saved && !removing ? (
            <div className="sm:mr-auto">
              <Button type="button" size="sm" variant="ghost" onClick={() => setRemoving(true)}>
                {gt("Remove key…")}
              </Button>
            </div>
          ) : null}
          <Button type="button" size="sm" variant="outline" onClick={props.close}>
            {gt("Cancel")}
          </Button>
          {removing ? (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => void saveKey(null)}
            >
              {gt("Remove key")}
            </Button>
          ) : choice !== null && (picked === null || picked.id === choice.voiceId) ? (
            <Button type="button" size="sm" variant="outline" onClick={() => choose(null)}>
              {gt("Stop using ElevenLabs")}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={picked === null}
              onClick={() => picked && choose({ voiceId: picked.id, name: picked.name })}
            >
              {gt("Use ElevenLabs")}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
