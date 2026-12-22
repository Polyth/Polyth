// The past as one looks back on it: these two weeks day by day, the months
// around them week by week, then months, then years. Every part folds to one
// line, so years of talk stay a screen or two long and the stream is its own
// table of contents.
import type { StandingDayDto } from "@polyth/contracts/standing";
import { endOfMonth, monthOf, shiftDay, shiftMonth, weekOf } from "./days.ts";

export type SpanUnit = "day" | "week" | "month" | "year";

export interface StandingSpan {
  unit: SpanUnit;
  /** `day:2026-12-20`, `week:2026-12-07` (its Monday), `month:2026-10`, `year:2024`. */
  key: string;
  /** The calendar days its label names: a week next to a folded month is cut at the month. */
  start: string;
  end: string;
  /** Its days that hold something, oldest first. */
  days: StandingDayDto[];
  kinds: Record<string, number>;
}

const count = (days: readonly StandingDayDto[]): Record<string, number> => {
  const kinds: Record<string, number> = {};
  for (const day of days) for (const [kind, n] of Object.entries(day.kinds)) kinds[kind] = (kinds[kind] ?? 0) + n;
  return kinds;
};

const later = (a: string, b: string): string => (a > b ? a : b);
const earlier = (a: string, b: string): string => (a < b ? a : b);

/** Where each size of span begins, looking back from `today`. */
export function telescopeEdges(today: string): { days: string; weeks: string; months: string } {
  const days = shiftDay(weekOf(today), -7);
  return {
    days,
    // The months the day-by-day part touches, and the one before them.
    weeks: `${shiftMonth(monthOf(days), -1)}-01`,
    months: `${Number(today.slice(0, 4)) - 1}-01-01`,
  };
}

/** Days (oldest first) as spans, oldest first. */
export function telescope(days: readonly StandingDayDto[], today: string): StandingSpan[] {
  const edges = telescopeEdges(today);
  const spans: StandingSpan[] = [];
  for (const day of days) {
    let next: Pick<StandingSpan, "unit" | "key" | "start" | "end">;
    if (day.day >= edges.days) {
      next = { unit: "day", key: `day:${day.day}`, start: day.day, end: day.day };
    } else if (day.day >= edges.weeks) {
      const monday = weekOf(day.day);
      next = {
        unit: "week", key: `week:${monday}`,
        start: later(monday, edges.weeks), end: earlier(shiftDay(monday, 6), shiftDay(edges.days, -1)),
      };
    } else if (day.day >= edges.months) {
      const month = monthOf(day.day);
      next = { unit: "month", key: `month:${month}`, start: `${month}-01`, end: endOfMonth(month) };
    } else {
      const year = day.day.slice(0, 4);
      next = { unit: "year", key: `year:${year}`, start: `${year}-01-01`, end: `${year}-12-31` };
    }
    const last = spans.at(-1);
    if (last?.key === next.key) last.days.push(day);
    else spans.push({ ...next, days: [day], kinds: {} });
  }
  for (const span of spans) span.kinds = count(span.days);
  return spans;
}

/** What a span opens into: a year into its months, a week or a month into its days. */
export function unfold(span: StandingSpan): StandingSpan[] {
  if (span.unit === "day") return [];
  const parts: StandingSpan[] = [];
  for (const day of span.days) {
    const month = monthOf(day.day);
    const next = span.unit === "year"
      ? { unit: "month" as const, key: `month:${month}`, start: `${month}-01`, end: endOfMonth(month) }
      : { unit: "day" as const, key: `day:${day.day}`, start: day.day, end: day.day };
    const last = parts.at(-1);
    if (last?.key === next.key) last.days.push(day);
    else parts.push({ ...next, days: [day], kinds: {} });
  }
  for (const part of parts) part.kinds = count(part.days);
  return parts;
}

/** Keys to open, outermost first, so that a day is on screen. */
export function pathToDay(spans: readonly StandingSpan[], day: string): string[] {
  for (const span of spans) {
    if (!span.days.some((item) => item.day === day)) continue;
    return [span.key, ...pathToDay(unfold(span), day)];
  }
  return [];
}
