import type {
  ConversationState,
  FrontModelState,
  SpokenSendItem,
} from "@t3tools/client-runtime/voice-conversation";
import { MessageId } from "@t3tools/contracts";
import { Profiler, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import type { VoiceConversation } from "~/speech/useVoiceConversation";
import { render } from "../../../test/render";
import {
  VoiceConversationAnnouncer,
  VoiceConversationButton,
  VoiceConversationStrip,
} from "./VoiceConversationStrip";

const SPEECH = { speaking: false, replyReady: false, caption: null, more: false, voiceOff: false };
const conversationState = (patch: Partial<ConversationState> = {}): ConversationState => ({
  status: { kind: "listening" },
  gate: [],
  utterance: null,
  headphones: false,
  speech: SPEECH,
  transcript: null,
  notice: null,
  frontModel: null,
  ...patch,
});

/** The hook's output as the composer receives it, with its taps recorded. */
function fakeVoice(patch: Partial<VoiceConversation> = {}) {
  const levels = new Set<(rms: number) => void>();
  const voice: VoiceConversation = {
    availability: null,
    state: conversationState(),
    sends: [],
    latest: null,
    sending: false,
    resumeBlocked: null,
    voiceNotice: null,
    listen: "hands-free",
    cloudNotice: null,
    acceptCloudNotice: vi.fn(),
    dismissCloudNotice: vi.fn(),
    frontModel: { use: vi.fn(), send: vi.fn(), discard: vi.fn() },
    start: vi.fn(),
    end: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
    headphones: vi.fn(),
    mute: vi.fn(),
    audio: { stop: vi.fn(), repeat: vi.fn(), readMore: vi.fn(), voiceOff: vi.fn() },
    hold: { start: vi.fn(() => true), release: vi.fn(), cancel: vi.fn() },
    press: vi.fn(),
    cancelTalk: vi.fn(),
    subscribeLevel: (listener) => {
      levels.add(listener);
      return () => {
        levels.delete(listener);
      };
    },
    dismiss: vi.fn(),
    take: vi.fn(() => null),
    ...patch,
  };
  return { voice, levels };
}

const sendItem = (
  id: string,
  status: SpokenSendItem["status"],
  reason: SpokenSendItem["reason"] = null,
): SpokenSendItem => ({ id, text: `said ${id}`, status, reason, messageId: MessageId.make(id) });
const latestOf = (item: SpokenSendItem, sent = false) => ({
  id: item.id,
  text: item.text,
  messageId: item.messageId,
  sent,
});

function strip(
  voice: VoiceConversation,
  options: {
    readonly working?: boolean;
    readonly runs?: ReadonlyArray<{ userMessageId: MessageId; status: "queued" | "running" }>;
    readonly onMove?: (item: SpokenSendItem) => void;
    readonly moveBlocked?: string;
    readonly announcer?: boolean;
  } = {},
): ReactNode {
  return (
    <>
      {options.announcer ? (
        <VoiceConversationAnnouncer state={voice.state} working={options.working ?? false} />
      ) : null}
      <VoiceConversationStrip
        voice={voice}
        working={options.working ?? false}
        runs={options.runs ?? []}
        onMoveToComposer={options.onMove ?? (() => {})}
        moveBlocked={options.moveBlocked ?? null}
        holdShortcut={null}
      />
    </>
  );
}

const REASONS = [
  "This connection cannot change threads.",
  "This thread is read-only.",
  "Unarchive the thread to talk",
  "Send a first message to talk",
  "Return to the thread to talk",
  "Voice conversations need HTTPS or localhost.",
  "This browser cannot capture audio.",
  "Choose where speech is transcribed in Settings → Voice.",
  "Waiting for the thread to sync",
  "This server cannot take spoken messages. Update it to talk.",
  "Transcription connection lost",
];

it("the voice button is aria-disabled with each reason, and otherwise starts inside the click", async () => {
  const activations: boolean[] = [];
  const onStart = vi.fn(() => activations.push(navigator.userActivation.isActive));
  const onEnd = vi.fn();
  const button = (availability: string | null, active = false) => (
    <VoiceConversationButton
      availability={availability}
      active={active}
      onStart={onStart}
      onEnd={onEnd}
    />
  );
  await using screen = await render(button(REASONS[0]!), { router: false });
  const control = screen.getByRole("button", { name: "Voice conversation" });
  for (const reason of REASONS) {
    await screen.rerender(button(reason));
    await expect.element(control).toHaveAttribute("aria-disabled", "true");
    await expect.element(control).toHaveAccessibleDescription(reason);
    // Focusable and clickable, so its tooltip can explain; the click does nothing.
    await userEvent.click(control, { force: true });
  }
  expect(onStart).not.toHaveBeenCalled();

  await screen.rerender(button(null));
  await expect.element(control).not.toHaveAttribute("aria-disabled");
  await userEvent.click(control);
  expect(activations).toEqual([true]);
  // A conversation that cannot resume still ends.
  await screen.rerender(button("Waiting for the thread to sync", true));
  await expect.element(control).toHaveAttribute("aria-pressed", "true");
  await expect.element(control).not.toHaveAttribute("aria-disabled");
  await userEvent.click(control);
  expect(onEnd).toHaveBeenCalledOnce();
});

it("names each state, and each action reaches the conversation", async () => {
  const { voice } = fakeVoice();
  await using screen = await render(strip(voice), { router: false });
  const speaking = { ...SPEECH, speaking: true };
  const states: Array<[Partial<ConversationState>, boolean, string]> = [
    [{}, false, "Listening"],
    [{ status: { kind: "capturing" } }, false, "Hearing you"],
    [{ status: { kind: "transcribing" } }, false, "Transcribing…"],
    [{ status: { kind: "sending" } }, false, "Still sending"],
    [{}, true, "Working"],
    [
      { status: { kind: "capturing" }, speech: { ...SPEECH, replyReady: true } },
      true,
      "Reply ready",
    ],
    [{ speech: speaking }, true, "Speaking"],
    [{ gate: ["request"] }, true, "Answer on screen"],
    [{ gate: ["editing"] }, false, "Paused while you edit a queued message"],
    [{ gate: ["background"] }, false, "Paused while the thread is in the background"],
    [{ status: { kind: "standby", reason: "idle" } }, false, "Standby after a quiet spell"],
    [{ status: { kind: "standby", reason: "presence" } }, false, "Standby: are you still there?"],
    [{ status: { kind: "muted" } }, false, "Muted"],
    [{ status: { kind: "paused", reason: "connection-lost" } }, false, "Connection lost"],
    [
      { status: { kind: "paused", reason: "microphone-busy" } },
      false,
      "Microphone in use elsewhere",
    ],
    [{ status: { kind: "paused", reason: "stopped" } }, false, "Stopped"],
  ];
  for (const [patch, working, label] of states) {
    await screen.rerender(strip({ ...voice, state: conversationState(patch) }, { working }));
    await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
  }

  // Stopped offers Resume, refused with its reason until the thread can take speech again.
  const stopped = conversationState({ status: { kind: "paused", reason: "stopped" } });
  await screen.rerender(
    strip({ ...voice, state: stopped, resumeBlocked: "Waiting for the thread to sync" }),
  );
  const resume = screen.getByRole("button", { name: "Resume" });
  await expect.element(resume).toHaveAccessibleDescription("Waiting for the thread to sync");
  await userEvent.click(resume, { force: true });
  expect(voice.resume).not.toHaveBeenCalled();
  await screen.rerender(strip({ ...voice, state: stopped, resumeBlocked: null }));
  await userEvent.click(resume);
  expect(voice.resume).toHaveBeenCalledOnce();

  const playing = conversationState({
    speech: { ...speaking, caption: "All tests pass.", more: true },
  });
  await screen.rerender(strip({ ...voice, state: playing }));
  await expect.element(screen.getByText("To interrupt, press Stop audio.")).toBeVisible();
  await expect.element(screen.getByText("All tests pass.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Stop audio" }));
  await userEvent.click(screen.getByRole("button", { name: "Repeat" }));
  await userEvent.click(screen.getByRole("button", { name: "Read more" }));
  await userEvent.click(screen.getByRole("button", { name: "Voice off" }));
  await userEvent.click(screen.getByRole("button", { name: "Mute" }));
  await userEvent.click(
    screen.getByRole("button", { name: "On headphones (this conversation only)" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
  expect(voice.audio.stop).toHaveBeenCalledOnce();
  expect(voice.audio.repeat).toHaveBeenCalledOnce();
  expect(voice.audio.readMore).toHaveBeenCalledOnce();
  expect(voice.audio.voiceOff).toHaveBeenCalledWith(true, expect.anything());
  expect(voice.mute).toHaveBeenCalledWith(true, expect.anything());
  expect(voice.headphones).toHaveBeenCalledWith(true, expect.anything());
  expect(voice.end).toHaveBeenCalledOnce();
  // On headphones, talking interrupts, so the half-duplex hint goes.
  await screen.rerender(strip({ ...voice, state: { ...playing, headphones: true } }));
  await expect.element(screen.getByText("To interrupt, press Stop audio.")).not.toBeInTheDocument();
});

it("push-to-talk holds from its button, and a cloud notice opens nothing until Start", async () => {
  const { voice } = fakeVoice({ listen: "push-to-talk" });
  await using screen = await render(strip(voice), { router: false });
  await expect.element(screen.getByText("Hold to talk", { exact: true })).toBeVisible();
  const talk = screen.getByRole("button", { name: "Hold to talk" });
  const button = talk.element() as HTMLElement;
  // Synthetic pointers have no active pointer id to capture.
  button.setPointerCapture = () => undefined;
  const pointer = (type: string, init: PointerEventInit = {}) =>
    button.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, ...init }),
    );
  pointer("pointerdown", { button: 2 });
  expect(voice.hold.start).not.toHaveBeenCalled();
  pointer("pointerdown");
  expect(voice.hold.start).toHaveBeenCalledOnce();
  // A second finger neither opens nor sends the first finger's hold.
  pointer("pointerdown", { pointerId: 2, isPrimary: false });
  pointer("pointerup", { pointerId: 2, isPrimary: false });
  expect(voice.hold.start).toHaveBeenCalledOnce();
  expect(voice.hold.release).not.toHaveBeenCalled();
  pointer("pointerup");
  expect(voice.hold.release).toHaveBeenCalledOnce();
  pointer("pointerdown");
  pointer("pointercancel");
  expect(voice.hold.cancel).toHaveBeenCalledOnce();
  pointer("pointerdown");
  pointer("lostpointercapture");
  expect(voice.hold.cancel).toHaveBeenCalledTimes(2);
  // A refused hold has nothing to send on release.
  vi.mocked(voice.hold.start).mockReturnValueOnce(false);
  pointer("pointerdown");
  pointer("pointerup");
  expect(voice.hold.release).toHaveBeenCalledOnce();
  button.focus();
  await userEvent.keyboard("{ >}");
  expect(voice.hold.start).toHaveBeenCalledTimes(5);
  await userEvent.keyboard("{/ }");
  expect(voice.hold.release).toHaveBeenCalledTimes(2);

  await screen.rerender(
    strip({
      ...voice,
      state: null,
      listen: null,
      cloudNotice: { provider: "OpenAI", listen: "push-to-talk", projectWords: false },
    }),
  );
  await expect
    .element(screen.getByText("Each utterance you hold to talk is sent to OpenAI, which bills it."))
    .toBeVisible();
  const projectWords = screen.getByText("This project's dictionary words and its name go with it.");
  await expect.element(projectWords).not.toBeInTheDocument();
  await screen.rerender(
    strip({
      ...voice,
      state: null,
      listen: null,
      cloudNotice: { provider: "OpenAI", listen: "push-to-talk", projectWords: true },
    }),
  );
  await expect.element(projectWords).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(voice.dismissCloudNotice).toHaveBeenCalledOnce();
  await userEvent.click(screen.getByRole("button", { name: "Start" }));
  expect(voice.acceptCloudNotice).toHaveBeenCalledOnce();
});

