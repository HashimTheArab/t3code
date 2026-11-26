// Per transcript language, not UI catalog strings: the two can differ. Hallucinations are text
// speech-to-text models emit for silence or noise, mostly subtitle credits from training data.
export const PHRASES = {
  de: {
    cancel: [
      "abbrechen",
      "abbruch",
      "vergiss es",
      "vergiss das",
      "nicht senden",
      "nicht schicken",
      "nicht abschicken",
      "warte",
    ],
    stop: ["stopp"],
    hallucinations: [
      "danke",
      "vielen dank",
      "danke fürs zuschauen",
      "tschüss",
      "musik",
      "untertitel im auftrag des zdf",
      "untertitelung im auftrag des zdf",
      "untertitel der amara.org-community",
      "untertitel von stephanie geiges",
    ],
  },
  en: {
    cancel: [
      "cancel",
      "cancel that",
      "cancel it",
      "never mind",
      "don't send",
      "don't send it",
      "do not send",
      "do not send it",
      "scratch that",
      "wait",
    ],
    stop: ["stop"],
    hallucinations: [
      "you",
      "thank you",
      "thanks",
      "thanks for watching",
      "thank you for watching",
      "thank you so much for watching",
      "please subscribe",
      "bye",
      "bye bye",
      "so",
      "uh",
      "um",
      "hmm",
      "the end",
      "music",
      "applause",
      "silence",
      "blank audio",
      "subtitles by the amara.org community",
    ],
  },
  es: {
    cancel: [
      "cancelar",
      "cancela",
      "cancélalo",
      "olvídalo",
      "déjalo",
      "no lo envíes",
      "no enviar",
      "espera",
    ],
    stop: ["para", "alto"],
    hallucinations: [
      "gracias",
      "muchas gracias",
      "gracias por ver",
      "gracias por ver el video",
      "suscríbete",
      "música",
      "adiós",
      "subtítulos realizados por la comunidad de amara.org",
    ],
  },
  fr: {
    cancel: [
      "annuler",
      "annule",
      "annule ça",
      "laisse tomber",
      "oublie ça",
      "n'envoie pas",
      "ne l'envoie pas",
      "attends",
    ],
    stop: ["stop", "arrête"],
    hallucinations: [
      "merci",
      "merci beaucoup",
      "merci d'avoir regardé",
      "merci d'avoir regardé cette vidéo",
      "abonnez-vous",
      "musique",
      "au revoir",
      "sous-titres réalisés par la communauté d'amara.org",
    ],
  },
  ja: {
    cancel: [
      "キャンセル",
      "キャンセルして",
      "取り消し",
      "取り消して",
      "やめて",
      "やっぱりやめて",
      "送らないで",
      "送信しないで",
      "待って",
    ],
    stop: ["ストップ", "止めて"],
    hallucinations: [
      "ご視聴ありがとうございました",
      "ありがとうございました",
      "チャンネル登録よろしくお願いします",
      "おやすみなさい",
      "音楽",
    ],
  },
  ko: {
    cancel: ["취소", "취소해", "취소해 줘", "보내지 마", "됐어", "잠깐", "기다려"],
    stop: ["멈춰", "그만"],
    hallucinations: [
      "감사합니다",
      "시청해주셔서 감사합니다",
      "시청해 주셔서 감사합니다",
      "구독과 좋아요 부탁드립니다",
      "mbc 뉴스 이덕영입니다",
    ],
  },
  pt: {
    cancel: [
      "cancelar",
      "cancela",
      "esquece",
      "deixa pra lá",
      "deixa para lá",
      "não envia",
      "não envie",
      "não manda",
      "espera",
      "espere",
    ],
    stop: ["para", "pare"],
    hallucinations: [
      "obrigado",
      "obrigada",
      "obrigado por assistir",
      "inscreva-se",
      "música",
      "tchau",
      "legendas pela comunidade amara.org",
    ],
  },
  ru: {
    cancel: [
      "отмена",
      "отменить",
      "отмени",
      "отбой",
      "не отправляй",
      "забудь",
      "неважно",
      "подожди",
    ],
    stop: ["стоп"],
    hallucinations: [
      "спасибо",
      "спасибо за просмотр",
      "продолжение следует",
      "музыка",
      "субтитры сделал dimatorzok",
      "субтитры создавал dimatorzok",
      "редактор субтитров а.синецкая корректор а.егорова",
    ],
  },
  sv: {
    cancel: ["avbryt", "ångra", "glöm det", "skicka inte", "strunta i det", "vänta"],
    stop: ["stopp"],
    hallucinations: [
      "tack",
      "tack för att du tittade",
      "tack för att ni tittade",
      "musik",
      "svensktextning.nu",
      "undertexter från amara.org-gemenskapen",
    ],
  },
  zh: {
    cancel: [
      "取消",
      "算了",
      "别发",
      "别发了",
      "不要发",
      "不要发送",
      "撤销",
      "別發",
      "不要發",
      "撤銷",
      "等等",
      "等一下",
    ],
    stop: ["停", "停下"],
    hallucinations: [
      "谢谢",
      "谢谢观看",
      "感谢观看",
      "谢谢大家",
      "字幕由amara.org社区提供",
      "謝謝觀看",
      "字幕由amara.org社區提供",
      "请不吝点赞 订阅 转发 打赏支持明镜与点点栏目",
    ],
  },
} as const;

