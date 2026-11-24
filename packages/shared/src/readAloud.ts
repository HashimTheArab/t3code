import type { Root, RootContent } from "mdast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";

const parser = unified().use(remarkParse).use(remarkGfm);

// Already ends a sentence, allowing closing quotes or brackets after the punctuation.
const SENTENCE_END = /[.!?…:;。！？：；]["'”’)\]]*$/u;
const CLAUSE_END = /[,;:—](?=\s)|[、，；：](?!\p{M})/u;
// Hermes has no Intl.Segmenter (lint enforces it), so boundaries are portable approximations of
// UAX #29: a terminator before whitespace and a non-lowercase start, a CJK terminator, or a newline.
const SENTENCE_BREAK =
  /[.!?…‼⁇⁈⁉]+["'”’)\]」』）】]*\s+(?![\s\p{Ll}])|[。！？]+["'”’)\]」』）】]*\s*|\n\s*/gu;
// One grapheme: a regional-indicator pair, or a code point with its marks (variation selectors
// included), ZWNJ, Hangul jamo, emoji modifiers, tags and ZWJ-joined code points.
const GRAPHEME =
  /\r\n|[\u{1F1E6}-\u{1F1FF}]{2}|[^](?:\p{M}|\u200C|[\u1160-\u11FF]|[\u{1F3FB}-\u{1F3FF}]|[\u{E0020}-\u{E007F}]|\u200D[^])*/gu;
const TOKEN_PARTS = /^([("'“‘[<]*)(.*?)([)"'”’\]>.,;:!?…]*)$/su;
const URL_HOST = /^(?:https?:\/\/(?:[^@/?#\s]*@)?|www\.)([^/:?#\s]+)/i;
const HASH = /^(?=.*\d)(?=.*[a-f])[0-9a-f]{7,}$/i;
const ROOTED_PATH = /^(?:~|\.{1,2}|[a-z]:)?[\\/]/i;

/** Copy spoken in place of what should not be read verbatim; callers translate it. */
export interface ReadAloudPhrases {
  readonly code: string;
  readonly hash: string;
}

export interface ReadAloudLeadOptions {
  readonly maxSentences?: number;
  readonly maxCodePoints?: number;
}

type BlockKind = "prose" | "heading" | "other";

interface SpeakableBlock {
  readonly kind: BlockKind;
  readonly text: string;
}

function codePoints(text: string) {
  return text.length - (text.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)?.length ?? 0);
}

// Each sentence keeps its trailing whitespace, so the parts join back to `text`.
function splitSentences(text: string) {
  const parts: string[] = [];
  let start = 0;
  for (const match of text.matchAll(SENTENCE_BREAK)) {
    const end = match.index + match[0].length;
    if (end === start) continue;
    parts.push(text.slice(start, end));
    start = end;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

function shortenToken(token: string, phrases: ReadAloudPhrases) {
  const [, open = "", core = "", close = ""] = TOKEN_PARTS.exec(token) ?? [];
  const host = URL_HOST.exec(core)?.[1];
  if (host) return `${open}${host.replace(/^www\./i, "")}${close}`;
  if (HASH.test(core)) return `${open}${phrases.hash}${close}`;
  const segments = core.split(/[\\/]/).filter(Boolean);
  const last = segments.at(-1)?.replace(/(?::\d+)+$/, "");
  if (last && segments.length >= 3 && (ROOTED_PATH.test(core) || /\.[a-z0-9]+$/i.test(last))) {
    return `${open}${last}${close}`;
  }
  return token;
}

// macOS `say` runs `[[slnc]]`, `[[rate]]` and friends embedded in text.
function neutraliseCommands(text: string) {
  return text.replace(/\[{2,}/g, "[").replace(/\]{2,}/g, "]");
}

function speakableBlocks(markdown: string, phrases: ReadAloudPhrases) {
  const blocks: SpeakableBlock[] = [];
  let lines: string[] = [];
  let lastWasCode = false;
  const speak = (text: string) => {
    for (const line of text.split("\n")) {
      const sentence = neutraliseCommands(
        line
          .replace(/\s+/g, " ")
          .trim()
          .replace(/\S+/g, (token) => shortenToken(token, phrases)),
      );
      if (!sentence) continue;
      lines.push(SENTENCE_END.test(sentence) ? sentence : `${sentence}.`);
      lastWasCode = false;
    }
  };
  const inline = (node: RootContent): string => {
    if (node.type === "break") return "\n";
    if (node.type === "html" || node.type === "image" || node.type === "imageReference") return "";
    if ("children" in node) return node.children.map(inline).join("");
    return "value" in node ? node.value : "";
  };
  const block = (node: Root | RootContent) => {
    if (node.type === "paragraph" || node.type === "heading") speak(inline(node));
    else if (node.type === "tableRow")
      speak(
        node.children
          .map((cell) => inline(cell).trim())
          .filter(Boolean)
          .join(", "),
      );
    else if (node.type === "code") {
      if (!lastWasCode) speak(phrases.code);
      lastWasCode = true;
    } else if (node.type !== "html" && node.type !== "definition" && "children" in node)
      for (const child of node.children) block(child);
  };
  for (const child of parser.parse(markdown).children) {
    block(child);
    if (lines.length === 0) continue;
    const kind =
      child.type === "paragraph" ? "prose" : child.type === "heading" ? "heading" : "other";
    blocks.push({ kind, text: lines.join("\n") });
    lines = [];
  }
  return blocks;
}

/**
 * Plain text with one sentence per line. Fenced code becomes one `phrases.code` per run, URLs
 * their host, long paths their last segment and hex hashes `phrases.hash`.
 */
export function readAloudText(markdown: string, phrases: ReadAloudPhrases) {
  return speakableBlocks(markdown, phrases)
    .map((block) => block.text)
    .join("\n");
}

// End of the last whole word within `limit` code points, else of the last whole grapheme; a first
// grapheme longer than `limit` is kept whole.
function cutIndex(text: string, limit: number) {
  let at = 0;
  let word = 0;
  let points = 0;
  for (const { 0: grapheme, index } of text.matchAll(GRAPHEME)) {
    points += codePoints(grapheme);
    if (points > limit) return word || at || index + grapheme.length;
    at = index + grapheme.length;
    if (/^\s/u.test(grapheme)) word = at;
  }
  return text.length;
}

/**
 * Splits speakable text into the opening of what is spoken and the rest for Read more. The lead is
 * the first prose blocks within both bounds; leading headings are titles, so neither part has them.
 */
export function readAloudLead(
  markdown: string,
  phrases: ReadAloudPhrases,
  { maxSentences = 3, maxCodePoints = 600 }: ReadAloudLeadOptions = {},
) {
  const all = speakableBlocks(markdown, phrases);
  const firstBody = all.findIndex((block) => block.kind !== "heading");
  const blocks = firstBody === -1 ? all : all.slice(firstBody);
  const lead: string[] = [];
  let sentences = 0;
  let points = 0;
  for (const { kind, text } of blocks) {
    if (lead.length > 0 && kind !== "prose") break;
    const count = splitSentences(text).length;
    const size = codePoints(text) + (lead.length > 0 ? 1 : 0);
    if (sentences + count > maxSentences || points + size > maxCodePoints) break;
    lead.push(text);
    sentences += count;
    points += size;
  }
  const remainder = blocks.slice(lead.length).map((block) => block.text);
  const [first] = remainder;
  if (lead.length === 0 && first !== undefined) {
    let at = 0;
    let taken = 0;
    for (const segment of splitSentences(first)) {
      const end = at + segment.length;
      if (taken === maxSentences || codePoints(first.slice(0, end).trim()) > maxCodePoints) break;
      at = end;
      taken++;
    }
    if (at === 0) at = cutIndex(first, maxCodePoints);
    lead.push(first.slice(0, at).trim());
    remainder[0] = first.slice(at).trim();
  }
  return { lead: lead.join("\n"), remainder: remainder.filter(Boolean).join("\n") };
}

/**
 * Chunks of at most `limit` code points at sentence boundaries; only a single grapheme longer than
 * `limit` exceeds it. The first chunk ends at the first clause boundary so speech starts sooner.
 */
export function splitReadAloudText(text: string, limit = 3500) {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError(`limit must be a positive integer, got ${limit}`);
  }
  const units = splitSentences(text.trim());
  const first = units[0];
  const clause = first === undefined ? null : CLAUSE_END.exec(first);
  if (first !== undefined && clause) {
    const end = clause.index + clause[0].length;
    if (end < first.trimEnd().length) units.splice(0, 1, first.slice(0, end), first.slice(end));
  }
  const pieces: string[] = [];
  for (const unit of units) {
    let rest = unit;
    while (codePoints(rest.trim()) > limit) {
      const space = rest.length - rest.trimStart().length;
      const at = space + cutIndex(rest.slice(space), limit);
      pieces.push(rest.slice(0, at));
      rest = rest.slice(at);
    }
    pieces.push(rest);
  }
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    const chunk = current.trim();
    if (chunk) chunks.push(chunk);
    current = "";
  };
  pieces.forEach((piece, index) => {
    if (index === 1 || codePoints((current + piece).trim()) > limit) flush();
    current += piece;
  });
  flush();
  return chunks;
}
