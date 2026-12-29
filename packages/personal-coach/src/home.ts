import type {
  CoachCheckIn,
  CoachCommitment,
  CoachDayWindow,
  CoachGoal,
  CoachHeld,
  CoachInsight,
  CoachOccurrenceStatus,
  CoachProfile,
  CoachRoutine,
  CoachRoutineCadence,
  CoachStore,
} from "./index.ts";
import { activeHoldFor, heldToday, heldView, type CoachHeldEntry } from "./holds.ts";

/** Visible caps. Counts travel beside every list so the UI can say "+N" and
 *  never has to render an endless column to be honest about the total. */
export const TODAY_VISIBLE = 5;
const OVERDUE_VISIBLE = 3;
const UPCOMING_VISIBLE = 3;
const GOALS_VISIBLE = 3;
const ROUTINES_VISIBLE = 5;
const DONE_VISIBLE = 50;

/** A due item with what the coach is holding back, when it is held. */
export type CoachHeldItem<T> = T & { held?: CoachHeld };
export type CoachHeldCommitment = CoachHeldItem<CoachCommitment>;

/** A routine that falls due on the projected day, with the user's decision for
 *  that day when one exists. Undefined status means "still open". */
export interface CoachDueRoutine {
  routine: CoachRoutine;
  dateKey: string;
  status?: CoachOccurrenceStatus;
  held?: CoachHeld;
}

/**
 * What the day actually holds. `focus` is drawn only from `actions`; a future
 * commitment can never be promoted here, which is the whole point of keeping
 * today, attention and upcoming apart.
 */
interface CoachToday {
  focus?: CoachHeldCommitment;
  actions: CoachHeldCommitment[];
  total: number;
  /** Today's due routines, each with its status once resolved (done ones stay here). */
  routines: CoachDueRoutine[];
  /** Commitments completed today (any planned day), newest first. */
  done: CoachCommitment[];
  /** Done over total for the day; carried-over open work is not counted. */
  count: { done: number; total: number };
  /** The person's one line about this day (`POST /reflections/day`); absent when none. */
  reflection?: { text: string; at: number };
}

/** Work that needs replanning rather than doing. Never merged into Today. */
interface CoachAttention {
  overdue: CoachCommitment[];
  overdueTotal: number;
  /** More landed on today than the visible cap — a prompt to make room. */
  overloaded: boolean;
}

/** Future or deliberately unscheduled work. `next` is a preview, not a task. */
interface CoachUpcoming {
  next?: CoachCommitment;
  items: CoachCommitment[];
  total: number;
}

/** One day of the 7-day strip (see `buildWeek`). */
export interface CoachWeekDay {
  dateKey: string;
  /** 0 = Sunday. */
  weekday: number;
  due: number;
  done: number;
  status: "done" | "partial" | "missed" | "rest" | "open";
}

/** A day of `weekAhead`: the strip's statuses plus `future` for days after today. */
export interface CoachWeekAheadDay extends Omit<CoachWeekDay, "status"> {
  status: CoachWeekDay["status"] | "future";
}

interface CoachHomeProjection {
  revision: number;
  /** Local calendar day this projection describes, `YYYY-MM-DD`. */
  date: string;
  profile: CoachProfile;
  today: CoachToday;
  /** What waits because of health, whichever day it falls on. */
  held: CoachHeldEntry[];
  attention: CoachAttention;
  upcoming: CoachUpcoming;
  activeGoals: CoachGoal[];
  activeGoalTotal: number;
  /** Title of every goal a commitment or routine in this projection points at. */
  goalTitles: Record<string, string>;
  /** Today's check-in if one was recorded. Absent means unrecorded — never a
   *  fabricated default the user did not observe. */
  checkIn?: CoachCheckIn;
  insight?: CoachInsight;
  suggestionCount: number;
  reviewDue: boolean;
  /** The newest built weekly summary (`weeks.ts`); absent before the first. */
  latestWeek?: { id: string; weekKey: string; createdAt: number; acceptedAt?: number };
  /** Whether the person chose calendars to plan around; events are read separately. */
  calendar: { enabled: boolean };
  /** The last 7 local days, oldest first; the last one is today. */
  week: CoachWeekDay[];
  /** The current local Monday–Sunday week (Monday first); days after today are `future`. */
  weekAhead: CoachWeekAheadDay[];
}

