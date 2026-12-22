/**
 * What the coach learns about the person: durable facts in their own words,
 * topics they closed, and the one question waiting for an answer.
 *
 * Model and pure validation live here; persistence is in `index.ts` (schema v13).
 * The words are only ever read back here, in the bounded agent context, and in
 * the hidden state block. Events carry the id and topic, never the words.
 */

export const COACH_ABOUT_TOPICS = [
  "conditions", "injuries", "limits", "medicines", "allergies", "sleep", "food",
  "energy", "routine", "mind", "experience", "resources",
] as const;
export type CoachAboutTopic = (typeof COACH_ABOUT_TOPICS)[number];

/** Topics whose active facts bound every plan and suggestion. */
export const COACH_ABOUT_GUARD_TOPICS = ["conditions", "injuries", "limits", "medicines", "allergies"] as const;

/** Topics that need the person's answer before a passing mention becomes settled. */
export const COACH_ABOUT_SENSITIVE_TOPICS = ["conditions", "medicines", "mind"] as const;

/** A few words for the model beside each allowed topic id. */
export const COACH_ABOUT_TOPIC_HINTS: Record<CoachAboutTopic, string> = {
  conditions: "ongoing conditions and illnesses",
  injuries: "injuries",
  limits: "limits and restrictions",
  medicines: "medicines taken",
  allergies: "allergies and intolerances",
  sleep: "sleep",
  food: "food and eating",
  energy: "energy and fatigue",
  routine: "daily routine",
  mind: "mind and mood",
  experience: "past experience with the activity",
  resources: "time, money, equipment, people who can help",
};

export interface CoachAboutFact {
  id: string;
  topic: CoachAboutTopic;
  /** The person's own words, 1..300. */
  text: string;
  /** What to avoid or do differently because of it, ..200. */
  avoid?: string;
  /** Free words, "з весни", ..60. */
  since?: string;
  state: "now" | "past" | "asked";
  source: "talk" | "start" | "person";
  /** The chat it was said in and when; the UI finds the message by time. */
  sessionId?: string;
  createdAt: number;
  updatedAt: number;
}

/** open: not talked about; known: has facts; nothing: "nothing of the kind"; never: do not ask again. */
export type CoachAboutTopicState = "open" | "known" | "nothing" | "never";

export interface CoachAboutTopicView {
  topic: CoachAboutTopic;
  guard: boolean;
  state: CoachAboutTopicState;
  facts: CoachAboutFact[];
  askedAt?: number;
}

export interface CoachAsk {
  id: string;
  topic: CoachAboutTopic;
  question: string;
  answers: string[];
  state: "open" | "answered" | "passed" | "never";
  sessionId?: string;
  createdAt: number;
  closedAt?: number;
}

export const ABOUT_FACTS_MAX = 200;
export const ABOUT_FACTS_PER_TOPIC_MAX = 60;
export const ABOUT_TEXT_MAX = 300;
export const ABOUT_AVOID_MAX = 200;
export const ABOUT_SINCE_MAX = 60;
export const ABOUT_QUESTION_MAX = 300;
export const ABOUT_ANSWER_MAX = 40;
export const ABOUT_ANSWERS_MIN = 2;
export const ABOUT_ANSWERS_MAX = 4;

const err = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const clean = (value: string): string =>
  value
    // Control characters go; whitespace control characters are folded below.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
    .replace(/\s+/g, " ")
    .trim();

export const isAboutTopic = (value: unknown): value is CoachAboutTopic =>
  typeof value === "string" && (COACH_ABOUT_TOPICS as readonly string[]).includes(value);

export const isAboutGuardTopic = (topic: CoachAboutTopic): boolean =>
  (COACH_ABOUT_GUARD_TOPICS as readonly string[]).includes(topic);

export const isAboutSensitiveTopic = (topic: CoachAboutTopic): boolean =>
  (COACH_ABOUT_SENSITIVE_TOPICS as readonly string[]).includes(topic);

/** Trim, collapse inner whitespace, drop control characters; required and bounded. */
export function cleanAboutText(value: unknown, name: string, max: number): string {
  if (typeof value !== "string") throw err("invalid-input", `${name} must be text`);
  const text = clean(value);
  if (!text) throw err("invalid-input", `${name} is required`);
  if (text.length > max) throw err("invalid-input", `${name} exceeds ${max} characters`);
  return text;
}

/** Like `cleanAboutText`, but absent/empty reads as undefined. */
export function optionalCleanAboutText(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw err("invalid-input", `${name} must be text`);
  const text = clean(value);
  if (!text) return undefined;
  if (text.length > max) throw err("invalid-input", `${name} exceeds ${max} characters`);
  return text;
}

/** Optional identifier (undo id, chat session id): non-empty trimmed string, at most 200. */
export function optionalAboutId(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw err("invalid-input", `${name} must be text`);
  const id = value.trim();
  if (!id) throw err("invalid-input", `${name} is required`);
  if (id.length > 200) throw err("invalid-input", `${name} exceeds 200 characters`);
  return id;
}

/** Two strings are "the same words" ignoring case and spacing (both already cleaned). */
export const sameAboutWords = (left: string, right: string): boolean =>
  left.trim().replace(/\s+/g, " ").toLowerCase() === right.trim().replace(/\s+/g, " ").toLowerCase();

/** 0 or 2..4 short answers; each trimmed, collapsed, 1..40 characters. */
export function cleanAboutAnswers(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw err("invalid-input", "answers must be an array of short answer texts");
  if (value.length === 0) return [];
  if (value.length < ABOUT_ANSWERS_MIN || value.length > ABOUT_ANSWERS_MAX) {
    throw err("invalid-input", `answers must have ${ABOUT_ANSWERS_MIN} to ${ABOUT_ANSWERS_MAX} items`);
  }
  return value.map((item, index) => {
    if (typeof item !== "string") throw err("invalid-input", `answers[${index}] must be text`);
    const text = clean(item);
    if (!text) throw err("invalid-input", `answers[${index}] is required`);
    if (text.length > ABOUT_ANSWER_MAX) {
      throw err("invalid-input", `answers[${index}] exceeds ${ABOUT_ANSWER_MAX} characters`);
    }
    return text;
  });
}
