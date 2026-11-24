import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

interface FakeSource {
  onended: (() => void) | null;
  stopped: boolean;
}

const audio = { currentTime: 0, started: 0, sources: [] as FakeSource[] };

function fakeSource() {
  const source = {
    buffer: null,
    onended: null as (() => void) | null,
    stopped: false,
    frequency: { setValueAtTime() {} },
    connect: (node: unknown) => node,
    start() {
      audio.started += 1;
      audio.sources.push(source);
    },
    stop() {
      source.stopped = true;
    },
  };
  return source;
}

class FakeAudioContext {
  state = "running";
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return fakeSource();
  }
  createOscillator() {
    return fakeSource();
  }
  createGain() {
    const param = { setValueAtTime() {}, linearRampToValueAtTime() {} };
    return { gain: param, connect: (node: unknown) => node };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.currentTime = 0;
  audio.started = 0;
  audio.sources = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playNotificationSound", () => {
  it("preloads both sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(2);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(audio.started).toBe(2);
  });

  it("retries failed preloads on an alert rather than every gesture", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);

    unlockNotificationAudio();
    expect(fetch).toHaveBeenCalledTimes(2);

    vi.mocked(fetch).mockResolvedValue(new Response(new ArrayBuffer(0)));
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(audio.started).toBe(1);
  });

  it("plays one sound for threads that complete together", async () => {
    const { playNotificationSound } = await loadUnlocked();

    await Promise.all(
      Array.from({ length: 4 }, () => playNotificationSound("completion", () => true)),
    );

    expect(audio.started).toBe(1);
  });

  it("still plays an input alert over a completion sound", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);

    await playNotificationSound("input", () => true);

    expect(audio.started).toBe(2);
  });

  it("leaves the slot free when a sound is turned off before it plays", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => false);

    await playNotificationSound("completion", () => true);

    expect(audio.started).toBe(1);
  });
});

describe("playConversationCue", () => {
  it("plays sound and tone cues on the unlocked context and settles when each ends", async () => {
    const { playConversationCue } = await loadUnlocked();

    for (const kind of ["done", "sent"] as const) {
      const cue = playConversationCue(kind, new AbortController().signal);
      await vi.waitFor(() => expect(audio.sources).toHaveLength(kind === "done" ? 1 : 2));
      audio.sources.at(-1)!.onended?.();
      await expect(cue).resolves.toBeUndefined();
    }
  });

  it("stops a cue on abort", async () => {
    const { playConversationCue } = await loadUnlocked();
    const abort = new AbortController();
    const cue = playConversationCue("error", abort.signal);
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));

    abort.abort();

    await expect(cue).resolves.toBeUndefined();
    expect(audio.sources[0]!.stopped).toBe(true);
  });

  it("settles on abort while its sound is still loading, and plays nothing", async () => {
    vi.mocked(fetch).mockReturnValue(new Promise(() => {}));
    const { playConversationCue } = await loadUnlocked();
    const abort = new AbortController();
    const cue = playConversationCue("done", abort.signal);

    abort.abort();

    await expect(cue).resolves.toBeUndefined();
    expect(audio.started).toBe(0);
  });

  it("plays nothing before a gesture unlocks the context", async () => {
    const { playConversationCue } = await import("./threadNotifications");

    await playConversationCue("needs-you", new AbortController().signal);

    expect(audio.started).toBe(0);
  });
});