it("shows each voice message's status, with a way out for one that was not sent", async () => {
  const { voice } = fakeVoice();
  const onMove = vi.fn();
  await using screen = await render(strip(voice), { router: false });

  const sending = sendItem("one", "sending");
  await screen.rerender(strip({ ...voice, sends: [sending], latest: latestOf(sending) }));
  await expect.element(screen.getByText("Sending", { exact: true })).toBeVisible();
  const sent = latestOf(sending, true);
  await screen.rerender(strip({ ...voice, sends: [], latest: sent }));
  await expect.element(screen.getByText("Sent", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("said one")).toBeVisible();
  await screen.rerender(
    strip(
      { ...voice, sends: [], latest: sent },
      { runs: [{ userMessageId: sending.messageId, status: "queued" }] },
    ),
  );
  await expect.element(screen.getByText("Queued", { exact: true })).toBeVisible();

  const refused = sendItem("two", "unsent", { kind: "refused", refusal: "request-pending" });
  const lost = sendItem("four", "unsent", { kind: "connection-lost" });
  const uncertain = sendItem("three", "uncertain");
  await screen.rerender(
    strip({ ...voice, sends: [refused, lost, uncertain], latest: sent }, { onMove }),
  );
  await expect
    .element(screen.getByText("Not sent: answer the request on screen first"))
    .toBeVisible();
  await expect.element(screen.getByText("Not sent", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("May not have been sent")).toBeVisible();
  // Only a message known unsent can move to the composer; an uncertain one may be on the thread.
  const moves = screen.getByRole("button", { name: "Move to composer" });
  await expect.element(moves.first()).toBeVisible();
  expect(moves.elements()).toHaveLength(2);
  await userEvent.click(moves.first());
  expect(onMove).toHaveBeenCalledWith(refused);
  const dismisses = screen.getByRole("button", { name: "Dismiss" });
  expect(dismisses.elements()).toHaveLength(3);
  await userEvent.click(dismisses.nth(2));
  expect(voice.dismiss).toHaveBeenCalledWith("three");
  // A question or queued edit owns the editor, so the transcript waits for the thread draft.
  await screen.rerender(
    strip(
      { ...voice, sends: [refused] },
      { onMove, moveBlocked: "Answer the question on screen first" },
    ),
  );
  await expect.element(moves).toHaveAttribute("aria-disabled", "true");
  await expect.element(moves).toHaveAccessibleDescription("Answer the question on screen first");
  await userEvent.click(moves, { force: true });
  expect(onMove).toHaveBeenCalledOnce();

  const dropped = (text: string, seq: number) =>
    strip({
      ...voice,
      state: conversationState({
        transcript: { text, seq },
        notice: { kind: "cancel-phrase", seq },
      }),
    });
  const hint = screen.getByText("The composer's Stop button stops the agent.");
  await screen.rerender(dropped("cancel", 1));
  await expect.element(screen.getByText("Not sent: you said a cancel phrase")).toBeVisible();
  await expect.element(hint).not.toBeInTheDocument();
  await screen.rerender(dropped("Stop.", 2));
  await expect.element(hint).toBeVisible();
  // The next transcript replaces the notice.
  await screen.rerender(
    strip({
      ...voice,
      state: conversationState({
        transcript: { text: "run the tests", seq: 3 },
        notice: { kind: "cancel-phrase", seq: 2 },
      }),
    }),
  );
  await expect
    .element(screen.getByText("Not sent: you said a cancel phrase"))
    .not.toBeInTheDocument();
  // Too short, no words and a failed transcription read the same.
  for (const [kind, seq] of [
    ["too-short", 3],
    ["empty", 4],
    ["didnt-catch-that", 5],
  ] as const) {
    await screen.rerender(
      strip({ ...voice, state: conversationState({ transcript: null, notice: { kind, seq } }) }),
    );
    await expect.element(screen.getByText("Not sent: could not make that out")).toBeVisible();
  }
  // A slot that stayed busy says so, and offers no earlier transcript to move.
  await screen.rerender(
    strip({
      ...voice,
      state: conversationState({
        transcript: { text: "run the tests", seq: 3 },
        notice: { kind: "transcription-busy", seq: 6 },
      }),
    }),
  );
  await expect
    .element(
      screen.getByText("Live transcription is busy with another recording. Try again in a moment."),
    )
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Move to composer" }))
    .not.toBeInTheDocument();
});

it("speaks state only while capture is closed, and never captions", async () => {
  const { voice } = fakeVoice();
  await using screen = await render(strip(voice, { announcer: true }), { router: false });
  const region = screen.container.querySelector<HTMLElement>("[data-voice-announcer]")!;
  expect(region.getAttribute("aria-live")).toBe("polite");
  let delivered = 0;
  const writes = new MutationObserver((records) => {
    delivered += records.length;
  });
  writes.observe(region, { childList: true, characterData: true, subtree: true });
  const show = async (state: ConversationState | null) => {
    delivered = 0;
    await screen.rerender(strip({ ...voice, state }, { announcer: true }));
    return delivered + writes.takeRecords().length;
  };
  const caption = { ...SPEECH, speaking: true, caption: "The build is green." };

  for (const open of [
    conversationState({ status: { kind: "capturing" } }),
    conversationState({ status: { kind: "transcribing" } }),
    conversationState({ status: { kind: "sending" } }),
    conversationState({ speech: caption }),
  ]) {
    expect(await show(open)).toBe(0);
  }
  expect(region.textContent).toBe("");
  const shown = screen.container.querySelector("[data-voice-caption]")!;
  expect(shown.textContent).toBe("The build is green.");
  expect(shown.closest("[aria-live]")).toBeNull();

  expect(await show(conversationState({ status: { kind: "muted" } }))).toBeGreaterThan(0);
  expect(region.textContent).toBe("Muted");
  expect(await show(conversationState({ speech: caption }))).toBe(0);
  expect(
    await show(
      conversationState({ status: { kind: "paused", reason: "stopped" }, speech: caption }),
    ),
  ).toBeGreaterThan(0);
  expect(region.textContent).toBe("Stopped");
  // Resumed, then stopped again: the same words are spoken again.
  expect(await show(conversationState())).toBe(0);
  expect(
    await show(conversationState({ status: { kind: "paused", reason: "stopped" } })),
  ).toBeGreaterThan(0);
  expect(region.textContent).toBe("Stopped");
  expect(await show(null)).toBeGreaterThan(0);
  expect(region.textContent).toBe("Voice conversation ended");
  writes.disconnect();
});

it("draws the meter only while an utterance is heard, outside React, and not under reduced motion", async () => {
  const { voice, levels } = fakeVoice();
  let commits = 0;
  const profiled = (state: ConversationState) => (
    <Profiler id="strip" onRender={() => commits++}>
      {strip({ ...voice, state })}
    </Profiler>
  );
  const meter = page.getByRole("img", { name: "Microphone level" });
  {
    await using screen = await render(profiled(conversationState()), { router: false });
    await expect.element(meter).not.toBeInTheDocument();
    expect(levels.size).toBe(0);

    await screen.rerender(profiled(conversationState({ status: { kind: "capturing" } })));
    await expect.element(meter).toBeVisible();
    expect(levels.size).toBe(1);
    const bar = meter.element().firstElementChild as HTMLElement;
    const before = commits;
    for (const listener of levels) listener(0.2);
    expect(bar.style.scale).not.toBe("");
    expect(commits).toBe(before);

    await screen.rerender(profiled(conversationState()));
    await expect.element(meter).not.toBeInTheDocument();
    expect(levels.size).toBe(0);
  }

  const realMatchMedia = window.matchMedia.bind(window);
  using _reduced = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) =>
      realMatchMedia(query === "(prefers-reduced-motion: reduce)" ? "all" : query),
    );
  await using _screen = await render(
    profiled(conversationState({ status: { kind: "capturing" } })),
    { router: false },
  );
  await expect.element(page.getByText("Hearing you")).toBeVisible();
  await expect.element(meter).not.toBeInTheDocument();
  expect(levels.size).toBe(0);
});

