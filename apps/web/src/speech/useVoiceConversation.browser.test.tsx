import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  type OrchestrationV2Command,
  ProviderInstanceId,
  RuntimeRequestId,
  type SpeechTranscriptionOptions,
  ThreadId,
  VoiceSessionError,
  type VoiceSessionEvent,
  VoiceSessionSend,
  type VoiceSessionStart,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  type VoiceConversationShortcuts,
  type VoiceShortcutAction,
} from "@t3tools/contracts/settings";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import type * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import stylesheet from "~/index.css?inline";
import { formatSnapShotShortcutLabel } from "~/lib/snapShotShortcut";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform takes seconds; see ChatView tests.
import "~/components/ChatView";
import { openCommandPalette } from "~/commandPaletteBus";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { environmentConnectionAtom, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import { __setClientSettingsForTests, updateClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { getRouter } from "~/router";
import { environmentThreadDetails } from "~/state/threads";
import {
  answerRpc,
  assistantItem,
  dispatchedCommands,
  dropSession,
  emitShellUpdate,
  emitThreadEvent,
  ENVIRONMENT_ID,
  holdThreadSync,
  installFakeEnvironment,
  PROJECT_ID,
  projectionOf,
  rejectPendingCommand,
  runningRun,
  threadSubscriptionsOpened,
  threadWithHistory,
  threadWithQuestion,
  userItem,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import {
  type FakeVoiceSocket,
  installVoiceDevices,
  type VoiceDevices,
} from "../../test/fakeVoiceDevices";
import { render, stubGlobal } from "../../test/render";
import { devVoiceConversation, useVoiceConversationActive } from "./useVoiceConversation";
import { chooseAudioDestination } from "./voiceConsent";
import { PHONON_VOICE } from "@t3tools/shared/speech";
import mp3Url from "../../test/fixtures/elevenlabs-440hz.mp3?url";
import { phonon } from "./phononVoice";

// The socket and the devices are the only fake layers; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const VOICE = { voiceTranscription: true, spokenMessages: true, voiceSessions: true };
const voice = () => devVoiceConversation();
const spokenSends = () =>
  dispatchedCommands().filter(
    (command): command is Extract<OrchestrationV2Command, { type: "message.dispatch" }> =>
      command.type === "message.dispatch" && command.context?.spoken === true,
  );
const connectionPhase = () =>
  AsyncResult.getOrElse(
    appAtomRegistry.get(environmentConnectionAtom(connectionAtomRuntime, ENVIRONMENT_ID)),
    () => null,
  )?.[0].phase;
const threadStatus = (threadId: ThreadId) =>
  appAtomRegistry.get(
    environmentThreadDetails.statusAtom({ environmentId: ENVIRONMENT_ID, threadId }),
  );
const voiceLockHeld = async () =>
  ((await navigator.locks.query()).held ?? []).some((lock) => lock.name === "t3code:voice");

// Every test serves every thread: the app caches the environment's shell across tests, and a
// reconnect that reads it must still list the open thread.
const QUEUED_BASE = threadWithHistory("queued", 1);
const withQueuedRun = (thread: FakeThread): FakeThread => ({
  ...thread,
  runs: [
    ...thread.runs,
    {
      ...runningRun(thread.id, `${thread.id}-later`, 2, `${thread.id}-later-user`),
      status: "queued" as const,
      startedAt: null,
    },
  ],
});
// A link card at the live end of a history long enough that scrolling up unmounts it.
const LINK_BASE = threadWithHistory("shortcut-link", 60);
const LINK_THREAD: FakeThread = {
  ...LINK_BASE,
  items: [
    ...LINK_BASE.items,
    {
      ...LINK_BASE.items.at(-1)!,
      id: "shortcut-link-card",
      ordinal: LINK_BASE.items.length,
      status: "waiting",
      completedAt: null,
      type: "link_request",
      reason: "To run the tests on the vps",
      linkStatus: "pending",
    } as unknown as FakeThread["items"][number],
  ],
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("shortcut-link-card"),
    kind: "user_input",
    createdAt: LINK_BASE.items[0]!.updatedAt,
    userOnly: true,
  } as unknown as NonNullable<FakeThread["pendingRuntimeRequest"]>,
};
const THREADS = {
  voice: threadWithHistory("voice", 1),
  shortcuts: threadWithHistory("shortcuts", 1),
  shortcutCollapsed: threadWithHistory("shortcut-collapsed", 1),
  shortcutRequest: threadWithQuestion("shortcut-request", "Which file should change?"),
  shortcutLink: LINK_THREAD,
  reconnect: threadWithHistory("reconnect", 1),
  resend: threadWithHistory("resend", 1),
  lane: threadWithHistory("lane", 1),
  resync: threadWithHistory("resync", 1),
  gated: threadWithQuestion("gated", "Which file should change?"),
  lock: threadWithHistory("lock", 1),
  leaving: threadWithHistory("leaving", 1),
  elsewhere: threadWithHistory("elsewhere", 1),
  queued: withQueuedRun(QUEUED_BASE),
  aside: threadWithHistory("aside", 1),
  strip: withQueuedRun(threadWithHistory("strip", 1)),
  hold: threadWithHistory("hold", 1),
  cloud: threadWithHistory("cloud", 1),
  palette: threadWithHistory("palette", 1),
  captions: threadWithHistory("captions", 1),
  catchup: threadWithHistory("catchup", 1),
  dequeue: withQueuedRun(threadWithHistory("dequeue", 1)),
  stopped: threadWithHistory("stopped", 1),
  phonon: threadWithHistory("phonon", 1),
  french: threadWithHistory("french", 1),
  front: threadWithHistory("front", 1),
  frontReconnect: threadWithHistory("front-reconnect", 1),
  frontLink: threadWithHistory("front-link", 1),
  relay: threadWithHistory("relay", 1),
  rewrite: threadWithHistory("rewrite", 1),
  consent: threadWithHistory("consent", 1),
  vocabulary: threadWithHistory("vocabulary", 1),
  elevenLabs: threadWithHistory("elevenlabs", 1),
  elevenLabsFallback: threadWithHistory("elevenlabs-fallback", 1),
  elevenLabsRevoke: threadWithHistory("elevenlabs-revoke", 1),
  elevenLabsEnd: threadWithHistory("elevenlabs-end", 1),
} satisfies Record<string, FakeThread>;

/** A run that starts, answers and completes, as its events. */
function answeredRun(thread: FakeThread, key: string, ordinal: number, answer: string) {
  const run = runningRun(thread.id, `${thread.id}-${key}`, ordinal, `${thread.id}-${key}-user`);
  return [
    { type: "run.created", payload: run },
    {
      type: "turn-item.updated",
      payload: userItem(thread.id, run.id, `${thread.id}-${key}-user`, ordinal * 10, "go on"),
    },
    {
      type: "turn-item.updated",
      payload: assistantItem(thread.id, run.id, `${run.id}-answer`, ordinal * 10 + 1, answer),
    },
    { type: "run.updated", payload: { ...run, status: "completed", completedAt: run.startedAt } },
  ] satisfies Array<Parameters<typeof emitThreadEvent>[1]>;
}

/** The app on `open`, with voice consent for its environment and faked devices. */
async function openApp(
  open: FakeThread,
  options: Parameters<typeof installFakeEnvironment>[1] = {},
  settings: Partial<ClientSettings> = {},
  shown = `Answer 0 for ${open.id}.`, // visible once the thread has rendered
) {
  const threads = [open, ...Object.values(THREADS).filter((thread) => thread.id !== open.id)];
  const resources = new AsyncDisposableStack();
  resources.use(
    installFakeEnvironment(threads, {
      acceptCommands: true,
      ...options,
      capabilities: { ...VOICE, ...options.capabilities },
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    ...settings,
  });
  chooseAudioDestination({ kind: "environment", environmentId: ENVIRONMENT_ID });
  resources.defer(() => localStorage.removeItem("t3code:voice-audio-grant:v1"));
  resources.defer(() => localStorage.removeItem("t3code:voice-cloud-notice:v1"));
  resources.defer(() => localStorage.removeItem("t3code:voice-turns:v1"));
  const devices = resources.use(installVoiceDevices());
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${open.id}`] }),
  );
  await router.load();
  const screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  resources.defer(() => screen[Symbol.asyncDispose]());
  resources.defer(() => voice()?.end());
  await expect.element(page.getByText(shown)).toBeVisible();
  return { router, devices, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}

/** Starts the conversation and waits until it listens with the microphone open. */
async function startListening(devices: VoiceDevices) {
  await vi.waitFor(() => expect(voice()?.availability).toBeNull());
  voice()!.start();
  await listening(devices);
}

/** Waits until a started conversation listens, with headphones so no cue pauses capture. */
async function listening(devices: VoiceDevices) {
  await vi.waitFor(() => expect(devices.listening).toBe(true));
  await vi.waitFor(() => expect(voice()?.state?.status).toEqual({ kind: "listening" }));
  voice()!.headphones(true); // no half-duplex pause after cues
  await vi.waitFor(() => expect(voice()?.state?.headphones).toBe(true));
}

/** The server's single transcription of the endpointed utterance. */
function transcribe(socket: FakeVoiceSocket, text: string) {
  socket.receive({ type: "finished", text });
}

/** Speaks one phrase until the server endpoints it; returns its socket. */
async function speak(devices: VoiceDevices) {
  devices.play(1_000, "silence");
  devices.play(800, "speech");
  await vi.waitFor(() => expect(devices.sockets.filter((s) => !s.closed)).toHaveLength(1));
  const socket = devices.sockets.findLast((s) => !s.closed)!;
  socket.ready();
  socket.receive({ type: "speech-start", startSample: 8_000 });
  devices.play(400, "silence");
  socket.receive({ type: "endpoint", endSample: 8_000 + 800 * 16, voicedMs: 780 });
  devices.play(2_000, "silence"); // capture delivers through the endpoint
  return socket;
}

it("one utterance sends once through the thread's send, leaves the draft, and reads the answer's lead", async () => {
  const thread = THREADS.voice;
  await using app = await openApp(thread);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "typed draft");
  await startListening(app.devices);

  // A gate onset that ends in no speech sends nothing and changes nothing visible.
  const before = JSON.stringify(voice()!.state);
  app.devices.play(1_000, "silence");
  app.devices.play(300, "speech");
  await vi.waitFor(() => expect(app.devices.sockets).toHaveLength(1));
  app.devices.sockets[0]!.ready();
  app.devices.sockets[0]!.receive({ type: "no-speech" });
  await vi.waitFor(() => expect(app.devices.sockets[0]!.closed).toBe(true));
  expect(JSON.stringify(voice()!.state)).toBe(before);

  const socket = await speak(app.devices);
  await vi.waitFor(() =>
    expect(voice()!.state?.utterance).toEqual({
      mode: "hands-free",
      phase: "transcribing",
      text: "",
    }),
  );
  transcribe(socket, "run the tests");
  await vi.waitFor(() => expect(spokenSends()).toHaveLength(1));
  expect(spokenSends()[0]).toMatchObject({
    threadId: thread.id,
    text: "run the tests",
    attachments: [],
    context: { version: 1, spoken: true, records: [] },
    dispatchMode: { type: "start_immediately" },
    deliveryIntent: "auto",
  });
  expect(spokenSends()[0]).not.toHaveProperty("modelSelection");
  // Only the endpointed utterance is a measured direct-relay turn.
  expect(JSON.parse(localStorage.getItem("t3code:voice-turns:v1")!)).toEqual({
    direct: [{ response: expect.any(Number) }],
  });
  await vi.waitFor(() => expect(voice()!.state?.transcript?.text).toBe("run the tests"));
  await expect.element(editor).toHaveTextContent("typed draft");

  const runId = `${thread.id}-voice-run`;
  const run = runningRun(thread.id, runId, 2, String(spokenSends()[0]!.messageId));
  await emitThreadEvent(thread.id, { type: "run.created", payload: run });
  await emitThreadEvent(thread.id, {
    type: "turn-item.updated",
    payload: userItem(thread.id, run.id, String(spokenSends()[0]!.messageId), 2, "run the tests"),
  });
  await emitThreadEvent(thread.id, {
    type: "turn-item.updated",
    payload: assistantItem(
      thread.id,
      run.id,
      `${runId}-answer`,
      3,
      "All tests pass.\n\nDetails follow.",
    ),
  });
  await emitThreadEvent(thread.id, {
    type: "run.updated",
    payload: { ...run, status: "completed", completedAt: run.startedAt },
  });
  await vi.waitFor(() =>
    expect(app.devices.spoken.map((segment) => segment.text)).toContain("All tests pass."),
  );
  expect(spokenSends()).toHaveLength(1);
});

it("a new draft cannot talk and voice loads nothing for its reserved thread", async () => {
  using _environment = installFakeEnvironment(Object.values(THREADS), { capabilities: VOICE });
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-voice");
  const threadId = ThreadId.make("thread-draft-voice");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await vi.waitFor(() => expect(voice()?.availability).toBe("Send a first message to talk"));
  const talk = page.getByRole("button", { name: "Voice conversation" });
  await expect.element(talk).toHaveAttribute("aria-disabled", "true");
  await expect.element(talk).toHaveAccessibleDescription("Send a first message to talk");

  expect(threadSubscriptionsOpened()).not.toContain(threadId);
  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  expect(threadRequests).toEqual([]);
});

const SERVER_LACKS_SPOKEN = "This server cannot take spoken messages. Update it to talk.";

const WAITING_FOR_SYNC = "Waiting for the thread to sync";

it("a dropped connection pauses voice until Resume, which waits for the thread to be live on the new session; one without spoken messages refuses it", async () => {
  const thread = THREADS.reconnect;
  await using app = await openApp(thread);
  await startListening(app.devices);

  const sync = holdThreadSync(thread.id);
  await dropSession();
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  await vi.waitFor(() =>
    expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "connection-lost" }),
  );
  app.devices.play(1_000, "silence");
  app.devices.play(800, "speech");
  expect(app.devices.sockets).toEqual([]);
  // Connected again before the thread's subscription on the new session could start.
  await vi.waitFor(() => expect(connectionPhase()).toBe("connected"));
  expect(threadStatus(thread.id)).not.toBe("live");
  voice()!.resume();
  await expect.element(page.getByText(WAITING_FOR_SYNC)).toBeVisible();
  await sync.releaseStart();
  await vi.waitFor(() => expect(threadStatus(thread.id)).toBe("synchronizing"));
  voice()!.resume();
  expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "connection-lost" });
  await sync.releaseMarker();
  await vi.waitFor(() => expect(threadStatus(thread.id)).toBe("live"));
  expect(voice()?.resumeBlocked).toBeNull();
  voice()!.resume();
  await vi.waitFor(() => expect(voice()?.state?.status).toEqual({ kind: "listening" }));
  transcribe(await speak(app.devices), "after the reconnect");
  await vi.waitFor(() =>
    expect(spokenSends().map((send) => send.text)).toEqual(["after the reconnect"]),
  );

  // A second loss backs off for seconds; the app's Reconnect skips the wait.
  await dropSession({ spokenMessages: false });
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  await vi.waitFor(() =>
    expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "connection-lost" }),
  );
  await vi.waitFor(() => expect(voice()?.resumeBlocked).toBe(SERVER_LACKS_SPOKEN));
  voice()!.resume();
  app.devices.play(1_000, "silence");
  app.devices.play(800, "speech");
  expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "connection-lost" });
  voice()!.end();
  await vi.waitFor(() => expect(voice()?.state).toBeNull());
  expect(voice()?.availability).toBe(SERVER_LACKS_SPOKEN);
  voice()!.start();
  expect(app.devices.microphone).toHaveBeenCalledOnce();
  expect(spokenSends()).toHaveLength(1);
});

it("a thread resync on the same socket keeps voice listening and sending", async () => {
  const thread = THREADS.resync;
  await using app = await openApp(thread);
  await startListening(app.devices);
  const opened = () => threadSubscriptionsOpened().filter((id) => id === thread.id).length;
  const before = opened();

  // Returning to the tab resubscribes the open thread without replacing the socket.
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(opened()).toBe(before + 1));
  await vi.waitFor(() => expect(voice()?.resumeBlocked).toBeNull());
  expect(voice()?.state?.status).toEqual({ kind: "listening" });
  transcribe(await speak(app.devices), "after the resync");
  await vi.waitFor(() =>
    expect(spokenSends().map((send) => send.text)).toEqual(["after the resync"]),
  );
});

it("reads a run that completes right behind a resync's marker, never one that completed during the resync", async () => {
  const thread = THREADS.catchup;
  await using app = await openApp(thread);
  await startListening(app.devices);
  const opened = () => threadSubscriptionsOpened().filter((id) => id === thread.id).length;
  const before = opened();
  const sync = holdThreadSync(thread.id);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(opened()).toBe(before + 1));
  await vi.waitFor(() => expect(threadStatus(thread.id)).toBe("synchronizing"));
  for (const event of answeredRun(thread, "away", 2, "Finished while away.")) {
    await emitThreadEvent(thread.id, event);
  }
  await sync.releaseMarker(answeredRun(thread, "now", 3, "Finished just now."));

  const heard = () => app.devices.spoken.map((segment) => segment.text);
  await vi.waitFor(() => expect(heard()).toContain("Finished just now."));
  expect(heard()).not.toContain("Finished while away.");
});

it("removing a queued message keeps voice listening and its waiting voice message", async () => {
  const thread = THREADS.dequeue;
  await using app = await openApp(thread, {
    holdCommand: (command) => command.type === "message.dispatch" && !command.context?.spoken,
  });
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("typed first{Enter}");
  await startListening(app.devices);
  transcribe(await speak(app.devices), "spoken second");
  await vi.waitFor(() => expect(voice()?.sends.map((send) => send.status)).toEqual(["sending"]));

  const queued = thread.runs.at(-1)!;
  await emitThreadEvent(thread.id, {
    type: "run.updated",
    payload: { ...queued, status: "cancelled", completedAt: queued.requestedAt },
  });
  const removed = () =>
    Option.getOrNull(
      appAtomRegistry.get(
        environmentThreadDetails.stateAtom({ environmentId: ENVIRONMENT_ID, threadId: thread.id }),
      ).data,
    )?.runs.find((run) => run.id === queued.id)?.status;
  await vi.waitFor(() => expect(removed()).toBe("cancelled"));
  expect(voice()?.state?.status.kind).not.toBe("paused");
  expect(voice()?.sends.map((send) => [send.text, send.status])).toEqual([
    ["spoken second", "sending"],
  ]);
});

it("a run stopped from another device pauses voice as the Stop control does", async () => {
  const thread = THREADS.stopped;
  await using app = await openApp(thread);
  await startListening(app.devices);
  const run = runningRun(thread.id, `${thread.id}-run`, 2, `${thread.id}-user`);
  await emitThreadEvent(thread.id, { type: "run.created", payload: run });
  await emitThreadEvent(thread.id, {
    type: "run.updated",
    payload: { ...run, status: "interrupted", completedAt: run.startedAt },
  });
  await vi.waitFor(() =>
    expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "stopped" }),
  );
  expect(app.devices.listening).toBe(true); // Stop keeps the microphone for a hold
});

it("a voice send whose socket drops after its frame is resent with the same command id on the new session", async () => {
  const thread = THREADS.resend;
  await using app = await openApp(thread, {
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await startListening(app.devices);
  transcribe(await speak(app.devices), "survive the drop");
  await vi.waitFor(() => expect(spokenSends()).toHaveLength(1));

  const sync = holdThreadSync(thread.id);
  await dropSession();
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  await vi.waitFor(() =>
    expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "connection-lost" }),
  );
  // Its frame left, so the lost connection does not offer it back.
  expect(voice()?.sends.map((send) => send.status)).toEqual(["sending"]);
  await sync.releaseStart();
  await sync.releaseMarker();

  await vi.waitFor(() => expect(voice()?.sends).toEqual([]));
  expect(voice()?.latest).toMatchObject({ sent: true });
  const [sent, resent] = spokenSends();
  expect(spokenSends()).toHaveLength(2);
  expect(resent).toMatchObject({ commandId: sent!.commandId, messageId: sent!.messageId });
  expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "connection-lost" });
});

it("a voice send waiting behind a typed send on the thread writes no frame once Stop forgets it", async () => {
  const thread = THREADS.lane;
  await using app = await openApp(thread, {
    holdCommand: (command) => command.type === "message.dispatch" && !command.context?.spoken,
  });
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("typed first{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await startListening(app.devices);
  transcribe(await speak(app.devices), "spoken second");
  await vi.waitFor(() => expect(voice()?.sends.map((send) => send.status)).toEqual(["sending"]));
  expect(spokenSends()).toEqual([]);

  voice()!.stop();
  await vi.waitFor(() => expect(voice()?.sends).toEqual([]));
  await rejectPendingCommand("The typed send failed.");
  voice()!.resume();
  await vi.waitFor(() => expect(voice()?.state?.status).toEqual({ kind: "listening" }));
  transcribe(await speak(app.devices), "after the stop");
  // The lane is serial, so the forgotten send had its turn before this one.
  await vi.waitFor(() =>
    expect(spokenSends().map((send) => send.text)).toEqual(["after the stop"]),
  );
});

it("a pending question gates capture, and the composer's Stop drops an utterance being heard", async () => {
  const thread = THREADS.gated;
  await using app = await openApp(thread);
  await startListening(app.devices);
  await vi.waitFor(() => expect(voice()?.state?.gate).toEqual(["request"]));
  app.devices.play(1_000, "silence");
  app.devices.play(800, "speech");
  expect(app.devices.sockets).toEqual([]);

  const request = thread.runtimeRequests![0]!;
  await emitThreadEvent(thread.id, {
    type: "runtime-request.updated",
    payload: { ...request, status: "resolved", resolvedAt: request.createdAt },
  });
  await vi.waitFor(() => expect(voice()?.state?.gate).toEqual([]));
  const run = runningRun(thread.id, `${thread.id}-run-1`, 2, `${thread.id}-user-1`);
  await emitThreadEvent(thread.id, { type: "run.created", payload: run });
  const stop = page.getByRole("button", { name: "Stop generation" });
  await expect.element(stop).toBeVisible();

  app.devices.play(1_000, "silence");
  app.devices.play(800, "speech");
  await vi.waitFor(() => expect(app.devices.sockets).toHaveLength(1));
  const socket = app.devices.sockets[0]!;
  socket.ready();
  socket.receive({ type: "speech-start", startSample: 8_000 });
  await stop.click();
  await vi.waitFor(() =>
    expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "stopped" }),
  );
  expect(socket.closed).toBe(true);
  expect(spokenSends()).toEqual([]);
});

it("another tab owning voice keeps the microphone closed; End and unload give the lock back", async () => {
  await using app = await openApp(THREADS.lock);
  const taken = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  void navigator.locks.request("t3code:voice", () => {
    taken.resolve();
    return held.promise;
  });
  await taken.promise;
  await vi.waitFor(() => expect(voice()?.availability).toBeNull());
  voice()!.start();
  await vi.waitFor(() =>
    expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "microphone-busy" }),
  );
  expect(app.devices.microphone).not.toHaveBeenCalled();
  voice()!.end();
  held.resolve();

  await startListening(app.devices);
  expect(await voiceLockHeld()).toBe(true);
  voice()!.end();
  await vi.waitFor(async () => expect(await voiceLockHeld()).toBe(false));

  await startListening(app.devices);
  window.dispatchEvent(new PageTransitionEvent("pagehide"));
  await vi.waitFor(() => expect(voice()?.state).toBeNull());
  await vi.waitFor(async () => expect(await voiceLockHeld()).toBe(false));
});

it("leaving the thread and archiving it end the conversation and release the microphone", async () => {
  const thread = THREADS.leaving;
  const other = THREADS.elsewhere;
  await using app = await openApp(thread);
  await startListening(app.devices);
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await vi.waitFor(() => expect(app.devices.stopTrack).toHaveBeenCalledOnce());
  await vi.waitFor(async () => expect(await voiceLockHeld()).toBe(false));

  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.id}` });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await startListening(app.devices);
  const { thread: shell } = projectionOf(thread);
  await emitThreadEvent(thread.id, {
    type: "thread.metadata-updated",
    payload: { ...shell, archivedAt: shell.updatedAt },
  });
  await vi.waitFor(() => expect(app.devices.stopTrack).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(voice()?.state).toBeNull());
  expect(voice()?.availability).not.toBeNull();
});

