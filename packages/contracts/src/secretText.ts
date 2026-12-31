// How known secret values are replaced in text. Every redactor that holds the
// values themselves (Credential Vault, bounded runs, continuity) uses this one
// rule; pattern-based redaction is separate and unaffected.

export const REDACTED = "[redacted]";

/** From this length a value is replaced anywhere, even inside a word. A
 *  shorter one is replaced only where it stands alone: cutting it out of
 *  ordinary numbers and words garbles them and gives the value away. */
export const MIN_REDACT_ANYWHERE_LENGTH = 8;

/** Too short to hide reliably, blanks around it aside. The Credential Vault
 *  saves such a value all the same and only advises a longer one. Counts
 *  characters, not UTF-16 units. */
export const isSecretValueTooShort = (value: string): boolean => [...value.trim()].length < 4;

const WORD_BEFORE = /[\p{L}\p{M}\p{N}]$/u;
const WORD_AFTER = /^[\p{L}\p{M}\p{N}]/u;
// An escape may end in a letter or digit without being part of a word: `\n`,
// `\u000a` or `%20` in encoded text, and a terminal code such as `ESC[31m`,
// raw or itself written as an escape.
const ESCAPE_BEFORE =
  /(?:\\(?:[abefnrtv0]|u[0-9a-f]{4}|x[0-9a-f]{2}|[0-7]{3})|%[0-9a-f]{2}|(?:\x1b|\\u001b|\\x1b|\\033|\\e)(?:\[[0-?]*[ -/]*[@-~]|\([0-9A-Z]))$/i;
/** Enough text before a value to recognise an escape that ends there. */
const LOOK_BEHIND = 48;

const standsAlone = (text: string, start: number, end: number): boolean => {
  if (WORD_AFTER.test(text.slice(end, end + 2))) return false;
  const before = text.slice(Math.max(0, start - LOOK_BEHIND), start);
  return !WORD_BEFORE.test(before) || ESCAPE_BEFORE.test(before);
};

function redactStandalone(text: string, value: string): string {
  let out = "";
  let from = 0;
  for (let at = text.indexOf(value); at >= 0;) {
    const end = at + value.length;
    if (standsAlone(text, at, end)) {
      out += text.slice(from, at) + REDACTED;
      from = end;
      at = text.indexOf(value, end);
    } else {
      at = text.indexOf(value, at + 1);
    }
  }
  return out + text.slice(from);
}

/** Replace every known value, longest first so one value that contains
 *  another goes whole. */
export function redactSecretValues(text: string, values: Iterable<string>): string {
  const known = [...new Set(values)].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const value of known) {
    text = value.length >= MIN_REDACT_ANYWHERE_LENGTH
      ? text.split(value).join(REDACTED)
      : redactStandalone(text, value);
  }
  return text;
}
