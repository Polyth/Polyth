// The days of a week in the words of the page: beside a row, and inside a sentence.
import { civilDate, daysBetween } from "@polyth/standing-chat";
import { formatClock } from "../parts.tsx";
import { WEEK_ORDER, weekdayName } from "../pathModel.ts";
import { currentLocale, t } from "../strings.ts";

/** "сьогодні о 08:00", "четвер", "3 листопада": within a week the day's name is enough. */
export function whenText(day: string, minute: number | undefined, today: string, date: (day: string) => string): string {
  const ahead = daysBetween(today, day);
  const name = ahead === 0 || ahead === 1 ? new Intl.RelativeTimeFormat(currentLocale(), { numeric: "auto" }).format(ahead, "day")
    : ahead > 1 && ahead < 7 ? weekdayName(civilDate(day).getUTCDay()) : date(day);
  const time = formatClock(minute);
  return time ? t("coach.path.practice.at", { rhythm: name, time }) : name;
}

/** The same words at the start of a line. */
export const atStart = (words: string): string => words.replace(/^./u, (first) => first.toLocaleUpperCase(currentLocale()));

/** "Пн Вт Ср", Monday first: one letter where it tells the days apart, two where two are enough. */
export function dayLetters(): string[] {
  const [one, two] = (["narrow", "short"] as const).map((width) => WEEK_ORDER.map((day) => weekdayName(day, width))) as [string[], string[]];
  return new Set(one).size < one.length && two.every(({ length }) => length <= 2) ? two.map(atStart) : one;
}
