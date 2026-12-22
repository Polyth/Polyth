// The one sentence under the coach's name: what to expect, and when. First
// match wins; it never tells a count, a model or what was missed.
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { daysBetween, shiftDay } from "@polyth/standing-chat";
import type { CoachHomeDto, CoachRemindersDto } from "../api.ts";
import { coachLocalDateKey, coachLocalEpoch } from "../coachTime.ts";
import { currentLocale, t } from "../strings.ts";

export interface CoachStatusInput {
  /** It has asked something and waits. */
  asks: boolean;
  /** When it will remind of what the person asked for, epoch ms. */
  reminder: number | null;
  reminders: CoachRemindersDto | null;
  /** It wrote after days of silence and has not been answered. */
  silent: boolean;
  now: number;
  timeZone: string;
}

/** The nearest reminder still to come. */
export function nextReminder(home: CoachHomeDto | undefined, now: number): number | null {
  if (!home) return null;
  const times = [...home.today.actions, ...(home.upcoming.next ? [home.upcoming.next] : []), ...home.upcoming.items]
    .filter((item) => item.reminder?.state === "pending")
    .map((item) => Date.parse(item.reminder!.at))
    .filter((at) => at > now);
  return times.length ? Math.min(...times) : null;
}

/** The next hour it writes by itself. */
export function nextOwnHour(data: CoachRemindersDto | null, now: number, timeZone: string): number | null {
  const settings = data?.settings;
  if (!settings || data?.prefs?.enabled === false) return null;
  const today = coachLocalDateKey(now, timeZone);
  const { dailyCheckIn, eveningWrapUp, weeklyReview } = settings;
  const times: number[] = [];
  for (let ahead = 0; ahead <= 7; ahead += 1) {
    const day = shiftDay(today, ahead);
    if (dailyCheckIn.enabled) times.push(coachLocalEpoch(day, dailyCheckIn.minuteOfDay, timeZone));
    if (eveningWrapUp?.enabled) times.push(coachLocalEpoch(day, eveningWrapUp.minuteOfDay, timeZone));
    if (weeklyReview.enabled && new Date(`${day}T00:00:00Z`).getUTCDay() === weeklyReview.day) times.push(coachLocalEpoch(day, weeklyReview.minuteOfDay, timeZone));
  }
  const ahead = times.filter((at) => at > now);
  return ahead.length ? Math.min(...ahead) : null;
}

/** "сьогодні о 21:00", "завтра об 11:30", "18 грудня о 08:00". */
export function whenWords(at: number, now: number, timeZone: string): string {
  const locale = currentLocale();
  const day = coachLocalDateKey(at, timeZone);
  const ahead = daysBetween(coachLocalDateKey(now, timeZone), day);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone }).format(at);
  const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", timeZone }).format(at));
  const date = ahead <= 1
    ? new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(ahead, "day")
    : new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", timeZone }).format(at);
  // Ukrainian says "об" before the one hour that begins with a vowel.
  return t(hour === 11 ? "coach.status.whenEleven" : "coach.status.when", { day: date, time });
}

/** It broke off its daily letters and nobody has spoken since. */
export function fellSilent(entries: readonly StandingEntryDto[]): boolean {
  const last = entries.findLastIndex((entry) => entry.kind === "moment" && entry.data?.moment === "silence");
  return last >= 0 && !entries.slice(last + 1).some((entry) => entry.kind === "you" || entry.kind === "practice" || entry.kind === "task")
    && entries[last]!.data?.action !== "start";
}

/**
 * The place of the sentence before the hours are read: an ordinary one with its
 * letters blank, so it takes as many lines as the words that come.
 */
export function blankStatus(now: number, timeZone: string): string {
  return t("coach.status.reminds", { when: whenWords(now, now, timeZone) }).replace(/\S/gu, "\u2007");
}

export function coachStatus({ asks, reminder, reminders, silent, now, timeZone }: CoachStatusInput): string | undefined {
  if (asks) return t("coach.status.asks");
  const on = reminders?.prefs?.enabled !== false;
  if (reminder !== null && on) return t("coach.status.reminds", { when: whenWords(reminder, now, timeZone) });
  if (!reminders) return undefined;
  const own = silent ? null : nextOwnHour(reminders, now, timeZone);
  return own === null ? t("coach.status.whenYouDo") : t("coach.status.writes", { when: whenWords(own, now, timeZone) });
}
