import { daysBetween, shiftDay } from "@polyth/standing-chat";
import type { CoachAboutDto } from "./aboutApi.ts";
import type { CoachCommitmentDto, CoachGoalDto, CoachHeldDto, CoachHomeDto, CoachMilestoneDto, CoachPathDto, CoachRoutineDto } from "./api.ts";
import { coachLocalDateKey, coachMinuteOfDay } from "./coachTime.ts";
import { currentLocale } from "./strings.ts";

type Goal = NonNullable<CoachPathDto["goal"]>;

/** A `YYYY-MM-DD` key as a UTC timestamp (a calendar date has no zone; it is formatted back in UTC). */
export function keyToUtc(key: string): number {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y!, (m ?? 1) - 1, d ?? 1);
}

function format(utc: number, options: Intl.DateTimeFormatOptions): string {
  try { return new Intl.DateTimeFormat(currentLocale(), { timeZone: "UTC", ...options }).format(utc); } catch { return ""; }
}

/** "28 лютого" / "28 лют". */
export const dayMonth = (key: string, month: "long" | "short" = "long"): string => format(keyToUtc(key), { day: "numeric", month });
/** "вівторок" for a weekday number (0 = Sunday); 2021-01-03 was a Sunday. */
export const weekdayName = (weekday: number, width: "long" | "short" = "long"): string => format(Date.UTC(2021, 0, 3 + weekday), { weekday: width });
/** Monday-first weekday numbers (0 = Sunday). */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

// --- milestones -------------------------------------------------------------------------------

export interface MilestoneRow {
  pct: number;
  /** The value that crosses the mark, in the goal's own number. */
  value: number;
  reached: boolean;
  dateKey: string | null;
  next: boolean;
}

export function milestoneRows(goal: Goal): MilestoneRow[] {
  const span = goal.measure.target - goal.measure.baseline;
  let nextSeen = false;
  return goal.milestones.map((ms: CoachMilestoneDto) => {
    const reached = ms.reachedAt !== null;
    const next = !reached && !nextSeen;
    if (next) nextSeen = true;
    return { pct: ms.pct, value: Number((goal.measure.baseline + (span * ms.pct) / 100).toFixed(2)), reached, dateKey: ms.dateKey, next };
  });
}

// --- the page of the way ----------------------------------------------------------------------

/** The goal the page opens with: the one chosen as main, else one that can be drawn, else the first. */
export function mainGoal(goals: readonly CoachGoalDto[]): CoachGoalDto | undefined {
  const active = goals.filter(({ status }) => status === "active");
  return active.find(({ priority }) => priority === 3) ?? active.find(({ measure }) => measure) ?? active[0] ?? goals.find(({ status }) => status === "paused");
}

/** Practices and tasks that wait for the sake of health, by id. */
export const heldItems = (home: CoachHomeDto | undefined): Map<string, CoachHeldDto> =>
  new Map((home?.held ?? []).map(({ id, title: _, ...held }) => [id, held]));

/** Fewer results than this lead nowhere yet. */
export const RESULTS_FOR_A_DATE = 4;

export type Leads =
  | { kind: "reached" | "few" | "unclear" | "far" }
  /** Health first: no date is promised. */
  | { kind: "held"; reason: string; reviewOn?: string }
  | { kind: "date"; day: string }
  /** Something is being looked after that may touch this goal: nothing is said. */
  | { kind: "quiet" };

export function leadsTo(goal: Goal, goalId: string, held: ReadonlyMap<string, CoachHeldDto>, items: ReadonlyArray<{ id: string; goalId?: string }>, about: CoachAboutDto | null): Leads {
  if (goal.projection.reason === "reached") return { kind: "reached" };
  const waiting = items.find((item) => item.goalId === goalId && held.has(item.id));
  if (waiting) { const { reason, reviewOn } = held.get(waiting.id)!; return { kind: "held", reason, ...(reviewOn ? { reviewOn } : {}) }; }
  if (new Set(goal.series.map(({ dateKey }) => dateKey)).size < RESULTS_FOR_A_DATE) return { kind: "few" };
  const guarded = !about || about.topics.some(({ topic, facts }) => (topic === "injuries" || topic === "limits") && facts.some(({ state }) => state !== "past"));
  if (guarded) return { kind: "quiet" };
  if (goal.projection.dateKey) return { kind: "date", day: goal.projection.dateKey };
  return { kind: goal.projection.reason === "too-far" ? "far" : "unclear" };
}

export interface NextLine {
  key: string;
  /** Without one it waits for a day of its own. */
  day: string | null;
  minute?: number;
  title: string;
  task?: CoachCommitmentDto;
}

/** The next day a rhythm falls on, from tomorrow on; an interval's start is known to the server alone. */
export function nextDayOf(cadence: CoachRoutineDto["cadence"], today: string): string | null {
  if (cadence.kind === "daily") return shiftDay(today, 1);
  if (cadence.kind !== "weekly") return null;
  for (let ahead = 1; ahead <= 7; ahead += 1) {
    const day = shiftDay(today, ahead);
    if (cadence.days.includes(new Date(`${day}T00:00:00Z`).getUTCDay())) return day;
  }
  return null;
}

/** What comes next, by day: tasks, and the practices that are not simply every day. */
export function nextLines(input: { tasks: readonly CoachCommitmentDto[]; routines: readonly CoachRoutineDto[]; home: CoachHomeDto | undefined; held: ReadonlyMap<string, CoachHeldDto>; today: string; timeZone: string }): NextLine[] {
  const { today, timeZone, held } = input;
  const lines: NextLine[] = input.tasks.filter(({ status }) => status === "open").map((task) => {
    const at = task.dueAt ?? task.plannedFor;
    const day = at === undefined ? null : coachLocalDateKey(at, timeZone);
    return {
      // A day that has gone by is not held against anyone: the task simply has none now.
      key: task.id, day: day && daysBetween(today, day) >= 0 ? day : null, title: task.title, task,
      ...(task.dueAt !== undefined && day && daysBetween(today, day) >= 0 ? { minute: coachMinuteOfDay(task.dueAt, timeZone) } : {}),
    };
  });
  const practices = input.routines.filter(({ id }) => held.get(id)?.scope !== "until_better").flatMap((routine): Array<NextLine & { daily: boolean }> => {
    const now = input.home?.today.routines.some((due) => due.routine.id === routine.id && !due.status && !due.held);
    const day = now ? today : nextDayOf(routine.cadence, today);
    return day ? [{ key: routine.id, day, title: routine.title, daily: routine.cadence.kind === "daily", ...(routine.preferredMinuteOfDay === undefined ? {} : { minute: routine.preferredMinuteOfDay }) }] : [];
  });
  const apart = practices.filter(({ daily }) => !daily);
  const shown = apart.length || lines.length ? apart : practices.slice(0, 1);
  lines.push(...shown.map(({ daily: _, ...line }) => line));
  return lines.sort((a, b) => (a.day ?? "9999").localeCompare(b.day ?? "9999") || (a.minute ?? 1440) - (b.minute ?? 1440));
}