it("a voice send locks queued edits only while sending; one that may not have been sent gates nothing, offers only Dismiss, outlives the route and is retired once the thread shows it", async () => {
  const thread = THREADS.queued;
  const other = THREADS.aside;
  await using app = await openApp(thread, {
    holdCommand: (command) => command.type === "message.dispatch",
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "typed draft");
  const edit = page.getByRole("button", { name: "Edit queued message" });
  await expect.element(edit).toBeEnabled();
  await startListening(app.devices);

  transcribe(await speak(app.devices), "held in flight");
  await vi.waitFor(() => expect(spokenSends()).toHaveLength(1));
  await vi.waitFor(() => expect(voice()?.sends.map((send) => send.status)).toEqual(["sending"]));
  await expect.element(edit).toBeDisabled();
  // A rejection after the frame left can follow a commit.
  await rejectPendingCommand("The server failed.");
  await vi.waitFor(() => expect(voice()?.sends.map((send) => send.status)).toEqual(["uncertain"]));
  expect(voice()?.state?.gate).toEqual([]);
  await expect.element(edit).toBeEnabled();
  voice()!.end();

  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.id}` });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await vi.waitFor(() => expect(voice()?.sends.map((send) => send.status)).toEqual(["uncertain"]));
  await expect.element(page.getByText("May not have been sent")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Dismiss" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Move to composer" }))
    .not.toBeInTheDocument();
  await startListening(app.devices);
  expect(voice()?.state?.gate).toEqual([]);

  await edit.click();
  await vi.waitFor(() => expect(voice()?.state?.gate).toEqual(["editing"]));
  app.devices.play(1_000, "silence");
  app.devices.play(800, "speech");
  await page.getByRole("button", { name: "Cancel editing queued message" }).click();
  await vi.waitFor(() => expect(voice()?.state?.gate).toEqual([]));
  await expect.element(editor).toHaveTextContent("typed draft");
  expect(spokenSends()).toHaveLength(1);
  expect(app.devices.sockets.filter((socket) => !socket.closed)).toEqual([]);

  // The thread showing its message proves it arrived.
  const messageId = String(spokenSends()[0]!.messageId);
  const run = runningRun(thread.id, `${thread.id}-voice-run`, 3, messageId);
  await emitThreadEvent(thread.id, { type: "run.created", payload: run });
  await emitThreadEvent(thread.id, {
    type: "turn-item.updated",
    payload: userItem(thread.id, run.id, messageId, 3, "held in flight"),
  });
  await expect.element(page.getByText("May not have been sent")).not.toBeInTheDocument();
  expect(voice()?.sends).toEqual([]);
  // A lost connection keeps the thread's messages, so it stays hidden.
  const sync = holdThreadSync(thread.id);
  await dropSession();
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  await vi.waitFor(() =>
    expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "connection-lost" }),
  );
  await vi.waitFor(() => expect(connectionPhase()).toBe("connected"));
  expect(voice()?.sends).toEqual([]);
  await expect.element(page.getByText("May not have been sent")).not.toBeInTheDocument();
  await sync.releaseStart();
  await sync.releaseMarker();
  await vi.waitFor(() => expect(voice()?.resumeBlocked).toBeNull());
  // The new session's snapshot lacks the message, as a bounded window can; it was retired.
  await vi.waitFor(() => expect(threadStatus(thread.id)).toBe("live"));
  await expect.element(page.getByText("held in flight")).not.toBeInTheDocument();
  expect(voice()?.sends).toEqual([]);
});

it("the composer's voice button runs a conversation the strip follows, and End gives the composer back", async () => {
  const thread = THREADS.strip;
  await using app = await openApp(thread, {
    holdCommand: (command) => command.type === "message.dispatch",
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "typed draft");
  const talk = page.getByRole("button", { name: "Voice conversation" });
  await vi.waitFor(() => expect(voice()?.availability).toBeNull());
  await expect.element(talk).not.toHaveAttribute("aria-disabled");
  await talk.click();
  await vi.waitFor(() => expect(app.devices.listening).toBe(true));
  await expect.element(page.getByText("Listening", { exact: true })).toBeVisible();
  await expect.element(talk).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "On headphones (this conversation only)" }).click();
  await vi.waitFor(() => expect(voice()?.state?.headphones).toBe(true));

  // A server that streams previews anyway: the strip shows none until the transcript returns.
  app.devices.play(1_000, "silence");
  app.devices.play(800, "speech");
  await vi.waitFor(() => expect(app.devices.sockets).toHaveLength(1));
  const socket = app.devices.sockets[0]!;
  socket.preview = { committed: "never", tentative: " mind" };
  socket.ready();
  socket.receive({ type: "speech-start", startSample: 8_000 });
  await expect.element(page.getByText("Hearing you", { exact: true })).toBeVisible();
  app.devices.play(400, "silence");
  socket.receive({ type: "endpoint", endSample: 8_000 + 800 * 16, voicedMs: 780 });
  app.devices.play(2_000, "silence");
  await expect.element(page.getByText("Transcribing…", { exact: true })).toBeVisible();
  await expect.element(page.getByText("never", { exact: false })).not.toBeInTheDocument();
  transcribe(socket, "Never mind.");
  await expect.element(page.getByText("Not sent: you said a cancel phrase")).toBeVisible();
  await expect.element(page.getByText("Never mind.")).toBeVisible();

  transcribe(await speak(app.devices), "refactor the parser");
  await expect.element(page.getByText("Sending", { exact: true })).toBeVisible();
  await rejectPendingCommand("A request is waiting.", "request-pending");
  await expect
    .element(page.getByText("Not sent: answer the request on screen first"))
    .toBeVisible();
  // While a queued edit owns the editor, the transcript cannot land in the edit.
  const move = page.getByRole("button", { name: "Move to composer" });
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(move).toHaveAttribute("aria-disabled", "true");
  await expect.element(move).toHaveAccessibleDescription("Finish editing the queued message first");
  await move.click({ force: true });
  await expect.element(editor).not.toHaveTextContent("refactor the parser");
  await page.getByRole("button", { name: "Cancel editing queued message" }).click();
  await expect.element(editor).toHaveTextContent("typed draft");
  await expect.element(move).not.toHaveAttribute("aria-disabled");
  await move.click();
  await expect.element(editor).toHaveTextContent("typed draft refactor the parser");
  await expect
    .element(page.getByText("Not sent: answer the request on screen first"))
    .not.toBeInTheDocument();
  await vi.waitFor(() => expect(voice()?.sends).toEqual([]));

  await page.getByRole("button", { name: "End voice conversation" }).click();
  await vi.waitFor(() => expect(voice()?.state).toBeNull());
  await expect.element(page.getByText("Listening", { exact: true })).not.toBeInTheDocument();
  await expect.element(talk).toHaveAttribute("aria-pressed", "false");
  await vi.waitFor(() => expect(app.devices.stopTrack).toHaveBeenCalledOnce());
  await expect.element(editor).toHaveTextContent("typed draft refactor the parser");
  expect(spokenSends().map((send) => send.text)).toEqual(["refactor the parser"]);
});

const TALK_KEYS = [
  ...DEFAULT_RESOLVED_KEYBINDINGS,
  ...compileResolvedKeybindingsConfig([
    { key: "f8", command: "composer.voiceConversation" },
    { key: "f9", command: "composer.dictation" },
  ]),
];

it("push-to-talk opens utterances only from a hold; the dictation keys stop audio on press and send on release", async () => {
  const thread = THREADS.hold;
  await using app = await openApp(
    thread,
    { keybindings: TALK_KEYS },
    { voiceConversationListen: "push-to-talk" },
  );
  const activeRenders: boolean[] = [];
  function ActiveProbe() {
    activeRenders.push(useVoiceConversationActive());
    return null;
  }
  await using _probe = await render(<ActiveProbe />, { router: false });
  await userEvent.click(page.getByTestId("composer-editor"));
  await vi.waitFor(() => expect(voice()?.availability).toBeNull());
  await userEvent.keyboard("{F8}");
  await vi.waitFor(() => expect(app.devices.listening).toBe(true));
  await expect.element(page.getByText("Hold to talk", { exact: true })).toBeVisible();

  // Speech without a hold opens nothing.
  app.devices.play(1_000, "silence");
  app.devices.play(800, "speech");
  await vi.waitFor(() => expect(voice()?.state?.status).toEqual({ kind: "listening" }));
  // A key that finishes an IME composition is typing, not a hold.
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "F9", code: "F9", isComposing: true, bubbles: true }),
  );
  expect(voice()?.state?.utterance).toBeNull();
  const holdAndSay = async (text: string) => {
    await userEvent.keyboard("{F9>}");
    expect(voice()?.state?.utterance?.mode).toBe("held");
    expect(voice()?.state?.speech.speaking).toBe(false);
    app.devices.play(800, "speech");
    const uploaded = app.devices.uploads.length;
    await userEvent.keyboard("{/F9}");
    await vi.waitFor(() => expect(app.devices.uploads).toHaveLength(uploaded + 1));
    app.devices.uploads.at(-1)!.respond(text);
  };
  await holdAndSay("run the tests");
  await vi.waitFor(() => expect(spokenSends()).toHaveLength(1));

  const run = runningRun(
    thread.id,
    `${thread.id}-voice-run`,
    2,
    String(spokenSends()[0]!.messageId),
  );
  await emitThreadEvent(thread.id, { type: "run.created", payload: run });
  await emitThreadEvent(thread.id, {
    type: "turn-item.updated",
    payload: assistantItem(thread.id, run.id, `${run.id}-answer`, 3, "All tests pass."),
  });
  await emitThreadEvent(thread.id, {
    type: "run.updated",
    payload: { ...run, status: "completed", completedAt: run.startedAt },
  });
  await vi.waitFor(() => expect(voice()?.state?.speech.speaking).toBe(true));

  // Pressing interrupts our audio and opens an utterance; releasing sends it.
  await holdAndSay("and the linter");
  await vi.waitFor(() => expect(spokenSends()).toHaveLength(2));
  expect(app.devices.sockets).toEqual([]);

  await userEvent.keyboard("{F8}");
  await vi.waitFor(() => expect(voice()?.state).toBeNull());
  // Palette entries follow this flag; nothing in between re-rendered them.
  await vi.waitFor(() => expect(activeRenders).toEqual([false, true, false]));
});

it("a cloud destination shows its notice once per choice, before any capture, in either listening mode", async () => {
  await using app = await openApp(
    THREADS.cloud,
    { capabilities: { cloudVoiceTranscription: true } },
    { voiceConversationListen: "push-to-talk" },
  );
  const talk = page.getByRole("button", { name: "Voice conversation" });
  const chooseCloud = () =>
    chooseAudioDestination({ kind: "cloud", environmentId: ENVIRONMENT_ID, provider: "openai" });
  chooseCloud();
  await vi.waitFor(() => expect(voice()?.availability).toBeNull());
  await talk.click();
  await expect
    .element(page.getByText("Each utterance you hold to talk is sent to OpenAI, which bills it."))
    .toBeVisible();
  expect(app.devices.microphone).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Start" }).click();
  await vi.waitFor(() => expect(app.devices.listening).toBe(true));
  await page.getByRole("button", { name: "End voice conversation" }).click();
  await vi.waitFor(() => expect(voice()?.state).toBeNull());

  // Shown once for this choice: the next start opens the microphone at once.
  await talk.click();
  await vi.waitFor(() => expect(app.devices.microphone).toHaveBeenCalledTimes(2));
  await page.getByRole("button", { name: "End voice conversation" }).click();
  await vi.waitFor(() => expect(voice()?.state).toBeNull());

  // Hold-to-talk consent does not cover hands-free: the same choice is told again.
  await updateClientSettings({ voiceConversationListen: "hands-free" });
  await talk.click();
  await expect.element(page.getByText("nearby voices included", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect
    .element(page.getByText("nearby voices included", { exact: false }))
    .not.toBeInTheDocument();
  expect(app.devices.microphone).toHaveBeenCalledTimes(2);

  // A new choice of vendor is told again.
  chooseCloud();
  await vi.waitFor(() => expect(voice()?.availability).toBeNull());
  await talk.click();
  await expect.element(page.getByText("nearby voices included", { exact: false })).toBeVisible();
  expect(app.devices.microphone).toHaveBeenCalledTimes(2);
});

/** The environment reports a saved OpenAI key, so a cloud conversation can capture. */
function savedOpenAiKey(): Disposable {
  const served = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    return url.pathname === "/api/voice/cloud/keys"
      ? Response.json({ openai: true, xai: false, openrouter: false })
      : served(input, init);
  };
  return {
    [Symbol.dispose]: () => {
      globalThis.fetch = served;
    },
  };
}

const projectWords = {
  projectSettingsOverrides: {
    [PROJECT_ID]: { speechProjectCustomWords: [{ term: "useState", aliases: ["use state"] }] },
  },
};
const BOTH = [
  { term: "useState", aliases: ["use state"] },
  { term: "Bob", aliases: [] },
];
const NOTICE_WORDS = "This project's dictionary words and its name go with it.";

it.each([
  // This machine's own server: the words steer local recognition, and no vendor sees any.
  { arm: "a local server", cloud: null, keyterms: ["Bob"] },
  {
    arm: "a sharing cloud grant",
    cloud: { projectWords: true as const },
    keyterms: ["render", "useState", "Bob"],
  },
  { arm: "a cloud grant that does not share", cloud: {}, keyterms: ["Bob"] },
])(
  "conversation transcription on $arm carries the project's words and name",
  async ({ cloud, keyterms }) => {
    await using app = await openApp(
      THREADS.vocabulary,
      {
        capabilities: { cloudVoiceTranscription: true, speechKeyterms: true },
        settings: projectWords,
      },
      { speechCustomWords: [{ term: "Bob", aliases: [] }] },
    );
    using _keys = savedOpenAiKey();
    if (cloud === null) await startListening(app.devices);
    else {
      chooseAudioDestination({
        kind: "cloud",
        environmentId: ENVIRONMENT_ID,
        provider: "openai",
        ...cloud,
      });
      await vi.waitFor(() => expect(voice()?.availability).toBeNull());
      await page.getByRole("button", { name: "Voice conversation" }).click();
      // The cloud notice names the project's words only for a grant that sends them.
      await expect
        .element(page.getByText("nearby voices included", { exact: false }))
        .toBeVisible();
      if ("projectWords" in cloud) await expect.element(page.getByText(NOTICE_WORDS)).toBeVisible();
      else await expect.element(page.getByText(NOTICE_WORDS)).not.toBeInTheDocument();
      await page.getByRole("button", { name: "Start" }).click();
      await listening(app.devices);
    }
    const socket = await speak(app.devices);
    const start = socket.commands.find((command) => command.type === "start") as unknown as {
      readonly options: SpeechTranscriptionOptions;
    };
    expect(start.options).toMatchObject({
      speechCustomWords: BOTH,
      speechHints: ["render"],
      speechKeyterms: keyterms,
    });
  },
);

it("a server that sends every term to its vendor gets none of the project's unless shared", async () => {
  await using app = await openApp(
    THREADS.vocabulary,
    {
      capabilities: { cloudVoiceTranscription: true },
      settings: {
        projectSettingsOverrides: {
          [PROJECT_ID]: { speechProjectCustomWords: [{ term: "useState", aliases: [] }] },
        },
      },
    },
    { speechCustomWords: [{ term: "Bob", aliases: [] }] },
  );
  using _keys = savedOpenAiKey();
  chooseAudioDestination({ kind: "cloud", environmentId: ENVIRONMENT_ID, provider: "openai" });
  await vi.waitFor(() => expect(voice()?.availability).toBeNull());
  await page.getByRole("button", { name: "Voice conversation" }).click();
  await page.getByRole("button", { name: "Start" }).click();
  await listening(app.devices);
  const socket = await speak(app.devices);
  const start = socket.commands.find((command) => command.type === "start") as unknown as {
    readonly options: SpeechTranscriptionOptions;
  };
  expect(start.options.speechCustomWords).toEqual([{ term: "Bob", aliases: [] }]);
  expect(start.options).not.toHaveProperty("speechHints");
});

it("the command palette starts, mutes and ends the open thread's conversation", async () => {
  await using app = await openApp(THREADS.palette);
  await vi.waitFor(() => expect(voice()?.availability).toBeNull());
  const choose = async (name: string) => {
    openCommandPalette({ query: "voice" });
    await page.getByRole("option", { name }).click();
  };
  await choose("Start voice conversation");
  await vi.waitFor(() => expect(app.devices.listening).toBe(true));
  await vi.waitFor(() => expect(voice()?.state?.status).toEqual({ kind: "listening" }));

  openCommandPalette({ query: "voice" });
  await expect
    .element(page.getByRole("option", { name: "Start voice conversation" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("option", { name: "Stop audio" })).toBeVisible();
  await page.getByRole("option", { name: "Mute or unmute voice conversation" }).click();
  await vi.waitFor(() => expect(voice()?.state?.status).toEqual({ kind: "muted" }));
  await choose("End voice conversation");
  await vi.waitFor(() => expect(voice()?.state).toBeNull());
  await vi.waitFor(() => expect(app.devices.stopTrack).toHaveBeenCalledOnce());
});

it("choosing or leaving Captions only in Settings applies to the open conversation", async () => {
  await using _app = await openApp(THREADS.captions);
  await vi.waitFor(() => expect(voice()?.availability).toBeNull());
  await page.getByRole("button", { name: "Voice conversation" }).click();
  await vi.waitFor(() => expect(voice()?.state?.status).toEqual({ kind: "listening" }));
  expect(voice()?.state?.speech.voiceOff).toBe(false);

  await updateClientSettings({ voiceConversationVoice: "none" });
  await vi.waitFor(() => expect(voice()?.state?.speech.voiceOff).toBe(true));
  await updateClientSettings({ voiceConversationVoice: "" });
  await vi.waitFor(() => expect(voice()?.state?.speech.voiceOff).toBe(false));
});

// A device copy of Phonon as Cache Storage holds it; its bytes are never the release's.
async function storePhonon(resources: DisposableStack) {
  const cache = await caches.open("t3code-voice-files-v1");
  for (const file of PHONON_VOICE.files) {
    await cache.put(`https://t3code-voice.invalid/${file.sha256}`, new Response("stand-in"));
  }
  resources.defer(() => void caches.delete("t3code-voice-files-v1").then(phonon.refresh));
  await phonon.refresh(); // as Settings or the page's load would
  const workers: unknown[] = [];
  resources.use(
    stubGlobal(
      "Worker",
      class {
        constructor(url: unknown) {
          workers.push(url);
        }
        terminate() {}
      },
    ),
  );
  return workers;
}

