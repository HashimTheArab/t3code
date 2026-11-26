import type { Root, RootContent } from "mdast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { remarkEndAutolinksAtScriptPunctuation } from "./markdownScriptPunctuation.ts";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkEndAutolinksAtScriptPunctuation);

// Closing quotes or brackets that may follow a sentence's punctuation.
const CLOSERS = "[\"'”’)\\]」』）】]*";
const SENTENCE_END = new RegExp(`[.!?…:;。！？：；]${CLOSERS}$`, "u");
const CLAUSE_END = /[,;:—](?=\s)|[、，；：](?!\p{M})/u;
// Hermes has no Intl.Segmenter (lint enforces it), so boundaries are portable approximations of
// UAX #29: a terminator before whitespace and a non-lowercase start, a CJK terminator, or a newline.
// A run of terminators is only tried from its start, which keeps long runs linear.
const SENTENCE_BREAK = new RegExp(
  `(?<![.!?…‼⁇⁈⁉])[.!?…‼⁇⁈⁉]+${CLOSERS}\\s+(?![\\s\\p{Ll}])|[。！？]+${CLOSERS}\\s*|\\n\\s*`,
  "gu",
);
// One grapheme: a regional-indicator pair, or a code point with its marks (variation selectors
// included), ZWNJ, Hangul jamo, emoji modifiers, tags, ZWJ-joined code points and the consonants a
// virama joins in Devanagari, Bengali, Gujarati, Oriya, Telugu and Malayalam (UAX #29 GB9c).
const GRAPHEME =
  /\r\n|[\u{1F1E6}-\u{1F1FF}]{2}|[^](?:[\u094D\u09CD\u0ACD\u0B4D\u0C4D\u0D4D][\p{M}\u200D]*[\u0915-\u0939\u0958-\u095F\u0978-\u097F\u0995-\u09B9\u09DC-\u09DF\u09F0\u09F1\u0A95-\u0AB9\u0AF9\u0B15-\u0B39\u0B5C-\u0B5F\u0B71\u0C15-\u0C39\u0C58-\u0C5A\u0D15-\u0D3A]|\p{M}|\u200C|[\u1160-\u11FF]|[\u{1F3FB}-\u{1F3FF}]|[\u{E0020}-\u{E007F}]|\u200D[^])*/gu;
const TOKEN_OPEN = /^[("'“‘[<]*/u;
const TOKEN_CLOSE = new Set(")\"'”’]>.,;:!?…");
const URL_HOST = /^(?:https?:\/\/(?:[^@/?#\s]*@)?|www\.)([^/:?#\s]+)/i;
const HASH = /^(?=.*\d)(?=.*[a-f])[0-9a-f]{7,}$/i;
const ROOTED_PATH = /^(?:~|\.{1,2}|[a-z]:)?[\\/]/i;

/** Copy spoken in place of what should not be read verbatim; callers translate it. */
export interface ReadAloudPhrases {
  readonly code: string;
  readonly hash: string;
}

const LEAD_SENTENCES = 3;
const LEAD_CODE_POINTS = 600;

interface SpeakableBlock {
  readonly heading: boolean;
  readonly prose: boolean;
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
  const open = TOKEN_OPEN.exec(token)?.[0] ?? "";
  let end = token.length;
  while (end > open.length && TOKEN_CLOSE.has(token.charAt(end - 1))) end--;
  const core = token.slice(open.length, end);
  const close = token.slice(end);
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

// One sentence per line. Fenced code becomes one `phrases.code` per run, URLs their host, long
// paths their last segment and hex hashes `phrases.hash`.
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
    // A bare URL is shortened before it joins its neighbours, which may follow it without a space.
    if (node.type === "link" && node.children.length === 1) {
      const [label] = node.children;
      if (label?.type === "text" && [label.value, `http://${label.value}`].includes(node.url)) {
        return shortenToken(label.value, phrases);
      }
    }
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
  const tree = parser.runSync(parser.parse(markdown), markdown);
  for (const child of tree.children) {
    block(child);
    if (lines.length === 0) continue;
    blocks.push({
      heading: child.type === "heading",
      prose: child.type === "paragraph" || child.type === "blockquote",
      text: lines.join("\n"),
    });
    lines = [];
  }
  return blocks;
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
 * the start of the first prose block within both bounds, else of the first block that is not a
 * heading. Earlier blocks, such as an opening command, go to the remainder; earlier headings are
 * titles, so neither has them.
 */
export function readAloudLead(markdown: string, phrases: ReadAloudPhrases) {
  const blocks = speakableBlocks(markdown, phrases);
  const prose = blocks.findIndex((block) => block.prose);
  const start = Math.max(0, prose >= 0 ? prose : blocks.findIndex((block) => !block.heading));
  const [first = "", ...rest] = [
    ...blocks.slice(start, start + 1),
    ...blocks.slice(0, start).filter((block) => !block.heading),
    ...blocks.slice(start + 1),
  ].map((block) => block.text);
  let at = 0;
  let taken = 0;
  for (const segment of splitSentences(first)) {
    const end = at + segment.length;
    if (taken === LEAD_SENTENCES || codePoints(first.slice(0, end).trim()) > LEAD_CODE_POINTS)
      break;
    at = end;
    taken++;
  }
  if (at === 0) at = cutIndex(first, LEAD_CODE_POINTS);
  return {
    lead: first.slice(0, at).trim(),
    remainder: [first.slice(at).trim(), ...rest].filter(Boolean).join("\n"),
  };
}

/**
 * The next unit of streamed plain text after `from`: its end offset and its speakable text, or null
 * while none is complete. A boundary counts once text follows it, or at `final`; like
 * `splitReadAloudText`, the first unit ends at a clause boundary.
 */
export function nextSpeechClause(
  text: string,
  from: number,
  final: boolean,
): { readonly end: number; readonly speech: string } | null {
  const rest = text.slice(from);
  const offset = rest.length - rest.trimStart().length;
  if (offset === rest.length) return null;
  const sentence = rest.slice(offset).matchAll(SENTENCE_BREAK).next().value;
  const after = sentence && offset + sentence.index + sentence[0].length;
  let end = after !== undefined && after < rest.length ? after : null;
  if (from === 0) {
    const clause = CLAUSE_END.exec(rest.slice(offset));
    const at = clause && offset + clause.index + clause[0].length;
    if (
      at !== null &&
      at < rest.length &&
      (end === null || at < rest.slice(0, end).trimEnd().length)
    )
      end = at;
  }
  if (end === null && final) end = rest.length;
  if (end === null) return null;
  const speech = neutraliseCommands(rest.slice(0, end).replace(/\s+/g, " ").trim());
  return { end: from + end, speech };
}

/**
 * Chunks of at most `limit` code points at sentence boundaries; only a single grapheme longer than
 * `limit` exceeds it. The first chunk ends at the first clause boundary so speech starts sooner.
 */
export function splitReadAloudText(text: string, limit = 3500) {
  const units = splitSentences(text.trim());
  const [first = ""] = units;
  const clause = CLAUSE_END.exec(first);
  if (clause) {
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