it("keeps a send that needs a decision, with its way out, after the conversation ends", async () => {
  const { voice } = fakeVoice({ state: null });
  const onMove = vi.fn();
  await using screen = await render(strip(voice), { router: false });
  await expect.element(page.getByText("Voice messages")).not.toBeInTheDocument();

  const refused = sendItem("two", "unsent", { kind: "refused", refusal: "request-pending" });
  const uncertain = sendItem("three", "uncertain");
  await screen.rerender(strip({ ...voice, sends: [refused, uncertain] }, { onMove }));
  await expect.element(screen.getByText("Voice messages")).toBeVisible();
  await expect.element(screen.getByText("May not have been sent")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Move to composer" }));
  expect(onMove).toHaveBeenCalledWith(refused);
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }).nth(1));
  expect(voice.dismiss).toHaveBeenCalledWith("three");
  await expect
    .element(screen.getByRole("button", { name: "End voice conversation" }))
    .not.toBeInTheDocument();
});

it("a voice message dropped before it was sent never turns Sent when an earlier one confirms", async () => {
  const { voice } = fakeVoice();
  const inFlight = sendItem("a", "sending");
  const behind = sendItem("b", "waiting");
  await using screen = await render(
    strip({ ...voice, sends: [inFlight, behind], latest: latestOf(behind) }),
    { router: false },
  );
  await expect.element(screen.getByText("said b")).toBeVisible();
  // Stop discards b and clears the line; a was already admitted and confirms afterwards.
  await screen.rerender(strip({ ...voice, sends: [inFlight] }));
  await screen.rerender(strip({ ...voice, sends: [] }));
  await expect.element(screen.getByText("said b")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Sent", { exact: true })).not.toBeInTheDocument();
});

const frontModel = (patch: Partial<FrontModelState> = {}): FrontModelState => ({
  mode: "on",
  link: "ready",
  reply: null,
  replying: false,
  preview: null,
  reason: null,
  ...patch,
});

it("shows the front model's reply, a rewrite's Send and Discard, and a send with what was heard", async () => {
  const sent = { ...sendItem("rewrite", "sending"), text: "Rename foo to bar" };
  const { voice } = fakeVoice({
    latest: { ...latestOf(sent, true), heard: "do the second one" },
  });
  await using screen = await render(
    strip({
      ...voice,
      state: conversationState({
        gate: ["preview"],
        frontModel: frontModel({
          reply: "Here is what I'd send.",
          replying: true,
          preview: { id: "u2", text: "Tag it v2", heard: "tag the second one" },
        }),
      }),
    }),
    { router: false },
  );
  await expect.element(screen.getByText("Here is what I'd send.")).toBeVisible();
  await expect.element(screen.getByText("Send or discard the rewrite")).toBeVisible();
  await expect.element(screen.getByText("Rename foo to bar")).toBeVisible();
  await expect.element(screen.getByText("heard: do the second one")).toBeVisible();
  await expect.element(screen.getByText("Send: Tag it v2")).toBeVisible();
  await expect.element(screen.getByText("Heard: tag the second one")).toBeVisible();
  // A reply still being written can be stopped before its first sound.
  await expect.element(screen.getByRole("button", { name: "Stop audio" })).toBeVisible();

  expect(voice.frontModel.send).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Send", exact: true }).click();
  expect(voice.frontModel.send).toHaveBeenCalledWith("u2");
  await screen.getByRole("button", { name: "Discard" }).click();
  expect(voice.frontModel.discard).toHaveBeenCalledWith("u2");
});

it("a stopped or fallen-back front model says why and offers both ways back", async () => {
  const { voice } = fakeVoice();
  const withFrontModel = (state: FrontModelState) =>
    strip({ ...voice, state: conversationState({ frontModel: state }) });
  await using screen = await render(withFrontModel(frontModel({ mode: "failed", link: null })), {
    router: false,
  });
  await expect.element(screen.getByText("Voice replies stopped working.")).toBeVisible();
  await screen.getByRole("button", { name: "Switch to direct relay" }).click();
  expect(voice.frontModel.use).toHaveBeenLastCalledWith(false);
  await screen.getByRole("button", { name: "Retry front model" }).click();
  expect(voice.frontModel.use).toHaveBeenLastCalledWith(true);

  await screen.rerender(
    withFrontModel(frontModel({ mode: "direct", link: null, reason: "usage-limit" })),
  );
  await expect
    .element(
      screen.getByText("Voice replies hit a usage limit, so your words go straight to the agent."),
    )
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Switch to direct relay" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Retry front model" })).toBeVisible();

  // After Switch to direct relay nothing failed is left: only direct relay shows.
  await screen.rerender(withFrontModel(frontModel({ mode: "direct", link: null, reason: null })));
  await expect
    .element(screen.getByText("Direct relay: your words go straight to the agent."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Retry front model" }))
    .not.toBeInTheDocument();

  await screen.rerender(withFrontModel(frontModel({ link: "connecting" })));
  await expect.element(screen.getByText("Connecting voice replies…")).toBeVisible();
});

