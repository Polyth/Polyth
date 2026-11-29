// Standby with a taught wake phrase. No open wake-word model covers every
// language (Ukrainian included), so standby uses the conversation's own
// recognizer: it hears short voice-activity-gated utterances and looks for the
// person's phrase at the start of what it heard. The phrase is taught through
// the same recognizer, so what is stored is exactly how that engine hears the
// person say it — any language works.
//
// Privacy: standby listens all the time, so it runs only where the audio stays
// on the person's computer (a local model behind Polyth's own server) or on
// their device (the browser recognizer when it runs on the device). Anything
// that cannot be told is treated as not private.
import { normalizeSpoken } from "./commands.ts";

/** Variants kept for one person (each as the recognizer heard it). */
export const MAX_WAKE_PHRASES = 12;
/** A wake phrase is short: longer ones are an utterance, not a phrase. */
export const MAX_WAKE_WORDS = 6;
/** Times the phrase is said when it is taught. */
export const WAKE_TEACH_COUNT = 3;
/** Words after the phrase that make the first message ("hey polyth, fix the
 *  test"); one stray word is not a message. */
export const WAKE_REST_MIN_WORDS = 2;

/** Local server models: the audio goes from the browser to Polyth's own
 *  server and is transcribed there, on the person's computer. */
export const LOCAL_STANDBY_PROVIDERS: ReadonlySet<string> = new Set(["local-nemotron", "local-parakeet"]);

export type StandbyPlace = "computer" | "device";

/** Lowercased, punctuation dropped, spaces collapsed. */
export const normalizeWakePhrase = (text: string): string => normalizeSpoken(text);

const HAN = /\p{Script=Han}/u;
/** Han text has no word spaces: count characters as words there. */
const wordCount = (normalized: string): number =>
  !normalized ? 0 : HAN.test(normalized) && !normalized.includes(" ") ? normalized.length : normalized.split(" ").length;

/** A stored variant list: normalized, unique, short, at most twelve. */
export function parseWakePhrases(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  let out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") out = addWakeVariant(out, item) ?? out;
  }
  return out;
}

/** Add what the recognizer heard as a variant. Null when it is not a usable
 *  phrase (nothing heard, too long) or the list is full; an already known
 *  variant leaves the list as it is. */
export function addWakeVariant(list: readonly string[], heard: string): string[] | null {
  const phrase = normalizeWakePhrase(heard);
  const words = wordCount(phrase);
  if (!words || words > MAX_WAKE_WORDS) return null;
  if (list.includes(phrase)) return [...list];
  if (list.length >= MAX_WAKE_PHRASES) return null;
  return [...list, phrase];
}

export interface WakeMatch {
  /** The variant that matched. */
  phrase: string;
  /** What followed it, in the recognizer's own wording; empty when fewer
   *  than two words followed. */
  rest: string;
}

const trimEdge = (text: string) => text.replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");

/** Drop the first `count` words (Han: characters) from the original wording. */
function dropLeading(original: string, phrase: string): string {
  const text = trimEdge(original);
  if (HAN.test(phrase) && !phrase.includes(" ")) {
    let cut = 0;
    let matched = 0;
    while (cut < text.length && matched < phrase.length) {
      if (!/[\p{P}\s]/u.test(text[cut]!)) matched++;
      cut++;
    }
    return trimEdge(text.slice(cut));
  }
  // Count the phrase's words as normalization saw them: punctuation alone is
  // no word ("hey , polyth"), a hyphen splits one ("co-pilot").
  const words = text.split(/\s+/);
  const need = phrase.split(" ").length;
  let seen = 0;
  let index = 0;
  while (index < words.length && seen < need) {
    const normalized = normalizeSpoken(words[index]!);
    if (normalized) seen += normalized.split(" ").length;
    index++;
  }
  return trimEdge(words.slice(index).join(" "));
}

/** The utterance wakes standby when it begins with a stored variant (whole
 *  words; the longest variant wins). Anything else is not a match. */
export function matchWakePhrase(text: string, variants: readonly string[]): WakeMatch | null {
  const spoken = normalizeWakePhrase(text);
  if (!spoken) return null;
  const sorted = [...new Set(variants.map(normalizeWakePhrase).filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const phrase of sorted) {
    const joined = HAN.test(phrase) && !phrase.includes(" ");
    const starts = spoken === phrase || (joined ? spoken.startsWith(phrase) : spoken.startsWith(`${phrase} `));
    if (!starts) continue;
    const rest = spoken === phrase ? "" : dropLeading(text, phrase);
    return { phrase, rest: wordCount(normalizeWakePhrase(rest)) >= WAKE_REST_MIN_WORDS ? rest : "" };
  }
  return null;
}

/** The part of a recognition route that decides where its audio goes. */
export type StandbyRouteFacts =
  | { kind: "browser"; onDevice: boolean }
  | { kind: "server"; provider?: string }
  | { kind: "direct" };

/** Where a route keeps the audio, or null when it may leave the person's
 *  computer or device (or that cannot be told). A server route is private
 *  only when the server itself named a local model; a direct route always
 *  streams to a cloud vendor. */
export function standbyPlace(route: StandbyRouteFacts): StandbyPlace | null {
  switch (route.kind) {
    case "browser": return route.onDevice ? "device" : null;
    case "server": return route.provider && LOCAL_STANDBY_PROVIDERS.has(route.provider) ? "computer" : null;
    default: return null;
  }
}

/** What Settings knows before a conversation runs: the voice guide's selected
 *  listening engine, the device's recognizer, and voice mode's own choice. */
export interface StandbyGuideFacts {
  /** Voice mode always uses the browser recognizer. */
  recognition: "dictation" | "browser";
  /** The guide's selected listening engine; null when it cannot be read. */
  selected: { provider: string | null; placement: string; ready: boolean } | null;
  /** The browser recognizer runs on this device and the person allows it. */
  deviceRecognizerLocal: boolean;
}

/** Whether standby may run with these settings, and where. */
export function standbyAvailability(facts: StandbyGuideFacts): StandbyPlace | null {
  const browser = facts.recognition === "browser" || facts.selected?.provider === "web-speech";
  if (browser) return facts.deviceRecognizerLocal ? "device" : null;
  const selected = facts.selected;
  if (!selected?.ready || selected.placement !== "computer" || !selected.provider) return null;
  return LOCAL_STANDBY_PROVIDERS.has(selected.provider) ? "computer" : null;
}
