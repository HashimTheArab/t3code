import { cutAt } from "@t3tools/contracts";

import { CREDENTIAL_URL, JWT, REDACTED, redactAll, TOKEN_PREFIX } from "./secretShapes.ts";

// Text quoted to the voice front model: the client's state block and the server's project terms.
const FENCE = "````";
const SCAN_MARGIN = 1_024;

const SEND_MARKER = /<\s*\/?\s*send\s*\/?\s*>?/giu;
// What a cut can leave of a marker; the next text could complete it.
const PARTIAL_MARKER = /<\s*\/?\s*(?:s(?:e(?:n)?)?)?\s*$/iu;
const HEX_RUN = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/giu;
// A credential key's value, quoted, in inline code or bare, up to two line breaks after it; an
// unclosed quote runs to the end. `=>` and `==` are code, not assignments.
const SECRET_PAIR = new RegExp(
  String.raw`(?<=(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["'\x60]?[ \t]*(?:[:=](?![=>])))[ \t]*(?:\r?\n[ \t]*){0,2}(?:"(?:[^"\\]|\\[\s\S])*\\?(?:"|$)|'(?:[^'\\]|\\[\s\S])*\\?(?:'|$)|\x60[^\x60]*(?:\x60|$)|[^\s"'\x60,;]+)`,
  "giu",
);
// Basic credentials are short base64, so only an Authorization header marks them.
const AUTH_SCHEME =
  /(?<=\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}|(?<=\bauthorization["'\x60]?[ \t]*[:=][ \t]*["']?[ \t]*basic[ \t]+)[A-Za-z0-9+/=]{4,}/giu;
// `user:pass@host` without a scheme; the host needs a dot or port, so `npm:react@latest` stays.
const USER_PASS_HOST =
  /(?<![\w.%+-])[\w.%+-]+:[^\s/@:'"\x60]+(?=@[A-Za-z][\w-]*(?:(?:\.[\w-]+)+|:\d))/gu;
const LONG_RUN = /[A-Za-z0-9+/_=-]{32,}/gu;
const WORD = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+/gu;

// Random base64 averages under 3 letters per case-delimited word; identifiers and paths average
// over 4. Bare runs are ambiguous: about 1 in 600 random 24-64 byte tokens reads as words and stays.
function looksEncoded(run: string): boolean {
  if (!/[a-z]/u.test(run) || !/[A-Z]/u.test(run)) return false;
  let letters = 0;
  let words = 0;
  for (const [word] of run.matchAll(WORD)) {
    letters += word.length;
    words += 1;
  }
  return letters / words < 3.2;
}

const stripMarkers = (text: string) => {
  let current = text;
  for (let previous = ""; previous !== current;) {
    previous = current;
    current = current.replaceAll(SEND_MARKER, "");
  }
  return current;
};

export const redact = (text: string) =>
  redactAll(text, [
    CREDENTIAL_URL,
    USER_PASS_HOST,
    TOKEN_PREFIX,
    JWT,
    HEX_RUN,
    SECRET_PAIR,
    AUTH_SCHEME,
  ]).replaceAll(LONG_RUN, (run) => (looksEncoded(run) ? REDACTED : run));

/** Agent or user text made safe to quote: no send marker, no secret shape, at most `max` units. */
export function untrusted(
  text: string,
  max: number,
  flat: boolean,
): { text: string; cut: boolean } {
  let clean = text;
  let cut = false;
  const window = max + SCAN_MARGIN;
  if (clean.length > window) {
    cut = true;
    // Unquoted secret shapes hold no whitespace and an unclosed quote redacts to the end, so only
    // the token the window cut could match differently with the unseen rest.
    const kept = cutAt(clean, window);
    clean = /\s/u.test(clean[kept.length]!) ? kept : kept.replace(/\S*$/u, "");
  }
  clean = stripMarkers(clean);
  // Flattened first, so a key and its value on separate lines still read as a pair.
  if (flat) clean = clean.replace(/\s+/gu, " ").trim();
  clean = redact(clean);
  if (clean.length > max) {
    cut = true;
    clean = cutAt(clean, max);
  }
  return { text: clean.replace(PARTIAL_MARKER, "").replaceAll(/`{4,}/gu, "```"), cut };
}

export const fenced = (tag: string, body: ReadonlyArray<string>) => [
  `${FENCE}untrusted ${tag}`,
  ...body,
  FENCE,
];
