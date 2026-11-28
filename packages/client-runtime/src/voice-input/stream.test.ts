import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import {
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  SPEECH_STREAM_MAX_QUEUED_BYTES,
  type SpeechStreamEvent,
} from "@t3tools/contracts";
import { VoiceTranscriptionError } from "./transcription.ts";
import { openSpeechStream } from "./stream.ts";

class TestSocket extends EventTarget {
  sent: (string | Uint8Array)[] = [];
  closed = false;
  send(data: string | Uint8Array) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.dispatchEvent(new Event("close"));
  }
  receive(event: SpeechStreamEvent) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

function connect(bufferedAudio?: Float32Array, canSend = () => true) {
  const socket = new TestSocket();
  const abort = new AbortController();
  const onText = vi.fn();
  const onError = vi.fn();
  const stream = openSpeechStream({
    url: "wss://environment.test/ws/voice",
    options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    signal: abort.signal,
    canSend,
    onText,
    onError,
    createSocket: () => socket as unknown as WebSocket,
  });
  socket.dispatchEvent(new Event("open"));
  expect(JSON.parse(socket.sent.shift() as string)).toEqual({
    type: "start",
    options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  });
  if (bufferedAudio) {
    stream.feed(bufferedAudio);
    expect(socket.sent).toHaveLength(0);
  }
  socket.receive({ type: "ready" });
  return { socket, abort, onText, onError, stream };
}

it("drains ordered PCM before finishing and replaces tentative hypotheses", async () => {
  const { socket, stream, onText } = connect(new Float32Array([0.1]));
  stream.feed(new Float32Array([0.2]));
  const final = stream.finish();
  expect(socket.sent).toHaveLength(2);
  socket.receive({ type: "update", revision: 1, text: { committed: "hello ", tentative: "were" } });
  expect(socket.sent).toHaveLength(2);
  expect(new Float32Array((socket.sent[1] as Uint8Array).slice().buffer)[0]).toBeCloseTo(0.2);
  socket.receive({
    type: "update",
    revision: 2,
    text: { committed: "hello ", tentative: "world" },
  });
  expect(socket.sent[2]).toBe('{"type":"finish"}');
  expect(onText.mock.calls.map(([text]) => text)).toEqual([
    { committed: "hello ", tentative: "were" },
    { committed: "hello ", tentative: "world" },
  ]);
  socket.receive({ type: "finished", text: "hello world" });
  await expect(final).resolves.toBe("hello world");
  expect(socket.closed).toBe(true);
});

it("rejects recordings beyond the duration limit", async () => {
  const { socket, stream, onError } = connect();
  stream.feed(new Float32Array(SPEECH_STREAM_MAX_QUEUED_BYTES / 4 + 1));
  await expect(stream.finish()).rejects.toThrow("limited to five minutes");
  expect(onError).toHaveBeenCalledOnce();
  expect(socket.sent).toHaveLength(0);
  expect(socket.closed).toBe(true);
});

it.each(["cancel", "revoke"])("does not send queued frames after %s", async (action) => {
  let allowed = true;
  const { socket, stream, abort, onText } = connect(undefined, () => allowed);
  // Two seconds fill the send window, so the third second is still queued.
  for (let second = 0; second < 3; second++)
    stream.feed(new Float32Array(SPEECH_STREAM_MAX_CHUNK_BYTES / 4));
  if (action === "cancel") abort.abort();
  else allowed = false;
  socket.receive({ type: "update", revision: 1, text: { committed: "late", tentative: "" } });
  expect(socket.sent).toHaveLength(2);
  expect(onText).not.toHaveBeenCalled();
  await expect(stream.finish()).rejects.toThrow(action === "cancel" ? "cancelled" : "revoked");
});

const router = { provider: "openrouter", model: "acme/transcribe-1" } as const;

