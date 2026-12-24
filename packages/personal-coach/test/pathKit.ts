// The Path mounted for real over a small world: goals, practices with their week, steps, suggestions.
import type { CoachCommitmentDto, CoachGoalDto, CoachHomeDto, CoachPathDto, CoachProposalDto, CoachRoutineDto, CoachRoutinePatch } from "../widgets/api.ts";
import type { CoachAboutDto } from "../widgets/aboutApi.ts";
import { asked, click, create, mount, named, text } from "./pagesFake.ts";

const { PathPage } = await import("../widgets/PathPage.tsx");
const { createCoachClient } = await import("../widgets/store.ts");

export const TODAY = "2026-12-15"; // a Tuesday
/** Monday to Sunday around it. */
export const WEEK = ["2026-12-14", TODAY, "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"];
export const at = (day: string, time = "12:00"): number => Date.parse(`${day}T${time}:00Z`);
export const measure = { label: "Longest walk", unit: "km", baseline: 4, target: 10, current: 6.5 };
export const walk = { id: "g1", title: "Walk 10 km", why: "Summer in the hills", status: "active", priority: 3, targetAt: at("2027-03-14"), measure } as CoachGoalDto;
export const sit = { id: "g2", title: "Sit less", status: "active", priority: 2, measure: { label: "Hours", unit: "h", baseline: 5, target: 2, current: 4 } } as CoachGoalDto;
export const spanish = { id: "g3", title: "Spanish", status: "paused", priority: 1 } as CoachGoalDto;
export const steps = { id: "r1", goalId: "g1", title: "Steps", cadence: { kind: "daily" }, preferredMinuteOfDay: 480, status: "active", minutes: 12, steps: [{ title: "Step up", sets: 3, reps: 10 }] } as CoachRoutineDto;
export const flat = { id: "r2", goalId: "g1", title: "Flat walk", cadence: { kind: "weekly", days: [2, 4, 0] }, preferredMinuteOfDay: 690, status: "active", minutes: 40 } as CoachRoutineDto;
export const band = { id: "c1", title: "Buy a band", status: "open", plannedFor: at("2026-12-17", "00:00") } as CoachCommitmentDto;
export const calm = { keepSensitive: "ask", topics: [] } as CoachAboutDto;

export interface World {
  goals: CoachGoalDto[]; routines: CoachRoutineDto[]; tasks: CoachCommitmentDto[]; proposals: CoachProposalDto[]; about: CoachAboutDto;
  values: number[]; held: boolean;
  /** `r1|2026-12-14`: that practice was done that day. */
  done: string[];
  finished: NonNullable<CoachPathDto["finished"]>;
  fail: Set<string>; calls: Array<[string, ...unknown[]]>;
}

export function pathOf(world: Pick<World, "goals" | "values"> & Partial<World>, id?: string): CoachPathDto {
  const goal = world.goals.find((one) => one.id === id);
  const practices = (world.routines ?? []).map(({ id: routineId, title, cadence }) => {
    const waits = world.held && routineId === "r1";
    const week = WEEK.map((dateKey) => ({
      dateKey, skipped: false, done: !!world.done?.includes(`${routineId}|${dateKey}`),
      due: !(waits && dateKey >= TODAY) && (cadence.kind === "daily" || (cadence.kind === "weekly" && cadence.days.includes(new Date(at(dateKey)).getUTCDay()))),
    }));
    return { routineId, title, days: week, week, next: week.find((day) => day.dateKey >= TODAY && day.due && !day.done)?.dateKey ?? null };
  });
  return { date: TODAY, practices, finished: world.finished ?? [], goal: goal?.measure ? {
    id: goal.id, title: goal.title, measure: goal.measure, current: goal.measure.current ?? null, progressPct: 40,
    series: world.values.map((value, i) => { const day = new Date(at("2026-11-17") + i * 7 * 86_400_000).toISOString().slice(0, 10); return { at: at(day), dateKey: day, value }; }),
    milestones: [{ pct: 25, reachedAt: at("2026-12-05"), dateKey: "2026-12-05" }, { pct: 50, reachedAt: null, dateKey: null }, { pct: 100, reachedAt: null, dateKey: null }],
    projection: { at: at("2027-02-25"), dateKey: "2027-02-25", reason: null },
  } : null } as unknown as CoachPathDto;
}

