import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import {
  requireCloudSpeechKey,
  transcribeCloudPcm,
  getEnvironmentSpeechStatus,
  getEnvironmentSpeechStreamUrl,
  openSpeechStream,
  type SpeechStreamEndpointing,
  throwIfVoiceTranscriptionAborted,
  transcribeEnvironmentPcm,
  type VoiceInputErrorCode,
  VoiceTranscriptionError,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type {
  SpeechTranscriptionOptions,
  SpeechStreamText,
  EnvironmentSpeechStatus,
} from "@t3tools/contracts";
import {
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  EnvironmentRequestInvalidError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { readAppleSpeechLocales, resolveAppleSpeechLocale } from "./appleSpeech";
import { type ConversationDestination, createBrowserPcmCapture } from "./browserPcmCapture";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import { msg } from "gt-react";
import { m } from "../i18n/messages";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);
const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);

function requireEnvironmentModel(
  status: EnvironmentSpeechStatus,
): asserts status is Extract<EnvironmentSpeechStatus, { supported: true }> {
  if (!status.supported)
    throw new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
  if (status.state === "missing-model")
    throw new VoiceTranscriptionError({
      code: "unavailable",
      message: m(msg("Could not start voice input")),
    });
}

// `batchLocale` is the transcript's language from a batch engine, which may translate.
function environmentLanguages(
  status: Extract<EnvironmentSpeechStatus, { supported: true }>,
  options: SpeechTranscriptionOptions,
) {
  const language = status.languages
    ? effectiveSpeechLanguage(
        {
          languages: status.languages,
          supportsLanguageDetection: status.supportsLanguageDetection ?? false,
        },
        options.speechLanguage,
      )
    : "auto";
  const batchLocale =
    status.supportsTranslation && options.speechTranslateToEnglish ? "en" : language;
  return { language, batchLocale };
}

export function createBrowserVoiceInputPlatform(input: {
  readonly prepared: PreparedConnection;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  /** The exact OpenRouter model the grant names; required with that provider. */
  readonly cloudModel?: CloudSpeechModelId | undefined;
  readonly hasAudioConsent: () => boolean;
  readonly getTranscriptionOptions: () => SpeechTranscriptionOptions;
  readonly getStatusListener?: () => ((status: EnvironmentSpeechStatus) => void) | undefined;
  readonly getStreamingEnabled: () => boolean;
  readonly getMicrophoneId: () => string | Promise<string>;
  readonly onLevel: (level: number) => void;
  readonly onDurationLimit: () => void;
  readonly onText: (text: SpeechStreamText) => void;
  readonly onError: (message: string, code?: VoiceInputErrorCode) => void;
}) {
  return createBrowserPcmCapture(input, async (options, canStream) => {
    const onStatus = input.getStatusListener?.();
    const recordingOptions = input.getTranscriptionOptions();
    const streamingEnabled = input.getStreamingEnabled();
    const transcribeRecording = async (
      uri: string,
      { signal: transcriptionSignal }: VoiceTranscriptionOptions,
    ) => {
      try {
        const response = await fetch(uri, { signal: transcriptionSignal });
        const pcm = new Uint8Array(await response.arrayBuffer());
        const result = await runEnvironmentSpeech(
          input.cloudProvider
            ? transcribeCloudPcm(
                input.prepared,
                input.cloudProvider,
                pcm,
                recordingOptions,
                input.hasAudioConsent,
                input.cloudModel,
              )
            : transcribeEnvironmentPcm(
                input.prepared,
                pcm,
                recordingOptions,
                input.hasAudioConsent,
              ),
          { signal: transcriptionSignal },
        );
        throwIfVoiceTranscriptionAborted(transcriptionSignal);
        return result.text;
      } catch (cause) {
        throwIfVoiceTranscriptionAborted(transcriptionSignal);
        if (isVoiceTranscriptionError(cause)) throw cause;
        throw new VoiceTranscriptionError({
          code: "transcription-failed",
          message: m(msg("Voice transcription failed. Check the destination in Settings → Voice.")),
          cause,
        });
      }
    };
    if (input.cloudProvider) {
      if (input.cloudProvider === "openrouter" && !input.cloudModel)
        throw new VoiceTranscriptionError({
          code: "unavailable",
          message: m(msg("Choose an OpenRouter model in Settings → Voice.")),
        });
      await runEnvironmentSpeech(
        requireCloudSpeechKey(input.prepared, input.cloudProvider),
        options,
      );
      throwIfVoiceTranscriptionAborted(options.signal);
      return {
        locale: effectiveSpeechLanguage(cloudSpeechLanguages, recordingOptions.speechLanguage),
        transcribe: transcribeRecording,
      };
    }
    const status = await runEnvironmentSpeech(getEnvironmentSpeechStatus(input.prepared), options);
    throwIfVoiceTranscriptionAborted(options.signal);
    onStatus?.(status);
    throwIfVoiceTranscriptionAborted(options.signal);
    requireEnvironmentModel(status);
    const { language, batchLocale } = environmentLanguages(status, recordingOptions);
    const nativeStreaming = status.supportsStreaming && streamingEnabled;
    const batch = { locale: batchLocale, transcribe: transcribeRecording };
    if (
      !canStream() ||
      (status.supportsStreaming ? !nativeStreaming : !status.supportsBufferedStreaming)
    ) {
      return batch;
    }
    const url = await runEnvironmentSpeech(getEnvironmentSpeechStreamUrl(input.prepared), options);
    if (!canStream()) return batch;
    return {
      locale: nativeStreaming ? language : batchLocale,
      transcribe: transcribeRecording,
      streaming: openSpeechStream({
        url,
        canSend: input.hasAudioConsent,
        options: recordingOptions,
        signal: options.signal,
        onText: input.onText,
        onError: (error) => input.onError(thrownErrorMessage(error, m) ?? error.message),
      }),
    };
  });
}

