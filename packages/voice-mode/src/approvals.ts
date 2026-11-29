// Spoken approvals. A pending permission request or question in the pinned
// conversation is read aloud from the event itself — the same fields the
// on-screen card shows, never model-worded text. With approvals by voice on, an
// ordinary permission request that was read in full may be answered by one of
// a few short phrases: allow (once) or deny. "Always" is never given by voice.
// Anything involving a stored credential or a secret, and anything this file
// cannot classify, is only announced as needing the person on screen.
import { normalizeSpoken, parsePhraseList } from "./commands.ts";

export type ApprovalPhraseId = "allow" | "deny" | "repeat";

export const APPROVAL_PHRASE_IDS: readonly ApprovalPhraseId[] = ["allow", "deny", "repeat"];

export type ApprovalPhrases = Readonly<Record<ApprovalPhraseId, readonly string[]>>;

/** An answer is a whole short utterance, never words inside a sentence. */
export const MAX_APPROVAL_WORDS = 3;
/** A request read aloud is cut here, at a word boundary; the rest is on screen.
 *  A cut request was not read in full, so it is not answered by voice. */
export const MAX_READ_CHARS = 240;

const DEFAULTS: Readonly<Record<string, ApprovalPhrases>> = {
  en: {
    allow: ["allow", "allow it", "allow once"],
    deny: ["deny", "deny it", "don't allow"],
    repeat: ["repeat", "repeat that", "say again"],
  },
  uk: {
    allow: ["дозволити", "дозволяю", "дозволь"],
    deny: ["відхилити", "відхиляю", "заборонити"],
    repeat: ["повтори", "повторити", "ще раз"],
  },
  de: {
    allow: ["erlauben", "erlaube", "einmal erlauben"],
    deny: ["ablehnen", "verweigern", "nicht erlauben"],
    repeat: ["wiederholen", "nochmal"],
  },
  fr: {
    allow: ["autoriser", "autorise", "autoriser une fois"],
    deny: ["refuser", "refuse", "ne pas autoriser"],
    repeat: ["répète", "répéter", "encore une fois"],
  },
  pl: {
    allow: ["zezwól", "zezwalam", "pozwól"],
    deny: ["odmów", "odmawiam", "nie pozwalaj"],
    repeat: ["powtórz", "jeszcze raz"],
  },
  pt: {
    allow: ["permitir", "permite", "permitir uma vez"],
    deny: ["negar", "nega", "não permitir"],
    repeat: ["repete", "repetir", "outra vez"],
  },
  it: {
    allow: ["consenti", "consentire", "permetti"],
    deny: ["nega", "negare", "non consentire"],
    repeat: ["ripeti", "ripetere", "di nuovo"],
  },
  es: {
    allow: ["permitir", "permite", "permitir una vez"],
    deny: ["denegar", "deniega", "no permitir"],
    repeat: ["repite", "repetir", "otra vez"],
  },
  zh: {
    allow: ["允许", "允许一次"],
    deny: ["拒绝", "不允许"],
    repeat: ["重复", "再说一遍"],
  },
  bg: {
    allow: ["разреши", "разрешавам", "позволи"],
    deny: ["откажи", "отказвам", "не разрешавай"],
    repeat: ["повтори", "още веднъж"],
  },
  ar: {
    allow: ["اسمح", "سماح", "اسمح مرة"],
    deny: ["ارفض", "رفض", "لا تسمح"],
    repeat: ["كرر", "أعد"],
  },
};

const language = (tag: string): string => tag.trim().toLowerCase().split(/[-_]/)[0] ?? "";

const HAN = /\p{Script=Han}/u;
const shortEnough = (phrase: string): boolean => {
  const normalized = normalizeSpoken(phrase);
  if (!normalized) return false;
  if (HAN.test(normalized) && !normalized.includes(" ")) return normalized.length <= MAX_APPROVAL_WORDS * 2;
  return normalized.split(" ").length <= MAX_APPROVAL_WORDS;
};

/** Phrases as typed in settings: at most three words each, twelve at most. */
export function parseApprovalPhraseList(text: string): string[] {
  return parsePhraseList(text).filter(shortEnough).slice(0, 12);
}

/** The default phrases for these languages (English always included). */
export function defaultApprovalPhrases(languages: readonly string[]): ApprovalPhrases {
  const tags = [...new Set([...languages.map(language), "en"])];
  const merged = {} as Record<ApprovalPhraseId, string[]>;
  for (const id of APPROVAL_PHRASE_IDS) {
    merged[id] = parseApprovalPhraseList(tags.flatMap((tag) => DEFAULTS[tag]?.[id] ?? []).join(","));
  }
  return merged;
}

/** Custom phrases replace one answer's defaults; an empty list turns it off. */
export function resolveApprovalPhrases(
  custom: Partial<Record<ApprovalPhraseId, readonly string[]>>,
  languages: readonly string[],
): ApprovalPhrases {
  const defaults = defaultApprovalPhrases(languages);
  const resolved = {} as Record<ApprovalPhraseId, readonly string[]>;
  for (const id of APPROVAL_PHRASE_IDS) resolved[id] = custom[id] ?? defaults[id];
  return resolved;
}

