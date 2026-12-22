// Civil days of a conversation. A key is YYYY-MM-DD (a month: YYYY-MM), and
// arithmetic runs on the civil date, never on a clock, so a change to summer
// time cannot move an entry to another day.

const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    // Swedish writes a date the way a key is written.
    found = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    if (formatters.size > 64) formatters.clear();
    formatters.set(timeZone, found);
  }
  return found;
}

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 96) return false;
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

const civil = (day: string): number => Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
const keyOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** A real calendar day written YYYY-MM-DD. */
export const isDay = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(civil(value)) && keyOf(civil(value)) === value;

export const isMonth = (value: unknown): value is string => typeof value === "string" && isDay(`${value}-01`);

/** The day a moment falls on in a time zone. */
export function dayOf(at: number, timeZone: string): string {
  const written = formatter(timeZone).format(at);
  if (/^\d{4}-\d{2}-\d{2}$/.test(written)) return written;
  const parts = formatter(timeZone).formatToParts(at);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
}

/** The first moment of a day in a time zone. */
export function startOfDay(day: string, timeZone: string): number {
  // Midnight is within a day of the same civil time in UTC; find the edge by
  // halving, which also holds where midnight itself is skipped.
  let before = civil(day) - DAY_MS;
  let after = civil(day) + DAY_MS;
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (dayOf(middle, timeZone) < day) before = middle; else after = middle;
  }
  return after;
}

export const shiftDay = (day: string, by: number): string => keyOf(civil(day) + by * DAY_MS);

/** Days from `a` to `b`; negative when `b` is earlier. */
export const daysBetween = (a: string, b: string): number => Math.round((civil(b) - civil(a)) / DAY_MS);

/** The Monday of a day's week. */
export const weekOf = (day: string): string => shiftDay(day, -((new Date(civil(day)).getUTCDay() + 6) % 7));

export const monthOf = (day: string): string => day.slice(0, 7);

export function shiftMonth(month: string, by: number): string {
  const moved = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + by, 1));
  return keyOf(moved.getTime()).slice(0, 7);
}

/** The last day of a month. */
export const endOfMonth = (month: string): string => shiftDay(`${shiftMonth(month, 1)}-01`, -1);

/** A day as a date for `Intl`: format it with `timeZone: "UTC"`. */
export const civilDate = (day: string): Date => new Date(civil(day));
