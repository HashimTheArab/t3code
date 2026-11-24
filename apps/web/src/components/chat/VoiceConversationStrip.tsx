import { isStopPhrase, type SpokenSendItem } from "@t3tools/client-runtime/voice-conversation";
import type { OrchestrationV2Run } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  AudioLinesIcon,
  ChevronsDownIcon,
  CloudIcon,
  HeadphonesIcon,
  MicIcon,
  MicOffIcon,
  MoonIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  SquareIcon,
  Volume2Icon,
  VolumeOffIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import type { MessageResolver } from "~/i18n/messages";
import type { VoiceConversation } from "~/speech/useVoiceConversation";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Toggle } from "../ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerBanner } from "./ComposerBanner";
import {
  followLastSpoken,
  lastSpokenDelivery,
  type LastSpoken,
  type SpokenDelivery,
  spokenItemDelivery,
  voiceCaptureClosed,
  type VoiceStripPhase,
  voiceStripPhase,
} from "./VoiceConversationStrip.logic";

const keepFocus = (event: PointerEvent) => event.preventDefault();

function pauseLabel(
  reason: Extract<VoiceStripPhase, { kind: "paused" }>["reason"],
  resolve: MessageResolver,
): string {
  switch (reason) {
    case "stopped":
      return resolve(msg("Stopped", { $context: "voice conversation status" }));
    case "microphone-lost":
      return resolve(msg("Microphone disconnected"));
    case "microphone-busy":
      return resolve(msg("Microphone in use elsewhere"));
    case "connection-lost":
      return resolve(msg("Connection lost"));
    case "transcription-lost":
      return resolve(msg("Transcription connection lost"));
  }
}

function phaseLabel(phase: VoiceStripPhase, resolve: MessageResolver): string {
  switch (phase.kind) {
    case "paused":
      return pauseLabel(phase.reason, resolve);
    case "standby":
      return phase.reason === "presence"
        ? resolve(msg("Standby: are you still there?"))
        : resolve(msg("Standby after a quiet spell"));
    case "ended":
      return resolve(msg("Voice conversation ended"));
    case "muted":
      return resolve(msg("Muted", { $context: "voice conversation status" }));
    case "hearing":
      return resolve(msg("Hearing you"));
    case "transcribing":
      return resolve(msg("Transcribing…"));
    case "speaking":
      return resolve(msg("Speaking", { $context: "voice conversation status" }));
    case "request":
      return resolve(msg("Answer on screen"));
    case "editing":
      return resolve(msg("Paused while you edit a queued message"));
    case "background":
      return resolve(msg("Paused while the thread is in the background"));
    case "send-unknown":
      return resolve(msg("A voice message may not have been sent"));
    case "sending":
      return resolve(msg("Still sending"));
    case "working":
      return resolve(msg("Working", { $context: "voice conversation status: the agent is busy" }));
    case "listening":
      return resolve(msg("Listening"));
  }
}

function deliveryLabel(delivery: SpokenDelivery, resolve: MessageResolver): string {
  switch (delivery.kind) {
    case "sending":
      return resolve(msg("Sending", { $context: "voice message status" }));
    case "sent":
      return resolve(msg("Sent", { $context: "voice message status" }));
    case "queued":
      return resolve(msg("Queued", { $context: "voice message status" }));
    case "unknown":
      return resolve(msg("May not have been sent"));
    case "unsent":
      switch (delivery.reason.kind) {
        case "refused":
          return delivery.reason.refusal === "request-pending"
            ? resolve(msg("Refused: a request is waiting for your answer"))
            : resolve(msg("Refused: this server cannot take spoken messages"));
        case "request":
          return resolve(msg("Not sent: answer the request on screen first"));
        case "connection-lost":
          return resolve(msg("Not sent: the connection dropped"));
        case "editing":
          return resolve(msg("Not sent: a queued message was being edited"));
        case "absent":
          return resolve(msg("Not sent: the server never got it"));
        case "preceding-unsent":
          return resolve(msg("Not sent: the message before it was not sent"));
        case "failed":
          return resolve(msg("Not sent: sending failed"));
      }
  }
}

function noticeLabel(
  kind: NonNullable<NonNullable<VoiceConversation["state"]>["notice"]>["kind"],
  resolve: MessageResolver,
): string {
  switch (kind) {
    case "cancel-phrase":
      return resolve(msg("Not sent: you said a cancel phrase"));
    case "hallucination":
      return resolve(msg("Not sent: it sounded like background noise"));
    case "too-short":
      return resolve(msg("Not sent: too short"));
    case "empty":
      return resolve(msg("Not sent: no words heard"));
    case "didnt-catch-that":
      return resolve(msg("Not sent: could not make that out"));
  }
}