it("a downloaded Phonon leaves a French conversation to device voices, says why, and never loads", async () => {
  using resources = new DisposableStack();
  const workers = await storePhonon(resources);
  await using _app = await openApp(THREADS.french, {}, { speechLanguage: "fr" });
  await vi.waitFor(() => expect(voice()?.availability).toBeNull());
  voice()!.start();
  await vi.waitFor(() =>
    expect(voice()?.voiceNotice).toBe(
      "Phonon speaks English only, so replies use a device voice. No on-device voice speaks the conversation's language, so replies show as captions. Add one in your system's speech settings to hear them.",
    ),
  );
  expect(workers).toEqual([]);
});

it("an English conversation whose Phonon copy fails to load says why and replies with the device voice", async () => {
  using resources = new DisposableStack();
  const workers = await storePhonon(resources);
  const thread = THREADS.phonon;
  await using app = await openApp(thread, {}, { speechLanguage: "en" });
  await startListening(app.devices);
  await vi.waitFor(() =>
    expect(voice()?.voiceNotice).toBe(
      "The Phonon copy on this device is damaged, so replies use a device voice. Download it again in Settings.",
    ),
  );
  for (const event of answeredRun(thread, "phonon", 2, "All tests pass.")) {
    await emitThreadEvent(thread.id, event);
  }
  await vi.waitFor(() =>
    expect(app.devices.spoken.map((segment) => segment.text)).toContain("All tests pass."),
  );
  expect(workers).toEqual([]); // the copy is checked before any worker starts
});

