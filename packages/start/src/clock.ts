// When Start's weekly wake is due: Monday 10:00 in the person's time zone,
// once per digest period. Pure, so tests pin any instant.
import type { DigestEvery } from "./content.ts";

const DIGEST_HOUR = 10;
const DAY_MS = 24 * 60 * 60_000;
/** Release news wake the agent only after the modal went unopened this long. */
export const RELEASE_GRACE_MS = 3 * DAY_MS;

interface LocalParts { year: number; month: number; day: number; hour: number; weekday: number }

function localParts(at: number, timeZone: string): LocalParts {
  let zone = timeZone;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); } catch { zone = "UTC"; }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23", weekday: "short",
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(get("weekday"));
  return { year: Number(get("year")), month: Number(get("month")), day: Number(get("day")), hour: Number(get("hour")), weekday };
}

/** Days since 1970-01-05 (a Monday) of the person's local Monday this week. */
export function localWeek(at: number, timeZone: string): number {
  const p = localParts(at, timeZone);
  const dayNumber = Math.floor(Date.UTC(p.year, p.month - 1, p.day) / DAY_MS);
  const monday = dayNumber - p.weekday;
  return Math.floor((monday - 4) / 7);
}

/** Whether this week's slot has passed (Monday DIGEST_HOUR or later in the week). */
function slotPassed(at: number, timeZone: string): boolean {
  const p = localParts(at, timeZone);
  return p.weekday > 0 || p.hour >= DIGEST_HOUR;
}

/**
 * The week a digest is due in, or undefined. `lastWeek` is the local week of
 * the last weekly wake. A new person's first digest waits for the next
 * Monday after `createdAt`'s week.
 */
export function weeklyDue(input: {
  now: number;
  timeZone: string;
  every: DigestEvery;
  lastWeek?: number;
  createdAt: number;
}): number | undefined {
  if (input.every === 0) return undefined;
  const week = localWeek(input.now, input.timeZone);
  if (!slotPassed(input.now, input.timeZone)) return undefined;
  const since = input.lastWeek ?? localWeek(input.createdAt, input.timeZone);
  if (week - since < (input.lastWeek === undefined ? 1 : input.every)) return undefined;
  return week;
}

/** Every fourth digest also reviews Start's own tuning. */
export const tuneDue = (digests: number): boolean => digests > 0 && digests % 4 === 0;
