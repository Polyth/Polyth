/** When upkeep runs next: every N hours after the last run, every day at an
 * hour, or once a week on a day at an hour, read in the zone of the person
 * who chose it. Pure, so the scheduler and its tests agree. */
import type { MemoryUpkeepSettings } from "./contracts.ts";

const HOUR_MS = 60 * 60 * 1000;
const QUARTER_MS = 15 * 60 * 1000;
/** Spread one server's runs so its projects do not all start in one minute. */
const INTERVAL_JITTER_MS = 30 * 60 * 1000;
const FIXED_JITTER_MS = 15 * 60 * 1000;
/** A fixed-time run never follows the last one this closely: when clocks go
 * back the chosen hour comes twice, and the night must not run twice. */
const FIXED_GAP_MS = 90 * 60 * 1000;
const SEARCH_MS = 8 * 24 * HOUR_MS;
const WEEKDAYS: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

type Schedule = Pick<MemoryUpkeepSettings, "cadence" | "everyHours" | "hour" | "weekday" | "timeZone">;

const formatters = new Map<string, Intl.DateTimeFormat>();
const formatter = (timeZone: string): Intl.DateTimeFormat => {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { hourCycle: "h23", hour: "2-digit", minute: "2-digit", weekday: "short", ...(timeZone ? { timeZone } : {}) });
    formatters.set(timeZone, format);
  }
  return format;
};

/** A zone `Intl` knows, or "" for the server's own. */
export function validTimeZone(value: string): boolean {
  if (value === "") return true;
  if (value.length > 64) return false;
  try { formatter(value); return true; } catch { return false; }
}

/** Hour, minute and weekday of `at` on a clock in `timeZone`. */
export function zonedClock(at: number, timeZone: string): { hour: number; minute: number; weekday: number } {
  let hour = 0; let minute = 0; let weekday = 0;
  for (const part of formatter(timeZone).formatToParts(at)) {
    if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "weekday") weekday = WEEKDAYS[part.value] ?? 0;
  }
  return { hour, minute, weekday };
}

/** The next scheduled run after `from`. `lastFinishedAt` is when the last run
 * ended; an interval counts from it, so a run that is overdue is due now. */
export function nextScheduledRun(schedule: Schedule, from: number, lastFinishedAt?: number, random: () => number = Math.random): number {
  if (schedule.cadence === "interval") {
    const every = Math.max(1, schedule.everyHours) * HOUR_MS;
    // Overdue (or never run) after a settings change: due at the next tick.
    if (lastFinishedAt === undefined || lastFinishedAt + every <= from) return from;
    return lastFinishedAt + every + Math.floor(random() * Math.min(INTERVAL_JITTER_MS, every / 12));
  }
  const notBefore = Math.max(from, lastFinishedAt === undefined ? 0 : lastFinishedAt + FIXED_GAP_MS);
  const end = notBefore + SEARCH_MS;
  for (let at = Math.ceil((notBefore + 1) / QUARTER_MS) * QUARTER_MS; at <= end; at += QUARTER_MS) {
    const clock = zonedClock(at, schedule.timeZone);
    if (clock.hour !== schedule.hour || clock.minute !== 0) continue;
    if (schedule.cadence === "weekly" && clock.weekday !== schedule.weekday) continue;
    return at + Math.floor(random() * FIXED_JITTER_MS);
  }
  // A clock with no such time in the next eight days: try again a period on.
  return notBefore + (schedule.cadence === "weekly" ? 7 : 1) * 24 * HOUR_MS;
}

/** Whether the schedule part of the settings differs. */
export function scheduleChanged(before: Schedule & { enabled: boolean }, after: Schedule & { enabled: boolean }): boolean {
  return before.enabled !== after.enabled || before.cadence !== after.cadence || before.everyHours !== after.everyHours
    || before.hour !== after.hour || before.weekday !== after.weekday || before.timeZone !== after.timeZone;
}
