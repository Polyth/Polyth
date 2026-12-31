// Output of a bounded run that carried Credential Vault values, as plain text
// with every known value redacted.
import { redactSecretValues } from "@polyth/contracts/secret-text";
import { partialEscapeLength, stripTerminalControls, terminalLogText, visibleRanges } from "@polyth/contracts/terminal-text";

/** Drop everything at the start of a truncated output that could be the rest
 *  of a value the cut went through: up to the first line break when that lies
 *  far enough in, else one character less than the longest value. Counted in
 *  visible characters, because escape codes stretch a value in the raw text. */
function dropCutValue(raw: string, own: readonly string[]): string {
  const longest = Math.max(0, ...own.map((value) => value.length));
  if (longest === 0) return raw;
  const start = partialEscapeLength(raw);
  const ranges = visibleRanges(raw.slice(start));
  const text = ranges.map(([from, to]) => raw.slice(start + from, start + to)).join("");
  let drop = longest - 1;
  const line = text.indexOf("\n") + 1;
  // A break that ends the output would leave nothing to show.
  if (line >= drop && line < text.length) drop = line;
  // Never cut through a whole value that follows: its tail would be left.
  const visible = [...new Set(own.map(stripTerminalControls))].filter(Boolean);
  for (let moved = true; moved;) {
    moved = false;
    for (const value of visible) {
      const at = text.indexOf(value, Math.max(0, drop - value.length + 1));
      if (at >= 0 && at < drop) { drop = at + value.length; moved = true; }
    }
  }
  for (const [from, to] of ranges) {
    if (drop < to - from) return raw.slice(start + from + drop);
    drop -= to - from;
  }
  return "";
}

/** Redact, clean, redact. The raw text goes first because cleaning may drop
 *  characters that belong to a value; the stripped text goes before rewritten
 *  lines are collapsed, so a value split by escape codes is whole when it is
 *  looked for. `redact` covers every value the Vault knows now; the run's own
 *  values are removed too, even if one was changed while it ran. `truncated`:
 *  the start of the output was cut off. */
export function secretRunOutput(
  raw: string,
  secureEnv: Readonly<Record<string, string>>,
  redact: (text: string) => string,
  truncated = false,
): string {
  // The bounded run reports CRLF as LF, so a multi-line value may differ.
  const own = [...new Set(Object.values(secureEnv).flatMap((value) => [value, value.replace(/\r\n/g, "\n")]))]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const all = (text: string): string => redactSecretValues(redact(text), own);
  const kept = truncated ? dropCutValue(raw, own) : raw;
  return terminalLogText(all(stripTerminalControls(all(kept))));
}
