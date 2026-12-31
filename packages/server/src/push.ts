// Web push: VAPID (RFC 8292) + aes128gcm payload encryption (RFC 8291),
// all node:crypto — no push libraries. Keys are generated once into the data
// dir; subscriptions persist beside them; payloads reuse the same allowlisted
// template semantics the in-page notifier ships (bounded, control-stripped).
import {
  createCipheriv, createECDH, createPrivateKey, generateKeyPairSync,
  hkdfSync, randomBytes, sign as cryptoSign,
  type JsonWebKey as CryptoJwk,
} from "node:crypto";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteSync } from "@polyth/plugins";
import type { JsonObject, NotificationKind, RateLimitRetry, SessionEvent, SessionProjection } from "@polyth/contracts";
import { maySayNothing } from "@polyth/session";
import type { NotificationAccount } from "./notifications.ts";

// ---- base64url helpers ---------------------------------------------------------

export const b64u = (buf: Buffer | Uint8Array): string => Buffer.from(buf).toString("base64url");
export const b64uDecode = (s: string): Buffer => Buffer.from(s, "base64url");

// ---- payload encryption (RFC 8291, aes128gcm) -----------------------------------

const uint32BE = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

/** Encrypt one push message for a subscription's (p256dh, auth) pair.
 *  Returns the full aes128gcm body: header ‖ ciphertext ‖ tag. */
export function encryptWebPush(p256dhB64: string, authB64: string, plaintext: Buffer): Buffer {
  const uaPublic = b64uDecode(p256dhB64);
  const authSecret = b64uDecode(authB64);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error("p256dh must be an uncompressed P-256 point");
  if (authSecret.length !== 16) throw new Error("auth must be 16 bytes");

  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(uaPublic);

  const prkInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", sharedSecret, authSecret, prkInfo, 32));
  const salt = randomBytes(16);
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  // 0x02 marks the (only) record's end per RFC 8188/8291.
  const sealed = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.concat([salt, uint32BE(4096), Buffer.from([asPublic.length]), asPublic]);
  return Buffer.concat([header, sealed]);
}

// ---- VAPID (RFC 8292) --------------------------------------------------------------

interface VapidKeys {
  /** base64url uncompressed P-256 point — the applicationServerKey. */
  publicKey: string;
  privateJwk: CryptoJwk;
}

export function generateVapidKeys(): VapidKeys {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" }) as CryptoJwk;
  const point = Buffer.concat([Buffer.from([4]), b64uDecode(jwk.x!), b64uDecode(jwk.y!)]);
  return { publicKey: b64u(point), privateJwk: jwk };
}

/** `Authorization: vapid t=<ES256 JWT>, k=<publicKey>` for one push origin. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, contact: string, now = Date.now): string {
  const head = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64u(Buffer.from(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now() / 1000) + 12 * 3600,
    sub: contact,
  })));
  const data = `${head}.${payload}`;
  const key = createPrivateKey({ key: keys.privateJwk, format: "jwk" });
  const sig = cryptoSign("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${data}.${b64u(sig)}, k=${keys.publicKey}`;
}

// ---- template payloads --------------------------------------------------------------

export type PushKind = NotificationKind;

const STATUS_TEXT: Record<PushKind, string> = {
  completed: "finished",
  failed: "failed",
  question: "has a question for you",
  permission: "needs a permission decision",
  subagent: "delegated agent finished",
  mention: "mentioned you",
  message: "posted a message",
  reminder: "reminder",
};

const MAX_VAR_CHARS = 80;
const MAX_BODY_CHARS = 200;

/** Bounded content walk for a notification body: at most this many keyset
 *  pages of the store's newest-events window, all within one turn. */
const CONTENT_PAGES = 4;

// NTF-01: same secret redaction as the in-page formatter — payloads persist in
// the notification centre now, so a secret-shaped session title must never
// reach the inbox file, the WS envelope, or a push endpoint.
const SECRET_PATTERNS: RegExp[] = [
  /\b(sk|pk|rk|ghp|gho|ghu|ghs|xoxb|xoxp|AKIA)[A-Za-z0-9_-]{12,}\b/g,
  // whole header line: "authorization: Bearer x" must not leave the token behind
  /\b(authorization|proxy-authorization)\s*[:=][^\n]+/gi,
  /\b(api[_-]?key|token|secret|password|passwd)\s*[:=]\s*\S+/gi,
  /\bbearer\s+[a-z0-9._~+/=-]{8,}/gi,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
];

function redactPushText(text: string): string {
  let out = text;
  for (const p of SECRET_PATTERNS) out = out.replace(p, "[redacted]");
  return out;
}

// Same allowlisted-variable semantics as the in-page notifier: unknown {vars}
// stay literal, values are control-stripped, redacted, and capped.
const clip = (raw: string, cap: number): string => {
  // eslint-disable-next-line no-control-regex
  const clean = redactPushText(raw.replace(/[\u0000-\u001f\u007f]/g, " "));
  return clean.length > cap ? `${clean.slice(0, cap)}…` : clean;
};

// ---- plain-text excerpts --------------------------------------------------------------

const EXCERPT_INPUT_CHARS = 8000;

/** HTML-ish tags dropped until none is left: one pass can join the halves
 *  around a removed tag into a new one ("<scr<b>ipt>"). */
function withoutTags(text: string): string {
  let out = text;
  for (let previous = ""; previous !== out;) {
    previous = out;
    out = out.replace(/<\/?[a-zA-Z][^>]*>/g, "");
  }
  return out;
}

/** A markdown link reduced to its label, in one pass over the text:
 *  `![label](…)` and `[label](…)` (start `![` or `[`, target `(`…`)`) and
 *  `[label][ref]` (target `[`…`]`, label not empty). Same result as
 *  `/\[([^\]]*)\]\([^)]*\)/g` → `$1` and its two siblings, which rescanned
 *  to the next `]` from every `[` and so were quadratic on a run of them. */