// Case, spacing, punctuation, accents, invisible joiners and full-width forms do not count;
// spacing varies most in Korean, Japanese and Chinese transcripts.
function normalizePhrase(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\p{M}\p{Cf}\p{P}\p{S}\s]+/gu, "");
}

const phraseSet = (phrases: ReadonlyArray<string>) => new Set(phrases.map(normalizePhrase));
// Cancel phrases are short commands that are not ordinary words elsewhere, so every language
// applies and a translated or auto-detected transcript still cancels.
const CANCEL = phraseSet(
  Object.values(PHRASES).flatMap((entry) => [...entry.cancel, ...entry.stop]),
);
// Said alone, a stop may have been meant for the agent.
const STOP = phraseSet(Object.values(PHRASES).flatMap((entry) => entry.stop));
const HALLUCINATIONS = new Map(
  Object.entries(PHRASES).map(([language, entry]) => [language, phraseSet(entry.hallucinations)]),
);

// Engines tag non-speech as [BLANK_AUDIO] or (music) in the transcript's language; any other
// bracketed text may be speech.
const NON_SPEECH_TAGS = phraseSet([
  "blank audio",
  "no speech",
  "silence",
  "music",
  "music playing",
  "applause",
  "laughter",
  "laughs",
  "inaudible",
  "noise",
  "background noise",
  "musik",
  "applaus",
  "gelächter",
  "lachen",
  "stille",
  "música",
  "aplausos",
  "risas",
  "risos",
  "silencio",
  "silêncio",
  "musique",
  "applaudissements",
  "rires",
  "音楽",
  "拍手",
  "笑い",
  "笑",
  "無音",
  "음악",
  "박수",
  "웃음",
  "침묵",
  "музыка",
  "аплодисменты",
  "смех",
  "тишина",
  "applåder",
  "skratt",
  "tystnad",
  "音乐",
  "音樂",
  "掌声",
  "掌聲",
  "笑声",
  "笑聲",
  "静音",
  "靜音",
]);

const primarySubtag = (tag: string) => tag.trim().toLowerCase().split(/[-_]/)[0]!;

/** Whether the whole utterance is a cancel phrase, or a bare stop or wait said to interrupt audio. */
export function isCancelPhrase(transcript: string): boolean {
  return CANCEL.has(normalizePhrase(transcript));
}

/** Whether the whole utterance is a bare stop, in any language. */
export function isStopPhrase(transcript: string): boolean {
  return STOP.has(normalizePhrase(transcript));
}

export interface TranscriptLanguage {
  readonly transcript: string; // BCP 47 tag of the transcript (English when translated), or "auto"
  readonly ui: string; // the active catalog locale
}

/**
 * Whether the whole utterance is phantom text from silence or noise, or has no words. Only the
 * transcript's own language applies (UI plus English under "auto"): these are words elsewhere.
 */
export function isTranscriptionHallucination(
  transcript: string,
  language: TranscriptLanguage,
): boolean {
  const phrase = normalizePhrase(
    transcript.replace(/\[([^\]]*)\]|\(([^)]*)\)/g, (tag, square, round) =>
      NON_SPEECH_TAGS.has(normalizePhrase(square ?? round)) ? "" : tag,
    ),
  );
  if (phrase === "") return true;
  const languages =
    language.transcript === "auto"
      ? [primarySubtag(language.ui), "en"]
      : [primarySubtag(language.transcript)];
  return languages.some((code) => HALLUCINATIONS.get(code)?.has(phrase) === true);
}

export type TranscriptDrop = "empty" | "cancel-phrase" | "hallucination";

/**
 * The transcript as it is sent, without leading slashes so speech never runs a command, and why
 * it is dropped instead. A null `language` skips the hallucination check (held capture).
 */
export function screenTranscript(
  raw: string,
  language: TranscriptLanguage | null,
): { readonly text: string; readonly drop: TranscriptDrop | null } {
  const text = raw.trim().replace(/^\/+/, "").trim();
  const drop = !/[\p{L}\p{N}]/u.test(text)
    ? "empty"
    : isCancelPhrase(text)
      ? "cancel-phrase"
      : language !== null && isTranscriptionHallucination(text, language)
        ? "hallucination"
        : null;
  return { text, drop };
}
