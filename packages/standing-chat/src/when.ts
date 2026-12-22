// A time named in a search: "листопад", "15 грудня", "жовтень 2025", "15.12",
// "минулого тижня". It is offered as a filter beside the results and never
// applied by itself: a word that looks like a month may be about something
// else.
import { endOfMonth, isDay, monthOf, shiftDay, shiftMonth, weekOf } from "./days.ts";

export interface NamedTime {
  /** Civil days, both included. */
  from: string;
  to: string;
  unit: "day" | "week" | "month";
  /** The query without the words that named the time. */
  rest: string;
}

/** Words for the times a calendar has no name for, each a `|`-separated list of forms. */
export interface TimeWords { today: string; yesterday: string; lastWeek: string; lastMonth: string }

const fold = (text: string): string => text.normalize("NFC").replace(/[’ʼ`]/g, "'").toLowerCase();

/** "In December" where a language declines it and `Intl` has no form for it. */
const LOCATIVE: Record<string, ReadonlyArray<[RegExp, string]>> = {
  uk: [[/ого$/, "ому"], [/[ая]$/, "і"]],
  pl: [[/ego$/, "ym"], [/a$/, "u"]],
};

const monthForms = new Map<string, ReadonlyArray<ReadonlySet<string>>>();

/** Every written form of the twelve months in a language. */
function months(locale: string): ReadonlyArray<ReadonlySet<string>> {
  const known = monthForms.get(locale);
  if (known) return known;
  const alone = new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" });
  const dated = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", timeZone: "UTC" });
  const locative = LOCATIVE[locale.slice(0, 2)] ?? [];
  const forms = Array.from({ length: 12 }, (_, month) => {
    const date = new Date(Date.UTC(2024, month, 15));
    const inDate = fold(dated.formatToParts(date).find((part) => part.type === "month")?.value ?? "");
    const words = new Set([fold(alone.format(date)), inDate]);
    const ending = locative.find(([from]) => from.test(inDate));
    if (ending) words.add(inDate.replace(ending[0], ending[1]));
    words.delete("");
    return words;
  });
  monthForms.set(locale, forms);
  return forms;
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pad = (n: number): string => String(n).padStart(2, "0");

/** The newest `month` (1..12) that has begun by `today`. */
const recentMonth = (month: number, today: string): string => {
  const year = Number(today.slice(0, 4));
  return `${`${year}-${pad(month)}` <= monthOf(today) ? year : year - 1}-${pad(month)}`;
};

/** The newest such day that has been: "25 грудня" on the 22nd is last year's. */
const recentDay = (month: number, day: number, today: string): string => {
  const asked = `${recentMonth(month, today)}-${pad(day)}`;
  return asked <= today ? asked : `${Number(asked.slice(0, 4)) - 1}${asked.slice(4)}`;
};

/** The time a query names, or null. `today` is the reader's civil day. */
export function namedTime(query: string, today: string, locale: string, words: TimeWords): NamedTime | null {
  const text = fold(query);
  const without = (start: number, length: number): string =>
    `${query.slice(0, start)} ${query.slice(start + length)}`.replace(/\s+/g, " ").trim();
  const at = (phrase: string): number => {
    // Whole words only: "today" inside a longer word is not a time. Chinese puts no spaces between words.
    if (/^\p{Script=Han}+$/u.test(phrase)) return text.indexOf(phrase);
    return text.search(new RegExp(`(?<![\\p{L}\\p{N}])${escaped(phrase)}(?![\\p{L}\\p{N}])`, "u"));
  };
  const relative: Array<[string, () => Omit<NamedTime, "rest">]> = [
    [words.lastWeek, () => { const monday = shiftDay(weekOf(today), -7); return { from: monday, to: shiftDay(monday, 6), unit: "week" }; }],
    [words.lastMonth, () => { const month = shiftMonth(monthOf(today), -1); return { from: `${month}-01`, to: endOfMonth(month), unit: "month" }; }],
    [words.yesterday, () => ({ from: shiftDay(today, -1), to: shiftDay(today, -1), unit: "day" })],
    [words.today, () => ({ from: today, to: today, unit: "day" })],
  ];
  for (const [forms, span] of relative) {
    for (const form of forms.split("|").map((word) => fold(word.trim())).filter(Boolean)) {
      const start = at(form);
      if (start >= 0) return { ...span(), rest: without(start, form.length) };
    }
  }

  const numeric = /(?<![\d.])(\d{1,2})[./](\d{1,2})(?:[./](\d{4}))?(?![\d.])/.exec(text);
  if (numeric) {
    const [whole, day, month, year] = numeric;
    const asked = year ? `${year}-${pad(Number(month))}-${pad(Number(day))}` : Number(month) >= 1 && Number(month) <= 12 ? recentDay(Number(month), Number(day), today) : "";
    if (isDay(asked)) return { from: asked, to: asked, unit: "day", rest: without(numeric.index, whole.length) };
  }

  const month = months(locale).flatMap((forms) => [...forms]).sort((a, b) => b.length - a.length).map(escaped).join("|");
  // "15 грудня 2025", "15. Dezember", "15 de marzo", "March 15, 2025".
  const named = new RegExp(`(?<![\\p{L}\\p{N}])(?:(\\d{1,2})\\.?\\s+(?:de\\s+)?)?(${month})(?:\\s+(\\d{1,2})(?!\\d))?(?:,?\\s+(?:de\\s+)?(\\d{4}))?(?![\\p{L}\\p{N}])`, "u");
  const match = named.exec(text);
  if (match) {
    const [whole, before, word, after, year] = match;
    const day = before ?? after;
    const index = months(locale).findIndex((forms) => forms.has(word!));
    const start = year ? `${year}-${pad(index + 1)}` : recentMonth(index + 1, today);
    const rest = without(match.index, whole.length);
    if (day) {
      const asked = year ? `${start}-${pad(Number(day))}` : recentDay(index + 1, Number(day), today);
      if (isDay(asked)) return { from: asked, to: asked, unit: "day", rest };
    }
    return { from: `${start}-01`, to: endOfMonth(start), unit: "month", rest };
  }
  return null;
}