// ElevenLabs as the environment relays it: the real mp3 decoder plays the fixture's frames.
const MP3 = new Uint8Array(await (await fetch(mp3Url)).arrayBuffer());
const ELEVENLABS = { capabilities: { elevenLabsVoice: true } };
const ELEVENLABS_ON = {
  speechLanguage: "en",
  voiceElevenLabs: { [ENVIRONMENT_ID]: { voiceId: "voice1", name: "Rachel" } },
};
const relay = async (devices: VoiceDevices, index: number) => {
  await vi.waitFor(() => expect(devices.relays).toHaveLength(index + 1));
  return devices.relays[index]!;
};
const answer = async (thread: FakeThread, key: string, ordinal: number, text: string) => {
  for (const event of answeredRun(thread, key, ordinal, text))
    await emitThreadEvent(thread.id, event);
};
const heardText = (devices: VoiceDevices) => devices.spoken.map((segment) => segment.text);
// Every buffer decoded from one fixture segment is scheduled: about 0.37 s of audio.
const allScheduled = async (devices: VoiceDevices, from: number) =>
  vi.waitFor(() =>
    expect(
      devices.played.slice(from).reduce((sum, node) => sum + node.duration, 0),
    ).toBeGreaterThan(0.35),
  );

it("ElevenLabs reads an answer's lead in the page; Stop audio over buffered audio, a barge-in and Stop using ElevenLabs close its socket", async () => {
  const thread = THREADS.elevenLabs;
  await using app = await openApp(thread, ELEVENLABS, ELEVENLABS_ON);
  await startListening(app.devices);
  app.devices.play(100, "silence"); // capture's first frames, so a hold can start

  await answer(thread, "one", 2, "All tests pass.");
  const first = await relay(app.devices, 0);
  expect(first.url).toContain("/ws/voice/session?wsTicket=media-ticket");
  first.open();
  expect(first.commands).toEqual([
    { type: "start", voiceId: "voice1" },
    { type: "segment", text: "All tests pass." },
  ]);
  first.receive({ type: "ready" });
  first.binary(MP3);
  first.receive({ type: "segment-end" });
  await allScheduled(app.devices, 0);
  voice()!.audio.stop(); // its audio is still playing after segment-end
  expect(app.devices.played.every((node) => node.stopped)).toBe(true);
  await vi.waitFor(() => expect(first.closed).toBe(true));

  const cut = app.devices.played.length;
  await answer(thread, "two", 3, "Second answer.");
  const second = await relay(app.devices, 1);
  second.open();
  second.receive({ type: "ready" });
  second.binary(MP3.subarray(0, 3_000));
  await vi.waitFor(() => expect(app.devices.played.length).toBeGreaterThan(cut));
  expect(voice()!.hold.start()).toBe(true); // talking over it
  expect(app.devices.played.every((node) => node.stopped)).toBe(true);
  await vi.waitFor(() => expect(second.closed).toBe(true));
  voice()!.hold.cancel();

  const before = app.devices.played.length;
  await answer(thread, "three", 4, "Third answer.");
  const third = await relay(app.devices, 2);
  third.open();
  third.binary(MP3);
  third.receive({ type: "segment-end" });
  await allScheduled(app.devices, before);
  app.devices.play(1_000, "silence"); // it plays to the end
  await vi.waitFor(() => expect(voice()?.state?.speech.speaking).toBe(false));
  expect(third.closed).toBe(false);
  // Stop using ElevenLabs closes the idle socket at once; choosing it again waits for the next
  // conversation.
  await updateClientSettings({ voiceElevenLabs: {} });
  expect(third.closed).toBe(true);
  await updateClientSettings(ELEVENLABS_ON);
  await answer(thread, "four", 5, "Fourth answer.");
  await vi.waitFor(() => expect(heardText(app.devices)).toEqual(["Fourth answer."]));
  expect(app.devices.relays).toHaveLength(3);
});

