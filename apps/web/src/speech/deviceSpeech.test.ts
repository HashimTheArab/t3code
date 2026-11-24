import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface FakeVoice {
  voiceURI: string;
  name: string;
  lang: string;
  localService: boolean;
  default: boolean;
}

const voice = (voiceURI: string, lang: string, extra: Partial<FakeVoice> = {}): FakeVoice => ({
  voiceURI,
  name: voiceURI,
  lang,
  localService: true,
  default: false,
  ...extra,
});

class FakeUtterance {
  voice: FakeVoice | null = null;
  lang = "";
  rate = 1;
  volume = 1;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  constructor(readonly text: string) {}
}

class FakeSynthesis extends EventTarget {
  voices: FakeVoice[] = [];
  spoken: FakeUtterance[] = [];
  cancels = 0;
  paused = false;
  getVoices() {
    return this.voices;
  }
  speak(utterance: FakeUtterance) {
    this.spoken.push(utterance);
  }
  cancel() {
    this.cancels += 1;
  }
  resume() {}
  installVoices(voices: FakeVoice[]) {
    this.voices = voices;
    this.dispatchEvent(new Event("voiceschanged"));
  }
}

let synthesis: FakeSynthesis;
const audio = { resumes: 0 };

class FakeAudioContext {
  state = "running";
  currentTime = 0;
  destination = {};
  resume() {
    audio.resumes += 1;
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: 0 });
  }
}