/** The whole utterance, normalized, is one answer phrase. A phrase listed
 *  under two answers is ambiguous and answers nothing. */
export function matchApprovalPhrase(text: string, phrases: ApprovalPhrases): ApprovalPhraseId | null {
  const spoken = normalizeSpoken(text);
  if (!spoken) return null;
  const hits = APPROVAL_PHRASE_IDS.filter((id) => phrases[id].some((phrase) => normalizeSpoken(phrase) === spoken));
  return hits.length === 1 ? hits[0]! : null;
}

/** A pending request as voice mode reads it. */
export type VoiceRequest =
  /** An ordinary permission request: what it asks, verbatim. */
  | { kind: "permission"; requestId: string; action: string; target: string; voiceAnswerable: boolean }
  /** A question: read verbatim, answered on screen or by the next message. */
  | { kind: "question"; requestId: string; text: string }
  /** A credential, a secret or anything unclassifiable: "needs you on screen". */
  | { kind: "screen"; requestId: string };

const SENSITIVE = /credential[\s_.-]*vault|secure[\s_.-]*safe|polyth_safe_|\bsecret|\bpassword|\bpasswd|\bprivate[\s_-]*key|\bapi[\s_-]*key|\btoken\b|envref/i;
const SENSITIVE_KEYS = /^(handle|handles|envref|envrefs|secret|secrets|credential|credentials|vault|safe)$/i;

const str = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean) : [];
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** A request names a credential or a secret anywhere the card could show it,
 *  or carries a handle in its metadata. */
function sensitive(texts: readonly string[], metadata: Record<string, unknown> | null): boolean {
  if (texts.some((text) => SENSITIVE.test(text))) return true;
  if (!metadata) return false;
  const walk = (value: unknown, depth: number): boolean => {
    if (depth > 4) return false;
    if (typeof value === "string") return SENSITIVE.test(value);
    if (Array.isArray(value)) return value.some((item) => walk(item, depth + 1));
    const object = record(value);
    if (!object) return false;
    return Object.entries(object).some(([key, item]) => SENSITIVE_KEYS.test(key) || walk(item, depth + 1));
  };
  return walk(metadata, 0);
}

/** Read a request event (`permission/requested`, `question/asked`,
 *  `secret/requested`) into what may be said. Null for any other event. */
export function classifyRequest(type: string, data: unknown): VoiceRequest | null {
  const d = record(data) ?? {};
  const requestId = str(d.requestId);
  if (type === "secret/requested") return { kind: "screen", requestId };
  if (type === "question/asked") {
    const parts: string[] = [];
    for (const item of Array.isArray(d.questions) ? d.questions : []) {
      const question = record(item);
      if (!question) continue;
      const prompt = str(question.prompt) || str(question.question);
      const title = str(question.title) || str(question.header);
      const options = (Array.isArray(question.options) ? question.options : [])
        .map((option) => str(record(option)?.label)).filter(Boolean);
      const line = [title && prompt ? `${title}: ${prompt}` : prompt || title, options.length ? options.join(", ") : ""]
        .filter(Boolean).join(" — ");
      if (line) parts.push(line);
    }
    if (!requestId || !parts.length || sensitive(parts, null)) return { kind: "screen", requestId };
    return { kind: "question", requestId, text: parts.join(". ") };
  }
  if (type !== "permission/requested") return null;
  const permission = str(d.permission);
  const tool = str(d.tool);
  const preview = record(d.preview);
  const title = str(preview?.title);
  const lines = strings(preview?.lines);
  const patterns = strings(d.patterns);
  const action = title || tool || permission;
  // The card shows the preview's lines when it has them, the patterns otherwise.
  const target = (lines.length ? lines : patterns).join(", ");
  const metadata = record(d.metadata);
  if (!requestId || !action || sensitive([permission, tool, title, ...lines, ...patterns], metadata)) {
    return { kind: "screen", requestId };
  }
  const scopes = strings(d.allowedScopes);
  // A high-risk request, a composer confirmation and one that cannot be
  // allowed once are read but answered on screen only.
  // A request relayed from another session (a subagent's) is answered where
  // it belongs, on screen.
  const voiceAnswerable = preview?.risk !== "high" && d.manual !== true && !str(d.sourceSessionId)
    && (!scopes.length || scopes.includes("once"));
  return { kind: "permission", requestId, action, target, voiceAnswerable };
}

/** Cut at a word boundary. `cut` tells whether anything was left out. */
export function cutForReading(text: string, max = MAX_READ_CHARS): { text: string; cut: boolean } {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return { text: clean, cut: false };
  const head = clean.slice(0, max + 1);
  const boundary = head.lastIndexOf(" ");
  const kept = (boundary > max * 0.5 ? head.slice(0, boundary) : clean.slice(0, max)).replace(/[\s,;:—-]+$/u, "");
  return { text: kept, cut: true };
}
