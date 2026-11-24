import { expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../test/render";
import { createBrowserConversationCapture, createBrowserPcmCapture } from "./browserPcmCapture";
import { requestMicrophone } from "./requestMicrophone";

const conversationCapture = () =>
  createBrowserConversationCapture({
    getMicrophoneId: () => "",
    hasAudioConsent: () => true,
    onConsentChange: () => () => {},
    onDeviceChange() {},
    destination: () => Promise.reject(new Error("no utterance in this test")),
  }).capture;
const listener = { onset() {}, frame() {} };
const voiceLockHeld = async () =>
  ((await navigator.locks.query()).held ?? []).some((lock) => lock.name === "t3code:voice");

it("records from the chosen microphone, cancels an unanswered prompt, and stops a late stream", async () => {
  let grantPermission!: (media: MediaStream) => void;
  const permission = new Promise<MediaStream>((resolve) => {
    grantPermission = resolve;
  });
  using microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockReturnValue(permission);
  const capture = createBrowserPcmCapture(
    {
      getMicrophoneId: async () => "blue-yeti",
      onLevel: vi.fn(),
      onDurationLimit: vi.fn(),
      onError: vi.fn(),
    },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  await capture.transcriber.prepare({ signal: abort.signal });
  const rejected = vi.fn();
  const preparing = capture.recorder.prepareToRecordAsync(abort.signal).catch(rejected);
  await vi.waitFor(() =>
    expect(microphone).toHaveBeenCalledExactlyOnceWith({
      audio: { deviceId: { exact: "blue-yeti" } },
    }),
  );
  abort.abort();
  const stop = vi.fn();
  try {
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(abort.signal.reason));
  } finally {
    grantPermission({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await preparing;
  }
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
});

it("falls back to the system default when the saved microphone is gone, and reports other failures", async () => {
  const media = {} as MediaStream;
  using microphone = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockRejectedValueOnce(new DOMException("gone", "OverconstrainedError"))
    .mockResolvedValueOnce(media);
  await expect(requestMicrophone("blue-yeti")).resolves.toBe(media);
  expect(microphone).toHaveBeenLastCalledWith({ audio: true });

  const denied = new DOMException("denied", "NotAllowedError");
  microphone.mockRejectedValueOnce(denied);
  await expect(requestMicrophone("blue-yeti")).rejects.toBe(denied);
  expect(microphone).toHaveBeenCalledTimes(3);
});

it("while another tab owns voice, neither dictation nor a conversation touches the microphone", async () => {
  using microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia");
  const taken = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  void navigator.locks.request("t3code:voice", () => {
    taken.resolve();
    return held.promise;
  });
  await taken.promise;
  try {
    const dictation = createBrowserPcmCapture(
      { getMicrophoneId: () => "", onLevel() {}, onDurationLimit() {}, onError() {} },
      async () => ({ locale: "en", transcribe: async () => "" }),
    );
    const abort = new AbortController();
    await dictation.transcriber.prepare({ signal: abort.signal });
    await expect(dictation.recorder.prepareToRecordAsync(abort.signal)).rejects.toMatchObject({
      _tag: "VoiceBusyError",
    });
    await expect(conversationCapture().open(listener, { gated: true })).rejects.toMatchObject({
      _tag: "VoiceBusyError",
    });
    expect(microphone).not.toHaveBeenCalled();
  } finally {
    held.resolve();
  }
});

it("a conversation closed before its lock lands never opens the microphone and keeps no lock", async () => {
  using microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia");
  const capture = conversationCapture();
  const opening = capture.open(listener, { gated: true });
  await capture.close();

  await expect(opening).rejects.toBeDefined();
  expect(microphone).not.toHaveBeenCalled();
  // The browser frees a lock once its callback settles, a task after the grant was refused.
  await vi.waitFor(async () => expect(await voiceLockHeld()).toBe(false));
});

it("a conversation starts its graph with the gate set while the lock was pending, and close frees the lock", async () => {
  const posted: unknown[] = [];
  using _context = stubGlobal(
    "AudioContext",
    class {
      readonly sampleRate = 16_000;
      readonly currentTime = 0;
      readonly destination = {};
      readonly audioWorklet = { addModule: async () => {} };
      createMediaStreamSource() {
        return { connect() {} };
      }
      resume = async () => {};
      close = async () => {};
    },
  );
  using _node = stubGlobal(
    "AudioWorkletNode",
    class {
      readonly port = { postMessage: (message: unknown) => posted.push(message), onmessage: null };
      connect() {}
      disconnect() {}
    },
  );
  using _microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue({
    getTracks: () => [{ stop() {} }],
    getAudioTracks: () => [{ getSettings: () => ({}) }],
  } as unknown as MediaStream);
  const capture = conversationCapture();
  const opening = capture.open(listener, { gated: false });
  capture.setGate(false); // the conversation gated while the lock was still pending
  await opening;
  await vi.waitFor(() => expect(posted[0]).toMatchObject({ t: "gate", open: false }));
  expect(await voiceLockHeld()).toBe(true);

  await capture.close();
  await vi.waitFor(async () => expect(await voiceLockHeld()).toBe(false));
});