/** Starts or ends the thread's voice conversation. */
export function VoiceConversationButton(props: {
  readonly availability: string | null;
  readonly active: boolean;
  /** Runs inside the click: speech must be primed while the page has activation. */
  readonly onStart: () => void;
  readonly onEnd: () => void;
}) {
  const gt = useGT();
  const reason = props.active ? null : props.availability;
  return (
    <ReasonedControl
      label={props.active ? gt("End voice conversation") : gt("Start voice conversation")}
      reason={reason}
      render={
        <Toggle
          variant="ghost"
          size="sm"
          pressed={props.active}
          aria-label={gt("Voice conversation")}
          onPointerDown={keepFocus}
          onPressedChange={() => {
            if (props.active) props.onEnd();
            else if (reason === null) props.onStart();
          }}
        />
      }
    >
      <AudioLinesIcon />
    </ReasonedControl>
  );
}

/** A refused control stays focusable, so its tooltip and description can say why. */
export function ReasonedControl(props: {
  readonly render: ReactElement;
  readonly label: string;
  readonly reason?: string | null;
  readonly children: ReactNode;
}) {
  const reasonId = useId();
  const reason = props.reason ?? null;
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={props.render}
          aria-disabled={reason !== null || undefined}
          aria-describedby={reason === null ? undefined : reasonId}
        >
          {props.children}
        </TooltipTrigger>
        <TooltipPopup side="top">{reason ?? props.label}</TooltipPopup>
      </Tooltip>
      {reason === null ? null : (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
    </>
  );
}

/**
 * Speaks state changes only while capture is closed: a screen reader plays outside every echo
 * reference, so it would be heard and sent. Captions never come through here.
 */
export function VoiceConversationAnnouncer(props: {
  readonly state: VoiceConversation["state"];
  readonly working: boolean;
}) {
  const m = useMessages();
  const [shown, setShown] = useState({ text: "", active: false, closed: true, seq: 0 });
  const { state } = props;
  const active = state !== null;
  const closed = voiceCaptureClosed(state);
  const text =
    state === null
      ? shown.active
        ? m(msg("Voice conversation ended"))
        : shown.text
      : closed
        ? phaseLabel(voiceStripPhase(state, props.working), m)
        : shown.text;
  // Each close is spoken, even one that repeats the last text; an open state never writes.
  const write = closed && (text !== shown.text || !shown.closed);
  if (write || active !== shown.active || closed !== shown.closed) {
    setShown({ text, active, closed, seq: shown.seq + (write ? 1 : 0) });
  }
  return (
    <span role="status" aria-live="polite" className="sr-only" data-voice-announcer="true">
      <span key={shown.seq}>{shown.text}</span>
    </span>
  );
}

/** The conversation's state and controls while it lasts; sends needing a decision outlive it. */
export function VoiceConversationStrip(props: {
  readonly voice: VoiceConversation;
  readonly working: boolean;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "userMessageId" | "status">>;
  readonly onMoveToComposer: (item: SpokenSendItem) => void;
  /** Why a transcript cannot move to the thread draft right now, or null. */
  readonly moveBlocked: string | null;
  /** The dictation shortcut, which holds to talk during a conversation. */
  readonly holdShortcut: string | null;
}) {
  const gt = useGT();
  const { state, cloudNotice } = props.voice;
  if (state !== null && state.status.kind !== "ended") {
    return <ActiveStrip {...props} state={state} />;
  }
  if (cloudNotice !== null) return <CloudNotice voice={props.voice} notice={cloudNotice} />;
  // An unknown or unsent send outlives its conversation, so its way out does too.
  if (!props.voice.sends.some(needsAction)) return null;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root data-voice-strip="true" density="comfortable">
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <AudioLinesIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="truncate font-medium">{gt("Voice messages")}</span>
          </ComposerBanner.Content>
        </ComposerBanner.Row>
        <ComposerBanner.Body className="flex flex-col gap-1 pe-2 pb-1">
          <SpokenRecoveryRows {...props} />
        </ComposerBanner.Body>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

/** Says where speech goes before the first capture to a cloud vendor; Start opens the microphone. */
function CloudNotice(props: {
  readonly voice: VoiceConversation;
  readonly notice: NonNullable<VoiceConversation["cloudNotice"]>;
}) {
  const gt = useGT();
  const { provider, listen } = props.notice;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root data-voice-cloud-notice="true" density="comfortable">
        <ComposerBanner.Row layout="wrap-actions">
          <ComposerBanner.Icon>
            <CloudIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span>
              {listen === "hands-free"
                ? gt(
                    "Hands-free sends everything it hears as speech to {provider}, nearby voices included, and {provider} bills each utterance. Push-to-talk sends only what you hold.",
                    { provider },
                  )
                : gt("Each utterance you hold to talk is sent to {provider}, which bills it.", {
                    provider,
                  })}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <Button size="xs" variant="ghost" onClick={props.voice.dismissCloudNotice}>
              {gt("Cancel")}
            </Button>
            <Button size="xs" onClick={props.voice.acceptCloudNotice}>
              {gt("Start", { $context: "starts a voice conversation" })}
            </Button>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

const needsAction = (item: SpokenSendItem) => item.status === "unsent" || item.status === "unknown";

/** Unsent transcripts can move to the draft; an unknown one may still arrive, so only Dismiss. */
function SpokenRecoveryRows(props: {
  readonly voice: VoiceConversation;
  readonly onMoveToComposer: (item: SpokenSendItem) => void;
  readonly moveBlocked: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  return props.voice.sends.filter(needsAction).map((item) => (
    <p key={item.id} className="flex min-w-0 items-center gap-2">
      <span className="min-w-0 truncate italic">{item.text}</span>
      <span className="min-w-0 truncate text-muted-foreground">
        {deliveryLabel(spokenItemDelivery(item), m)}
      </span>
      <span className="ms-auto flex shrink-0 items-center gap-1">
        {item.status === "unsent" ? (
          <ReasonedControl
            label={gt("Move to composer")}
            reason={props.moveBlocked}
            render={
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  if (props.moveBlocked === null) props.onMoveToComposer(item);
                }}
              />
            }
          >
            {gt("Move to composer")}
          </ReasonedControl>
        ) : null}
        <Button size="xs" variant="ghost" onClick={() => props.voice.dismiss(item.id)}>
          {gt("Dismiss")}
        </Button>
      </span>
    </p>
  ));
}

function ActiveStrip(props: {
  readonly voice: VoiceConversation;
  readonly state: NonNullable<VoiceConversation["state"]>;
  readonly working: boolean;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "userMessageId" | "status">>;
  readonly onMoveToComposer: (item: SpokenSendItem) => void;
  readonly moveBlocked: string | null;
  readonly holdShortcut: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { voice, state } = props;
  const { speech } = state;
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const phase = voiceStripPhase(state, props.working);
  const held = phase.kind === "paused" || phase.kind === "standby";
  const pushToTalk = voice.listen === "push-to-talk";

  const [last, setLast] = useState<LastSpoken | null>(null);
  const nextLast = followLastSpoken(last, voice.sends, voice.sentCount);
  if (nextLast !== last) setLast(nextLast);
  const lastDelivery = lastSpokenDelivery(nextLast, voice.sends, props.runs);

  // A drop notice lasts until the next transcript arrives.
  const noticeSeq = state.notice?.seq ?? 0;
  const transcriptSeq = state.transcript?.seq ?? 0;
  const [noticeAt, setNoticeAt] = useState({ notice: 0, transcript: 0 });
  const nextNoticeAt =
    noticeSeq === noticeAt.notice ? noticeAt : { notice: noticeSeq, transcript: transcriptSeq };
  if (nextNoticeAt !== noticeAt) setNoticeAt(nextNoticeAt);
  const notice = nextNoticeAt.transcript === transcriptSeq ? state.notice : null;
  const dropped =
    notice !== null && notice.kind !== "too-short" && notice.kind !== "didnt-catch-that"
      ? (state.transcript?.text ?? "")
      : "";

  const icon =
    phase.kind === "paused" ? (
      <PauseIcon />
    ) : phase.kind === "standby" ? (
      <MoonIcon />
    ) : phase.kind === "muted" ? (
      <MicOffIcon />
    ) : phase.kind === "hearing" ? (
      <MicIcon />
    ) : (
      <AudioLinesIcon />
    );

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root data-voice-strip="true" density="comfortable">
        <ComposerBanner.Row layout="wrap-actions">
          <ComposerBanner.Icon>{icon}</ComposerBanner.Icon>
          <ComposerBanner.Content className="gap-2">
            <span className="truncate font-medium">
              {pushToTalk && phase.kind === "listening" ? gt("Hold to talk") : phaseLabel(phase, m)}
            </span>
            {phase.kind === "hearing" && !reducedMotion ? (
              <VoiceLevelMeter subscribe={voice.subscribeLevel} label={gt("Microphone level")} />
            ) : null}
            {speech.replyReady ? (
              <span className="shrink-0 text-muted-foreground">{gt("Reply ready")}</span>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            {pushToTalk && !held ? <HoldToTalkButton hold={voice.hold} /> : null}
            {held ? (
              <StripButton
                label={gt("Resume", { $context: "resumes listening in a voice conversation" })}
                disabledReason={voice.resumeBlocked}
                onClick={voice.resume}
              >
                <PlayIcon />
              </StripButton>
            ) : null}
            {speech.speaking ? (
              <StripButton label={gt("Stop audio")} onClick={voice.audio.stop}>
                <SquareIcon />
              </StripButton>
            ) : null}
            {speech.caption === null ? null : (
              <StripButton label={gt("Repeat")} onClick={voice.audio.repeat}>
                <RotateCcwIcon />
              </StripButton>
            )}
            {speech.more ? (
              <StripButton label={gt("Read more")} onClick={voice.audio.readMore}>
                <ChevronsDownIcon />
              </StripButton>
            ) : null}
            <StripToggle
              label={gt("Voice off")}
              pressed={speech.voiceOff}
              onPressedChange={voice.audio.voiceOff}
            >
              {speech.voiceOff ? <VolumeOffIcon /> : <Volume2Icon />}
            </StripToggle>
            {held ? null : (
              <StripToggle
                label={gt("Mute", { $context: "mutes the microphone" })}
                pressed={phase.kind === "muted"}
                onPressedChange={voice.mute}
              >
                <MicOffIcon />
              </StripToggle>
            )}
            <StripToggle
              label={gt("On headphones (this conversation only)")}
              pressed={state.headphones}
              onPressedChange={voice.headphones}
            >
              <HeadphonesIcon />
            </StripToggle>
            <VoiceTimingPopover timing={voice.timing} />
            <StripButton label={gt("End voice conversation")} onClick={voice.end}>
              <XIcon />
            </StripButton>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        <ComposerBanner.Body className="flex flex-col gap-1 pe-2 pb-1">
          {notice === null ? null : (
            <p className="flex min-w-0 items-center gap-2">
              {dropped ? <span className="min-w-0 truncate italic">{dropped}</span> : null}
              <span className="shrink-0 text-muted-foreground">{noticeLabel(notice.kind, m)}</span>
              {notice.kind === "cancel-phrase" && isStopPhrase(dropped) ? (
                <span className="min-w-0 truncate text-muted-foreground">
                  {gt("The composer's Stop button stops the agent.")}
                </span>
              ) : null}
            </p>
          )}
          {lastDelivery !== null &&
          lastDelivery.kind !== "unsent" &&
          lastDelivery.kind !== "unknown" ? (
            <p className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate italic">{nextLast!.item.text}</span>
              <span className="shrink-0 text-muted-foreground">
                {deliveryLabel(lastDelivery, m)}
              </span>
            </p>
          ) : null}
          <SpokenRecoveryRows {...props} />
          {speech.caption === null ? null : (
            <p className="line-clamp-3 min-w-0 break-words" data-voice-caption="true">
              {speech.caption}
            </p>
          )}
          {speech.speaking && !state.headphones ? (
            <p className="text-muted-foreground">
              {props.holdShortcut === null
                ? gt("To interrupt, press Stop audio.")
                : gt("To interrupt, press Stop audio or hold {shortcut} and talk.", {
                    shortcut: props.holdShortcut,
                  })}
            </p>
          ) : null}
          {voice.captionsNotice === null ? null : (
            <p className="text-muted-foreground">{voice.captionsNotice}</p>
          )}
        </ComposerBanner.Body>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

/** Press opens an utterance and stops our audio; release sends it; a cancelled pointer drops it. */
function HoldToTalkButton(props: { readonly hold: VoiceConversation["hold"] }) {
  const gt = useGT();
  const holder = useRef<number | "key" | null>(null); // the pointer id or key that opened the hold
  const { hold } = props;
  const press = (by: number | "key") => {
    if (holder.current === null && hold.start()) holder.current = by;
  };
  // `by` null ends any hold; otherwise only the pointer or key that opened it.
  const finish = (by: number | "key" | null, send: boolean) => {
    if (holder.current === null || (by !== null && by !== holder.current)) return;
    holder.current = null;
    if (send) hold.release();
    else hold.cancel();
  };
  const isTalkKey = (key: string) => key === " " || key === "Enter";
  return (
    <ReasonedControl
      label={gt("Hold to talk")}
      render={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt("Hold to talk")}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0 || holder.current !== null) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            press(event.pointerId);
          }}
          onPointerUp={(event) => finish(event.pointerId, true)}
          onPointerCancel={(event) => finish(event.pointerId, false)}
          onLostPointerCapture={(event) => finish(event.pointerId, false)}
          onKeyDown={(event) => {
            if (!isTalkKey(event.key) || event.repeat) return;
            event.preventDefault();
            press("key");
          }}
          onKeyUp={(event) => {
            if (isTalkKey(event.key)) finish("key", true);
          }}
          onBlur={() => finish(null, false)}
        />
      }
    >
      <MicIcon />
    </ReasonedControl>
  );
}

function StripButton(props: {
  readonly label: string;
  readonly disabledReason?: string | null;
  readonly onClick: () => void;
  readonly children: ReactElement;
}) {
  const reason = props.disabledReason ?? null;
  return (
    <ReasonedControl
      label={props.label}
      reason={reason}
      render={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={props.label}
          onClick={() => {
            if (reason === null) props.onClick();
          }}
        />
      }
    >
      {props.children}
    </ReasonedControl>
  );
}

function StripToggle(props: {
  readonly label: string;
  readonly pressed: boolean;
  readonly onPressedChange: (pressed: boolean) => void;
  readonly children: ReactElement;
}) {
  return (
    <ReasonedControl
      label={props.label}
      render={
        <Toggle
          variant="ghost"
          size="xs"
          aria-label={props.label}
          pressed={props.pressed}
          onPressedChange={props.onPressedChange}
        />
      }
    >
      {props.children}
    </ReasonedControl>
  );
}

const METER_GAINS = [0.6, 1, 0.75];

/** Mounted only while an utterance is heard; levels go straight to the bars, never to state. */
function VoiceLevelMeter(props: {
  readonly subscribe: VoiceConversation["subscribeLevel"];
  readonly label: string;
}) {
  const meterRef = useRef<HTMLSpanElement>(null);
  const { subscribe } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes capture levels to the bars outside React
  useEffect(
    () =>
      subscribe((rms) => {
        const bars = meterRef.current?.children ?? [];
        const level = Math.min(1, Math.sqrt(rms) * 1.6);
        for (const [index, bar] of Array.from(bars).entries()) {
          (bar as HTMLElement).style.scale = `1 ${Math.max(0.2, level * METER_GAINS[index]!)}`;
        }
      }),
    [subscribe],
  );
  return (
    <span
      ref={meterRef}
      role="img"
      aria-label={props.label}
      className="flex h-3 items-center gap-px"
    >
      {METER_GAINS.map((gain) => (
        <span key={gain} className="h-full w-0.5 scale-y-20 rounded-full bg-current" />
      ))}
    </span>
  );
}

/** The last utterances' timing marks, read when the popover opens. */
function VoiceTimingPopover(props: { readonly timing: VoiceConversation["timing"] }) {
  const gt = useGT();
  const [snapshot, setSnapshot] = useState<ReturnType<VoiceConversation["timing"]> | null>(null);
  const first = snapshot?.marks[0]?.at ?? 0;
  return (
    <Popover onOpenChange={(open) => setSnapshot(open ? props.timing() : null)}>
      <PopoverTrigger
        render={<Button size="icon-xs" variant="ghost" aria-label={gt("Voice timing")} />}
      >
        <ActivityIcon />
      </PopoverTrigger>
      <PopoverPopup side="top" className="w-64">
        <PopoverTitle>{gt("Voice timing")}</PopoverTitle>
        {snapshot === null || snapshot.marks.length === 0 ? (
          <p className="mt-2 text-muted-foreground text-xs">{gt("No timing yet")}</p>
        ) : (
          <ol className="mt-2 grid gap-0.5 font-mono text-xs">
            {snapshot.marks.map((mark, index) => (
              // Marks repeat across utterances; their order is their identity.
              // oxlint-disable-next-line react/no-array-index-key
              <li key={index} className="flex justify-between gap-2">
                <span>
                  {mark.kind}
                  {mark.detail ? ` (${mark.detail})` : ""}
                </span>
                <span className="tabular-nums">+{Math.round(mark.at - first)} ms</span>
              </li>
            ))}
          </ol>
        )}
        {snapshot !== null && snapshot.noSpeech > 0 ? (
          <p className="mt-2 text-muted-foreground text-xs">
            {gt(
              "{count, plural, one {{count} onset heard no speech} other {{count} onsets heard no speech}}",
              { count: snapshot.noSpeech },
            )}
          </p>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