it("End, as a replacing conversation does, closes the socket ElevenLabs keeps between segments", async () => {
  const thread = THREADS.elevenLabsEnd;
  await using app = await openApp(thread, ELEVENLABS, ELEVENLABS_ON);
  await startListening(app.devices);
  await answer(thread, "idle", 2, "Idle after this.");
  const socket = await relay(app.devices, 0);
  socket.open();
  socket.binary(MP3);
  socket.receive({ type: "segment-end" });
  await allScheduled(app.devices, 0);
  app.devices.play(1_000, "silence");
  await vi.waitFor(() => expect(voice()?.state?.speech.speaking).toBe(false));
  expect(socket.closed).toBe(false);
  voice()!.end();
  await vi.waitFor(() => expect(socket.closed).toBe(true));
});

it("ElevenLabs refusals fall back with the reason: the cap to the device voice, and quota past a Phonon that failed", async () => {
  const thread = THREADS.elevenLabsFallback;
  await using app = await openApp(thread, ELEVENLABS, ELEVENLABS_ON);
  await startListening(app.devices);
  await answer(thread, "cap", 2, "Over the cap.");
  const capped = await relay(app.devices, 0);
  capped.open();
  capped.receive({ type: "error", reason: "cap-reached" });
  capped.close();
  await vi.waitFor(() => expect(heardText(app.devices)).toContain("Over the cap."));
  expect(voice()?.voiceNotice).toBe(
    "This month's ElevenLabs character cap on Render scenarios is reached. Replies use a device voice.",
  );
  voice()!.end();
  await vi.waitFor(() => expect(voice()?.state).toBeNull());

  // The next conversation tries ElevenLabs again; Phonon's own failure waits until it falls.
  using resources = new DisposableStack();
  await storePhonon(resources);
  await startListening(app.devices);
  await answer(thread, "quota", 3, "Out of quota.");
  const spent = await relay(app.devices, 1);
  expect(voice()?.voiceNotice).toBeNull();
  spent.open();
  spent.receive({ type: "error", reason: "quota" });
  spent.close();
  await vi.waitFor(() => expect(heardText(app.devices)).toContain("Out of quota."));
  expect(voice()?.voiceNotice).toBe(
    "The ElevenLabs account is out of quota. The Phonon copy on this device is damaged, so replies use a device voice. Download it again in Settings.",
  );
});

