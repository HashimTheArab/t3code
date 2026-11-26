import { describe, expect, it } from "vite-plus/test";
import {
  isCancelPhrase,
  isStopPhrase,
  isTranscriptionHallucination,
  PHRASES,
  screenTranscript,
} from "./voicePhrases.ts";

// A real short instruction in each language, and one that contains a cancel word.
const INSTRUCTIONS: Record<keyof typeof PHRASES, readonly [string, string]> = {
  de: ["Führ die Tests aus", "Nicht abbrechen, warte noch"],
  en: ["Run the tests", "Don't cancel that yet"],
  es: ["Ejecuta las pruebas", "No hace falta cancelar nada"],
  fr: ["Lance les tests", "Il ne faut pas annuler ça"],
  ja: ["テストを実行して", "まだキャンセルしないで"],
  ko: ["테스트 실행해 줘", "아직 취소하지 마"],
  pt: ["Roda os testes", "Não precisa cancelar ainda"],
  ru: ["Запусти тесты", "Не надо отмена пока"],
  sv: ["Kör testerna", "Du behöver inte avbryta"],
  zh: ["运行测试", "先不要取消"],
};

// Said to interrupt audio; sent as a steer they would be noise.
const STOP_AND_WAIT: Record<keyof typeof PHRASES, readonly [string, string]> = {
  de: ["Stopp!", "Warte."],
  en: ["Stop!", "Wait."],
  es: ["¡Para!", "Espera."],
  fr: ["Stop !", "Attends."],
  ja: ["ストップ", "待って"],
  ko: ["멈춰", "잠깐"],
  pt: ["Para!", "Espera."],
  ru: ["Стоп!", "Подожди."],
  sv: ["Stopp!", "Vänta."],
  zh: ["停！", "等等"],
};

describe.each(Object.keys(PHRASES) as Array<keyof typeof PHRASES>)("%s phrases", (language) => {
  const [instruction, containsCancel] = INSTRUCTIONS[language];
  const spoken = { transcript: language === "pt" ? "pt-BR" : language, ui: "en" };

  it("cancel only as a whole utterance, ignoring case, punctuation and spacing", () => {
    for (const phrase of [...PHRASES[language].cancel, ...PHRASES[language].stop]) {
      expect(isCancelPhrase(phrase)).toBe(true);
      expect(isCancelPhrase(` ${phrase.toUpperCase().replaceAll(" ", "")}! `)).toBe(true);
      expect(isCancelPhrase(`${phrase} ${instruction}`)).toBe(false);
      expect(isTranscriptionHallucination(phrase, spoken)).toBe(false);
    }
    for (const bare of STOP_AND_WAIT[language]) expect(isCancelPhrase(bare)).toBe(true);
    // Only a bare stop earns the hint that the composer's Stop stops the agent.
    for (const stop of PHRASES[language].stop) expect(isStopPhrase(stop)).toBe(true);
    expect(isStopPhrase(STOP_AND_WAIT[language][0])).toBe(true);
    expect(isStopPhrase(STOP_AND_WAIT[language][1])).toBe(false);
    expect(isStopPhrase(PHRASES[language].cancel[0])).toBe(false);
    expect(isCancelPhrase(containsCancel)).toBe(false);
    expect(isCancelPhrase(instruction)).toBe(false);
  });

  it("flag hallucinations only as a whole utterance", () => {
    for (const phrase of PHRASES[language].hallucinations) {
      expect(isTranscriptionHallucination(`${phrase}.`, spoken)).toBe(true);
      expect(isTranscriptionHallucination(`${instruction} ${phrase}`, spoken)).toBe(false);
    }
    expect(isTranscriptionHallucination(instruction, spoken)).toBe(false);
    expect(isTranscriptionHallucination(`[${instruction}]`, spoken)).toBe(false);
    expect(isTranscriptionHallucination(`(${instruction})`, spoken)).toBe(false);
  });
});