function unwrapLinks(text: string, start: "[" | "![", open: "(" | "[", close: ")" | "]", emptyLabel: boolean): string {
  let out = "";
  let at = 0;
  for (let from = 0; ;) {
    const begin = text.indexOf(start, from);
    if (begin < 0) break;
    const labelStart = begin + start.length;
    const labelEnd = text.indexOf("]", labelStart);
    if (labelEnd < 0) break;
    // Every start before this `]` ends its label at it, so none of them links.
    if ((!emptyLabel && labelEnd === labelStart) || text[labelEnd + 1] !== open) {
      from = labelEnd + 1;
      continue;
    }
    const end = text.indexOf(close, labelEnd + 2);
    if (end < 0) break;
    out += text.slice(at, begin) + text.slice(labelStart, labelEnd);
    at = from = end + 1;
  }
  return at === 0 ? text : out + text.slice(at);
}

/** Plain-text excerpt of a markdown reply for a notification body: fenced
 *  blocks (including ```ui / ```page) are dropped, markdown syntax is reduced
 *  to its text, whitespace collapses, secret-shaped text is redacted, and the
 *  result is at most `cap` chars (ellipsis included) cut on a word boundary.
 *  Intra-word underscores (`user_id`) are never treated as emphasis. Never throws. */
export function plainTextExcerpt(raw: unknown, cap = MAX_BODY_CHARS): string {
  try {
    if (typeof raw !== "string" || cap < 2) return "";
    const lines: string[] = [];
    let fence: string | null = null;
    for (const line of raw.slice(0, EXCERPT_INPUT_CHARS).replace(/\r\n?/g, "\n").split("\n")) {
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (open && open[1]![0] === fence[0] && open[1]!.length >= fence.length) fence = null;
        continue;
      }
      if (open) { fence = open[1]!; continue; }
      if (/^\s*([-*_]\s*){3,}$/.test(line)) continue;
      if (line.includes("|") && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) continue;
      let text = line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*(>\s?)+/, "")
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
      if (/^\s*\|.*\|\s*$/.test(text) || (text.match(/\|/g)?.length ?? 0) >= 2) {
        text = text.split("|").map((cell) => cell.trim()).filter(Boolean).join(", ");
      }
      lines.push(text);
    }
    const joined = lines.join(" ");
    const unlinked = unwrapLinks(unwrapLinks(unwrapLinks(joined, "![", "(", ")", true), "[", "(", ")", true), "[", "[", "]", false);
    const flat = withoutTags(unlinked.replace(/<(https?:\/\/[^>\s]+)>/g, "$1"))
      .replace(/`+([^`]*)`+/g, "$1")
      .replace(/\*\*+([^*]+?)\*\*+/g, "$1")
      .replace(/(?<![\w*])\*(?!\s)([^*]+?)(?<!\s)\*(?![\w*])/g, "$1")
      .replace(/(?<![A-Za-z0-9_])__+([^_]+?)__+(?![A-Za-z0-9_])/g, "$1")
      .replace(/(?<![A-Za-z0-9_])_(?!\s)([^_]+?)(?<!\s)_(?![A-Za-z0-9_])/g, "$1")
      .replace(/~~([^~]+?)~~/g, "$1");
    // Dropping markdown markers can join the halves around them into a new tag ("<**b>"), so strip again.
    // eslint-disable-next-line no-control-regex
    const clean = redactPushText(withoutTags(flat.replace(/[\u0000-\u001f\u007f]/g, " "))).replace(/\s+/g, " ").trim();
    if (clean.length <= cap) return clean;
    const room = clean.slice(0, cap - 1);
    const space = room.lastIndexOf(" ");
    const cut = space >= (cap - 1) * 0.6 ? room.slice(0, space) : room;
    return `${cut.replace(/[\s,;:.\-–—]+$/, "")}…`;
  } catch {
    return "";
  }
}

const eventText = (event: SessionEvent, key: string): string | undefined => {
  const value = (event.data as JsonObject | undefined)?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
};

/** The agent's closing reply of the newest turn found in a bounded event tail:
 *  the last non-blank `assistant/message` after the newest `turn/started`. */
function finalReplyFromTail(tail: readonly SessionEvent[]): { text: string; seq: number } | undefined {
  for (let i = tail.length - 1; i >= 0; i--) {
    const event = tail[i]!;
    if (event.type === "turn/started") return undefined;
    if (event.type === "assistant/message") {
      const text = eventText(event, "text");
      if (text) return { text, seq: event.seq };
    }
  }
  return undefined;
}

/** The newest `turn/stopped` in the tail. */
function turnStoppedFromTail(tail: readonly SessionEvent[]): SessionEvent | undefined {
  for (let i = tail.length - 1; i >= 0; i--) {
    if (tail[i]!.type === "turn/stopped") return tail[i]!;
  }
  return undefined;
}

/** A stopped turn that says its provider window is used up: account-wide, so
 *  every chat on that account meets it at once. Only text that speaks about a
 *  limit/quota, never a single refused request or an overload blip. */
const LIMIT_STOP_TEXT = /\b(?:hit|reached|exceeded|exhausted|out of)\b[^.]{0,48}\b(?:limits?|quota|credits?)\b|\b(?:usage|rate)[\s-]?limit\b|\btoo many requests\b|\b429\b/i;

/** How long a limit notice with no stated reset keeps other chats quiet. */
const LIMIT_NOTICE_TTL_MS = 30 * 60_000;

/** The identity of one exhausted provider limit an account meets across chats.
 *  Chats stopping on the same window share `key`, so the person is told once:
 *  the provider + harness + reset minute when the stop carries a retry hint,
 *  otherwise the provider's own words. Absent for anything that is not an
 *  exhausted limit. */
export function limitEpisode(
  stop: JsonObject | undefined,
  error: string | undefined,
  harnessId?: string,
  now = Date.now(),
): { key: string; until: number } | undefined {
  const retry = stop?.retry && typeof stop.retry === "object" && !Array.isArray(stop.retry)
    ? stop.retry as unknown as RateLimitRetry : undefined;
  const code = typeof stop?.code === "string" ? stop.code : undefined;
  const text = typeof error === "string" && error.trim() !== "" ? error : undefined;
  // The adapter's classification wins: "overloaded" and a refused single
  // request are not an exhausted window, whatever the prose says.
  const limit = retry?.scope
    ? retry.scope === "rate" || retry.scope === "quota"
    : code
      ? code === "rate-limited" || code === "quota-exhausted"
      : text !== undefined && LIMIT_STOP_TEXT.test(text);
  if (!limit) return undefined;
  const harness = harnessId ?? "";
  const provider = retry?.provider ?? "provider";
  const reset = retry?.resetAt ?? retry?.resumeAt;
  if (reset !== undefined && Number.isFinite(reset)) {
    return {
      // One window is one episode: the reset minute absorbs per-message jitter.
      key: `limit:${harness}:${provider}:${Math.floor(reset / 60_000)}`,
      until: Math.max(reset, now) + 5 * 60_000,
    };
  }
  if (!text) return undefined;
  return {
    key: `limit:${harness}:${provider}:${text.toLowerCase().replace(/\s+/g, " ").trim()}`,
    until: now + LIMIT_NOTICE_TTL_MS,
  };
}

/** Remembers which limit episodes one recipient was already told about, so a
 *  second chat stopping on the same limit adds neither an inbox row nor a push.
 *  Keyed by the recipient (`userId`+`spaceId`), never globally: two people's
 *  provider accounts are separate even when they share a Space. */
export function createLimitAnnouncements(now: () => number = Date.now): {
  announced(audience: string, episode: string): boolean;
  remember(audience: string, episode: string, until?: number): void;
  /** Give the claim back when the notice could not be published, so a later
   *  chat stopping on the same limit still reaches the person. */
  release(audience: string, episode: string): void;
} {
  const until = new Map<string, number>();
  const prune = (at: number): void => {
    for (const [key, expires] of until) if (expires <= at) until.delete(key);
  };
  return {
    announced(audience, episode) {
      const at = now();
      prune(at);
      return (until.get(`${audience}\0${episode}`) ?? 0) > at;
    },
    remember(audience, episode, resetAt) {
      const at = now();
      const expires = Math.max(resetAt ?? at + LIMIT_NOTICE_TTL_MS, at + 60_000);
      until.set(`${audience}\0${episode}`, expires);
    },
    release(audience, episode) {
      until.delete(`${audience}\0${episode}`);
    },
  };
}

const PERMISSION_VERBS: Record<string, string> = {
  bash: "Run", shell: "Run", exec: "Run", command: "Run",
  edit: "Edit", write: "Edit", patch: "Edit", multiedit: "Edit",
  read: "Read", webfetch: "Fetch", fetch: "Fetch",
};

/** `Run: npm test` / `Edit: src/a.ts` from a durable `permission/requested`
 *  event's fields (permission, patterns, tool, metadata, preview). */
function permissionSummary(data: JsonObject | undefined): string | undefined {
  if (!data) return undefined;
  const permission = stringValue(data.permission);
  const tool = stringValue(data.tool);
  const metadata = data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
    ? data.metadata as JsonObject : {};
  const patterns = Array.isArray(data.patterns) ? data.patterns.filter((p): p is string => typeof p === "string" && p !== "") : [];
  const preview = data.preview && typeof data.preview === "object" && !Array.isArray(data.preview) ? data.preview as JsonObject : {};
  const previewLine = Array.isArray(preview.lines) ? preview.lines.find((l): l is string => typeof l === "string" && l !== "") : undefined;
  const target = stringValue(metadata.command) ?? stringValue(metadata.cmd)
    ?? stringValue(metadata.filepath) ?? stringValue(metadata.filePath) ?? stringValue(metadata.path)
    ?? patterns[0] ?? previewLine;
  const label = permission === "package-tool"
    ? "Tool"
    : permission ? PERMISSION_VERBS[permission.toLowerCase()] ?? permission : tool;
  if (!label) return undefined;
  const name = permission === "package-tool" ? tool ?? target : target;
  return name ? `${label}: ${name}` : label;
}

/** The first question's text, with "+N more" when several were asked. */
function questionSummary(questions: readonly JsonObject[] | undefined): string | undefined {
  const first = questions?.[0];
  if (!first) return undefined;
  const more = questions!.length > 1 ? ` (+${questions!.length - 1} more)` : "";
  const text = plainTextExcerpt(
    stringValue(first.prompt) ?? stringValue(first.question) ?? stringValue(first.text)
      ?? stringValue(first.header) ?? stringValue(first.title) ?? "",
    MAX_BODY_CHARS - more.length,
  );
  return text ? `${text}${more}` : undefined;
}

interface PushQuickAnswer extends JsonObject {
  title: string;
  answers: JsonObject;
}

export type PushPayload = JsonObject & {
  kind: PushKind;
  /** Session activated on notification click (the parent for subagent kinds). */
  sessionId: string;
  title: string;
  body: string;
  /** Notification tag: repeats of one transition replace instead of piling up. */
  tag: string;
  /** Stable transition key (NTF-01), copied verbatim into the inbox record.
   *  Empty ONLY on the /api/push/test path, which never records a row. */
  key: string;
  /** Trusted source project (NTF-01), read from the canonical projection.
   *  Empty only on the keyless test path. */
  projectId: string;
  /** Server-internal: the provider-limit episode this stop belongs to
   *  (`limitEpisode`). Chats that hit the same exhausted limit share it, so
   *  the person is told once instead of once per chat. Never a notification
   *  action identity. */
  limitKey?: string;
  /** When that episode's provider window resets (ms epoch): the sink keeps the
   *  episode quiet until then. */
  limitUntil?: number;
  /** Server-internal: seq of the event in `sessionId` this alert reports (the
   *  closing reply, the failed stop). Once the person's read cursor in that
   *  chat reaches it they have seen it, so it is not sent on to their other
   *  devices (deferredAlerts.ts). Never sent to a device. */
  subjectSeq?: number;
  /** Pending request identity. The service worker sends actions only when this
   *  is present; the authenticated session API still validates it is open. */
  requestId?: string;
  /** Direct answers are deliberately limited to one single-choice question
   *  with at most two closed options (the practical notification action cap). */
  quickAnswers?: PushQuickAnswer[];
  /** The inbox row this push belongs to (every inbox-backed notification). */
  notificationId?: string;
  /** Unexpired buttons of that row; a press posts to
   *  `/api/notifications/<notificationId>/actions/<id>`. */
  actions?: Array<{ id: string; title: string; mode: "background" | "open" }>;
  /** Unexpired action id a tap on the notification body performs. */
  noticeTap?: string;
  /** Explicit Settings test: service workers display it even with a visible window. */
  test?: true;
};

const stringValue = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

function quickAnswersFor(questions: JsonObject[] | undefined): PushQuickAnswer[] {
  if (!questions || questions.length !== 1) return [];
  const question = questions[0]!;
  if (
    question.type === "multi"
    || question.multiple === true
    || question.multi === true
    || question.allowOther === true
    || question.other === true
  ) return [];
  const rawOptions = Array.isArray(question.options)
    ? question.options
    : Array.isArray(question.choices) ? question.choices : [];
  if (rawOptions.length < 1 || rawOptions.length > 2) return [];
  const questionId = stringValue(question.id) ?? "q1";
  const answers: PushQuickAnswer[] = [];
  for (const raw of rawOptions) {
    if (typeof raw === "string") {
      if (!raw) return [];
      answers.push({ title: clip(raw, 36), answers: { [questionId]: raw } });
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const option = raw as JsonObject;
    const value = stringValue(option.value) ?? stringValue(option.id) ?? stringValue(option.label);
    if (!value) return [];
    answers.push({
      title: clip(stringValue(option.label) ?? value, 36),
      answers: { [questionId]: value },
    });
  }
  return answers;
}

export function buildPushPayload(kind: PushKind, opts: {
  sessionId: string;
  sessionTitle: string;
  projectName?: string;
  statusText?: string;
  /** Who speaks, in place of "Polyth — session title". */
  title?: string;
  key?: string;
  projectId?: string;
  requestId?: string;
  questions?: JsonObject[];
  /** Plain-text event content (reply excerpt, question, command, error). When
   *  present it replaces the status text as the body; the title still names
   *  the session. Empty/absent keeps the status body exactly. */
  content?: string;
  /** The provider-limit episode (`limitEpisode`): a chat-neutral notice keyed
   *  by the episode, so later chats that hit the same limit replace it instead
   *  of adding another identical alert. */
  limitKey?: string;
  limitUntil?: number;
  /** See `PushPayload.subjectSeq`. */
  subjectSeq?: number;
  test?: boolean;
}): PushPayload {
  const session = clip(opts.sessionTitle || "Session", MAX_VAR_CHARS);
  const status = clip(opts.statusText ?? STATUS_TEXT[kind], MAX_VAR_CHARS);
  const quickAnswers = kind === "question" ? quickAnswersFor(opts.questions) : [];
  const limit = opts.limitKey !== undefined;
  const key = opts.limitKey ?? opts.key ?? "";
  return {
    kind,
    sessionId: opts.sessionId,
    // A limit is one account-wide condition, not one chat's news: the notice
    // names the limit once instead of naming each chat it stopped.
    title: limit ? clip("Polyth — limit reached", MAX_VAR_CHARS + 10) : opts.title ? clip(opts.title, MAX_VAR_CHARS) : clip(`Polyth — ${session}`, MAX_VAR_CHARS + 10),
    body: opts.content
      ? clip(opts.content, MAX_BODY_CHARS)
      : clip(limit ? status : `${session} — ${status}`, MAX_BODY_CHARS),
    // The OS/browser tag derives from the stable key when one exists so
    // centre rows and native notifications correlate; the keyless test path
    // keeps the legacy (session, kind) tag.
    tag: key ? `polyth-${key}` : `polyth-${opts.sessionId}-${kind}`,
    key,
    projectId: opts.projectId ?? "",
    ...(opts.limitKey !== undefined ? { limitKey: opts.limitKey } : {}),
    ...(opts.limitKey !== undefined && opts.limitUntil !== undefined ? { limitUntil: opts.limitUntil } : {}),
    ...(opts.subjectSeq !== undefined ? { subjectSeq: opts.subjectSeq } : {}),
    ...(opts.requestId ? { requestId: opts.requestId } : {}),
    ...(quickAnswers.length > 0 ? { quickAnswers } : {}),
    ...(opts.test ? { test: true as const } : {}),
  };
}

// ---- push service --------------------------------------------------------------------

interface PushSubscriptionDto {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushService {
  publicKey(): string;
  /** `device` names the subscribing device so alerts can skip it while its
   *  person works on another one. */
  subscribe(account: NotificationAccount, raw: unknown, device?: string): PushSubscriptionDto;
  /** Isolated legacy test seam; persisted rows still receive an owner. */
  subscribe(raw: unknown): PushSubscriptionDto;
  unsubscribe(account: NotificationAccount, endpoint: string): boolean;
  unsubscribe(endpoint: string): boolean;
  count(account: NotificationAccount): number;
  count(): number;
  /** A page reports whether its window is on screen. Only the caller's own
   *  subscription can be touched; an unknown or foreign endpoint answers
   *  `false`, the same for both. In memory only. */
  reportPresence(account: NotificationAccount, report: { endpoint: unknown; windowId: unknown; visible: unknown }): boolean;
  /** Internal account-deletion hook. */
  removeAccount(userId: string): number;
  /** Encrypt + POST to every subscription; dead endpoints (404/410) drop.
   *  `failed` counts other rejections and network errors (kept, logged). */
  /** `exceptDevice`: this device already has the alert (deferredAlerts.ts);
   *  every other subscription of the person gets it now. */
  send(account: NotificationAccount, payload: PushPayload, opts?: { exceptDevice?: string }): Promise<PushSendResult>;
  send(payload: PushPayload): Promise<PushSendResult>;
}

interface PushSendResult {
  sent: number;
  dropped: number;
  failed: number;
  /** Server-internal: which endpoints dropped. Never sent to a client. */
  droppedEndpoints: string[];
}

/** A visible window counts for this long after its last report; pages beat
 *  well inside it while visible. */
export const PUSH_PRESENCE_TTL_MS = 45_000;
const PUSH_PRESENCE_MAX_WINDOWS = 8;
const PUSH_PRESENCE_ID = /^[A-Za-z0-9_-]{8,64}$/;

const MAX_LOG_DETAIL_CHARS = 200;

/** A push endpoint URL is a bearer capability: logs name only its host. */
const endpointHost = (endpoint: string): string => {
  try {
    return new URL(endpoint).host;
  } catch {
    return "invalid-endpoint";
  }
};

const logDetail = (raw: string): string =>
  // eslint-disable-next-line no-control-regex
  redactPushText(raw.replace(/[\u0000-\u001f\u007f]/g, " ")).replace(/\s+/g, " ").trim().slice(0, MAX_LOG_DETAIL_CHARS);

async function responseDetail(res: Response): Promise<string> {
  try {
    return typeof res.text === "function" ? logDetail(await res.text()) : "";
  } catch {
    return "";
  }
}

interface StoredPushSubscription extends PushSubscriptionDto {
  recipient: NotificationAccount;
  /** The device that subscribed (devicePresence.ts `presenceDeviceKey`);
   *  absent for subscriptions made before devices were told apart. */
  device?: string;
}

interface PushFile {
  vapid: VapidKeys;
  subs: StoredPushSubscription[];
}

const LEGACY_TEST_ACCOUNT: NotificationAccount = { userId: "__isolated_test__", spaceId: "__isolated_test__" };
const sameAccount = (left: NotificationAccount, right: NotificationAccount): boolean =>
  left.userId === right.userId && left.spaceId === right.spaceId;
const validAccount = (value: unknown): value is NotificationAccount => {
  if (!value || typeof value !== "object") return false;
  const raw = value as { userId?: unknown; spaceId?: unknown };
  return typeof raw.userId === "string" && raw.userId.length > 0 && typeof raw.spaceId === "string" && raw.spaceId.length > 0;
};

const isHttpsOrLoopback = (endpoint: string): boolean => {
  try {
    const u = new URL(endpoint);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1");
  } catch {
    return false;
  }
};

export function createPushService(opts: {
  file: string;
  contact?: string;
  fetchFn?: typeof fetch;
  /** Durable Space membership check for subscription mutation and delivery. */
  hasAccess?: (account: NotificationAccount) => boolean;
  /** Diagnostic sink for push-service rejections; defaults to console.warn. */
  log?: (line: string) => void;
  /** The device this person is using in that Space (devicePresence.ts).
   *  While there is one, only its own subscription is sent an alert. */
  activeDevice?: (account: NotificationAccount) => string | undefined;
  /** Clock for window presence (tests). */
  now?: () => number;
}): PushService {
  const now = opts.now ?? Date.now;
  // endpoint -> windowId -> last time that window reported itself visible.
  const presence = new Map<string, Map<string, number>>();
  const visibleNow = (endpoint: string): boolean => {
    const windows = presence.get(endpoint);
    if (!windows) return false;
    const cutoff = now() - PUSH_PRESENCE_TTL_MS;
    for (const [id, at] of windows) if (at <= cutoff) windows.delete(id);
    if (windows.size === 0) { presence.delete(endpoint); return false; }
    return true;
  };
  const contact = opts.contact ?? "mailto:polyth@localhost";
  const fetchFn = opts.fetchFn ?? fetch;
  const hasAccess = opts.hasAccess ?? (() => true);
  const log = opts.log ?? ((line: string) => console.warn(line));

  let state: PushFile | null = null;
  try {
    const raw = JSON.parse(readFileSync(opts.file, "utf8")) as Partial<PushFile>;
    if (raw.vapid?.publicKey && raw.vapid.privateJwk) {
      state = {
        vapid: raw.vapid,
        // Legacy global subscriptions have no owner and are deliberately
        // discarded rather than assigned to the installation owner.
        subs: Array.isArray(raw.subs)
          ? raw.subs.filter((s): s is StoredPushSubscription =>
              !!s && typeof s.endpoint === "string" &&
              typeof s.keys?.p256dh === "string" && typeof s.keys?.auth === "string" && validAccount(s.recipient)
              && (s.device === undefined || typeof s.device === "string"))
          : [],
      };
    }
  } catch { /* first boot */ }

  const save = (): void => {
    if (!state) return;
    mkdirSync(dirname(opts.file), { recursive: true });
    atomicWriteSync(opts.file, `${JSON.stringify(state, null, 2)}\n`, 0o600);
  };

  // VAPID keys are minted once and reused forever — rotating them would orphan
  // every existing browser subscription.
  const ensure = (): PushFile => {
    if (!state) {
      state = { vapid: generateVapidKeys(), subs: [] };
      save();
    }
    return state;
  };

  return {
    publicKey: () => ensure().vapid.publicKey,

    subscribe(first: NotificationAccount | unknown, second?: unknown, device?: string) {
      const account = second === undefined ? LEGACY_TEST_ACCOUNT : first as NotificationAccount;
      const raw = second === undefined ? first : second;
      if (!validAccount(account) || !hasAccess(account)) throw Object.assign(new Error("subscription account is invalid"), { code: "invalid-input" });
      const r = raw as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
      const endpoint = typeof r?.endpoint === "string" ? r.endpoint : "";
      const p256dh = typeof r?.keys?.p256dh === "string" ? r.keys.p256dh : "";
      const auth = typeof r?.keys?.auth === "string" ? r.keys.auth : "";
      if (!isHttpsOrLoopback(endpoint)) {
        throw Object.assign(new Error("subscription endpoint must be https"), { code: "invalid-input" });
      }
      if (b64uDecode(p256dh).length !== 65 || b64uDecode(auth).length !== 16) {
        throw Object.assign(new Error("subscription keys are malformed"), { code: "invalid-input" });
      }
      const s = ensure();
      const sub: StoredPushSubscription = { endpoint, keys: { p256dh, auth }, recipient: { ...account }, ...(device ? { device } : {}) };
      const current = s.subs.find((entry) => entry.endpoint === endpoint);
      if (current
        && sameAccount(current.recipient, account)
        && current.keys.p256dh === p256dh
        && current.keys.auth === auth
        && current.device === sub.device) {
        return { endpoint: current.endpoint, keys: current.keys };
      }
      // A browser push endpoint is one delivery destination, never a shared
      // credential. An authenticated re-subscribe atomically transfers it to
      // the current account; scoped unsubscribe still cannot remove another
      // account's current row.
      s.subs = [...s.subs.filter((x) => x.endpoint !== endpoint), sub];
      save();
      return { endpoint: sub.endpoint, keys: sub.keys };
    },

    unsubscribe(first: NotificationAccount | string, second?: string) {
      const account = second === undefined ? LEGACY_TEST_ACCOUNT : first as NotificationAccount;
      const endpoint = second === undefined ? first as string : second;
      if (!validAccount(account) || !hasAccess(account)) return false;
      const s = ensure();
      const before = s.subs.length;
      s.subs = s.subs.filter((x) => !(x.endpoint === endpoint && sameAccount(x.recipient, account)));
      if (s.subs.length !== before) { presence.delete(endpoint); save(); }
      return s.subs.length !== before;
    },

    reportPresence(account, report) {
      if (!validAccount(account) || !hasAccess(account)) return false;
      const endpoint = typeof report?.endpoint === "string" ? report.endpoint : "";
      const windowId = typeof report?.windowId === "string" ? report.windowId : "";
      if (!endpoint || !PUSH_PRESENCE_ID.test(windowId)) return false;
      const owned = ensure().subs.some((sub) => sub.endpoint === endpoint && sameAccount(sub.recipient, account));
      if (!owned) return false;
      const windows = presence.get(endpoint) ?? new Map<string, number>();
      if (report.visible === true) {
        windows.set(windowId, now());
        // Prune on write: expired first, then the oldest past the cap.
        const cutoff = now() - PUSH_PRESENCE_TTL_MS;
        for (const [id, at] of windows) if (at <= cutoff) windows.delete(id);
        while (windows.size > PUSH_PRESENCE_MAX_WINDOWS) {
          let oldest: string | undefined;
          for (const [id, at] of windows) if (oldest === undefined || at < windows.get(oldest)!) oldest = id;
          windows.delete(oldest!);
        }
      } else {
        windows.delete(windowId);
      }
      if (windows.size > 0) presence.set(endpoint, windows);
      else presence.delete(endpoint);
      return true;
    },

    count: (account?: NotificationAccount) => {
      const owner = account ?? LEGACY_TEST_ACCOUNT;
      return validAccount(owner) && hasAccess(owner) ? ensure().subs.filter((sub) => sameAccount(sub.recipient, owner)).length : 0;
    },

    removeAccount(userId) {
      if (typeof userId !== "string" || !userId) return 0;
      const s = ensure();
      const before = s.subs.length;
      for (const sub of s.subs) if (sub.recipient.userId === userId) presence.delete(sub.endpoint);
      s.subs = s.subs.filter((sub) => sub.recipient.userId !== userId);
      if (s.subs.length !== before) save();
      return before - s.subs.length;
    },

    async send(first: NotificationAccount | PushPayload, second?: PushPayload, sendOpts?: { exceptDevice?: string }) {
      const account = second === undefined ? LEGACY_TEST_ACCOUNT : first as NotificationAccount;
      const payload = second === undefined ? first as PushPayload : second;
      if (!validAccount(account) || !hasAccess(account)) return { sent: 0, dropped: 0, failed: 0, droppedEndpoints: [] };
      const s = ensure();
      // While the person works on one device only its own browser is alerted
      // (an unnamed older subscription counts as another device). A test push
      // the person asked for goes everywhere.
      const active = payload.test === true ? undefined : opts.activeDevice?.(account);
      // An alert sent on from the device that had it first goes to the others.
      const except = sendOpts?.exceptDevice;
      const owned = s.subs.filter((sub) => sameAccount(sub.recipient, account)
        && (active === undefined || sub.device === active)
        && (except === undefined || sub.device !== except)
        // A subscription whose Polyth window is on screen already shows the
        // alert in the page; a test push the person asked for ignores that.
        && (payload.test === true || !visibleNow(sub.endpoint)));
      if (owned.length === 0) return { sent: 0, dropped: 0, failed: 0, droppedEndpoints: [] };
      const plaintext = Buffer.from(JSON.stringify(payload));
      // A person's message or a reminder they asked for is worth delivering
      // after a phone wakes from doze and should wake it; a turn outcome goes
      // stale within minutes.
      const lasting = payload.kind === "mention" || payload.kind === "message" || payload.kind === "reminder";
      const ttl = lasting ? "43200" : "300";
      const urgency = lasting ? "high" : "normal";
      let sent = 0;
      let failed = 0;
      const dead: string[] = [];
      await Promise.all(owned.map(async (sub) => {
        try {
          const res = await fetchFn(sub.endpoint, {
            method: "POST",
            headers: {
              authorization: vapidAuthorization(sub.endpoint, s.vapid, contact),
              "content-encoding": "aes128gcm",
              "content-type": "application/octet-stream",
              ttl,
              urgency,
            },
            body: new Uint8Array(encryptWebPush(sub.keys.p256dh, sub.keys.auth, plaintext)),
          });
          if (res.ok) {
            sent++;
            return;
          }
          const detail = await responseDetail(res);
          const host = endpointHost(sub.endpoint);
          if (res.status === 404 || res.status === 410) {
            dead.push(sub.endpoint);
            log(`[polyth] web push to ${host} expired (${res.status}); subscription dropped${detail ? `: ${detail}` : ""}`);
          } else {
            // 403 is typically a VAPID key mismatch, 413 an oversized payload,
            // 429 throttling: the subscription stays, the reason is logged.
            failed++;
            log(`[polyth] web push to ${host} rejected (${res.status})${detail ? `: ${detail}` : ""}`);
          }
        } catch (error) {
          // Transient network failure: keep the subscription.
          failed++;
          const reason = error instanceof Error ? error.message : String(error);
          log(`[polyth] web push to ${endpointHost(sub.endpoint)} failed: ${logDetail(reason)}`);
        }
      }));
      if (dead.length) {
        s.subs = s.subs.filter((x) => !(sameAccount(x.recipient, account) && dead.includes(x.endpoint)));
        for (const endpoint of dead) presence.delete(endpoint);
        save();
      }
      return { sent, dropped: dead.length, failed, droppedEndpoints: dead };
    },
  };
}

// ---- session-event notifier -----------------------------------------------------------

/** Bridges the session service's notify seam to push payloads. Subagent
 *  completions attribute to the parent session (same as the in-page router;
 *  a fork is not a subagent); aborted turns stay silent, and so does a
 *  completion whose chat is working again once `settleMs` has passed. Fire-and-forget: push must never block a turn.
 *
 *  NTF-01: this seam is the ONLY producer of notification-centre records —
 *  every payload it emits carries the stable transition `key` and the trusted
 *  source `projectId`, and calls `deps.send` exactly once per transition. */
export function createPushNotifier(deps: {
  send(payload: PushPayload): Promise<unknown>;
  projection(sessionId: string): Promise<SessionProjection | undefined>;
  projectName?(projectId: string): Promise<string | undefined>;
  /** Durable unresolved-request counters: question/permission keys derive
   *  from the already-appended request state, never from a snapshot diff. */
  attention?(sessionId: string): Promise<{ questions: number; permissions: number } | undefined>;
  /** A package reports this top-level session's turns itself (see
   *  `ServerSessionAttention.claimTurnNotifications`). */
  claimed?(sessionId: string): boolean;
  /** The durable wake/observe watches whose SOURCE is this session. Read at
   *  the instant the turn stops (before the watch coordinator can consume a
   *  `once` watch) so a delegating parent that will be woken by the child's
   *  end is not also pushed about it. Resolved lazily; absent = none. */
  watches?(sourceSessionId: string): Promise<ReadonlyArray<{
    targetSessionId: string;
    delivery: "observe" | "wake";
    events?: readonly string[];
  }>>;
  /** One bounded keyset page of ONE session's events (never a full replay),
   *  used only to put the concrete content in the body. `beforeSeq` walks the
   *  pages backwards (see the store's `events` keyset contract). Any failure
   *  degrades to the status text. */
  tail?(sessionId: string, beforeSeq?: number): Promise<readonly SessionEvent[]>;
  /** How long a stopped turn settles before its completion is announced
   *  (0 = at once). A chat that is working again by then (the queue started
   *  its next turn, a watch woke it) gets no "finished" alert: its Live
   *  Activity still says Working, and the turn that ends last announces. */
  settleMs?: number;
}): {
  attention(sessionId: string, kind: "permission" | "question", requestId?: string, questions?: JsonObject[]): void;
  turnStopped(sessionId: string, reason: "completed" | "aborted" | "error"): void;
  waitingForPerson(sessionId: string): void;
  /** A package-owned outcome notification for a top-level session. With a
   *  `title` (who speaks) `statusText` is the whole body. */
  report(sessionId: string, kind: "completed" | "failed", statusText: string, key: string, title?: string): void;
} {
  const fire = (p: Promise<unknown>): void => {
    void p.catch((err: unknown) => console.error("[polyth] push send failed", err));
  };
  // A fork carries `parentId` (its source) only as lineage: it is a chat of
  // its own, notified and opened as itself, never routed to its source.
  const delegated = (proj: SessionProjection): boolean => Boolean(proj.parentId && !proj.forkOf);
  const settleMs = Math.max(0, deps.settleMs ?? 0);
  const settle = (): Promise<void> => settleMs > 0 ? new Promise((resolve) => setTimeout(resolve, settleMs)) : Promise.resolve();
  /** A live turn: the chat is at work, not finished. */
  const running = (proj: SessionProjection): boolean =>
    proj.status === "working" || proj.status === "reconciling" || proj.status === "epoch-pending";
  /** Working again once the stop has settled; without a settle there is no
   *  "again" to see. */
  const resumed = (proj: SessionProjection): boolean => settleMs > 0 && running(proj);

  // Content is read for the notified session only (a subagent's reply only
  // after the same-project parent check) and never throws. A tool-heavy turn
  // can push the closing reply far behind the newest 80 events, so the walk
  // reads at most CONTENT_PAGES keyset pages backwards — the store's page is
  // the newest events below `beforeSeq` — and stops at the first `turn/started`
  // so an earlier turn's content can never leak into this notification. Events
  // met while scanning backwards before that `turn/started` belong to the
  // current turn, so there is no stale-content risk. Within the bound nothing
  // found keeps the status text.
  // `found` stops the walk at the page that already holds what the caller
  // looks for, so the common case (the reply in the newest page) stays one read.
  const tailWindow = async (sessionId: string, found: (event: SessionEvent) => boolean): Promise<readonly SessionEvent[]> => {
    const seen: SessionEvent[] = [];
    let beforeSeq: number | undefined;
    try {
      for (let page = 0; page < CONTENT_PAGES; page++) {
        const chunk = (await deps.tail?.(sessionId, beforeSeq)) ?? [];
        if (chunk.length === 0) break;
        seen.unshift(...chunk); // pages arrive newest-first; keep seq ascending
        if (chunk.some((event) => event.type === "turn/started" || found(event))) break;
        beforeSeq = chunk[0]!.seq;
      }
    } catch { /* status text */ }
    return seen;
  };
  const isReply = (event: SessionEvent) =>
    event.type === "assistant/message" && typeof (event.data as JsonObject | undefined)?.text === "string"
    && ((event.data as JsonObject).text as string).trim() !== "";
  /** The closing reply's excerpt and its seq (what the person reads in the chat). */
  const replyNotice = async (sessionId: string, cap = MAX_BODY_CHARS): Promise<{ text: string; seq?: number; nothingNew?: boolean }> => {
    const tail = await tailWindow(sessionId, isReply);
    const reply = finalReplyFromTail(tail);
    if (reply) return { text: plainTextExcerpt(reply.text, cap), seq: reply.seq };
    const prompt = tail.findLast((event) => event.type === "user/message");
    return { text: "", nothingNew: prompt !== undefined && maySayNothing(eventText(prompt, "text") ?? "") };
  };
  /** The error excerpt and the stop that carries the adapter's classification:
   *  one tail read serves the notification body, limit detection and the seq. */
  const errorNotice = async (sessionId: string, cap = MAX_BODY_CHARS): Promise<{ text: string; stop?: JsonObject; seq?: number }> => {
    const stopped = turnStoppedFromTail(await tailWindow(sessionId, (event) => event.type === "turn/stopped"));
    const stop = stopped?.data as JsonObject | undefined;
    return {
      text: plainTextExcerpt(stopped ? eventText(stopped, "error") : undefined, cap),
      ...(stop ? { stop } : {}),
      ...(stopped ? { seq: stopped.seq } : {}),
    };
  };

  return {
    attention(sessionId, kind, requestId, questions) {
      fire((async () => {
        const proj = await deps.projection(sessionId);
        if (!proj) return;
        // The request event is durable before notify fires, so the open count
        // already includes it. A missing counter dep degrades to count 1.
        const counts = await deps.attention?.(sessionId);
        const open = Math.max(1, (kind === "question" ? counts?.questions : counts?.permissions) ?? 1);
        let content: string | undefined;
        try {
          if (kind === "question") content = questionSummary(questions);
          else if (requestId) {
            const isRequest = (e: SessionEvent) =>
              e.type === "permission/requested" && (e.data as JsonObject).requestId === requestId;
            const request = (await tailWindow(sessionId, isRequest)).findLast(isRequest);
            content = permissionSummary(request?.data as JsonObject | undefined);
          }
        } catch { /* status text */ }
        await deps.send(buildPushPayload(kind, {
          sessionId,
          sessionTitle: proj.title,
          key: `${sessionId}:${kind}:${open}`,
          projectId: proj.projectId,
          ...(content ? { content: plainTextExcerpt(content) } : {}),
          ...(requestId ? { requestId } : {}),
          ...(questions ? { questions } : {}),
        }));
      })());
    },
    waitingForPerson(sessionId) {
      fire((async () => {
        const proj = await deps.projection(sessionId);
        // Only an idle top-level chat: a running or waiting session already
        // has its own, more precise notification.
        if (!proj || delegated(proj) || proj.status !== "idle") return;
        const reply = await replyNotice(sessionId);
        await deps.send(buildPushPayload("question", {
          sessionId,
          sessionTitle: proj.title,
          statusText: "is waiting for your answer",
          ...(reply.text ? { content: reply.text } : {}),
          ...(reply.seq !== undefined ? { subjectSeq: reply.seq } : {}),
          // Same key as the turn notification it replaces.
          key: `${sessionId}:turn:idle`,
          projectId: proj.projectId,
        }));
      })());
    },
    turnStopped(sessionId, reason) {
      if (reason === "aborted") return;
      // Started synchronously, before the watch coordinator's own kick can
      // consume a one-shot watch for this stop.
      const watching = deps.watches?.(sessionId).catch(() => []);
      fire((async () => {
        await settle();
        const proj = await deps.projection(sessionId);
        if (!proj) return;
        if (proj.parentId && delegated(proj)) {
          if (resumed(proj)) return;
          const parent = await deps.projection(proj.parentId);
          // Parent and child must resolve to the same project before the
          // payload is published (NTF-01); a missing/mismatched parent stays
          // silent rather than creating a row with an unverified target.
          if (!parent || parent.projectId !== proj.projectId) return;
          // The parent acts on this end itself: its own turn is running or
          // pending, or it holds a wake watch on this child for this outcome.
          // Its turn completion is then the single notification. An idle
          // parent nobody will wake still needs the person to know, and so
          // does one that cannot act (failed, finished, unknown, waiting on
          // the person): only a live turn counts as "acting".
          if (running(parent)) return;
          const outcome = reason === "error" ? "error" : "completed";
          const woken = (await watching ?? []).some((w) =>
            w.targetSessionId === proj.parentId && w.delivery === "wake"
            && (!w.events || w.events.includes(outcome) || (outcome === "completed" && w.events.length === 0)));
          if (woken) return;
          let content = "";
          if (!parent.spaceId || !proj.spaceId || parent.spaceId === proj.spaceId) {
            const notice: { text: string; nothingNew?: boolean } = reason === "error" ? await errorNotice(sessionId, 140) : await replyNotice(sessionId, 140);
            if (notice.nothingNew) return;
            const detail = notice.text;
            if (detail) content = plainTextExcerpt(`${proj.title || "Delegated agent"}${reason === "error" ? " failed" : ""}: ${detail}`);
          }
          await deps.send(buildPushPayload("subagent", {
            sessionId: proj.parentId,
            sessionTitle: parent.title,
            ...(content ? { content } : {}),
            statusText: reason === "error" ? "delegated agent failed" : "delegated agent finished",
            key: `${sessionId}:subagent:${reason === "error" ? "failed" : "idle"}`,
            projectId: proj.projectId,
          }));
          return;
        }
        if (deps.claimed?.(sessionId)) return;
        if (reason === "error") {
          const notice = await errorNotice(sessionId);
          // An exhausted provider limit is one account-wide condition, not
          // each chat's separate news: the shared episode key lets the sink
          // tell the person once, however many chats stop on it.
          const limit = limitEpisode(notice.stop, notice.text, proj.resolvedHarnessId);
          await deps.send(buildPushPayload("failed", {
            sessionId,
            sessionTitle: proj.title,
            ...(notice.text ? { content: notice.text } : {}),
            ...(limit ? { limitKey: limit.key, limitUntil: limit.until, statusText: "the provider limit is reached" } : {}),
            ...(notice.seq !== undefined ? { subjectSeq: notice.seq } : {}),
            key: `${sessionId}:turn:failed`,
            projectId: proj.projectId,
          }));
          return;
        }
        if (resumed(proj)) return;
        const reply = await replyNotice(sessionId);
        if (reply.nothingNew) return;
        await deps.send(buildPushPayload("completed", {
          sessionId,
          sessionTitle: proj.title,
          ...(reply.text ? { content: reply.text } : {}),
          ...(reply.seq !== undefined ? { subjectSeq: reply.seq } : {}),
          key: `${sessionId}:turn:idle`,
          projectId: proj.projectId,
        }));
      })());
    },
    report(sessionId, kind, statusText, key, title) {
      fire((async () => {
        const proj = await deps.projection(sessionId);
        if (!proj || delegated(proj)) return;
        await deps.send(buildPushPayload(kind, {
          sessionId,
          sessionTitle: proj.title,
          ...(title ? { title, content: statusText } : { statusText }),
          key: `${sessionId}:report:${key}`,
          projectId: proj.projectId,
        }));
      })());
    },
  };
}