async function waitForAppleSpeech<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return await Promise.race([request, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// Resolves the locale and readies its on-device assets.
async function prepareAppleSpeech(speechLanguage: string, signal: AbortSignal) {
  const appleSpeech = window.desktopBridge?.appleSpeech;
  // The packaged app pins `navigator.language` to en-US, so "auto" asks the OS.
  const system = window.desktopBridge?.getPreferredSystemLanguages?.() ?? [];
  if (!appleSpeech) throw new Error("Apple Speech is not available.");
  signal.throwIfAborted();
  const prepared = await waitForAppleSpeech(
    appleSpeech.prepare(
      resolveAppleSpeechLocale(readAppleSpeechLocales(), speechLanguage, system) ??
        navigator.language,
    ),
    signal,
  );
  throwIfVoiceTranscriptionAborted(signal);
  if (!prepared.ok) {
    if (prepared.code === "failed") throw new Error("Apple Speech could not prepare.");
    throw new VoiceTranscriptionError({
      code: prepared.code,
      message:
        prepared.code === "unsupported-locale"
          ? m(msg("Apple Speech does not support this language."))
          : m(msg("Apple Speech is not available on this Mac.")),
    });
  }
  return { appleSpeech, locale: prepared.value };
}

/** Records like the environment path, then transcribes in the desktop main process; audio stays on this Mac. */
export function createAppleSpeechVoiceInputPlatform(input: {
  readonly hasAudioConsent: () => boolean;
  readonly getTranscriptionOptions: () => SpeechTranscriptionOptions;
  readonly getMicrophoneId: () => string | Promise<string>;
  readonly onLevel: (level: number) => void;
  readonly onDurationLimit: () => void;
  readonly onError: (message: string, code?: VoiceInputErrorCode) => void;
}) {
  return createBrowserPcmCapture(input, async ({ signal }) => {
    const { appleSpeech, locale } = await prepareAppleSpeech(
      input.getTranscriptionOptions().speechLanguage,
      signal,
    );
    return {
      locale,
      transcribe: async (uri, { signal: transcriptionSignal }) => {
        const response = await fetch(uri, { signal: transcriptionSignal });
        const pcm = new Uint8Array(await response.arrayBuffer());
        throwIfVoiceTranscriptionAborted(transcriptionSignal);
        if (!input.hasAudioConsent())
          throw new VoiceTranscriptionError({
            code: "cancelled",
            message: m(msg("Voice transcription was cancelled.")),
          });
        const result = await waitForAppleSpeech(
          appleSpeech.transcribe({ locale, pcm }),
          transcriptionSignal,
        );
        throwIfVoiceTranscriptionAborted(transcriptionSignal);
        if (!result.ok) throw new Error("Apple Speech could not transcribe.");
        return result.value;
      },
    };
  });
}

/** Which engine a conversation's utterances go to; `device` is Apple Speech on this Mac. */
export type ConversationTranscriber =
  | { readonly kind: "environment"; readonly prepared: PreparedConnection }
  | {
      readonly kind: "cloud";
      readonly prepared: PreparedConnection;
      readonly provider: CloudSpeechProvider;
      readonly model?: CloudSpeechModelId | undefined;
    }
  | { readonly kind: "device" };

const pcmBytes = (pcm: Float32Array<ArrayBuffer>) =>
  new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);

/**
 * Resolves one utterance's destination when it is admitted. Hands-free speech to the environment
 * model always streams, whatever the dictation streaming setting; a hold is always one batch call.
 */
export function createConversationDestination(input: {
  readonly transcriber: ConversationTranscriber;
  readonly getTranscriptionOptions: () => SpeechTranscriptionOptions;
}) {
  return async (
    mode: "hands-free" | "held",
    signal: AbortSignal,
  ): Promise<ConversationDestination> => {
    // No transcript cleanup runs on a conversation, so its correction cue is not kept either.
    const { speechCorrectionWord: _cue, ...preferences } = input.getTranscriptionOptions();
    const options: SpeechTranscriptionOptions = { ...preferences, speechSilenceFiltering: true };
    const { transcriber } = input;
    if (transcriber.kind === "device") {
      const { appleSpeech, locale } = await prepareAppleSpeech(options.speechLanguage, signal);
      return {
        locale,
        async transcribe(pcm, transcriptionSignal) {
          const result = await waitForAppleSpeech(
            appleSpeech.transcribe({ locale, pcm: pcmBytes(pcm) }),
            transcriptionSignal,
          );
          throwIfVoiceTranscriptionAborted(transcriptionSignal);
          if (!result.ok) throw new Error("Apple Speech could not transcribe.");
          return result.value;
        },
      };
    }
    const { prepared } = transcriber;
    const stream =
      (
        cloud?: SpeechStreamEndpointing["cloud"],
      ): NonNullable<ConversationDestination["openStream"]> =>
      async ({ signal: streamSignal, canSend, onError, endpointing }) =>
        openSpeechStream({
          url: await runEnvironmentSpeech(getEnvironmentSpeechStreamUrl(prepared), {
            signal: streamSignal,
          }),
          options,
          signal: streamSignal,
          canSend,
          onText: () => {},
          onError,
          endpointing: cloud ? { ...endpointing, cloud } : endpointing,
        });
    if (transcriber.kind === "cloud") {
      const { provider, model } = transcriber;
      if (provider === "openrouter" && !model)
        throw new VoiceTranscriptionError({
          code: "unavailable",
          message: m(msg("Choose an OpenRouter model in Settings → Voice.")),
        });
      await runEnvironmentSpeech(requireCloudSpeechKey(prepared, provider), { signal });
      // Only an environment that says it streams cloud audio is sent `start.cloud`.
      const status =
        mode === "hands-free"
          ? await runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared), { signal })
          : null;
      const streams = status?.supported === true && status.supportsCloudStreaming === true;
      return {
        locale: effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage),
        transcribe: async (pcm, transcriptionSignal, canSend) =>
          (
            await runEnvironmentSpeech(
              transcribeCloudPcm(prepared, provider, pcmBytes(pcm), options, canSend, model),
              { signal: transcriptionSignal },
            )
          ).text,
        ...(streams ? { openStream: stream(model ? { provider, model } : { provider }) } : {}),
      };
    }
    const status = await runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared), { signal });
    requireEnvironmentModel(status);
    return {
      locale: environmentLanguages(status, options).batchLocale,
      async transcribe(pcm, transcriptionSignal, canSend) {
        try {
          return (
            await runEnvironmentSpeech(
              transcribeEnvironmentPcm(prepared, pcmBytes(pcm), options, canSend),
              { signal: transcriptionSignal },
            )
          ).text;
        } catch (cause) {
          if (!isEnvironmentRequestInvalidError(cause) || cause.reason !== "speech_busy")
            throw cause;
          throw new VoiceTranscriptionError({
            code: "busy",
            message: m(
              msg("Live transcription is busy with another recording. Try again in a moment."),
            ),
            cause,
          });
        }
      },
      ...(mode === "hands-free" ? { openStream: stream() } : {}),
    };
  };
}
