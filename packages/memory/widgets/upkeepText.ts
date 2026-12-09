// Words for upkeep settings and runs, shared by a project's Memory page and
// Settings → Memory: the schedule, the limits and what a run did.
import type { MemoryUpkeepReport, MemoryUpkeepSettings, MemoryUpkeepUsage } from "../src/client.ts";
import type { Translate } from "./i18n.ts";

/** The zone this browser's clock is in; the schedule's hour is read there. */
export const browserTimeZone = (): string => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { return ""; }
};

export const hourLabel = (hour: number): string => `${String(hour).padStart(2, "0")}:00`;

/** A weekday's name: 0 = Sunday. 4 January 2026 was a Sunday. */
export const weekdayLabel = (weekday: number, locale?: string): string =>
  new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(Date.UTC(2026, 0, 4 + weekday));

export const everyLabel = (t: Translate, hours: number): string => {
  const key = `memory.upkeep.every${hours}`;
  const text = t(key);
  return text === key ? t("memory.upkeep.everyHours", { count: hours }) : text;
};

/** When scheduled runs happen, in a few words. */
export function scheduleLabel(t: Translate, settings: MemoryUpkeepSettings, locale?: string): string {
  if (!settings.enabled) return t("memory.upkeep.scheduleOff");
  if (settings.cadence === "daily") return t("memory.upkeep.dailyAt", { time: hourLabel(settings.hour) });
  if (settings.cadence === "weekly") return t("memory.upkeep.weeklyAt", { day: weekdayLabel(settings.weekday, locale), time: hourLabel(settings.hour) });
  return everyLabel(t, settings.everyHours);
}

export const sizeLabel = (t: Translate, bytes: number, number: Intl.NumberFormat): string => bytes >= 1024 * 1024
  ? t("memory.upkeep.mib", { count: number.format(Math.round(bytes / 1024 / 1024 * 10) / 10) })
  : t("memory.upkeep.kib", { count: number.format(Math.max(bytes ? 1 : 0, Math.round(bytes / 1024))) });

export const kibLimitLabel = (t: Translate, kib: number, number: Intl.NumberFormat): string =>
  kib === 0 ? t("memory.upkeep.never") : sizeLabel(t, kib * 1024, number);

/** "1 note", "3 notes": the language's own plural form, `.other` when it has
 * no word for this one. */
export function notesLabel(t: Translate, count: number, locale?: string): string {
  const value = new Intl.NumberFormat(locale).format(count);
  let form = "other";
  try { form = new Intl.PluralRules(locale).select(count); } catch { /* "other" */ }
  const key = `memory.upkeep.notes.${form}`;
  const text = t(key, { count: value });
  return text === key ? t("memory.upkeep.notes.other", { count: value }) : text;
}

export const notesLimitLabel = (t: Translate, notes: number, locale?: string): string =>
  notes === 0 ? t("memory.upkeep.never") : notesLabel(t, notes, locale);

/** "412 notes · 230 KB". */
export const usageLabel = (t: Translate, usage: MemoryUpkeepUsage, locale?: string): string =>
  `${notesLabel(t, usage.notes, locale)} · ${sizeLabel(t, usage.bytes, new Intl.NumberFormat(locale))}`;

/** How many notes a run changed: what Undo would put back. */
export const changedBy = (report: MemoryUpkeepReport): number => report.merged + (report.aged ?? 0) + report.archived + report.expired + report.flagged + report.unflagged
  + report.consolidated + (report.rewritten ?? 0) + (report.restructured ?? 0) + (report.pruned ?? 0) + (report.doubted ?? 0);

/** What a run did, in one line: only what happened is named, then what the
 * model read and roughly cost. */
export function upkeepSummary(t: Translate, report: MemoryUpkeepReport, count: (value: number) => string): string {
  const parts = ([
    ["merged", report.merged], ["aged", report.aged ?? 0], ["archived", report.archived], ["expired", report.expired], ["flagged", report.flagged],
    ["unflagged", report.unflagged], ["consolidated", report.consolidated], ["rewritten", report.rewritten ?? 0], ["restructured", report.restructured ?? 0],
    ["pruned", report.pruned ?? 0], ["doubted", report.doubted ?? 0],
  ] as const).filter(([, value]) => value > 0).map(([key, value]) => t(`memory.upkeep.count.${key}`, { count: count(value) }));
  if (report.reviewed) parts.push(t("memory.upkeep.count.reviewed", { count: count(report.reviewed) }));
  if (report.modelCalls > 0) parts.push(t("memory.upkeep.count.modelCalls", { count: count(report.modelCalls) }));
  if (report.modelTokens) parts.push(t("memory.upkeep.count.modelTokens", { count: count(report.modelTokens) }));
  return parts.length ? parts.join(" · ") : t("memory.upkeep.nothing");
}

/** The last run in one sentence: when, why when it was a limit, and what it did. */
export function lastRunLabel(t: Translate, report: MemoryUpkeepReport | undefined, now: number, relative: Intl.RelativeTimeFormat, count: (value: number) => string, age: (at: number, now: number, relative: Intl.RelativeTimeFormat) => string): string {
  if (!report) return t("memory.upkeep.notRun");
  return t(report.trigger === "threshold" ? "memory.upkeep.lastRunThreshold" : "memory.upkeep.lastRun", { age: age(report.finishedAt, now, relative), summary: upkeepSummary(t, report, count) });
}
