/** Redaction applied when a client diagnostic event is recorded, before it
 *  reaches the ring, so every reader of the diagnostics seam sees clean data.
 *  Pattern-based and conservative: it removes what looks like a secret or a
 *  person's name in a path, and caps sizes. It cannot recognise every piece
 *  of private data; that residual risk is why the forwarding package is
 *  owner-only, time-limited and visible (see the device-debug design). */
import type { ClientDiagnosticValue } from "@polyth/web-sdk";

const TEXT_MAX = 1024;
const MESSAGE_MAX = 300;
const STACK_FRAMES = 20;
const CUT = "…[cut]";
const REDACTED = "[redacted]";

const HOME_POSIX = /\/(?:home|Users)\/[^/\s:'"()<>]+/g;
const HOME_WINDOWS = /[A-Za-z]:\\Users\\[^\\\s:'"()<>]+/g;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_PARAM = /\b(token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|passwd|auth|sig|signature|ticket)=([^&\s"'#]+)/gi;
const PREFIXED_TOKEN = /\b(?:pwc_[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abpr]-[A-Za-z0-9-]{10,})/g;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const LONG_HEX = /\b[0-9a-fA-F]{32,}\b/g;
// No "-" in the class: hyphenated ids (UUIDs, `session-<uuid>`) must survive.
const LONG_BASE64 = /[A-Za-z0-9+/_]{40,}={0,2}/g;
const LONG_QUOTED = /"[^"\n]{33,}"|'[^'\n]{33,}'|`[^`\n]{33,}`/g;

function base64Like(run: string): string {
  // A path is a run of short segments; a token is one long segment.
  const longest = run.split("/").reduce((max, part) => Math.max(max, part.length), 0);
  if (longest < 40) return run;
  return /\d/.test(run) && /[A-Za-z]/.test(run) ? REDACTED : run;
}

function cap(value: string, max: number): string {
  return value.length > max ? value.slice(0, Math.max(0, max - CUT.length)) + CUT : value;
}

export function redactText(value: string, max: number = TEXT_MAX): string {
  const clean = value
    .replace(HOME_POSIX, "~")
    .replace(HOME_WINDOWS, "~")
    .replace(AUTH_SCHEME, `$1 ${REDACTED}`)
    .replace(SECRET_PARAM, `$1=${REDACTED}`)
    .replace(PREFIXED_TOKEN, REDACTED)
    .replace(JWT, REDACTED)
    .replace(LONG_HEX, REDACTED)
    .replace(LONG_BASE64, base64Like);
  return cap(clean, max);
}

/** Origin and path only: the query and fragment are where tokens live. */
export function redactUrl(value: string): string {
  const end = value.search(/[?#]/);
  return redactText(end < 0 ? value : value.slice(0, end));
}

export function redactStack(stack: string): string {
  return stack.split("\n").slice(0, STACK_FRAMES).map((line) => redactText(line)).join("\n");
}

/** Console and error text: shorter, and long quoted strings (which may echo
 *  user content, a response body or a draft) are hidden. */
export function redactMessage(value: string): string {
  return redactText(value.replace(LONG_QUOTED, '"[text]"'), MESSAGE_MAX);
}

export function redactData(data: Readonly<Record<string, unknown>>): Record<string, ClientDiagnosticValue> {
  const out: Record<string, ClientDiagnosticValue> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "string") out[key] = redactText(value);
    else if (typeof value === "number") out[key] = Number.isFinite(value) ? value : null;
    else if (typeof value === "boolean" || value === null) out[key] = value;
  }
  return out;
}
