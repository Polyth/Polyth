// One week for everything that is done for a goal: what each day holds, how much is done, what is next.
import { daysBetween, shiftDay, weekOf } from "@polyth/standing-chat";
import type { CoachCommitmentDto, CoachGoalDto, CoachHeldDto, CoachPathDto, CoachPracticeDayDto, CoachRoutineDto } from "./api.ts";
import { coachLocalDateKey, coachMinuteOfDay } from "./coachTime.ts";
import { mainGoal } from "./pathModel.ts";

/** Done; still to come, today included; planned and not done; nothing planned. */
export type DayMark = "done" | "ahead" | "open" | "rest";

/** A practice or a step towards the goal, on the same seven days. */
export interface PlanRow {
  key: string;
  title: string;
  /** Monday first. */
  marks: DayMark[];
  /** The next day it is for; null waits for one of its own, or rests. */
  day: string | null;
  minute?: number;
  practice?: CoachRoutineDto;
  step?: CoachCommitmentDto;
  held?: CoachHeldDto;
}

export interface WeekSource {
  goals: readonly CoachGoalDto[];
  routines: readonly CoachRoutineDto[];
  tasks: readonly CoachCommitmentDto[];
  week: Pick<CoachPathDto, "practices" | "finished">;
  held: ReadonlyMap<string, CoachHeldDto>;
  today: string;
  timeZone: string;
}

export interface WeekPlan { rows: PlanRow[]; done: number; all: number }

/** The seven days of the week `today` is in, Monday first. */
export const daysOfWeek = (today: string): string[] => Array.from({ length: 7 }, (_, index) => shiftDay(weekOf(today), index));

const markOf = (day: CoachPracticeDayDto | undefined, today: string): DayMark =>
  day?.done ? "done" : !day?.due ? "rest" : day.dateKey < today || day.skipped ? "open" : "ahead";

const byHour = (a: PlanRow, b: PlanRow): number => (a.minute ?? 1440) - (b.minute ?? 1440);

/** Practices by their hour, then steps by their day; what has none of its own stands last. Equal ones stay as
 *  they came, or as they were first `seen`: so one that is finished or taken out keeps its place. */
export const inOrder = (rows: readonly PlanRow[], seen: ReadonlyMap<string, number> = new Map()): PlanRow[] => [...rows].sort((a, b) =>
  Number(!!a.step) - Number(!!b.step)
  || (a.step ? (a.day ?? "9999").localeCompare(b.day ?? "9999") : 0)
  || byHour(a, b)
  || (a.practice?.createdAt ?? 0) - (b.practice?.createdAt ?? 0)
  || (seen.get(a.key) ?? 0) - (seen.get(b.key) ?? 0));

/** What is done for this goal. What names no goal under way stands under the main one, so nothing is out of sight. */
function ofGoal<T extends { goalId?: string }>(items: readonly T[], goal: CoachGoalDto | undefined, goals: readonly CoachGoalDto[]): T[] {
  if (!goal) return [...items];
  const under = new Set(goals.filter(({ status }) => status === "active" || status === "paused").map(({ id }) => id));
  const main = mainGoal(goals)?.id === goal.id;
  return items.filter(({ goalId }) => goalId === goal.id || (main && !(goalId && under.has(goalId))));
}

/** The rows of a goal's week, and how much of the week is done. */
export function weekPlan(source: WeekSource, goal: CoachGoalDto | undefined): WeekPlan {
  const { goals, held, today, timeZone, week } = source;
  const days = daysOfWeek(today);
  const practices = ofGoal(source.routines, goal, goals).map((practice): PlanRow => {
    const facts = week.practices.find(({ routineId }) => routineId === practice.id);
    const known = new Map((facts?.week ?? facts?.days ?? []).map((day) => [day.dateKey, day]));
    const waits = held.get(practice.id);
    return {
      key: practice.id, title: practice.title, practice, marks: days.map((day) => markOf(known.get(day), today)), day: facts?.next ?? null,
      ...(practice.preferredMinuteOfDay === undefined ? {} : { minute: practice.preferredMinuteOfDay }), ...(waits ? { held: waits } : {}),
    };
  });
  const steps = ofGoal(source.tasks, goal, goals).filter(({ status }) => status === "open").map((step): PlanRow => {
    const at = step.dueAt ?? step.plannedFor;
    const on = at === undefined ? null : coachLocalDateKey(at, timeZone);
    // A day that has gone by is not held against anyone: the step simply has none now.
    const day = on && daysBetween(today, on) >= 0 ? on : null;
    return {
      key: step.id, title: step.title, step, day, marks: days.map((one) => (one === day ? "ahead" : "rest")),
      ...(step.dueAt !== undefined && day ? { minute: coachMinuteOfDay(step.dueAt, timeZone) } : {}),
    };
  });
  const rows = inOrder([...practices, ...steps]);
  const planned = rows.flatMap(({ marks }) => marks).filter((mark) => mark !== "rest");
  // A finished step has left the rows, not the week.
  const finished = ofGoal(week.finished ?? [], goal, goals).length;
  return { rows, done: planned.filter((mark) => mark === "done").length + finished, all: planned.length + finished };
}

/** What comes next. An hour that has gone by leaves only its day. */
export function nextOf(rows: readonly PlanRow[], today: string, minuteNow: number): { day: string; minute?: number } | null {
  const ahead = rows.flatMap(({ day, minute }) => (day ? [{ day, ...(minute === undefined || (day === today && minute < minuteNow) ? {} : { minute }) }] : []));
  return ahead.sort((a, b) => a.day.localeCompare(b.day) || (a.minute ?? 1440) - (b.minute ?? 1440))[0] ?? null;
}