function converse(
  bufferedAudio?: Float32Array,
  overrides: {
    readonly cloud?: typeof router;
    readonly canSend?: () => boolean;
    readonly onEndpoint?: () => void;
  } = {},
) {
  const socket = new TestSocket();
  const calls: unknown[][] = [];
  const onText = vi.fn();
  const record =
    (name: string) =>
    (...args: unknown[]) =>
      calls.push([name, ...args, socket.sent.length]);
  const stream = openSpeechStream({
    url: "wss://environment.test/ws/voice",
    options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    signal: new AbortController().signal,
    canSend: overrides.canSend ?? (() => true),
    onText,
    onError: vi.fn(),
    endpointing: {
      onReady: record("ready"),
      onSpeechStart: record("speech-start"),
      onEndpoint: overrides.onEndpoint ?? record("endpoint"),
      onNoSpeech: record("no-speech"),
      ...(overrides.cloud ? { cloud: overrides.cloud } : {}),
    },
    createSocket: () => socket as unknown as WebSocket,
  });
  socket.dispatchEvent(new Event("open"));
  expect(JSON.parse(socket.sent.shift() as string)).toEqual({
    type: "start",
    options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    endpointing: true,
    ...(overrides.cloud ? { cloud: overrides.cloud } : {}),
  });
  if (bufferedAudio) stream.feed(bufferedAudio);
  return { socket, calls, onText, stream };
}

it("sends no audio to a server that predates endpointing or lacks Silero", async () => {
  for (const ready of [{ type: "ready" }, { type: "ready", endpointing: false }] as const) {
    const { socket, calls, stream } = converse(new Float32Array([0.1]));
    socket.receive(ready);
    expect(socket.sent).toEqual([]);
    expect(calls).toEqual([]);
    await expect(stream.finish()).rejects.toMatchObject({
      code: "unavailable",
      message: "This environment cannot transcribe conversations.",
    });
  }
});

it("sends conversation audio in 100 ms chunks; dictation still merges a second", () => {
  const { socket } = converse(new Float32Array(16_000));
  socket.receive({ type: "ready", endpointing: true });
  expect(socket.sent.map((frame) => (frame as Uint8Array).byteLength)).toEqual(
    Array.from({ length: 10 }, () => 6_400),
  );

  const dictation = connect(new Float32Array(16_000));
  expect(dictation.socket.sent.map((frame) => (frame as Uint8Array).byteLength)).toEqual([
    SPEECH_STREAM_MAX_CHUNK_BYTES,
  ]);
});

it("keeps two seconds of conversation audio in flight, as dictation does, so a slow link keeps up", () => {
  const { socket, stream } = converse();
  socket.receive({ type: "ready", endpointing: true });
  stream.feed(new Float32Array(SPEECH_STREAM_MAX_CHUNK_BYTES / 4 / 2)); // half a second, unacknowledged
  expect(socket.sent).toHaveLength(5);
  stream.feed(new Float32Array((SPEECH_STREAM_MAX_CHUNK_BYTES / 4) * 2));
  expect(socket.sent).toHaveLength(20);
});

it("checks consent before each send, so a grant lost mid-pump stops the next chunk", async () => {
  let checks = 0;
  const { socket, stream } = converse(new Float32Array(3_200), { canSend: () => ++checks < 4 });
  socket.receive({ type: "ready", endpointing: true });
  expect(socket.sent).toHaveLength(1);
  expect(socket.closed).toBe(true);
  await expect(stream.finish()).rejects.toThrow("revoked");
});

it("trimming drops queued audio past a sample but keeps what was sent", async () => {
  const { socket, stream } = converse(new Float32Array(1_600 * 24).map((_, i) => i));
  socket.receive({ type: "ready", endpointing: true });
  // Two seconds of 100 ms chunks are in flight; four chunks wait.
  expect(socket.sent).toHaveLength(20);
  stream.trim(1_600 * 20 + 100);
  const final = stream.finish();
  for (let revision = 1; revision <= 21; revision++)
    socket.receive({ type: "update", revision, text: null });
  const audio = socket.sent.filter((frame) => typeof frame !== "string") as Uint8Array[];
  const samples = audio.flatMap((frame) => [...new Float32Array(frame.slice().buffer)]);
  expect(samples).toHaveLength(1_600 * 20 + 100);
  expect(samples.at(-1)).toBe(1_600 * 20 + 99);
  expect(stream.dispatched()).toBe(true);
  expect(socket.sent.at(-1)).toBe('{"type":"finish"}');
  socket.receive({ type: "finished", text: "hello" });
  await expect(final).resolves.toBe("hello");
});