it("names a front-model send that did not go out, and one the server refused", async () => {
  const { voice } = fakeVoice({
    sends: [
      sendItem("a", "unsent", { kind: "front-model" }),
      sendItem("b", "unsent", { kind: "preceding-unsent" }),
      sendItem("c", "unsent", { kind: "refused", refusal: "no-spoken-capability" }),
      sendItem("d", "uncertain"),
    ],
  });
  await using screen = await render(strip(voice), { router: false });
  await expect
    .element(screen.getByText("Not sent: voice replies did not pass it on"))
    .toBeVisible();
  await expect
    .element(screen.getByText("Not sent: the message before it did not send"))
    .toBeVisible();
  await expect.element(screen.getByText("Not sent: the server refused it")).toBeVisible();
  await expect.element(screen.getByText("May not have been sent")).toBeVisible();
});

it("a Talk shortcut's opening microphone offers Cancel, and its hold offers Send and Cancel instead of Hold to talk", async () => {
  const { voice } = fakeVoice({
    listen: "push-to-talk",
    state: conversationState({ status: { kind: "opening" } }),
  });
  await using screen = await render(strip(voice), { router: false });
  await expect.element(screen.getByText("Opening microphone")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Send" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Hold to talk" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Cancel" }).click();
  expect(voice.cancelTalk).toHaveBeenCalledOnce();

  await screen.rerender(
    strip({
      ...voice,
      state: conversationState({
        status: { kind: "capturing" },
        utterance: { mode: "held", phase: "hearing", text: "", toggled: true },
      }),
    }),
  );
  await screen.getByRole("button", { name: "Send" }).click();
  expect(voice.press).toHaveBeenCalledWith("talk");
  await screen.getByRole("button", { name: "Cancel" }).click();
  expect(voice.cancelTalk).toHaveBeenCalledTimes(2);
});
