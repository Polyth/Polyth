/**
 * Coach stage 2: the line under the Today ring. A fixed catalog of templates,
 * each with a condition over recorded facts and a priority. Pure: the caller
 * supplies the context and the history of what was shown. No model, no
 * invented number (every `{placeholder}` is filled from a record), no streak
 * and no reproach: identity and regularity only.
 */
import type { LocalDate } from "./home.ts";
import { resolveCoachLocale } from "./outreachCopy.ts";
import { oneStop } from "./sentence.ts";
import { phraseCatalogs, type PhraseId } from "./phrasesCopy.ts";

export type { PhraseId };

/** A phrase may come back only after this many local days. */
export const PHRASE_REPEAT_DAYS = 7;
export const PHRASE_KV_PREFIX = "phrase:last:";

/** Highest first. The order is the whole selection rule. */
export const PHRASE_PRIORITY: readonly PhraseId[] = [
  "milestone", "record", "monthAgo", "firstDay", "comeback", "weeksInRow", "nth", "easyDone",
  "allDone", "strongWeek", "easyOffer", "nothingPlanned", "progress",
];

/** What the conditions read. Absent means "no such fact", never zero. */
export interface PhraseContext {
  today: LocalDate;
  ring: { done: number; due: number };
  /** The plan started today. */
  firstDay: boolean;
  /** A milestone reached in the last three days (the highest one). */
  milestone?: { pct: number; goal: string };
  /** The newest measure entry is the best yet, from at least three entries, within three days. */
  record?: { label: string; value: string };
  /** Today's ordinary measure is beyond the best value 25 to 35 days ago. */
  monthAgo?: { value: string };
  /** Something was done today and the last planned day before it was missed. */
  comeback: boolean;
  /** Consecutive 7-day windows ending today with four or more practice days, and this week's counts. */
  week: { weeks: number; practiceDays: number; plannedDays: number };
  /** A routine done today and its total number of done days (3 or more). */
  nth?: { n: number; title: string };
  /** Today's check-in reported low energy. */
  lowEnergy: boolean;
  /** A routine due today has an easy version. */
  easyAvailable: boolean;
}

export interface PhraseCandidate { id: PhraseId; values: Record<string, string | number> }
export interface Phrase { id: PhraseId; text: string }

export const NTH_MIN = 3;

/** Every template whose condition holds, in priority order. */
export function phraseCandidates(ctx: PhraseContext): PhraseCandidate[] {
  const { ring } = ctx;
  const out = new Map<PhraseId, PhraseCandidate["values"]>();
  if (ctx.milestone) out.set("milestone", { pct: ctx.milestone.pct, goal: ctx.milestone.goal });
  if (ctx.record) out.set("record", { label: ctx.record.label, value: ctx.record.value });
  if (ctx.monthAgo) out.set("monthAgo", { value: ctx.monthAgo.value });
  if (ctx.firstDay) out.set("firstDay", {});
  if (ctx.comeback && ring.done > 0) out.set("comeback", {});
  if (ctx.week.weeks >= 2) out.set("weeksInRow", { n: ctx.week.weeks });
  if (ctx.nth && ctx.nth.n >= NTH_MIN && ring.done > 0) out.set("nth", { n: ctx.nth.n, title: ctx.nth.title });
  if (ctx.lowEnergy && ctx.easyAvailable && ring.done > 0) out.set("easyDone", {});
  if (ring.due > 0 && ring.done >= ring.due) out.set("allDone", {});
  if (ctx.week.weeks === 1) out.set("strongWeek", { days: ctx.week.practiceDays, planned: ctx.week.plannedDays });
  if (ctx.lowEnergy && ctx.easyAvailable && ring.due > 0 && ring.done === 0) out.set("easyOffer", {});
  if (ring.due === 0) out.set("nothingPlanned", {});
  if (ring.due > 0 && ring.done > 0 && ring.done < ring.due) out.set("progress", { done: ring.done, due: ring.due });
  return PHRASE_PRIORITY.filter((id) => out.has(id)).map((id) => ({ id, values: out.get(id)! }));
}

const dayNumber = (dateKey: string): number => Math.trunc(Date.parse(`${dateKey}T00:00:00Z`) / 86_400_000);

/**
 * Whether a phrase last shown on `lastShown` may be shown on `today`. The same
 * day is allowed (a page refresh keeps its line); then it rests six days.
 */
export function phraseAllowed(lastShown: string | undefined, today: LocalDate): boolean {
  if (!lastShown || !/^\d{4}-\d{2}-\d{2}$/.test(lastShown)) return true;
  if (lastShown === today.key) return true;
  const gap = today.ordinal - dayNumber(lastShown);
  return gap >= PHRASE_REPEAT_DAYS || gap < 0;
}

/** A candidate's words with its own values in them. */
export function phraseText({ id, values }: PhraseCandidate, locale: string | undefined): string {
  const catalog = phraseCatalogs[resolveCoachLocale(locale)] ?? phraseCatalogs.en!;
  return oneStop(catalog[id].replace(/\{(\w+)\}/g, (whole, key: string) => String(values[key] ?? whole)));
}

/** The highest-priority candidate that is not resting; null when none applies. */
export function pickPhrase(
  ctx: PhraseContext,
  locale: string | undefined,
  lastShown: (id: PhraseId) => string | undefined,
): Phrase | null {
  for (const candidate of phraseCandidates(ctx)) {
    if (!phraseAllowed(lastShown(candidate.id), ctx.today)) continue;
    return { id: candidate.id, text: phraseText(candidate, locale) };
  }
  return null;
}