it("delivers endpointing events and drops unsent audio before the endpoint callback", async () => {
  const { socket, calls, onText, stream } = converse();
  socket.receive({ type: "ready", endpointing: true });
  for (let second = 0; second < 4; second++)
    stream.feed(new Float32Array(SPEECH_STREAM_MAX_CHUNK_BYTES / 4));
  expect(socket.sent).toHaveLength(20);
  socket.receive({ type: "speech-start", startSample: 512 });
  // An older server may still send previews; conversation mode never shows them.
  socket.receive({ type: "update", revision: 1, text: { committed: "", tentative: "hi" } });
  expect(socket.sent).toHaveLength(21);
  socket.receive({ type: "endpoint", endSample: 9600, voicedMs: 288 });
  for (let revision = 2; revision <= 21; revision++)
    socket.receive({ type: "update", revision, text: null });
  stream.feed(new Float32Array([0.5]));
  const final = stream.finish();
  expect(socket.sent).toHaveLength(21);
  socket.receive({ type: "finished", text: "hello" });
  await expect(final).resolves.toBe("hello");
  expect(onText).not.toHaveBeenCalled();
  expect(calls).toEqual([
    ["ready", 0],
    ["speech-start", 512, 20],
    ["endpoint", { endSample: 9600, voicedMs: 288 }, 21],
  ]);
});

it("finishes an endpointed stream with audio still in flight", async () => {
  const { socket, stream } = converse(new Float32Array([0.1]));
  socket.receive({ type: "ready", endpointing: true });
  socket.receive({ type: "endpoint", endSample: 0, voicedMs: 256 });
  socket.receive({ type: "finished", text: "done" });
  await expect(stream.finish()).resolves.toBe("done");
  expect(socket.sent).toHaveLength(1);
});

it("sends no finish when cancelled after no speech", async () => {
  const { socket, calls, stream } = converse(new Float32Array([0.1]));
  socket.receive({ type: "ready", endpointing: true });
  socket.receive({ type: "no-speech" });
  expect(calls.at(-1)).toEqual(["no-speech", 1]);
  stream.cancel();
  await expect(stream.finish()).rejects.toThrow("cancelled");
  expect(socket.sent.filter((frame) => typeof frame === "string")).toEqual([]);
  expect(socket.closed).toBe(true);
});

it("a finish through a client-chosen end names that sample, and closed settles with the socket", async () => {
  const { socket, stream } = converse(new Float32Array([0.1, 0.2]));
  socket.receive({ type: "ready", endpointing: true });
  socket.receive({ type: "update", revision: 1, text: null });
  const final = stream.finishThrough(1);
  expect(socket.sent.at(-1)).toBe('{"type":"finish","endSample":1}');
  socket.receive({ type: "finished", text: "first" });
  await expect(final).resolves.toBe("first");
  await stream.closed;
});

const finishes = (socket: TestSocket) =>
  socket.sent.filter((frame) => frame === '{"type":"finish"}').length;

it("uploads a cloud utterance only when finish is called after the endpoint", async () => {
  const { socket, stream } = converse(new Float32Array([0.1]), { cloud: router });
  socket.receive({ type: "ready", endpointing: true });
  socket.receive({ type: "endpoint", endSample: 0, voicedMs: 256 });
  socket.receive({ type: "update", revision: 1, text: null });
  expect(finishes(socket)).toBe(0);
  const final = stream.finish();
  expect(socket.sent.at(-1)).toBe('{"type":"finish"}');
  // A finished before the finish frame would be a server uploading on its own.
  socket.receive({ type: "finished", text: "hello" });
  await expect(final).resolves.toBe("hello");
  expect(finishes(socket)).toBe(1);
});

it.each([
  { case: "cancelled inside the endpoint callback", revoke: false },
  { case: "its consent is revoked after the endpoint", revoke: true },
])("sends no cloud finish when $case", async ({ revoke }) => {
  let allowed = true;
  let cancel = () => {};
  const { socket, stream } = converse(new Float32Array([0.1]), {
    cloud: router,
    canSend: () => allowed,
    onEndpoint: () => (revoke ? (allowed = false) : cancel()),
  });
  cancel = stream.cancel;
  socket.receive({ type: "ready", endpointing: true });
  socket.receive({ type: "endpoint", endSample: 0, voicedMs: 256 });
  const final = stream.finish();
  socket.receive({ type: "update", revision: 1, text: null });
  await expect(final).rejects.toThrow(revoke ? "revoked" : "cancelled");
  expect(finishes(socket)).toBe(0);
  expect(socket.closed).toBe(true);
});