describe("phrase language", () => {
  it("cancels in every shipped language without knowing the transcript's language", () => {
    // A French speaker whose speech was translated to English, or detected under 'auto'.
    expect(isCancelPhrase("annule ça")).toBe(true);
    expect(isCancelPhrase("Do not send")).toBe(true);
    expect(isCancelPhrase("Do not send it.")).toBe(true);
    expect(isCancelPhrase("ＣＡＮＣＥＬ")).toBe(true);
    expect(isCancelPhrase("Cancelalo")).toBe(true);
    expect(isCancelPhrase("ｷｬﾝｾﾙ")).toBe(true);
  });

  it("drops hallucinations only from the transcript's own language when it is known", () => {
    const hallucination = (text: string, transcript: string, ui = "en") =>
      isTranscriptionHallucination(text, { transcript, ui });

    expect(hallucination("Silence !", "fr")).toBe(false);
    expect(hallucination("Silence.", "en-US")).toBe(true);
    expect(hallucination("Tack", "en", "sv")).toBe(false);
    expect(hallucination("Tack!", "sv-SE")).toBe(true);
    expect(hallucination("Thank you", "it")).toBe(false);
  });

  it("falls back to the UI language plus English under 'auto'", () => {
    const auto = (text: string, ui: string) =>
      isTranscriptionHallucination(text, { transcript: "auto", ui });

    expect(auto("Danke.", "de")).toBe(true);
    expect(auto("Thank you.", "de")).toBe(true);
    expect(auto("Merci.", "de")).toBe(false);
    expect(auto("Obrigado", "pt-BR")).toBe(true);
    expect(auto("Thank you.", "it")).toBe(true);
  });

  it("treats text with no words as a hallucination in any language", () => {
    for (const transcript of ["auto", "ja", "it"]) {
      const language = { transcript, ui: "en" };
      expect(isTranscriptionHallucination("♪ ♪", language)).toBe(true);
      expect(isTranscriptionHallucination("[BLANK_AUDIO]", language)).toBe(true);
      expect(isTranscriptionHallucination("(Musik) [Applause]", language)).toBe(true);
      expect(isTranscriptionHallucination("(No, use staging)", language)).toBe(false);
      expect(isTranscriptionHallucination("👍🏽 ❤️ 👨‍👩‍👧", language)).toBe(true);
    }
  });

  it("drops non-speech tags in every shipped language", () => {
    const tags: Record<keyof typeof PHRASES, string> = {
      de: "(Applaus) [Gelächter]",
      en: "[MUSIC PLAYING] (laughs)",
      es: "(Aplausos) [Risas]",
      fr: "[Rires] (Applaudissements)",
      ja: "(拍手) [笑い]",
      ko: "[음악] (박수)",
      pt: "[Risos] (Aplausos)",
      ru: "[Смех] (Аплодисменты)",
      sv: "(Applåder) [Skratt]",
      zh: "[掌声] (笑声)",
    };
    for (const [code, text] of Object.entries(tags)) {
      expect(isTranscriptionHallucination(text, { transcript: code, ui: "en" })).toBe(true);
      expect(isTranscriptionHallucination(text, { transcript: "auto", ui: "en" })).toBe(true);
    }
  });

  it("matches a hallucination left beside a non-speech tag", () => {
    const english = { transcript: "en", ui: "en" };
    expect(isTranscriptionHallucination("[BLANK_AUDIO] (Thank you)", english)).toBe(true);
    expect(isTranscriptionHallucination("[Music] Thanks for watching!", english)).toBe(true);
    expect(isTranscriptionHallucination("[Music] Run the tests", english)).toBe(false);
  });
});

it.each([
  { raw: "  /cancel ", language: null, text: "cancel", drop: "cancel-phrase" },
  { raw: "//deploy it", language: null, text: "deploy it", drop: null },
  { raw: " ?! ", language: null, text: "?!", drop: "empty" },
  { raw: "Thanks for watching.", language: null, text: "Thanks for watching.", drop: null },
  {
    raw: "Thanks for watching.",
    language: { transcript: "en", ui: "en" },
    text: "Thanks for watching.",
    drop: "hallucination",
  },
] as const)("screens $raw with language $language", ({ raw, language, text, drop }) => {
  expect(screenTranscript(raw, language)).toEqual({ text, drop });
});
