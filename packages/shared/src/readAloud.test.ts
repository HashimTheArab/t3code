import { describe, expect, it } from "vite-plus/test";
import { readAloudLead, readAloudText, splitReadAloudText } from "./readAloud.ts";

const phrases = { code: "Code omitted", hash: "a hash" };
const graphemes = (text: string) =>
  [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map(
    (part) => part.segment,
  );
const codePoints = (text: string) => [...text].length;

describe("readAloudText", () => {
  it("reads visible prose and identifiers without link targets", () => {
    const text =
      "# Findings\n\nUse **readAloud** and `message.id`. [Details](https://example.com/private).\n\nDone.";
    expect(readAloudText(text, phrases)).toBe(
      "Findings.\nUse readAloud and message.id. Details.\nDone.",
    );
    expect(readAloudText("![image](https://example.com/image)\n\n<!-- hidden -->", phrases)).toBe(
      "",
    );
    expect(readAloudText("Hello  \nworld.\n\n> First.\n>\n> Second.", phrases)).toBe(
      "Hello.\nworld.\nFirst.\nSecond.",
    );
  });

  it("ends every heading, list item and table row as its own sentence", () => {
    const text = [
      "## Next steps",
      "1. Run the tests\n2. Push the branch:\n   - check CI",
      "| File | Change |\n| --- | --- |\n| a.ts | Adds `x` |",
      "See (the docs)",
    ].join("\n\n");
    expect(readAloudText(text, phrases)).toBe(
      "Next steps.\nRun the tests.\nPush the branch:\ncheck CI.\nFile, Change.\na.ts, Adds x.\nSee (the docs).",
    );
  });

  it("speaks one code phrase per run of fenced code", () => {
    const text =
      "Before.\n\n```ts\nsecret();\n```\n\n```sh\nrm -rf x\n```\n\nMiddle.\n\n    indented();";
    expect(readAloudText(text, phrases)).toBe("Before.\nCode omitted.\nMiddle.\nCode omitted.");
  });

  it("shortens URLs, long paths and hashes", () => {
    const text = [
      "Open https://www.github.com/pingdotgg/t3code/pull/35910, or <http://user@localhost:3773/x>.",
      "Edit apps/web/src/components/ChatView.tsx:42 and C:\\Users\\me\\notes.txt, not src/a.ts.",
      "Commit 5ea1ef221748 (from `9659435d69c8d639f2400ce81903aa070e478ca0`) fixed it, not 1234567.",
      "Read and/or write to /usr/local/bin.",
      "詳細は https://example.com/docs。設定は変更しないでください。",
    ].join("\n\n");
    expect(readAloudText(text, phrases)).toBe(
      [
        "Open github.com, or localhost.",
        "Edit ChatView.tsx and notes.txt, not src/a.ts.",
        "Commit a hash (from a hash) fixed it, not 1234567.",
        "Read and/or write to bin.",
        "詳細は example.com。設定は変更しないでください。",
      ].join("\n"),
    );
  });

  it("adds no full stop after a sentence closed by a CJK bracket", () => {
    expect(readAloudText("「はい。」", phrases)).toBe("「はい。」");
  });

  it("never lets embedded speech commands through", () => {
    const output = readAloudText(
      "Say [[slnc 4000]] now, `[[rate 400]]`, \\[\\[volm 0]] and [[[inpt PHON]]].",
      phrases,
    );
    expect(output).not.toMatch(/\[\[|\]\]/);
    expect(output).toContain("slnc 4000");
  });
});

describe("readAloudLead", () => {
  it("takes the start of the first block within the sentence bound and leaves the rest", () => {
    expect(readAloudLead("# Title\n\nShort answer. Done.", phrases)).toEqual({
      lead: "Short answer. Done.",
      remainder: "",
    });
    expect(readAloudLead("One. Two.\n\nThree.\n\n- item", phrases)).toEqual({
      lead: "One. Two.",
      remainder: "Three.\nitem.",
    });
    expect(readAloudLead("Intro.\n\n- a\n- b\n\nAfter.", phrases)).toEqual({
      lead: "Intro.",
      remainder: "a.\nb.\nAfter.",
    });
    expect(readAloudLead("```sh\nnpm i\n```\n\nRun that, then restart.\n\nDone.", phrases)).toEqual(
      {
        lead: "Run that, then restart.",
        remainder: "Code omitted.\nDone.",
      },
    );
    expect(readAloudLead("| a | b |\n| - | - |\n| 1 | 2 |\n\n> Summary.", phrases)).toEqual({
      lead: "Summary.",
      remainder: "a, b.\n1, 2.",
    });
    expect(readAloudLead("## Steps\n\n- a\n- b", phrases)).toEqual({
      lead: "a.\nb.",
      remainder: "",
    });
  });

  it("cuts a long single paragraph inside the code-point bound", () => {
    const sentence = "This sentence has exactly fifty code points in it. ";
    const paragraph = sentence.repeat(18).trim();
    expect(codePoints(paragraph)).toBeGreaterThanOrEqual(900);
    const bySentences = readAloudLead(paragraph, phrases);
    expect(bySentences.lead).toBe(sentence.repeat(3).trim());
    expect(bySentences.remainder).toBe(sentence.repeat(15).trim());

    const long = `${"Long words ".repeat(26)}and it ended. `;
    const longParagraph = long.repeat(3).trim();
    expect(codePoints(longParagraph)).toBeGreaterThanOrEqual(899);
    const { lead, remainder } = readAloudLead(longParagraph, phrases);
    expect(codePoints(lead)).toBeLessThanOrEqual(600);
    expect(lead).toBe(long.repeat(2).trim());
    expect(`${lead} ${remainder}`).toBe(longParagraph);

    const run = "word ".repeat(180).trim();
    const words = readAloudLead(run, phrases);
    expect(codePoints(words.lead)).toBeLessThanOrEqual(600);
    expect(words.lead.endsWith("word")).toBe(true);
    expect(`${words.lead} ${words.remainder}`).toBe(`${run}.`);

    const emoji = "👩🏽‍💻".repeat(200);
    const graphemeCut = readAloudLead(emoji, phrases);
    expect(codePoints(graphemeCut.lead)).toBeLessThanOrEqual(600);
    expect(graphemes(graphemeCut.lead).every((part) => part === "👩🏽‍💻")).toBe(true);
    expect(graphemeCut.lead + graphemeCut.remainder).toBe(`${emoji}.`);
  });
});

describe("splitReadAloudText", () => {
  it("ends the first chunk at the first clause boundary", () => {
    expect(splitReadAloudText("Sure, I can do that. It takes a minute.", 100)).toEqual([
      "Sure,",
      "I can do that. It takes a minute.",
    ]);
    expect(splitReadAloudText("No clause here. Second one.", 100)).toEqual([
      "No clause here.",
      "Second one.",
    ]);
    expect(splitReadAloudText("はい、わかりました。次です。", 100)).toEqual([
      "はい、",
      "わかりました。次です。",
    ]);
  });

  it("splits at sentence boundaries without losing content or breaking a grapheme", () => {
    const text = "First sentence. " + "🙂".repeat(15) + " Tail. " + "👩🏽‍💻".repeat(12);
    const chunks = splitReadAloudText(text, 20);
    expect(chunks[0]).toBe("First sentence.");
    expect(chunks.every((chunk) => codePoints(chunk) <= 20)).toBe(true);
    expect(chunks.join("").replaceAll(" ", "")).toBe(text.replaceAll(" ", ""));
    expect(chunks.flatMap(graphemes).filter((part) => part.length > 2)).toEqual(
      Array.from({ length: 12 }, () => "👩🏽‍💻"),
    );
  });

  it("splits unspaced Japanese at sentence boundaries under the bound", () => {
    const sentence = "これは句読点で区切られた日本語の文です。";
    const text = sentence.repeat(100);
    expect(text.length).toBe(2000);
    const chunks = splitReadAloudText(text, 120);
    expect(chunks.every((chunk) => codePoints(chunk) <= 120 && chunk.endsWith("。"))).toBe(true);
    expect(chunks.join("")).toBe(text);
  });

  it("keeps a grapheme longer than the limit whole", () => {
    expect(splitReadAloudText("🙂", 1)).toEqual(["🙂"]);
    expect(splitReadAloudText("👩🏽‍💻a", 2)).toEqual(["👩🏽‍💻", "a"]);
    // Flag, keycap, combining accent, Hangul jamo, ZWJ family, tag flag, text-style emoji and
    // Devanagari conjuncts.
    for (const cluster of [
      "🇯🇵",
      "1\uFE0F\u20E3",
      "e\u0301",
      "\u1112\u1161\u11AB",
      "👨‍👩‍👧",
      "🏴󠁧󠁢󠁳󠁣󠁴󠁿",
      "\u263A\uFE0E",
      "\u0915\u094D\u0937",
      "\u0938\u094D\u0924\u094D\u0930",
    ]) {
      expect(graphemes(cluster)).toEqual([cluster]);
      expect(splitReadAloudText(cluster.repeat(5), 1)).toEqual(Array(5).fill(cluster));
    }
  });

  it("scans a long run of terminators once instead of from each of its marks", () => {
    const run = `${"!".repeat(100_000)}x`;
    expect(splitReadAloudText(run).join("")).toBe(run);
    expect(readAloudText(run, phrases)).toBe(`${run}.`);
  });

  it("rejects limits that are not positive integers", () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      expect(() => splitReadAloudText("text", limit)).toThrow(RangeError);
    }
  });
});