export async function open(over: Partial<World> = {}) {
  const world: World = {
    goals: [walk, sit, spanish], routines: [steps, flat], tasks: [band], proposals: [], about: calm, values: [4, 4.5, 5, 6.5], held: false,
    done: ["r1|2026-12-14"], finished: [], fail: new Set(), calls: [], ...over,
  };
  const everyPractice = new Map(world.routines.map((routine) => [routine.id, routine]));
  const call = <T,>(name: string, run: (...args: never[]) => T) => async (...args: unknown[]): Promise<T> => {
    world.calls.push([name, ...args]);
    if (world.fail.has(name)) throw new Error("offline");
    return structuredClone(run(...args as never[]));
  };
  const patch = (id: string, change: object): void => { world.goals = world.goals.map((goal) => (goal.id === id ? { ...goal, ...change } as CoachGoalDto : goal)); };
  const leave = (id: string): void => { world.tasks = world.tasks.filter((task) => task.id !== id); };
  const api = {
    projectId: "p1",
    home: call("home", () => ({ revision: 1, date: TODAY, profile: { timeZone: "UTC" }, today: { actions: [], total: 0, routines: [{ routine: steps, dateKey: TODAY, }] }, held: world.held ? [{ id: "r1", title: steps.title, reason: "The knee pulls.", since: 1, scope: "until_better", reviewOn: "2099-01-05" }] : [], upcoming: { items: [], total: 0 }, attention: { overdue: [] }, activeGoals: [] }) as unknown as CoachHomeDto),
    goals: call("goals", () => world.goals), commitments: call("commitments", () => world.tasks), routines: call("routines", () => world.routines), proposals: call("proposals", () => world.proposals),
    path: call("path", (id?: string) => {
      if (id && !world.goals.some((goal) => goal.id === id)) throw new Error("goal not found");
      return pathOf(world, id);
    }),
    about: { read: call("about", () => world.about) },
    updateGoal: call("updateGoal", (id: string, change: object) => patch(id, change)), logMeasure: call("logMeasure", (id: string, value: number) => patch(id, { measure: { ...measure, current: value } })),
    createGoal: call("createGoal", ({ title }: { title: string }) => { const goal = { id: "g9", title, status: "active", priority: 2 } as CoachGoalDto; world.goals = [...world.goals, goal]; return goal; }),
    setPrimaryGoal: call("setPrimaryGoal", () => undefined), clearPrimaryGoal: call("clearPrimaryGoal", () => undefined),
    updateRoutine: call("updateRoutine", (id: string, { minutes, preferredMinuteOfDay, ...change }: CoachRoutinePatch) => {
      const next = { ...everyPractice.get(id)!, ...change } as CoachRoutineDto;
      if (minutes === null) delete next.minutes; else if (minutes !== undefined) next.minutes = minutes;
      if (preferredMinuteOfDay === null) delete next.preferredMinuteOfDay; else if (preferredMinuteOfDay !== undefined) next.preferredMinuteOfDay = preferredMinuteOfDay;
      everyPractice.set(id, next);
      world.routines = [...everyPractice.values()].filter(({ status }) => status === "active");
      return next;
    }),
    createCommitment: call("createCommitment", (input: { title: string }) => { world.tasks = [...world.tasks, { id: "c9", status: "open", ...input } as CoachCommitmentDto]; }),
    completeCommitment: call("completeCommitment", (id: string) => { world.finished = [...world.finished, { id, goalId: "g1", dateKey: TODAY }]; leave(id); }),
    skipCommitment: call("skipCommitment", (id: string) => leave(id)),
    reopenCommitment: call("reopenCommitment", () => { world.finished = []; world.tasks = [band]; }), editCommitment: call("editCommitment", (id: string, change: object) => { world.tasks = world.tasks.map((task) => (task.id === id ? { ...task, ...change } : task)); }),
    rescheduleCommitment: call("rescheduleCommitment", (id: string, plannedFor: number) => { world.tasks = world.tasks.map((task) => (task.id === id ? { ...task, plannedFor } : task)); }),
    acceptProposal: call("acceptProposal", () => { world.proposals = []; }), rejectProposal: call("rejectProposal", () => { world.proposals = []; }),
  };
  const client = createCoachClient({ api: api as never, openSession: async () => undefined, friendlyError: (action: string) => action } as never);
  const { log, props } = asked();
  const view = await mount(create(PathPage, { ...props, api, client }));
  return {
    ...view, world, log, client,
    made: (name: string): unknown[][] => world.calls.filter(([what]) => what === name).map(([, ...args]) => args),
    /** The row about it. */
    line: (words: string): HTMLElement => named(view.root, new RegExp(words), "li"),
    all: () => text(view.root),
    entry: (within: ParentNode, id: string) => click(within.querySelector(`[data-entry="${id}"]`)!),
  };
}
