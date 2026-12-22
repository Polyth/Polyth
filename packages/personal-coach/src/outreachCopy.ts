import { coachLocales, coachMessage, type CoachMessageKey } from "./i18n/index.ts";

/** The base of a counted message: a key that exists as `<base>.other`. */
export type CoachCountedBase = CoachMessageKey extends infer K ? K extends `${infer B}.other` ? B : never : never;

/** The catalog a language tag selects: exact tag, then its language, else English. */
export function resolveCoachLocale(tag: string | undefined): string {
  if (!tag) return "en";
  const known = Object.keys(coachLocales);
  const exact = known.find((id) => id.toLowerCase() === tag.toLowerCase());
  if (exact) return exact;
  const language = tag.split("-")[0]!.toLowerCase();
  return known.find((id) => id.toLowerCase() === language) ?? "en";
}

/** One message in `locale` (a tag or a catalog id). */
export const message = (locale: string, key: CoachMessageKey, values?: Record<string, string | number>): string =>
  coachMessage(resolveCoachLocale(locale), key, values);

/** A counted message: `<base>.<plural category of n>`, falling back to `<base>.other`; `{n}` and `{count}` are n. */
export function messageN(locale: string, base: CoachCountedBase, n: number, values?: Record<string, string | number>): string {
  const id = resolveCoachLocale(locale);
  let category = "other";
  try { category = new Intl.PluralRules(id).select(n); } catch { /* unknown id: other */ }
  const all = { n, count: n, ...values };
  const specific = `${base}.${category}` as CoachMessageKey;
  const found = coachMessage(id, specific, all);
  return found === specific ? coachMessage(id, `${base}.other` as CoachMessageKey, all) : found;
}

/** That matters wait, in words anyone may read over a shoulder: a title may speak of health. */
export const waitingWords = (locale: string, count: number): string =>
  (count === 1 ? message(locale, "coach.matters.waits") : messageN(locale, "coach.matters.waiting", count));

/** `HH:MM` for a minute of the day. */
export const clock = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
