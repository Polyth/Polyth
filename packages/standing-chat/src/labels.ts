// Names of days and of folded time, in the reader's language and in the
// conversation's time zone. Weekdays, months, "today", ranges and their
// punctuation all come from `Intl`.
import { civilDate, daysBetween } from "./days.ts";
import type { StandingSpan } from "./telescope.ts";

export interface StandingLabels {
  /** "Сьогодні, вівторок, 15 грудня"; other days without the first word. */
  heading(day: string): string;
  /** What a folded part is called: a day, "7–13 грудня", "Листопад", "2024". */
  span(span: Pick<StandingSpan, "unit" | "start" | "end">): string;
  /** The same inside a sentence: "лише листопад". */
  within(span: Pick<StandingSpan, "unit" | "start" | "end">): string;
  /** "3 листопада"; "сьогодні" and "учора" when that is what it is. */
  date(day: string): string;
  /** A day in a word: "Сьогодні", "Учора", "Неділя", then "14 грудня". */
  short(day: string): string;
  /** "Листопад 2026", for a calendar page. */
  month(month: string): string;
  /** "14:05" */
  time(at: number): string;
}

const COMMA: Record<string, string> = { ar: "، ", zh: "，" };
const known = new Map<string, StandingLabels>();

const capital = (text: string, locale: string): string => {
  const [first = ""] = text;
  return first.toLocaleUpperCase(locale) + text.slice(first.length);
};

export function standingLabels(locale: string, timeZone: string, today: string): StandingLabels {
  const key = `${locale}|${timeZone}|${today}`;
  const cached = known.get(key);
  if (cached) return cached;
  const civil = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" });
  const thisYear = today.slice(0, 4);
  // Another year is always named: "3 листопада" may be any November.
  const both = (options: Intl.DateTimeFormatOptions): ((day: string) => Intl.DateTimeFormat) => {
    const near = civil(options);
    const far = civil({ ...options, year: "numeric" });
    return (day) => (day.slice(0, 4) === thisYear ? near : far);
  };
  const dated = both({ day: "numeric", month: "long" });
  const named = both({ weekday: "long", day: "numeric", month: "long" });
  const weekday = civil({ weekday: "long" });
  const months = both({ month: "long" });
  const pages = civil({ month: "long", year: "numeric" });
  const clock = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone });
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const comma = COMMA[locale.slice(0, 2)] ?? ", ";
  const word = (day: string): string | null => {
    const past = daysBetween(day, today);
    return past === 0 || past === 1 ? relative.format(-past, "day") : null;
  };
  const labels: StandingLabels = {
    heading(day) {
      const date = named(day).format(civilDate(day));
      const said = word(day);
      return capital(said ? `${said}${comma}${date}` : date, locale);
    },
    span: (span) => capital(labels.within(span), locale),
    within({ unit, start, end }) {
      if (unit === "day") return named(start).format(civilDate(start));
      if (unit === "week") {
        return start === end ? dated(start).format(civilDate(start)) : dated(start).formatRange(civilDate(start), civilDate(end));
      }
      if (unit === "month") return months(start).format(civilDate(start));
      return start.slice(0, 4);
    },
    date: (day) => word(day) ?? dated(day).format(civilDate(day)),
    short(day) {
      const past = daysBetween(day, today);
      return capital(word(day) ?? (past > 1 && past < 7 ? weekday.format(civilDate(day)) : dated(day).format(civilDate(day))), locale);
    },
    month: (month) => capital(pages.format(civilDate(`${month}-01`)), locale),
    time: (at) => clock.format(at),
  };
  if (known.size > 32) known.clear();
  known.set(key, labels);
  return labels;
}
