export const REDACTED = "[redacted]";

export const TOKEN_PREFIX =
  /\b(?:sk-|sk_live_|pk_live_|rk_live_|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|xapp-|npm_|hf_|AIza|AKIA|ASIA)[A-Za-z0-9_-]{8,}/gu;
export const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu;
export const CREDENTIAL_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@\S+/giu;

/** Every match of `pattern`, overlapping ones too: one key's value can swallow the next key. */
function matchSpans(text: string, pattern: RegExp): Array<[number, number]> {
  const search = new RegExp(pattern);
  const spans: Array<[number, number]> = [];
  for (let match = search.exec(text); match !== null; match = search.exec(text)) {
    spans.push([match.index, match.index + match[0].length]);
    // A whole code point: inside a surrogate pair a `u` search rewinds to the same match.
    search.lastIndex = match.index + ((match[0].codePointAt(0) ?? 0) > 0xffff ? 2 : 1);
  }
  return spans;
}

/** Replaces the union of what the patterns match, so overlaps redact whole. */
export const redactAll = (text: string, patterns: ReadonlyArray<RegExp>) => {
  const spans = patterns
    .flatMap((pattern) => matchSpans(text, pattern))
    .sort(([a = 0], [b = 0]) => a - b);
  let result = "";
  let at = 0;
  for (const [start = 0, end = 0] of spans) {
    if (start < at) {
      at = Math.max(at, end);
      continue;
    }
    result += `${text.slice(at, start)}${REDACTED}`;
    at = end;
  }
  return result + text.slice(at);
};