export interface LocalDate {
  year: number;
  month: number;
  day: number;
  key: string;
  ordinal: number;
  weekDay: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();
const offsetFormatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let value = formatterCache.get(timeZone);
  if (value) return value;
  value = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  formatterCache.set(timeZone, value);
  return value;
}

export function isCoachTimeZone(value: string): boolean {
  if (!value || value.length > 96) return false;
  try {
    formatter(value).format(0);
    return true;
  } catch {
    formatterCache.delete(value);
    return false;
  }
}

export function localDateAt(epochMs: number, timeZone: string): LocalDate {
  if (!Number.isFinite(epochMs)) throw Object.assign(new Error("invalid time"), { code: "invalid-input" });
  if (!isCoachTimeZone(timeZone)) throw Object.assign(new Error("invalid time zone"), { code: "invalid-input" });
  const parts = formatter(timeZone).formatToParts(epochMs);
  const get = (type: "year" | "month" | "day"): number => {
    const raw = parts.find((part) => part.type === type)?.value;
    const value = Number(raw);
    if (!Number.isInteger(value)) throw Object.assign(new Error("could not resolve local date"), { code: "invalid-input" });
    return value;
  };
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const ordinal = Math.trunc(Date.UTC(year, month - 1, day) / 86_400_000);
  return {
    year,
    month,
    day,
    key: `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    ordinal,
    weekDay: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

function offsetFormatter(timeZone: string): Intl.DateTimeFormat {
  let value = offsetFormatterCache.get(timeZone);
  if (value) return value;
  value = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  offsetFormatterCache.set(timeZone, value);
  return value;
}

/** Zone offset in milliseconds at a given instant (positive east of UTC). */
function offsetAt(epochMs: number, timeZone: string): number {
  const parts = offsetFormatter(timeZone).formatToParts(epochMs);
  const at = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(at("year"), at("month") - 1, at("day"), at("hour"), at("minute"), at("second"));
  // The formatter has no sub-second resolution, so compare whole seconds.
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/**
 * Epoch milliseconds of local midnight starting `date`. Two passes: the first
 * uses the offset at the naive UTC guess, the second re-reads the offset at the
 * corrected instant, which is what makes the DST-transition days come out
 * right. Range queries need this — comparing formatted date strings in SQL
 * would defeat every index.
 */
export function startOfLocalDay(date: Pick<LocalDate, "year" | "month" | "day">, timeZone: string): number {
  const guess = Date.UTC(date.year, date.month - 1, date.day);
  const first = guess - offsetAt(guess, timeZone);
  return guess - offsetAt(first, timeZone);
}

/** Minutes since local midnight (0–1439) at an instant, in the given zone. */
export function localMinuteOfDay(epochMs: number, timeZone: string): number {
  const local = epochMs + offsetAt(epochMs, timeZone);
  return Math.floor((((local % 86_400_000) + 86_400_000) % 86_400_000) / 60_000);
}

/**
 * Epoch milliseconds of `minuteOfDay` on a local day. Re-reads the zone offset
 * at the corrected instant (like `startOfLocalDay`), so a day that changes
 * offset before that minute still lands on the right wall-clock time.
 */
export function localInstant(date: Pick<LocalDate, "year" | "month" | "day">, minuteOfDay: number, timeZone: string): number {
  const guess = Date.UTC(date.year, date.month - 1, date.day) + minuteOfDay * 60_000;
  const first = guess - offsetAt(guess, timeZone);
  return guess - offsetAt(first, timeZone);
}

/** The half-open `[midnight, next midnight)` window of the given local day. */
export function localDayWindow(date: LocalDate, timeZone: string): CoachDayWindow {
  const start = startOfLocalDay(date, timeZone);
  const next = new Date(Date.UTC(date.year, date.month - 1, date.day + 1));
  const end = startOfLocalDay(
    { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() },
    timeZone,
  );
  return { start, end };
}

/** The local day `delta` days from `date` (DST-safe: it reads the zone at 2 h past local midnight). */
export function shiftLocalDate(date: Pick<LocalDate, "year" | "month" | "day">, delta: number, timeZone: string): LocalDate {
  const moved = new Date(Date.UTC(date.year, date.month - 1, date.day + delta));
  const ymd = { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
  return localDateAt(startOfLocalDay(ymd, timeZone) + 2 * 3_600_000, timeZone);
}

/** Whether an active routine falls due on `date` by its cadence (not before it existed). */
export function routineDueOn(routine: CoachRoutine, date: LocalDate, timeZone: string): boolean {
  return dueToday(routine, date, timeZone)
    && date.ordinal >= localDateAt(routine.createdAt, timeZone).ordinal;
}

/** The rhythm that stood on a day, and when it began: a later change makes no earlier day planned or free. */
function rhythmOn({ cadence, earlier = [], createdAt }: CoachRoutine, day: LocalDate, timeZone: string): { cadence: CoachRoutineCadence; since: number } {
  let since = createdAt;
  for (const former of earlier) {
    if (day.ordinal < localDateAt(former.until, timeZone).ordinal) return { cadence: former.cadence, since };
    since = former.until;
  }
  return { cadence, since };
}

function dueToday(routine: CoachRoutine, today: LocalDate, timeZone: string): boolean {
  if (routine.status !== "active") return false;
  const { cadence, since } = rhythmOn(routine, today, timeZone);
  if (cadence.kind === "daily") return true;
  if (cadence.kind === "weekly") return cadence.days.includes(today.weekDay);
  const elapsed = Math.max(0, today.ordinal - localDateAt(since, timeZone).ordinal);
  return elapsed % cadence.everyDays === 0;
}

/** The one rule for a past or current day's state, shared by the week strip and the month map. */
export function classifyDay(due: number, done: number, isToday: boolean): CoachWeekDay["status"] {
  return due === 0 ? "rest"
    : done >= due ? "done"
    : done > 0 ? "partial"
    : isToday ? "open"
    : "missed";
}

/**
 * The 7-day strip. Due = the active routines due by cadence that day (not
 * before the routine existed) plus the commitments planned that day that were
 * not cancelled; done = routine occurrences done that day plus commitments
 * completed that day. No due items is a rest day, everything done is done,
 * some done is partial, today still open is open, anything else is missed
 * (shown as a dashed outline, never as a failure).
 */
function buildWeek(store: CoachStore, today: LocalDate, timeZone: string): CoachWeekDay[] {
  return buildDays(store, today, timeZone, [-6, -5, -4, -3, -2, -1, 0]) as CoachWeekDay[];
}

/** The local Monday–Sunday week that holds today; future days are `future` and never counted as done. */
function buildWeekAhead(store: CoachStore, today: LocalDate, timeZone: string): CoachWeekAheadDay[] {
  const sinceMonday = (today.weekDay + 6) % 7;
  return buildDays(store, today, timeZone, [0, 1, 2, 3, 4, 5, 6].map((index) => index - sinceMonday));
}

function buildDays(store: CoachStore, today: LocalDate, timeZone: string, deltas: number[]): CoachWeekAheadDay[] {
  const days = deltas.map((delta) => shiftLocalDate(today, delta, timeZone));
  const windows = days.map((day) => localDayWindow(day, timeZone));
  // Epoch 0 is the earliest instant a store accepts.
  const span = { start: Math.max(0, windows[0]!.start), end: windows[windows.length - 1]!.end };
  const keyOf = (epochMs: number): string => localDateAt(epochMs, timeZone).key;
  const holds = store.listPracticeHolds({ activeOnly: true });
  const planned = new Map<string, number>();
  for (const item of store.listCommitments({ from: span.start, to: span.end, limit: 500 })) {
    if (item.status === "cancelled" || item.plannedFor === undefined) continue;
    const key = keyOf(item.plannedFor);
    if (activeHoldFor(holds, item.id, key)) continue;
    planned.set(key, (planned.get(key) ?? 0) + 1);
  }
  const completed = new Map<string, number>();
  for (const item of store.listDoneBetween(span, 500)) {
    if (item.completedAt === undefined) continue;
    const key = keyOf(item.completedAt);
    completed.set(key, (completed.get(key) ?? 0) + 1);
  }
  const practiceDone = new Map<string, number>();
  for (const occurrence of store.listRoutineOccurrences({ dateKeys: days.map((day) => day.key), limit: 500 })) {
    if (occurrence.status === "done") practiceDone.set(occurrence.dateKey, (practiceDone.get(occurrence.dateKey) ?? 0) + 1);
  }
  const routines = store.listRoutines("active");
  return days.map((day) => {
    const due = routines.filter((routine) => routineDueOn(routine, day, timeZone) && !activeHoldFor(holds, routine.id, day.key)).length + (planned.get(day.key) ?? 0);
    const done = (practiceDone.get(day.key) ?? 0) + (completed.get(day.key) ?? 0);
    const status: CoachWeekAheadDay["status"] = day.ordinal > today.ordinal ? "future" : classifyDay(due, done, day.key === today.key);
    return { dateKey: day.key, weekday: day.weekDay, due, done, status };
  });
}

export function buildCoachHome(
  store: CoachStore,
  /** `visible` widens today's two lists past the page's cap, for a caller with its own. */
  opts: { now?: number; visible?: number } = {},
): CoachHomeProjection {
  const now = opts.now ?? Date.now();
  const profile = store.profile();
  const timeZone = isCoachTimeZone(profile.timeZone) ? profile.timeZone : "UTC";
  const todayDate = localDateAt(now, timeZone);
  const day = localDayWindow(todayDate, timeZone);

  // Each bucket is one bounded, indexed query plus one count. Home never pulls
  // the open working set into memory to decide what the first few rows are.
  const holds = store.listPracticeHolds({ activeOnly: true });
  const withHeld = <T extends { id: string }>(item: T, dateKey: string): CoachHeldItem<T> => {
    const hold = activeHoldFor(holds, item.id, dateKey);
    return { ...item, ...(hold ? { held: heldView(hold) } : {}) };
  };
  const actions = store.listBucket("today", day, opts.visible ?? TODAY_VISIBLE).map((item) => withHeld(item, todayDate.key));
  const heldTodayCommitments = store.listBucket("today", day, 500)
    .filter((item) => activeHoldFor(holds, item.id, todayDate.key)).length;
  const todayTotal = Math.max(0, store.countBucket("today", day) - heldTodayCommitments);
  const overdue = store.listBucket("overdue", day, OVERDUE_VISIBLE);
  const overdueTotal = store.countBucket("overdue", day);
  const upcomingItems = store.listBucket("upcoming", day, UPCOMING_VISIBLE + 1);
  const upcomingTotal = store.countBucket("upcoming", day);

  const allActiveGoals = store.listGoals("active");
  const allDueRoutines = store.listRoutines("active")
    .filter((routine) => dueToday(routine, todayDate, timeZone));
  const dueRoutines = allDueRoutines.slice(0, opts.visible ?? ROUTINES_VISIBLE);
  const resolved = new Map(
    store.listOccurrencesForDay(todayDate.key)
      .map((occurrence) => [occurrence.routineId, occurrence.status] as const),
  );
  const done = store.listDoneBetween(day, DONE_VISIBLE);
  const routinesDone = allDueRoutines.filter((routine) => resolved.get(routine.id) === "done").length;
  const routinesOpen = allDueRoutines.filter((routine) => !activeHoldFor(holds, routine.id, todayDate.key) && !resolved.has(routine.id)).length;
  const doneCount = store.countDoneBetween(day) + routinesDone;
  const countTotal = doneCount + todayTotal + routinesOpen;

  const goalTitles: Record<string, string> = {};
  const noteGoal = (goalId: string | undefined): void => {
    if (!goalId || goalId in goalTitles) return;
    const goal = store.getGoal(goalId);
    if (goal) goalTitles[goalId] = goal.title;
  };
  for (const item of [...actions, ...done, ...overdue, ...upcomingItems.slice(0, UPCOMING_VISIBLE)]) noteGoal(item.goalId);
  for (const routine of dueRoutines) noteGoal(routine.goalId);

  const latestCheckIn = store.listCheckIns({ limit: 1 })[0];
  const checkIn = latestCheckIn
    && localDateAt(latestCheckIn.createdAt, timeZone).key === todayDate.key
    ? latestCheckIn
    : undefined;

  const insight = store.listInsights("accepted")[0];

  // The newest built week (`coach_weeks`) is the review record; data from
  // before it fall back to the weekly Reflection. When neither exists the
  // anchor is the moment setup was completed — never `profile.updatedAt`,
  // which every tone/timezone edit would push forward and thereby postpone the
  // first review indefinitely.
  const newestWeek = store.listWeeks(1)[0];
  const lastWeeklyReview = newestWeek ?? store.listReflections(50).find((item) => item.kind === "weekly");
  const reviewAnchor = lastWeeklyReview?.createdAt ?? profile.onboardingCompletedAt;
  const reviewDue = profile.onboardingState === "complete"
    && reviewAnchor !== undefined
    && reviewAnchor > 0
    && todayDate.ordinal - localDateAt(reviewAnchor, timeZone).ordinal >= 7;

  const reflection = store.dayReflection(todayDate.key);
  const [next, ...rest] = upcomingItems;

  return {
    revision: store.revision(),
    date: todayDate.key,
    profile: profile.timeZone === timeZone ? profile : { ...profile, timeZone },
    today: {
      // Focus is today's first action and nothing else. An empty day stays
      // visibly empty instead of borrowing tomorrow's work.
      ...(actions[0] ? { focus: actions[0] } : {}),
      actions,
      total: todayTotal,
      routines: dueRoutines.map((routine) => {
        const hold = activeHoldFor(holds, routine.id, todayDate.key);
        return {
          routine,
          dateKey: todayDate.key,
          ...(resolved.has(routine.id) ? { status: resolved.get(routine.id)! } : {}),
          ...(hold ? { held: heldView(hold) } : {}),
        };
      }),
      done,
      count: { done: doneCount, total: countTotal },
      ...(reflection ? { reflection: { text: reflection.text, at: reflection.createdAt } } : {}),
    },
    held: heldToday(store, holds, todayDate.key),
    attention: {
      overdue,
      overdueTotal,
      overloaded: todayTotal > TODAY_VISIBLE,
    },
    upcoming: {
      ...(next ? { next } : {}),
      items: rest.slice(0, UPCOMING_VISIBLE - 1),
      total: upcomingTotal,
    },
    activeGoals: allActiveGoals.slice(0, GOALS_VISIBLE),
    activeGoalTotal: allActiveGoals.length,
    goalTitles,
    ...(checkIn ? { checkIn } : {}),
    ...(insight ? { insight } : {}),
    suggestionCount: store.countProposals("pending"),
    reviewDue,
    ...(newestWeek ? { latestWeek: { id: newestWeek.id, weekKey: newestWeek.weekKey, createdAt: newestWeek.createdAt, ...(newestWeek.acceptedAt !== undefined ? { acceptedAt: newestWeek.acceptedAt } : {}) } } : {}),
    calendar: { enabled: store.calendars().length > 0 },
    week: buildWeek(store, todayDate, timeZone),
    weekAhead: buildWeekAhead(store, todayDate, timeZone),
  };
}