it("Stop using ElevenLabs while its ticket mints sends no text, and the device voice reads the answer", async () => {
  const thread = THREADS.elevenLabsRevoke;
  await using app = await openApp(thread, ELEVENLABS, ELEVENLABS_ON);
  await startListening(app.devices);
  const release = app.devices.holdTickets();
  await answer(thread, "held", 2, "Held answer.");
  await vi.waitFor(() => expect(app.devices.tickets.requested).toBe(1));
  await updateClientSettings({ voiceElevenLabs: {} });
  await vi.waitFor(() => expect(heardText(app.devices)).toContain("Held answer."));
  release();
  await vi.waitFor(() => expect(app.devices.tickets.served).toBe(1));
  expect(app.devices.relays).toEqual([]);
  expect(voice()?.voiceNotice).toBeNull();
});

// The voice session RPC as the server answers it; a test emits each session's events.
function fakeVoiceSessions(refuse?: VoiceSessionError["code"]) {
  const sessions: Array<{
    readonly start: VoiceSessionStart;
    readonly queue: Queue.Queue<VoiceSessionEvent, Cause.Done>;
  }> = [];
  const sent: Array<typeof VoiceSessionSend.Type> = [];
  const opened = answerRpc(WS_METHODS.voiceSessionOpen, (start: VoiceSessionStart) =>
    refuse !== undefined
      ? Stream.fail(new VoiceSessionError({ code: refuse }))
      : Stream.unwrap(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<VoiceSessionEvent, Cause.Done>();
            sessions.push({ start, queue });
            yield* Queue.offer(queue, {
              type: "ready",
              sessionId: `session-${sessions.length}`,
              capabilities: { input: "transcript", output: "text", bargeIn: "client" },
            });
            return Stream.fromQueue(queue);
          }),
        ),
  );
  const sends = answerRpc(WS_METHODS.voiceSessionSend, (input: typeof VoiceSessionSend.Type) =>
    Effect.gen(function* () {
      sent.push(input);
      if (input.message.type !== "end") return;
      const { queue } = sessions[Number(input.sessionId.split("-")[1]) - 1]!;
      yield* Queue.offer(queue, { type: "closed", reason: "ended" });
      yield* Queue.end(queue);
    }),
  );
  return {
    sessions,
    types: () => sent.map(({ message }) => message.type),
    lastContext: () =>
      sent.findLast(({ message }) => message.type === "context")?.message as
        | { readonly stateBlock: string }
        | undefined,
    emit: (index: number, event: VoiceSessionEvent) =>
      Queue.offerUnsafe(sessions[index]!.queue, event),
    [Symbol.dispose]: () => {
      opened[Symbol.dispose]();
      sends[Symbol.dispose]();
    },
  };
}

const CODEX_FRONT_MODEL = {
  kind: "providerInstance",
  instanceId: ProviderInstanceId.make("codex"),
} as const;
const frontModelOn = { voiceFrontModels: { [ENVIRONMENT_ID]: CODEX_FRONT_MODEL } };
const CONSENTED = { settings: { voiceFrontModelConsent: { "https://chatgpt.com": true } } };