it.each([
  [
    "answers ready without endpointing",
    { type: "ready" },
    "This environment cannot transcribe conversations.",
  ],
  [
    "refuses the stream before ready",
    { type: "error", message: "No speech model installed." },
    "This environment cannot stream cloud transcription.",
  ],
] as const)("sends no cloud audio to a server that %s", async (_label, event, message) => {
  const { socket, calls, stream } = converse(new Float32Array([0.1]), { cloud: router });
  socket.receive(event);
  expect(socket.sent).toEqual([]);
  expect(calls).toEqual([]);
  expect(socket.closed).toBe(true);
  await expect(stream.finish()).rejects.toMatchObject({ code: "unavailable", message });
});

it("keeps a busy refusal of a cloud stream busy", async () => {
  const { socket, stream } = converse(new Float32Array([0.1]), { cloud: router });
  socket.receive({ type: "error", code: "busy", message: "Speech is busy." });
  expect(socket.sent).toEqual([]);
  await expect(stream.finish()).rejects.toMatchObject({ code: "busy" });
});

it("rejects endpointing events on a dictation stream", async () => {
  const refused = refuse({ type: "endpoint", endSample: 0, voicedMs: 0 });
  await expect(refused.error).resolves.toMatchObject({
    message: "Unexpected speech stream response.",
  });
});

it("fails on disconnect and times out stalled inference", async () => {
  vi.useFakeTimers();
  try {
    const first = connect();
    first.socket.close();
    await expect(first.stream.finish()).rejects.toThrow("connection closed");
    const second = connect();
    second.stream.feed(new Float32Array([0.1]));
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(second.stream.finish()).rejects.toThrow("stopped responding");
    expect(second.socket.closed).toBe(true);
    // After an endpoint the transcript is still owed once every chunk is acknowledged.
    const third = converse(new Float32Array([0.1]));
    third.socket.receive({ type: "ready", endpointing: true });
    third.socket.receive({ type: "endpoint", endSample: 0, voicedMs: 256 });
    third.socket.receive({ type: "update", revision: 1, text: null });
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(third.stream.finish()).rejects.toThrow("stopped responding");
    const cloud = converse(undefined, { cloud: router });
    cloud.socket.receive({ type: "ready", endpointing: true });
    const uploading = cloud.stream.finish();
    expect(finishes(cloud.socket)).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cloud.socket.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(uploading).rejects.toThrow("stopped responding");
  } finally {
    vi.useRealTimers();
  }
});

function refuse(event: SpeechStreamEvent) {
  const socket = new TestSocket();
  const onError = vi.fn();
  const stream = openSpeechStream({
    url: "wss://environment.test/ws/voice",
    options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    signal: new AbortController().signal,
    canSend: () => true,
    onText: vi.fn(),
    onError,
    createSocket: () => socket as unknown as WebSocket,
  });
  socket.dispatchEvent(new Event("open"));
  socket.receive(event);
  return { onError, error: stream.finish().catch((cause: unknown) => cause) };
}

it("fails a busy environment's refusal with a typed, translatable error", async () => {
  const refused = refuse({ type: "error", code: "busy", message: "Speech is busy." });
  const error = await refused.error;
  expect(refused.onError).toHaveBeenCalledExactlyOnceWith(error);
  expect(error).toBeInstanceOf(VoiceTranscriptionError);
  expect(error).toMatchObject({
    code: "busy",
    message: "Live transcription is busy with another recording. Try again in a moment.",
    i18nMessage: [expect.any(String)],
  });
});

it("keeps an uncoded stream error as the server's plain message", async () => {
  const refused = refuse({ type: "error", message: "Live transcription failed." });
  const error = await refused.error;
  expect(refused.onError).toHaveBeenCalledExactlyOnceWith(error);
  expect(error).not.toBeInstanceOf(VoiceTranscriptionError);
  expect(error).toMatchObject({ message: "Live transcription failed." });
});
