import { useAtomValue } from "@effect/atom-react";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  environmentConnectionAtom,
  runAtomCommand,
  runInEnvironmentGuarded,
} from "@t3tools/client-runtime/state/runtime";
import { resolveActiveThreadRun } from "@t3tools/client-runtime/state/thread-workflows";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type ConversationController,
  type ConversationHeldPause,
  type ConversationState,
  type ConversationSuspension,
  type ConversationThreadView,
  createSessionEngine,
  createSpokenSendLedger,
  createThreadEventReducer,
  type SpeechOutput,
  type SpokenLatest,
  type SpokenRecoveryReason,
  type SpokenSendItem,
  type SpokenSendLedger,
  type SpokenSubmit,
  type SpokenSubmitOutcome,
  startConversation,
  type ThreadMoment,
  type UtteranceListener,
  type VoiceThreadEvent,
} from "@t3tools/client-runtime/voice-conversation";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import {
  AuthOrchestrationOperateScope,
  CLOUD_SPEECH_LABELS,
  CommandId,
  type EnvironmentId,
  type FrontModelRuntimeSelection,
  type ProjectId,
  type ScopedThreadRef,
  type SpeechCustomWords,
  type SpeechTranscriptionOptions,
  VOICE_CONVERSATION_AUTOMATIC,
  VOICE_CONVERSATION_CAPTIONS_ONLY,
  VOICE_ENGINE_CASCADE,
  type VoiceConversationListen,
  type VoiceShortcutAction,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { type ProjectVocabularySharing, resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  getClientSettings,
  subscribeClientSettings,
  useClientSettings,
  useEnvironmentSettings,
} from "../hooks/useSettings";
import { getActiveLocale, m } from "../i18n/messages";
import { formatSnapShotShortcutLabel } from "../lib/snapShotShortcut";
import { newMessageId, randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironment, useEnvironment } from "../state/environments";
import { readEnvironmentScope } from "../state/session";
import {
  childThreadApprovalsAtom,
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../state/threads";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import { createBrowserConversationCapture } from "./browserPcmCapture";
import { type ConversationTranscriber, createConversationDestination } from "./browserVoiceInput";
import {
  beginDeviceConversation,
  createDeviceSpeechOutput,
  loadCaptionsOnlyNotice,
} from "./deviceSpeech";
import { elevenLabsFallbackReason, elevenLabsSpeechOutput } from "./elevenLabsVoice";
import {
  phonon,
  phononFallbackReason,
  phononNotEnglishReason,
  phononRunnable,
  phononSpeaks,
  phononSpeechOutput,
} from "./phononVoice";
import { DIRECT_RELAY_TURNS, frontModelKey, recordTrace, recordVoiceTurn } from "./frontModel";
import { preferredSpeechLanguages } from "./preferredSpeechLanguages";
import { useVoiceTranscriptionDestination } from "./useEnvironmentSpeechInput";
import { spokenTurnInput, submitOutcome } from "./useVoiceConversation.logic";
import {
  bindAudioGrant,
  markCloudNoticeShown,
  subscribeAudioGrant,
  useCloudNoticeShown,
} from "./voiceConsent";

/** The monotonic clock capture stamps audio with; tests drive it with the audio they play. */
export const voiceClock = { now: () => performance.now() };

// Outcomes outlive the route, so a re-entered thread still shows them.
const ledgers = new Map<EnvironmentId, SpokenSendLedger>();

function environmentLedger(environmentId: EnvironmentId): SpokenSendLedger {
  let ledger = ledgers.get(environmentId);
  if (ledger === undefined) {
    ledger = createSpokenSendLedger();
    ledgers.set(environmentId, ledger);
  }
  return ledger;
}

const unresolved = (item: SpokenSendItem) => item.status === "sending";

/** A spoken send that may still reach the thread; a queued edit waits until it settles. */
export function voiceSendUnresolved(ref: ScopedThreadRef): boolean {
  return ledgers.get(ref.environmentId)?.items(ref.threadId).some(unresolved) ?? false;
}

export interface VoiceMark {
  readonly kind:
    | "gate-onset"
    | "speech-start"
    | "endpoint"
    | "transcript"
    | "submit"
    | "answer"
    | "first-audio";
  readonly at: number;
  readonly detail?: string; // the speech-start's confirmer, the endpoint's source
}

// Diagnostics for t3dev, outside React. A no-speech onset leaves its count only.
const timing = { marks: [] as VoiceMark[], noSpeech: 0 };
const recordMarks = (marks: ReadonlyArray<VoiceMark>) => {
  timing.marks.push(...marks);
  timing.marks.splice(0, Math.max(0, timing.marks.length - 20));
};
const markNow = (kind: VoiceMark["kind"], detail?: string): VoiceMark => ({
  kind,
  at: voiceClock.now(),
  ...(detail === undefined ? {} : { detail }),
});

/** Timing marks so far, oldest first, and how many gate onsets heard no speech. */
export function voiceTiming(): {
  readonly marks: ReadonlyArray<VoiceMark>;
  readonly noSpeech: number;
} {
  return { marks: [...timing.marks], noSpeech: timing.noSpeech };
}

// The strip's meter reads capture levels here, outside React state.
const levelListeners = new Set<(rms: number) => void>();
const subscribeLevel = (listener: (rms: number) => void) => {
  levelListeners.add(listener);
  return () => {
    levelListeners.delete(listener);
  };
};

/** The desktop shell's global shortcut bridge; undefined in a browser. */
export const desktopVoiceShortcuts = () => {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  return bridge?.setVoiceShortcuts === undefined ? undefined : bridge;
};

type Capture = ReturnType<typeof createBrowserConversationCapture>;

// An utterance's marks wait until its transcript; a no-speech end drops them for a count.
function timedUtterances(
  utterances: Capture["utterances"],
  onOpen: () => void,
): Capture["utterances"] {
  return {
    open(start, listener) {
      onOpen();
      let pending: VoiceMark[] | null = [
        markNow(start.kind === "onset" ? "gate-onset" : "speech-start", start.kind),
      ];
      const add = (next: VoiceMark) => pending?.push(next);
      const timed: UtteranceListener = {
        speechStart(by) {
          add(markNow("speech-start", by));
          listener.speechStart(by);
        },
        voiced: (ms) => listener.voiced(ms),
        endpoint(endpoint) {
          add(markNow("endpoint", endpoint.source));
          listener.endpoint(endpoint);
        },
        noSpeech() {
          pending = null;
          timing.noSpeech += 1;
          listener.noSpeech();
        },
        capped: (at) => listener.capped(at),
        failed: () => listener.failed(),
      };
      const utterance = utterances.open(start, timed);
      return {
        ...utterance,
        async end() {
          const transcript = await utterance.end();
          add(markNow("transcript"));
          if (pending) recordMarks(pending);
          pending = null;
          return transcript;
        },
      };
    },
  };
}

/** The thread's project vocabulary, read when each capture opens. */
interface ConversationVocabulary {
  readonly project: SpeechCustomWords;
  readonly projectName: string | null;
  readonly sharing: ProjectVocabularySharing;
}

function transcriptionOptions(vocabulary: ConversationVocabulary): SpeechTranscriptionOptions {
  const settings = getClientSettings();
  return {
    speechLanguage: settings.speechLanguage,
    speechTranslateToEnglish: settings.speechTranslateToEnglish,
    ...resolveSpeechVocabulary({
      personal: settings.speechCustomWords,
      project: vocabulary.project,
      projectName: vocabulary.projectName,
      sharing: vocabulary.sharing,
    }).transcription,
    speechRemoveFillerWords: settings.speechRemoveFillerWords,
    speechSilenceFiltering: true,
  };
}

/** The voice and rate replies are read with, from this device's settings. */
export function agentVoice() {
  const settings = getClientSettings();
  const { speechLanguage: language, voiceConversationVoice: voice } = settings;
  return {
    id:
      voice === VOICE_CONVERSATION_AUTOMATIC || voice === VOICE_CONVERSATION_CAPTIONS_ONLY
        ? null
        : voice,
    language: language === "auto" ? (preferredSpeechLanguages()[0] ?? "") : language,
    rate: settings.voiceConversationRate,
  };
}

function threadView(
  projection: ThreadStructure | null,
  pendingRequest: boolean,
): ConversationThreadView {
  return {
    running: projection !== null && resolveActiveThreadRun(projection) !== null,
    pendingRequest,
  };
}

const NO_CONNECTION: ReturnType<typeof environmentConnectionAtom> = Atom.make(
  AsyncResult.success(null),
);
const connectionAtom = (environmentId: EnvironmentId | null) =>
  environmentId === null
    ? NO_CONNECTION
    : environmentConnectionAtom(connectionAtomRuntime, environmentId);
const connectedSession = (
  result: AsyncResult.AsyncResult<
    readonly [{ readonly phase: string }, Option.Option<RpcSession>] | null
  >,
) => {
  const connection = AsyncResult.getOrElse(result, () => null);
  return connection?.[0].phase === "connected" ? Option.getOrNull(connection[1]) : null;
};

interface SessionInput {
  readonly ref: ScopedThreadRef;
  /** Push-to-talk ignores onsets, so only a hold opens an utterance. */
  readonly listen: VoiceConversationListen;
  readonly bound: RpcSession;
  readonly grantId: string;
  readonly transcriber: () => ConversationTranscriber | null;
  readonly vocabulary: () => ConversationVocabulary;
  /** ChatView's reason this thread cannot take a message right now, read at each send. */
  readonly sendBlocked: () => string | null;
  readonly editing: () => boolean;
  readonly suspended: ReadonlySet<ConversationSuspension>;
  readonly frontModel: FrontModelRuntimeSelection | null; // null is direct relay
  readonly onState: (state: ConversationState) => void;
  /** Focuses `"stop"` or a request's key on the thread's own view; never activates it. */
  readonly focus: (target: string) => void;
  /** Why replies are not read the way the voice setting says, or null. */
  readonly onNotice: (notice: string | null) => void;
  readonly onEnd: () => void;
}

/** One conversation on one thread: binds the controller to capture, the thread and its sends. */
function openSession(input: SessionInput) {
  const { ref } = input;
  const registry = appAtomRegistry;
  const ledger = environmentLedger(ref.environmentId);
  const reducer = createThreadEventReducer();
  const state = environmentThreadDetails.stateAtom(ref);
  const quiet = environmentThreadDetails.quietThreadAtom(ref);
  const connection = connectionAtom(ref.environmentId);
  const children = childThreadApprovalsAtom(ref);
  const shell = environmentThreadShells.threadShellAtom(ref);
  const abort = new AbortController();
  const suspended = new Set(input.suspended);
  const hasAudioConsent = bindAudioGrant(input.grantId);
  let bound = input.bound;
  let connectionLost = false;
  let relayed = input.frontModel === null; // hand-offs go straight to the ledger
  let controller: ConversationController | null = null;
  let ended = false;
  let initial: VoiceThreadEvent[] = [];
  // The last live moment and what it was read with; leaving live drops it, so catch-up is a baseline.
  let seen: {
    readonly moment: ThreadMoment | null;
    readonly structure: unknown;
    readonly children: unknown;
    readonly card: string | null;
  } | null = null;

  const projection = () => registry.get(quiet)?.projection ?? null;
  const live = () => registry.get(state).status === "live";
  const pendingRequest = () => registry.get(shell)?.source.pendingRuntimeRequest ?? null;
  // The state block reads only a user-only request from the shell: a link card.
  const linkCard = () => {
    const pending = pendingRequest();
    return pending?.userOnly === true ? pending.id : null;
  };
  const transport = () => connectedSession(registry.get(connection));
  // Only a front model reads the thread's state, rebuilt whenever the thread view changes.
  const view = (): ConversationThreadView => {
    const base = threadView(projection(), reducer.pendingRequest());
    const current = registry.get(state);
    if (input.frontModel === null || current.status !== "live" || Option.isNone(current.data)) {
      return base;
    }
    return {
      ...base,
      state: {
        projection: current.data.value,
        requests: reducer.pendingRequestKinds(),
        pendingRequest: pendingRequest(),
        now: Date.now(),
      },
    };
  };

  const deliver = (events: ReadonlyArray<VoiceThreadEvent>) => {
    if (events.length === 0) return;
    if (events.some((event) => event.kind === "answer")) recordMarks([markNow("answer")]);
    if (controller === null) initial = [...initial, ...events];
    else controller.threadEvents(events);
    // A run stopped from any device stops voice as the Stop control does.
    if (events.some((event) => event.kind === "run-ended" && event.status !== "failed")) {
      controller?.stop();
    }
  };
  // One handler for the thread, its requests and its children, so their events keep their order.
  const onThread = () => {
    const current = registry.get(state);
    const structure = registry.get(quiet);
    const approvals = registry.get(children);
    const card = input.frontModel === null ? null : linkCard();
    const moment =
      current.status === "live" && Option.isSome(current.data)
        ? { projection: current.data.value, sequence: current.sequence }
        : null;
    // Streamed text alone changes neither runs, items' structure nor requests.
    const unchanged =
      seen !== null &&
      (seen.moment === null) === (moment === null) &&
      seen.structure === structure &&
      seen.children === approvals &&
      seen.card === card;
    const previous = seen?.moment ?? null;
    seen = { moment, structure, children: approvals, card };
    if (!unchanged) {
      deliver(reducer.update(previous, moment, approvals));
      controller?.updateThread(view());
    }
    if (controller !== null && !connectionLost && transport() !== bound) {
      connectionLost = true;
      controller.pause("connection-lost");
    }
  };

  const capture = createBrowserConversationCapture({
    now: () => voiceClock.now(),
    getMicrophoneId: chooseRecordingMicrophone,
    hasAudioConsent,
    onConsentChange: subscribeAudioGrant,
    onDeviceChange: () => controller?.headphones(false),
    onLevel: (rms) => {
      for (const listener of levelListeners) listener(rms);
    },
    destination: (mode, signal) => {
      const transcriber = input.transcriber();
      return transcriber === null
        ? Promise.reject(
            new VoiceTranscriptionError({
              code: "unavailable",
              message: m(msg("Transcription connection lost")),
            }),
          )
        : createConversationDestination({
            transcriber,
            getTranscriptionOptions: () => transcriptionOptions(input.vocabulary()),
          })(mode, signal);
    },
  });

  const unsent = (reason: SpokenRecoveryReason) => ({ kind: "unsent", reason }) as const;
  // Checked at hand-off: the server refuses a spoken send while a request is pending, and a resend
  // after a lost socket replays its receipt. `ready` is checked again once the thread's lane is free.
  const submit = async (send: SpokenSubmit, ready: () => boolean): Promise<SpokenSubmitOutcome> => {
    const thread = projection()?.thread;
    if (thread === undefined || transport() !== bound || !live()) {
      return unsent({ kind: "connection-lost" });
    }
    if (reducer.pendingRequest()) return unsent({ kind: "request" });
    if (input.editing()) return unsent({ kind: "editing" });
    const capabilities = readEnvironment(ref.environmentId)?.serverConfig?.environment.capabilities;
    if (capabilities?.spokenMessages !== true) {
      return unsent({ kind: "refused", refusal: "no-spoken-capability" });
    }
    if (
      abort.signal.aborted ||
      !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope) ||
      input.sendBlocked() !== null
    ) {
      return unsent({ kind: "failed" });
    }
    const submitted = markNow("submit");
    // An utterance's marks are recorded by its transcript, so its endpoint is already here.
    const last = timing.marks.findLast(
      (mark) => mark.kind === "endpoint" || mark.kind === "submit",
    );
    recordMarks([submitted]);
    if (relayed && last?.kind === "endpoint") {
      recordVoiceTurn(DIRECT_RELAY_TURNS, { response: submitted.at - last.at });
    }
    const result = await runAtomCommand(
      registry,
      threadEnvironment.startSpokenTurn,
      {
        environmentId: ref.environmentId,
        input: { ...spokenTurnInput(thread, send, getClientSettings().followUpBehavior), ready },
      },
      { reportFailure: false },
    );
    return submitOutcome(result);
  };

  const captionsOnly = () =>
    getClientSettings().voiceConversationVoice === VOICE_CONVERSATION_CAPTIONS_ONLY;
  let wasCaptionsOnly = captionsOnly();

  // ElevenLabs speaks replies on top of the device chain while this device's choice stands.
  const elevenLabsChoice = getClientSettings().voiceElevenLabs[ref.environmentId] ?? null;
  const relays =
    readEnvironment(ref.environmentId)?.serverConfig?.environment.capabilities.elevenLabsVoice ===
    true;
  let elevenLabsSpeaks = elevenLabsChoice !== null && relays;
  const elevenLabsChosen = () =>
    getClientSettings().voiceElevenLabs[ref.environmentId] !== undefined;
  // A choice removed during the conversation stays off until the next one.
  const elevenLabsAllowed = () => elevenLabsSpeaks && elevenLabsChosen();

  // One notice slot: why ElevenLabs or Phonon is not speaking, why the device voice cannot
  // either, and which global shortcuts the system refused. The fallbacks' own notices wait
  // until ElevenLabs stops speaking.
  const notices: {
    elevenLabs: string | null;
    phonon: string | null;
    captions: string | null;
    shortcuts: string | null;
  } = { elevenLabs: null, phonon: null, captions: null, shortcuts: null };
  const showNotice = () => {
    const next =
      local !== null && !phononFailed && phononSpeaks(agentVoice())
        ? m(msg("Replies use Phonon."))
        : m(msg("Replies use a device voice."));
    const elevenLabs =
      notices.elevenLabs === null || phononFailed
        ? notices.elevenLabs
        : `${notices.elevenLabs} ${next}`;
    const fallbacks = elevenLabsSpeaks ? [] : [notices.phonon, notices.captions];
    input.onNotice([elevenLabs, ...fallbacks, notices.shortcuts].filter(Boolean).join(" ") || null);
  };
  const loadDeviceNotice = () => {
    if (captionsOnly()) return; // the user's choice, shown by the strip's Voice off
    void loadCaptionsOnlyNotice(agentVoice(), abort.signal).then(
      (notice) => {
        notices.captions = notice;
        showNotice();
      },
      () => undefined,
    );
  };
  let phononFailed = false;
  const phononFailure = (error: unknown) => {
    if (phononFailed) return;
    phononFailed = true;
    notices.phonon = phononFallbackReason(error);
    showNotice();
    loadDeviceNotice();
  };
  const automatic = () =>
    getClientSettings().voiceConversationVoice === VOICE_CONVERSATION_AUTOMATIC;
  const firstAudio = () => recordMarks([markNow("first-audio")]);
  const device = createDeviceSpeechOutput(firstAudio);
  // Only a copy this page knows is complete changes the output, so without one nothing differs.
  const phononOnDevice = () => phonon.device().copy === "complete";
  const local =
    automatic() && phononRunnable() && phononSpeaks(agentVoice()) && phononOnDevice()
      ? phonon.open()
      : null;
  let output: SpeechOutput = device;
  if (local === null) {
    loadDeviceNotice();
    // A downloaded Phonon that stays silent for this language says why.
    if (automatic() && phononOnDevice() && !phononSpeaks(agentVoice())) {
      notices.phonon = phononNotEnglishReason();
      showNotice();
    }
  } else {
    local.ready.catch(phononFailure);
    output = phononSpeechOutput(local, device, {
      renders: phononSpeaks,
      onFallback: phononFailure,
      onFirstAudio: firstAudio,
    });
  }
  const stopElevenLabs = (reason: string | null) => {
    elevenLabsSpeaks = false;
    notices.elevenLabs = reason;
    showNotice();
  };
  if (elevenLabsChoice !== null && !relays) {
    stopElevenLabs(
      m(
        msg("{environment} cannot relay ElevenLabs speech. Update it to use ElevenLabs.", {
          environment: readEnvironment(ref.environmentId)?.label ?? "",
        }),
      ),
    );
  } else if (elevenLabsChoice !== null) {
    output = elevenLabsSpeechOutput({
      environmentId: ref.environmentId,
      choice: elevenLabsChoice,
      device: output,
      allowed: elevenLabsAllowed,
      onFallback: (error) => stopElevenLabs(elevenLabsFallbackReason(error, ref.environmentId)),
      onFirstAudio: firstAudio,
    });
  }

  const unsubscribers = [
    // Choosing or leaving Captions only in Settings applies to the open conversation.
    subscribeClientSettings(() => {
      // Stop using ElevenLabs revokes it at once: its socket closes and a pending segment falls back.
      if (elevenLabsSpeaks && !elevenLabsChosen()) {
        output.close?.();
        stopElevenLabs(null);
      }
      // A live switch away from English or the Automatic voice sends replies to the device voice.
      if (local !== null && !phononFailed) {
        const english = phononSpeaks(agentVoice());
        notices.phonon = english || !automatic() ? null : phononNotEnglishReason();
        if (!english) loadDeviceNotice();
        showNotice();
      }
      if (captionsOnly() === wasCaptionsOnly) return;
      wasCaptionsOnly = !wasCaptionsOnly;
      controller?.speech.voiceOff(wasCaptionsOnly);
    }),
    registry.mount(quiet),
    registry.subscribe(state, onThread),
    registry.subscribe(connection, onThread),
    registry.subscribe(children, onThread),
    // The shell can name a link card after the thread shows it; only a front model reads it.
    input.frontModel === null ? () => undefined : registry.subscribe(shell, onThread),
    subscribeAudioGrant(() => {
      if (!hasAudioConsent()) end("consent");
    }),
  ];
  const releaseSounds = beginDeviceConversation(ref);
  onThread();

  // Desktop only: global shortcuts live while this conversation runs outside Settings.
  const desktop = desktopVoiceShortcuts();
  let registered = "null"; // what main holds
  const syncShortcuts = () => {
    if (desktop === undefined) return;
    const chosen = getClientSettings().voiceConversationShortcuts;
    const wanted =
      ended ||
      controller === null ||
      suspended.has("background") ||
      Object.values(chosen).every((chord) => chord === null)
        ? null
        : chosen;
    const key = JSON.stringify(wanted);
    if (key === registered) return;
    registered = key;
    void desktop.setVoiceShortcuts(wanted).then(
      (refused) => {
        if (ended || registered !== key) return;
        const taken = refused.flatMap((action) => {
          const chord = wanted?.[action];
          return chord ? [formatSnapShotShortcutLabel(chord)] : [];
        });
        notices.shortcuts =
          taken.length === 0
            ? null
            : m(msg("Could not register: {shortcuts}.", { shortcuts: taken.join(", ") }));
        showNotice();
      },
      () => undefined,
    );
  };
  // A link card waits on the user only, so the request gate omits it; Talk reveals it instead.
  const pendingLink = () => {
    const card = linkCard();
    return card !== null && reducer.requestSummary(`secret:${card}`) === undefined ? card : null;
  };
  const onPress = (action: VoiceShortcutAction) => {
    // Under Settings the conversation is suspended: a press queued before the clear does nothing.
    if (ended || controller === null || suspended.has("background")) return;
    const link = pendingLink();
    const outcome = controller.press(action, {
      hidden: !document.hasFocus(),
      linkPending: link !== null,
    });
    if (outcome !== "stop-agent" && outcome !== "request") return;
    const target =
      outcome === "stop-agent"
        ? "stop"
        : (reducer.firstPendingRequest() ?? (link === null ? null : `link:${link}`));
    void desktop?.revealWindow().then(() => {
      if (!ended && target !== null) input.focus(target);
    });
  };
  unsubscribers.push(
    desktop?.onVoiceShortcut(onPress) ?? (() => undefined),
    subscribeClientSettings(syncShortcuts),
  );

  function end(reason: "user" | "left" | "consent") {
    if (ended) return;
    ended = true;
    syncShortcuts();
    abort.abort();
    for (const unsubscribe of unsubscribers) unsubscribe();
    releaseSounds();
    void controller?.end(reason);
    input.onEnd();
  }

  const { frontModel } = input;
  const turnsKey = frontModel === null ? null : frontModelKey(frontModel);
  const engine =
    frontModel === null
      ? null
      : createSessionEngine({
          session: () => bound,
          start: {
            threadId: ref.threadId,
            engine: VOICE_ENGINE_CASCADE,
            runtime: frontModel,
          },
          run: (effect, signal) =>
            runInEnvironmentGuarded(
              registry,
              connectionAtomRuntime,
              ref.environmentId,
              effect,
              signal,
            ),
          log: (message, detail) => console.warn(`[voice] ${message}`, detail),
          onSend: (message) => {
            if (turnsKey !== null) recordTrace(turnsKey, message);
          },
        });

  void startConversation(
    {
      threadId: ref.threadId,
      view: view(),
      capture:
        input.listen === "push-to-talk"
          ? {
              ...capture.capture,
              open: (listener, options) =>
                capture.capture.open({ ...listener, onset: () => {} }, options),
            }
          : capture.capture,
      utterances: timedUtterances(capture.utterances, () => local?.prime()),
      ledger,
      submit,
      speech: {
        output,
        voice: agentVoice,
        requestSummary: (key) => reducer.requestSummary(key),
        translate: m,
      },
      ids: () => ({ messageId: newMessageId(), commandId: CommandId.make(randomUUID()) }),
      now: () => voiceClock.now(),
      timer: (ms, run) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
      uiLocale: getActiveLocale,
      engine,
      onStateChange: (state) => {
        relayed = state.frontModel === null || state.frontModel.mode === "direct";
        input.onState(state);
      },
    },
    abort.signal,
  ).then((started) => {
    if (started === null) return;
    // End may have run while the previous conversation released the microphone.
    if (ended) return void started.end("left");
    controller = started;
    if (wasCaptionsOnly) started.speech.voiceOff(true);
    for (const reason of suspended) started.suspend(reason, true);
    started.threadEvents(initial);
    initial = [];
    started.updateThread(view());
    onThread();
    syncShortcuts();
  });

  return {
    ref,
    grantId: input.grantId,
    end,
    get controller() {
      return controller;
    },
    suspend(reason: ConversationSuspension, on: boolean) {
      if (on) suspended.add(reason);
      else suspended.delete(reason);
      controller?.suspend(reason, on);
      syncShortcuts();
    },
    pause(reason: ConversationHeldPause) {
      controller?.pause(reason);
    },
    /** False while a lost connection's new session has no live thread yet; else resumes. */
    resume() {
      if (connectionLost) {
        const connected = transport();
        if (connected === null || !live()) return false;
        bound = connected;
        connectionLost = false;
      }
      void controller?.resume();
      return true;
    },
  };
}

type VoiceSession = ReturnType<typeof openSession>;

interface Hosted {
  readonly ref: ScopedThreadRef;
  read(): VoiceConversation | undefined;
}
// Every mounted thread view's conversation, newest last; at most one is active.
const hosted = new Set<Hosted>();
const activeListeners = new Set<() => void>();
let anyActive = false;
let activeDirectRelay: boolean | null = null;
function publishActive() {
  const states = [...hosted].map((entry) => entry.read()?.state).filter((state) => state != null);
  const next = states.length > 0;
  const frontModel = states[0]?.frontModel ?? null;
  const direct = frontModel === null ? null : frontModel.mode === "direct";
  if (next === anyActive && direct === activeDirectRelay) return;
  anyActive = next;
  activeDirectRelay = direct;
  for (const listener of activeListeners) listener();
}
const subscribeActive = (listener: () => void) => {
  activeListeners.add(listener);
  return () => {
    activeListeners.delete(listener);
  };
};

/** Whether a conversation is open anywhere in this client; changes only on start and end. */
export function useVoiceConversationActive(): boolean {
  return useSyncExternalStore(subscribeActive, () => anyActive);
}

/** Whether the open conversation is in direct relay; null without a front model. For the palette. */
export function useVoiceDirectRelay(): boolean | null {
  return useSyncExternalStore(subscribeActive, () => activeDirectRelay);
}

/** The active conversation, else the one hosted for `ref`, else the newest hosted one. */
export function hostedVoiceConversation(ref?: ScopedThreadRef | null): VoiceConversation | null {
  const entries = [...hosted];
  const conversations = entries.map((entry) => entry.read());
  const key = ref ? threadKey(ref) : null;
  return (
    conversations.find((conversation) => conversation?.state != null) ??
    (key === null
      ? conversations.at(-1)
      : conversations[entries.findIndex((entry) => threadKey(entry.ref) === key)]) ??
    null
  );
}

/** Dev builds: the open thread's conversation, for `window.t3dev.voice`. */
export const devVoiceConversation = () => hostedVoiceConversation();

export interface VoiceConversation {
  /** Why a conversation cannot start here, or null when it can. */
  readonly availability: string | null;
  readonly state: ConversationState | null;
  readonly sends: ReadonlyArray<SpokenSendItem>;
  /** This conversation's newest spoken message, for its delivery line. */
  readonly latest: SpokenLatest | null;
  /** A send may still reach the thread, so a queued edit must not open. */
  readonly sending: boolean;
  /** Why Resume would be refused while a held pause lasts. */
  readonly resumeBlocked: string | null;
  /** Why replies are not read by the chosen voice: Phonon's fallback, or captions only. */
  readonly voiceNotice: string | null;
  /** The open conversation's listening mode. */
  readonly listen: VoiceConversationListen | null;
  /** Shown before the first capture to a cloud destination; Start runs `acceptCloudNotice`. */
  readonly cloudNotice: {
    readonly provider: string;
    readonly listen: VoiceConversationListen;
    readonly projectWords: boolean; // the grant also sends the project's words and name
  } | null;
  readonly acceptCloudNotice: () => void;
  readonly dismissCloudNotice: () => void;
  /** Retry front model or Switch to direct relay, and the rewrite preview's Send and Discard. */
  readonly frontModel: ConversationController["frontModel"];
  /** Call inside the gesture: speech must be primed while the page has activation. */
  readonly start: () => void;
  readonly end: () => void;
  readonly resume: () => void;
  /** The composer's Stop: also drops everything voice has not yet sent. */
  readonly stop: () => void;
  readonly headphones: (on: boolean) => void;
  readonly mute: (on: boolean) => void;
  /** Taps on our audio; none of them dispatches a command. */
  readonly audio: ConversationController["speech"];
  /** Push-to-talk and interrupt-and-talk: a hold stops our audio and opens an utterance. */
  readonly hold: ConversationController["hold"];
  /** The strip's Send for a Talk shortcut's hold, as its second press. */
  readonly press: (action: VoiceShortcutAction) => void;
  readonly cancelTalk: () => void;
  /** Raw microphone RMS per capture frame, for a meter drawn outside React. */
  readonly subscribeLevel: (listener: (rms: number) => void) => () => void;
  readonly dismiss: (id: string) => void;
  /** An unsent transcript's text for the composer, or null. */
  readonly take: (id: string) => string | null;
}

/**
 * A voice conversation with the open thread's agent. Sends go through the thread's own send
 * command and never touch the typed draft.
 */
export function useVoiceConversation(input: {
  readonly threadRef: ScopedThreadRef;
  /** The thread's project: its dictionary words and its name help recognize what is said. */
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | null | undefined;
  readonly serverThread: boolean;
  /** Why this view can never talk to the thread (read-only, archived, no operate, switching). */
  readonly unavailable: string | null;
  /** Why the thread cannot take a message right now; refuses Start and each send. */
  readonly sendBlocked: string | null;
  readonly background: boolean;
  /** A queued-message edit is open; read again at each send. */
  readonly editing: boolean;
  readonly readEditing: () => boolean;
  /** User messages the server has acknowledged on this thread. */
  readonly acknowledged: ReadonlySet<string>;
  /** Focuses `"stop"` or a request's key in this thread's view, after the window is revealed. */
  readonly focusTarget?: (target: string) => void;
}): VoiceConversation {
  const gt = useGT();
  const { threadRef } = input;
  const { environmentId, threadId } = threadRef;
  const ledger = environmentLedger(environmentId);
  const destination = useVoiceTranscriptionDestination();
  const config = useEnvironment(threadRef.environmentId)?.serverConfig;
  const spokenMessages = config?.environment.capabilities.spokenMessages === true;
  const voiceSessions = config?.environment.capabilities.voiceSessions === true;
  const currentSession = useAtomValue(connectionAtom(threadRef.environmentId), connectedSession);
  const transcriptionHost = useAtomValue(
    connectionAtom(destination.device ? null : destination.environmentId),
    connectedSession,
  );
  const sends = useSyncExternalStore(ledger.subscribe, () => ledger.items(threadId));
  const latestSpoken = useSyncExternalStore(ledger.subscribe, () => ledger.latest(threadId));
  const [state, setState] = useState<ConversationState | null>(null);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [listen, setListen] = useState<VoiceConversationListen | null>(null);
  const [cloudNoticeFor, setCloudNoticeFor] = useState<string | null>(null); // its audio grant
  const listenSetting = useClientSettings((settings) => settings.voiceConversationListen);
  const noticed = useCloudNoticeShown(destination.grantId, listenSetting);
  const frontModelChoice = useClientSettings(
    (settings) => settings.voiceFrontModels[environmentId] ?? null,
  );
  const sessionRef = useRef<VoiceSession | null>(null);
  const transcriber: ConversationTranscriber | null = destination.device
    ? destination.onDevice
      ? { kind: "device" }
      : null
    : destination.prepared === null || transcriptionHost === null
      ? null
      : destination.cloudProvider
        ? {
            kind: "cloud",
            prepared: destination.prepared,
            provider: destination.cloudProvider,
            model: destination.cloudModel,
            streams: destination.streams === true,
          }
        : {
            kind: "environment",
            prepared: destination.prepared,
            streams: destination.streams === true,
          };
  const projectId = input.projectId ?? null;
  const projectWords = useEnvironmentSettings(
    environmentId,
    (settings) => resolveProjectSettings(settings, projectId).settings.speechProjectCustomWords,
  );
  const vocabulary: ConversationVocabulary = {
    project: projectWords,
    projectName: input.projectName ?? null,
    sharing: destination.projectSharing,
  };
  const latest = useRef<{
    input: typeof input;
    transcriber: ConversationTranscriber | null;
    vocabulary: ConversationVocabulary;
    conversation?: VoiceConversation;
  }>({ input, transcriber, vocabulary });

  const resumeBlocked =
    currentSession === null
      ? gt("Waiting for the thread to sync")
      : !spokenMessages
        ? gt("This server cannot take spoken messages. Update it to talk.")
        : transcriber === null
          ? gt("Transcription connection lost")
          : null;
  const capable =
    typeof window !== "undefined" &&
    typeof AudioWorkletNode !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia);
  const availability =
    input.unavailable ??
    (!input.serverThread
      ? gt("Send a first message to talk")
      : (input.sendBlocked ??
        (input.background
          ? gt("Return to the thread to talk")
          : !window.isSecureContext
            ? gt("Voice conversations need HTTPS or localhost.")
            : !capable
              ? gt("This browser cannot capture audio.")
              : destination.grantId === null
                ? gt("Choose where speech is transcribed in Settings → Voice.")
                : resumeBlocked)));
  const active = state !== null && state.status.kind !== "ended";
  const cloudProvider = destination.cloudProvider;
  // Disclosed once per audio grant and listening mode, before its first capture.
  const cloudNoticeProvider =
    cloudProvider !== undefined && !noticed ? CLOUD_SPEECH_LABELS[cloudProvider] : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving the thread or unmounting ends the conversation and releases the microphone
  useEffect(() => {
    const key = threadKey({ environmentId, threadId });
    return () => {
      const session = sessionRef.current;
      if (session !== null && threadKey(session.ref) === key) session.end("left");
    };
  }, [environmentId, threadId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- archive, environment change or a lost scope end an open conversation
  useEffect(() => {
    if (input.unavailable !== null || !input.serverThread) sessionRef.current?.end("left");
  }, [input.unavailable, input.serverThread]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a changed consent grant ends the conversation, idle or not
  useEffect(() => {
    const session = sessionRef.current;
    if (session !== null && destination.grantId !== session.grantId) session.end("consent");
  }, [destination.grantId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the transcription host dropping while the thread stays connected is a held pause
  useEffect(() => {
    if (transcriber === null) sessionRef.current?.pause("transcription-lost");
  }, [transcriber]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards the background and queued-edit suspensions to the controller
  useEffect(() => {
    sessionRef.current?.suspend("background", input.background);
    sessionRef.current?.suspend("editing", input.editing);
  }, [input.background, input.editing]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- taps and keys are presence while a conversation listens; unload ends it
  useEffect(() => {
    if (!active) return;
    const presence = () => sessionRef.current?.controller?.presence();
    const leave = () => sessionRef.current?.end("left");
    document.addEventListener("pointerdown", presence, { passive: true });
    document.addEventListener("keydown", presence, { passive: true });
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("pointerdown", presence);
      document.removeEventListener("keydown", presence);
      window.removeEventListener("pagehide", leave);
    };
  }, [active]);

  // Inside the gesture that started it: speech must be primed while the page has activation.
  function open() {
    const grantId = destination.grantId;
    if (availability !== null || currentSession === null || grantId === null) return;
    // Read here, not in render: a conversation binds to the session the thread is live on.
    if (appAtomRegistry.get(environmentThreadDetails.statusAtom(threadRef)) !== "live") {
      toastManager.add({ type: "info", title: gt("Waiting for the thread to sync") });
      return;
    }
    sessionRef.current?.end("user");
    let session: VoiceSession | undefined; // set before any callback fires
    const current = () => sessionRef.current === session;
    session = openSession({
      ref: threadRef,
      listen: listenSetting,
      bound: currentSession,
      grantId,
      transcriber: () => latest.current.transcriber,
      vocabulary: () => latest.current.vocabulary,
      sendBlocked: () => latest.current.input.sendBlocked ?? latest.current.input.unavailable,
      editing: latest.current.input.readEditing,
      suspended: new Set<ConversationSuspension>(input.editing ? ["editing"] : []),
      // The server refuses a destination without consent; the strip offers direct relay then.
      frontModel: voiceSessions ? frontModelChoice : null,
      onState: (next) => {
        if (current()) setState(next);
      },
      focus: (target) => {
        if (current()) latest.current.input.focusTarget?.(target);
      },
      onNotice: (notice) => {
        if (current()) setVoiceNotice(notice);
      },
      onEnd: () => {
        if (!current()) return;
        sessionRef.current = null;
        setState(null);
        setVoiceNotice(null);
        setListen(null);
      },
    });
    sessionRef.current = session;
    setListen(listenSetting);
  }

  const conversation: VoiceConversation = {
    availability,
    state,
    sends,
    latest: latestSpoken,
    sending: sends.some(unresolved),
    resumeBlocked,
    voiceNotice,
    listen,
    cloudNotice:
      cloudNoticeProvider !== null &&
      cloudNoticeFor === destination.grantId &&
      availability === null
        ? {
            provider: cloudNoticeProvider,
            listen: listenSetting,
            projectWords: destination.projectSharing === "share",
          }
        : null,
    start() {
      if (availability !== null) {
        toastManager.add({ type: "info", title: availability });
        return;
      }
      if (cloudNoticeProvider !== null) setCloudNoticeFor(destination.grantId);
      else open();
    },
    acceptCloudNotice() {
      if (destination.grantId !== null) markCloudNoticeShown(destination.grantId, listenSetting);
      setCloudNoticeFor(null);
      open();
    },
    dismissCloudNotice: () => setCloudNoticeFor(null),
    frontModel: {
      use: (on) => sessionRef.current?.controller?.frontModel.use(on),
      send: (id) => sessionRef.current?.controller?.frontModel.send(id),
      discard: (id) => sessionRef.current?.controller?.frontModel.discard(id),
    },
    end: () => sessionRef.current?.end("user"),
    resume: () => {
      if (resumeBlocked !== null || sessionRef.current?.resume() !== false) return;
      toastManager.add({ type: "info", title: gt("Waiting for the thread to sync") });
    },
    stop: () => sessionRef.current?.controller?.stop(),
    headphones: (on) => sessionRef.current?.controller?.headphones(on),
    mute: (on) => sessionRef.current?.controller?.mute(on),
    audio: {
      stop: () => sessionRef.current?.controller?.speech.stop(),
      repeat: () => sessionRef.current?.controller?.speech.repeat(),
      readMore: () => sessionRef.current?.controller?.speech.readMore(),
      voiceOff: (off) => sessionRef.current?.controller?.speech.voiceOff(off),
    },
    hold: {
      start: () => sessionRef.current?.controller?.hold.start() ?? false,
      release: () => sessionRef.current?.controller?.hold.release(),
      cancel: () => sessionRef.current?.controller?.hold.cancel(),
    },
    press: (action) => sessionRef.current?.controller?.press(action, { hidden: false }),
    cancelTalk: () => sessionRef.current?.controller?.cancelTalk(),
    subscribeLevel,
    dismiss: (id) => ledger.dismiss(id),
    take: (id) => ledger.take(id),
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed props and the conversation for sends, utterances and the dev console API
  useLayoutEffect(() => {
    latest.current = { input, transcriber, vocabulary, conversation };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retires an uncertain send in the shared ledger once the server shows it, so a later bounded snapshot cannot revive it
  useLayoutEffect(() => {
    for (const send of sends) {
      if (send.status === "uncertain" && input.acknowledged.has(send.messageId)) {
        ledger.dismiss(send.id);
      }
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hosts this thread's conversation for the command palette and the dev console API
  useEffect(() => {
    const entry: Hosted = {
      ref: { environmentId, threadId },
      read: () => latest.current.conversation,
    };
    hosted.add(entry);
    return () => {
      hosted.delete(entry);
      publishActive();
    };
  }, [environmentId, threadId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells palette subscribers when a conversation starts or ends, or its front model switches
  useEffect(() => {
    publishActive();
  }, [state === null, state?.frontModel?.mode === "direct"]);

  return conversation;
}