it("a chosen front model opens one session per conversation and closes it at End; Off opens none", async () => {
  using sessions = fakeVoiceSessions();
  await using app = await openApp(THREADS.front, CONSENTED, frontModelOn);
  await startListening(app.devices);
  await vi.waitFor(() =>
    expect(voice()?.state?.frontModel).toMatchObject({ mode: "on", link: "ready" }),
  );
  expect(sessions.sessions.map(({ start }) => start)).toEqual([
    { threadId: THREADS.front.id, engine: "cascade", history: [], runtime: CODEX_FRONT_MODEL },
  ]);

  voice()!.end();
  await vi.waitFor(() => expect(voice()?.state).toBeNull());
  expect(sessions.types()).toContain("end");

  await updateClientSettings({ voiceFrontModels: {} });
  await startListening(app.devices);
  expect(voice()?.state?.frontModel).toBeNull();
  expect(sessions.sessions).toHaveLength(1);
});

it("a saved front model on a server without voice sessions talks in direct relay", async () => {
  using sessions = fakeVoiceSessions();
  await using app = await openApp(
    THREADS.front,
    { ...CONSENTED, capabilities: { voiceSessions: false } },
    frontModelOn,
  );
  await startListening(app.devices);
  expect(voice()?.state?.frontModel).toBeNull();
  transcribe(await speak(app.devices), "push main");
  await vi.waitFor(() => expect(spokenSends()).toHaveLength(1));
  expect(sessions.sessions).toEqual([]);
});

it("after a reconnect, Resume opens the front model's session on the new connection", async () => {
  using sessions = fakeVoiceSessions();
  await using app = await openApp(THREADS.frontReconnect, CONSENTED, frontModelOn);
  await startListening(app.devices);
  await vi.waitFor(() => expect(voice()?.state?.frontModel?.link).toBe("ready"));

  await dropSession();
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  await vi.waitFor(() =>
    expect(voice()?.state?.status).toEqual({ kind: "paused", reason: "connection-lost" }),
  );
  await vi.waitFor(() => expect(threadStatus(THREADS.frontReconnect.id)).toBe("live"));
  voice()!.resume();
  await vi.waitFor(() =>
    expect(voice()?.state?.frontModel).toMatchObject({ mode: "on", link: "ready" }),
  );
  expect(sessions.sessions).toHaveLength(2);
  transcribe(await speak(app.devices), "after the reconnect");
  await vi.waitFor(() => expect(sessions.types()).toContain("utterance"));
});

it("after a reconnect to a server without voice sessions, Resume sends nothing and says why", async () => {
  using sessions = fakeVoiceSessions();
  await using app = await openApp(THREADS.frontReconnect, CONSENTED, frontModelOn);
  await startListening(app.devices);
  await vi.waitFor(() => expect(voice()?.state?.frontModel?.link).toBe("ready"));

  await dropSession({ voiceSessions: false });
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  await vi.waitFor(() => expect(threadStatus(THREADS.frontReconnect.id)).toBe("live"));
  voice()!.resume();
  await vi.waitFor(() =>
    expect(voice()?.state?.frontModel).toMatchObject({
      mode: "failed",
      reason: "engine-unavailable",
    }),
  );
  await expect
    .element(page.getByText("This server needs an update for voice replies."))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Switch to direct relay" })).toBeVisible();
  expect(sessions.sessions).toHaveLength(1);
});

it("a start the server refuses shows its specific reason", async () => {
  using _sessions = fakeVoiceSessions("codex-custom-provider");
  await using app = await openApp(THREADS.consent, CONSENTED, frontModelOn);
  await startListening(app.devices);
  await expect
    .element(
      page.getByText("Codex uses a custom model provider; voice replies need a ChatGPT sign-in."),
    )
    .toBeVisible();
});

it("the front model learns of a link card when the shell names it after the thread showed it", async () => {
  using sessions = fakeVoiceSessions();
  const user = THREADS.frontLink.items[0]!;
  const card = {
    ...user,
    id: "front-link-card",
    ordinal: 2,
    status: "waiting",
    completedAt: null,
    type: "link_request",
    reason: "To run the tests on the vps",
    linkStatus: "pending",
  } as unknown as FakeThread["items"][number];
  const thread = { ...THREADS.frontLink, items: [...THREADS.frontLink.items, card] };
  await using app = await openApp(thread, CONSENTED, frontModelOn);
  await startListening(app.devices);
  await vi.waitFor(() => expect(sessions.lastContext()).toBeDefined());
  expect(sessions.lastContext()!.stateBlock).not.toContain("Pending:");

  await emitShellUpdate({
    ...thread,
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("front-link-card"),
      kind: "user_input",
      createdAt: user.updatedAt,
      userOnly: true,
    } as unknown as NonNullable<FakeThread["pendingRuntimeRequest"]>,
  });
  await vi.waitFor(() =>
    expect(sessions.lastContext()!.stateBlock).toContain("Pending: The agent needs you on screen."),
  );
});

it("the palette entry switches the conversation to direct relay and back", async () => {
  using sessions = fakeVoiceSessions();
  await using app = await openApp(THREADS.relay, CONSENTED, frontModelOn);
  await startListening(app.devices);
  await vi.waitFor(() => expect(voice()?.state?.frontModel?.link).toBe("ready"));
  const choose = async (name: string) => {
    openCommandPalette({ query: name });
    await page.getByRole("option", { name }).click();
  };

  await choose("Use direct relay");
  await vi.waitFor(() => expect(voice()?.state?.frontModel?.mode).toBe("direct"));
  await expect
    .element(page.getByText("Direct relay: your words go straight to the agent."))
    .toBeVisible();
  await choose("Front model on");
  await vi.waitFor(() =>
    expect(voice()?.state?.frontModel).toMatchObject({ mode: "on", link: "ready" }),
  );
  expect(sessions.sessions).toHaveLength(2);
});

it("a rewrite shows Send and Discard, and sends only on Send, with what was heard", async () => {
  using sessions = fakeVoiceSessions();
  await using app = await openApp(THREADS.rewrite, CONSENTED, frontModelOn);
  await startListening(app.devices);
  await vi.waitFor(() => expect(voice()?.state?.frontModel?.link).toBe("ready"));
  transcribe(await speak(app.devices), "do the second one");
  await vi.waitFor(() => expect(sessions.types()).toContain("utterance"));

  sessions.emit(0, {
    type: "reply.delta",
    replyId: "u1",
    utteranceId: "u1",
    text: "Here is what I'd send.",
  });
  sessions.emit(0, {
    type: "delegate",
    delegationId: "u1",
    utteranceId: "u1",
    mode: "rewrite",
    text: "Rename foo to bar",
  });
  sessions.emit(0, { type: "reply.end", replyId: "u1", utteranceId: "u1" });
  await expect.element(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  expect(spokenSends()).toEqual([]);

  await page.getByRole("button", { name: "Send", exact: true }).click();
  await vi.waitFor(() => expect(spokenSends()).toHaveLength(1));
  expect(spokenSends()[0]).toMatchObject({
    text: "Rename foo to bar",
    context: { spoken: true, spokenHeard: "do the second one" },
  });
  await expect.element(page.getByText("heard: do the second one")).toBeVisible();
});

it("a front model the server refuses for consent says so, and Switch to direct relay sends to the agent", async () => {
  using sessions = fakeVoiceSessions("consent-required");
  await using app = await openApp(THREADS.consent, {}, frontModelOn);
  await startListening(app.devices);
  await vi.waitFor(() =>
    expect(voice()?.state?.frontModel).toMatchObject({
      mode: "failed",
      reason: "consent-required",
    }),
  );
  await expect
    .element(page.getByText("Voice replies need your permission. Allow them in Settings → Voice."))
    .toBeVisible();

  await page.getByRole("button", { name: "Switch to direct relay" }).click();
  await vi.waitFor(() => expect(voice()?.state?.frontModel?.mode).toBe("direct"));
  // Chosen, so the failure and its Retry leave; only direct relay shows.
  await expect
    .element(page.getByText("Direct relay: your words go straight to the agent."))
    .toBeVisible();
  await expect
    .element(page.getByText("Voice replies need your permission. Allow them in Settings → Voice."))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Retry front model" }))
    .not.toBeInTheDocument();
  transcribe(await speak(app.devices), "push main");
  await vi.waitFor(() => expect(spokenSends()).toHaveLength(1));
  expect(spokenSends()[0]).toMatchObject({ text: "push main" });
  expect(sessions.types()).toEqual([]);
});

const chord = (key: string) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: true,
  altKey: true,
  modKey: false,
});
const SHORTCUTS = {
  voiceConversationShortcuts: { talk: chord("t"), stopAudio: null, stopAgent: chord("a") },
} satisfies Partial<ClientSettings>;