beforeEach(() => {
  vi.resetModules();
  synthesis = new FakeSynthesis();
  audio.resumes = 0;
  vi.stubGlobal("speechSynthesis", synthesis);
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const load = () => import("./deviceSpeech");
const english = { id: null, language: "en-US" };
const speakOptions = (signal = new AbortController().signal) => ({
  voice: english,
  rate: 1,
  signal,
});

describe("device speech output", () => {
  it("waits for voiceschanged, then speaks and settles on end", async () => {
    const { createDeviceSpeechOutput } = await load();
    const spoken = createDeviceSpeechOutput().speak("Hello", speakOptions());
    await Promise.resolve();
    expect(synthesis.spoken).toHaveLength(0);

    synthesis.installVoices([voice("Samantha", "en-US")]);
    await vi.waitFor(() => expect(synthesis.spoken).toHaveLength(1));
    expect(synthesis.spoken[0]).toMatchObject({ text: "Hello", voice: { voiceURI: "Samantha" } });

    synthesis.spoken[0]!.onend?.();
    await expect(spoken).resolves.toBeUndefined();
    expect(synthesis.cancels).toBe(0);
  });

  it("abort cancels the utterance and settles, also while waiting for voices", async () => {
    const { createDeviceSpeechOutput } = await load();
    const output = createDeviceSpeechOutput();
    const waiting = new AbortController();
    const early = output.speak("Hello", speakOptions(waiting.signal));
    waiting.abort();
    await expect(early).rejects.toBeDefined();
    expect(synthesis.spoken).toHaveLength(0);

    synthesis.installVoices([voice("Samantha", "en-US")]);
    const playing = new AbortController();
    const spoken = output.speak("Hello", speakOptions(playing.signal));
    await vi.waitFor(() => expect(synthesis.spoken).toHaveLength(1));
    playing.abort();
    await expect(spoken).rejects.toBeDefined();
    expect(synthesis.cancels).toBe(1);
  });

  it("rejects when the utterance errors", async () => {
    const { createDeviceSpeechOutput } = await load();
    synthesis.installVoices([voice("Samantha", "en-US")]);
    const spoken = createDeviceSpeechOutput().speak("Hello", speakOptions());
    await vi.waitFor(() => expect(synthesis.spoken).toHaveLength(1));

    synthesis.spoken[0]!.onerror?.({ error: "synthesis-failed" });

    await expect(spoken).rejects.toThrow("synthesis-failed");
  });

  it("never speaks with a network voice", async () => {
    const { createDeviceSpeechOutput } = await load();
    synthesis.installVoices([
      voice("Google US English", "en-US", { localService: false, default: true }),
    ]);

    await expect(createDeviceSpeechOutput().speak("Hello", speakOptions())).rejects.toThrow();

    expect(synthesis.spoken).toHaveLength(0);
  });
});

describe("pickDeviceVoice", () => {
  const voices = [
    voice("Google US English", "en-US", { localService: false }),
    voice("Microsoft Aria Online (Natural)", "en-US", { localService: false }),
    voice("com.apple.speech.synthesis.voice.Albert", "en-US"),
    voice("com.apple.voice.compact.en-US.Samantha", "en-US", { default: true }),
    voice("com.apple.voice.enhanced.en-GB.Daniel", "en-GB"),
    voice("com.apple.voice.premium.en-US.Zoe", "en-US"),
    voice("com.apple.voice.compact.fr-FR.Thomas", "fr-FR"),
  ];

  it.each([
    [
      "the explicit installed voice",
      { id: "com.apple.voice.compact.fr-FR.Thomas", language: "en-US" },
      "com.apple.voice.compact.fr-FR.Thomas",
    ],
    [
      "the best installed voice over an explicit network voice",
      { id: "Google US English", language: "en-US" },
      "com.apple.voice.premium.en-US.Zoe",
    ],
    [
      "premium for the exact language",
      { id: null, language: "en_US" },
      "com.apple.voice.premium.en-US.Zoe",
    ],
    [
      "the exact region before quality",
      { id: null, language: "en-GB" },
      "com.apple.voice.enhanced.en-GB.Daniel",
    ],
    [
      "the same primary language",
      { id: null, language: "fr" },
      "com.apple.voice.compact.fr-FR.Thomas",
    ],
  ])("picks %s", async (_name, wanted, expected) => {
    const { pickDeviceVoice } = await load();
    expect(pickDeviceVoice(voices as unknown as SpeechSynthesisVoice[], wanted)?.voiceURI).toBe(
      expected,
    );
  });

  it("prefers the platform default among equally rated voices, and picks nothing for an unspoken language", async () => {
    const { pickDeviceVoice } = await load();
    const plain = [voice("Albert", "en-US"), voice("Samantha", "en-US", { default: true })];
    const list = plain as unknown as SpeechSynthesisVoice[];
    expect(pickDeviceVoice(list, english)?.voiceURI).toBe("Samantha");
    expect(pickDeviceVoice(list, { id: null, language: "ja" })).toBeNull();
  });
});

describe("loadCaptionsOnlyNotice", () => {
  it("returns no notice when an installed voice is listed beside a network voice", async () => {
    const { loadCaptionsOnlyNotice } = await load();
    synthesis.installVoices([
      voice("Google US English", "en-US", { localService: false }),
      voice("Samantha", "en-US"),
    ]);

    await expect(loadCaptionsOnlyNotice(english, new AbortController().signal)).resolves.toBeNull();
  });

  it("reports captions only when every voice is a network voice", async () => {
    const { loadCaptionsOnlyNotice } = await load();
    synthesis.installVoices([voice("Google US English", "en-US", { localService: false })]);

    await expect(loadCaptionsOnlyNotice(english, new AbortController().signal)).resolves.toMatch(
      /captions/,
    );
  });

  it("reports a missing language, not a missing engine, when no installed voice speaks it", async () => {
    const { loadCaptionsOnlyNotice } = await load();
    synthesis.installVoices([voice("Samantha", "en-US")]);

    const notice = await loadCaptionsOnlyNotice(
      { id: null, language: "ja-JP" },
      new AbortController().signal,
    );

    expect(notice).toMatch(/language/);
  });

  it("speak refuses a language no installed voice speaks with the same notice", async () => {
    const { createDeviceSpeechOutput, loadCaptionsOnlyNotice } = await load();
    synthesis.installVoices([voice("Samantha", "en-US")]);
    const japanese = { id: null, language: "ja-JP" };
    const notice = await loadCaptionsOnlyNotice(japanese, new AbortController().signal);

    const spoken = createDeviceSpeechOutput().speak("こんにちは", {
      ...speakOptions(),
      voice: japanese,
    });

    await expect(spoken).rejects.toThrow(notice!);
    expect(synthesis.spoken).toHaveLength(0);
  });

  it("names the missing browser speech API, not a missing voice, and speak refuses with it", async () => {
    vi.stubGlobal("speechSynthesis", undefined);
    const { createDeviceSpeechOutput, loadCaptionsOnlyNotice } = await load();

    const notice = await loadCaptionsOnlyNotice(english, new AbortController().signal);

    expect(notice).toMatch(/browser/);
    expect(notice).not.toMatch(/install|add a voice/i);
    await expect(createDeviceSpeechOutput().speak("Hello", speakOptions())).rejects.toThrow(
      notice!,
    );
  });

  it("reports captions only when the engine never lists a voice", async () => {
    const { loadCaptionsOnlyNotice } = await load();
    vi.useFakeTimers();
    const notice = loadCaptionsOnlyNotice(english, new AbortController().signal);

    await vi.runAllTimersAsync();

    await expect(notice).resolves.toMatch(/captions/);
  });
});

describe("beginDeviceConversation", () => {
  const thread = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t-1") };
  const other = { environmentId: thread.environmentId, threadId: ThreadId.make("t-2") };

  it("primes silent speech and the cue context, and holds the thread's sounds until End", async () => {
    const { beginDeviceConversation } = await load();
    const { threadSoundsHeld } = await import("../threadNotifications");
    synthesis.installVoices([
      voice("Google US English", "en-US", { localService: false }),
      voice("Samantha", "en-US"),
    ]);

    const end = beginDeviceConversation(thread);

    expect(audio.resumes).toBe(1);
    expect(synthesis.spoken).toHaveLength(1);
    expect(synthesis.spoken[0]).toMatchObject({ volume: 0, voice: { voiceURI: "Samantha" } });
    expect(threadSoundsHeld(thread)).toBe(true);
    expect(threadSoundsHeld(other)).toBe(false);

    end();
    expect(threadSoundsHeld(thread)).toBe(false);
  });

  it("skips priming speech when no installed voice is listed yet", async () => {
    const { beginDeviceConversation } = await load();
    synthesis.installVoices([voice("Google US English", "en-US", { localService: false })]);

    beginDeviceConversation(thread)();
    synthesis.installVoices([]);
    beginDeviceConversation(thread)();

    expect(audio.resumes).toBe(2);
    expect(synthesis.spoken).toHaveLength(0);
  });
});
