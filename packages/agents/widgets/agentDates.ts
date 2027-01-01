// How the agent's page says when: a time, a day, a span of days.
import { getLocale } from "../../../apps/web/src/i18n/index.ts";

export const timeOf = (at: number): string =>
  new Date(at).toLocaleTimeString(getLocale(), { hour: "numeric", minute: "2-digit" });

/** "Tomorrow at 9" where "tomorrow at 9" begins a line. */
export const capital = (text: string): string => text.charAt(0).toLocaleUpperCase(getLocale()) + text.slice(1);

export const isToday = (at: number): boolean => new Date(at).toDateString() === new Date().toDateString();

/** How many days ago it was: 0 for any hour of today. */
const daysAgo = (at: number, now: number): number =>
  Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / (24 * 60 * 60_000));

/** "Today", "Yesterday", or "Mon, 12 Oct". */
export function dayLabel(at: number, now = Date.now()): string {
  const locale = getLocale();
  const days = daysAgo(at, now);
  if (days === 0 || days === 1) {
    return capital(new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-days, "day"));
  }
  return new Date(at).toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
}

/** "Yesterday, 7 December" / "Today" / "Mon, 5 December": a day heading in
 *  the stream. */
export function dayHeading(at: number, now = Date.now()): string {
  const locale = getLocale();
  const days = daysAgo(at, now);
  const date = new Date(at).toLocaleDateString(locale, { day: "numeric", month: "long" });
  if (days === 0) return dayLabel(at, now);
  if (days === 1) return `${dayLabel(at, now)}, ${date}`;
  return new Date(at).toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "long" });
}

/** "1–3 Dec", "7 Dec": the days a stretch of the stream covers. */
export function daySpan(from: number, to: number): string {
  const format = new Intl.DateTimeFormat(getLocale(), { day: "numeric", month: "short" });
  const start = new Date(from).setHours(0, 0, 0, 0);
  const end = new Date(to).setHours(0, 0, 0, 0);
  if (start === end) return format.format(from);
  try {
    return format.formatRange(from, to);
  } catch {
    return `${format.format(from)} – ${format.format(to)}`;
  }
}

/** "Fri 13" for an earlier day; the time for today. */
export function whenOf(at: number, now = Date.now()): string {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  if (at >= today.getTime()) return timeOf(at);
  const parts = new Intl.DateTimeFormat(getLocale(), { weekday: "short", day: "numeric" }).formatToParts(new Date(at));
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("weekday").replace(/[.,]$/, "")} ${part("day")}`.trim();
}