/** The desktop shell's voice shortcut IPC: what the page asked to register, and its presses. */
function fakeShortcutBridge(
  taken: ReadonlyArray<string> = [],
  refused: ReadonlyArray<VoiceShortcutAction> = [], // claimed by another app after any check
) {
  const requests: Array<VoiceConversationShortcuts | null> = [];
  const listeners = new Set<(action: VoiceShortcutAction) => void>();
  const reveals = vi.fn(async () => {});
  const stub = stubGlobal("desktopBridge", {
    setVoiceShortcuts: async (shortcuts: VoiceConversationShortcuts | null) => {
      requests.push(shortcuts);
      return shortcuts === null ? [] : refused.filter((action) => shortcuts[action] !== null);
    },
    checkVoiceShortcut: async (shortcut: { key: string }) => !taken.includes(shortcut.key),
    onVoiceShortcut: (listener: (action: VoiceShortcutAction) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    revealWindow: reveals,
    // Read by layout and routing once a bridge exists.
    getWindowZoomFactor: () => 1,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    onMenuAction: () => () => undefined,
    setSnapShotShortcutSuppressed: async () => {},
  });
  return {
    requests,
    reveals,
    press(action: VoiceShortcutAction) {
      for (const listener of listeners) listener(action);
    },
    [Symbol.dispose]: () => stub[Symbol.dispose](),
  };
}

const focusedTarget = () => document.activeElement?.getAttribute("data-voice-target") ?? null;

it("desktop shortcuts register only for an open conversation, stand down under Settings, report taken chords there each time, and clear at End", async () => {
  await using app = await openApp(THREADS.shortcuts, {}, SHORTCUTS);
  using shell = fakeShortcutBridge(["t", "x"]); // another app took Talk's saved chord
  expect(shell.requests).toEqual([]);
  await startListening(app.devices);
  await vi.waitFor(() => expect(shell.requests).toEqual([SHORTCUTS.voiceConversationShortcuts]));

  shell.press("talk");
  await vi.waitFor(() => expect(voice()?.state?.status).toEqual({ kind: "opening" })); // no frame yet
  app.devices.play(200, "silence");
  await vi.waitFor(() => expect(voice()?.state?.utterance?.toggled).toBe(true));
  app.devices.play(800, "speech");
  shell.press("talk");
  await vi.waitFor(() => expect(app.devices.uploads).toHaveLength(1));
  app.devices.uploads[0]!.respond("from the editor");
  await vi.waitFor(() => expect(spokenSends()).toHaveLength(1));
  expect(spokenSends()[0]).toMatchObject({ text: "from the editor" });

  const taken = page.getByText("Taken by another app or shortcut.");
  await app.router.navigate({ to: "/settings/voice" });
  await vi.waitFor(() => expect(shell.requests.at(-1)).toBeNull());
  shell.press("talk"); // delivered before the clear landed
  expect(voice()?.state?.utterance).toBeNull();
  await vi.waitFor(() => expect(taken.elements()).toHaveLength(1));
  // A pointer click lands on the settings overlay's inert backdrop in this harness.
  const record = page.getByRole("button", { name: "Stop agent shortcut" }).element() as HTMLElement;
  record.focus();
  record.click();
  await expect.element(page.getByText("Press your shortcut. Esc cancels.")).toBeVisible();
  await userEvent.keyboard("{Alt>}{Shift>}x{/Shift}{/Alt}");
  await vi.waitFor(() => expect(taken.elements()).toHaveLength(2));
  const recorded = { ...SHORTCUTS.voiceConversationShortcuts, stopAgent: chord("x") };

  app.router.history.back();
  await vi.waitFor(() => expect(shell.requests.at(-1)).toEqual(recorded));
  await app.router.navigate({ to: "/settings/voice" });
  await vi.waitFor(() => expect(taken.elements()).toHaveLength(2));
  const clear = page.getByRole("button", { name: "Clear Stop agent shortcut" }).element();
  (clear as HTMLElement).click(); // the inert backdrop takes pointer clicks, as above
  await vi.waitFor(() => expect(taken.elements()).toHaveLength(1));
  app.router.history.back();
  await vi.waitFor(() => expect(shell.requests.at(-1)).toEqual({ ...recorded, stopAgent: null }));
  voice()!.end();
  await vi.waitFor(() => expect(shell.requests.at(-1)).toBeNull());
  expect(spokenSends()).toHaveLength(1);
});
it("a chord the system refuses when the conversation registers it is named on the strip until End", async () => {
  await using app = await openApp(THREADS.shortcuts, {}, SHORTCUTS);
  using shell = fakeShortcutBridge([], ["stopAgent"]);
  await startListening(app.devices);
  const notice = page.getByText(
    `Could not register: ${formatSnapShotShortcutLabel(SHORTCUTS.voiceConversationShortcuts.stopAgent)}.`,
  );
  await expect.element(notice).toBeVisible();
  expect(shell.requests).toEqual([SHORTCUTS.voiceConversationShortcuts]);
  voice()!.end();
  await vi.waitFor(() => expect(shell.requests.at(-1)).toBeNull());
  await expect.element(notice).not.toBeInTheDocument();
});
it("Talk with a pending question focuses it and captures nothing; Stop agent focuses Stop without stopping the run, a draft notwithstanding", async () => {
  const thread = THREADS.shortcutRequest;
  await using app = await openApp(thread, {}, SHORTCUTS);
  using shell = fakeShortcutBridge();
  await startListening(app.devices);
  await vi.waitFor(() => expect(voice()?.state?.gate).toEqual(["request"]));
  await vi.waitFor(() => expect(shell.requests).toHaveLength(1));

  shell.press("talk");
  await vi.waitFor(() => expect(focusedTarget()).toBe("request:shortcut-request-request"));
  expect(shell.reveals).toHaveBeenCalledOnce();
  expect(voice()?.state?.utterance).toBeNull();
  expect(app.devices.uploads).toEqual([]);

  const request = thread.runtimeRequests![0]!;
  await emitThreadEvent(thread.id, {
    type: "runtime-request.updated",
    payload: { ...request, status: "resolved", resolvedAt: request.createdAt },
  });
  const run = runningRun(thread.id, `${thread.id}-run-1`, 2, `${thread.id}-user-1`);
  await emitThreadEvent(thread.id, { type: "run.created", payload: run });
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.type(editor, "a draft"); // Steer takes Stop's place
  await expect
    .element(page.getByRole("button", { name: "Stop generation" }))
    .not.toBeInTheDocument();
  shell.press("stopAgent");
  await vi.waitFor(() => expect(focusedTarget()).toBe("stop"));
  await expect.element(editor).toHaveTextContent("a draft");
  expect(dispatchedCommands().filter((command) => command.type === "run.interrupt")).toEqual([]);
  expect(voice()?.state?.status.kind).not.toBe("paused");
});

it("Stop agent focuses Stop beside a collapsed composer's draft without stopping, leaving it collapsed after the run", async () => {
  await page.viewport(390, 844); // a narrow desktop window
  const thread = THREADS.shortcutCollapsed;
  await using app = await openApp(thread, {}, SHORTCUTS);
  using shell = fakeShortcutBridge();
  await startListening(app.devices);
  await vi.waitFor(() => expect(shell.requests).toHaveLength(1));
  const run = runningRun(thread.id, `${thread.id}-run-1`, 2, `${thread.id}-user-1`);
  await emitThreadEvent(thread.id, { type: "run.created", payload: run });
  const editor = page.getByTestId("composer-editor");
  await userEvent.type(editor, "a draft");
  (editor.element() as HTMLElement).blur(); // T3 Code went behind the editor
  await expect.element(page.getByRole("button", { name: "Expand composer" })).toBeVisible();

  shell.press("stopAgent");
  await vi.waitFor(() => expect(focusedTarget()).toBe("stop"));
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Expand composer" })).toBeVisible();
  expect(dispatchedCommands().filter((command) => command.type === "run.interrupt")).toEqual([]);

  await emitThreadEvent(thread.id, {
    type: "run.updated",
    payload: { ...run, status: "completed", completedAt: run.startedAt },
  });
  await expect
    .element(page.getByRole("button", { name: "Stop generation" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Expand composer" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("a draft");
});

it("Talk with a link card the list unmounted focuses it once scrolled back, capturing nothing", async () => {
  // The app's own layout bounds the timeline to the viewport, so the list virtualizes.
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  await page.viewport(1280, 800);
  await using app = await openApp(
    THREADS.shortcutLink,
    {},
    SHORTCUTS,
    "Answer 59 for shortcut-link.",
  );
  using shell = fakeShortcutBridge();
  await startListening(app.devices);
  await vi.waitFor(() => expect(shell.requests).toHaveLength(1));
  const card = page.getByRole("group", { name: "Link request" });
  await expect.element(card).toBeInTheDocument();
  const scroller = document.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  // Scrolling through hands the card's row container to other rows.
  for (const turn of [45, 30, 15, 0]) {
    scroller.scrollTop = (scroller.scrollHeight * turn) / 60;
    await expect
      .element(page.getByText(`Answer ${turn + 1} for shortcut-link.`))
      .toBeInTheDocument();
  }
  await expect.element(card).not.toBeInTheDocument();
  expect(voice()?.state?.gate).toEqual([]); // a link card stays outside the capture gate

  shell.press("talk");
  await vi.waitFor(() => expect(focusedTarget()).toBe("link:shortcut-link-card"));
  await expect.element(card).toBeInViewport();
  expect(voice()?.state?.utterance).toBeNull();
  expect(voice()?.state?.status).toEqual({ kind: "listening" });
  expect(app.devices.uploads).toEqual([]);
});
