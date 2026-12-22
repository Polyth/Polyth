/**
 * Practice results: the DTO a result is shown as, the records the reply engine
 * needs, and applying an accepted offer. The pure decisions live in
 * `runReply.ts`; this file only reads the store and shapes the response.
 */
import type { CoachRoutine, CoachStore, CoachPracticeResult } from "./index.ts";
import type { CoachStep } from "./practice.ts";
import { localDateAt, routineDueOn, shiftLocalDate, type LocalDate } from "./home.ts";
import {
  pickHeadline, pickOffer, sameAmount, type CoachFeel, type CoachRunAmount, type CoachRunHeadline,
  type CoachRunOffer, type CoachRunOutcome, type CoachRunWeekDay,
} from "./runReply.ts";

export interface CoachPracticeResultDto {
  id: string;
  kind: "routine" | "commitment";
  itemId: string;
  date: string;
  outcome: CoachRunOutcome;
  stepsDone?: number;
  stepsTotal?: number;
  activeSeconds?: number;
  feel?: CoachFeel;
  note?: string;
  measure?: { goalId: string; label: string; unit?: string; value: number; entryId: string };
  measureField?: { goalId: string; label: string; unit?: string; baseline: number; target: number; last?: number; expanded: boolean };
  offerState?: "accepted" | "declined";
  adjustment?: { stepIndex?: number; title: string; from: CoachRunAmount; to: CoachRunAmount };
  createdAt: number;
  updatedAt: number;
}

export interface CoachResultResponse {
  result: CoachPracticeResultDto;
  reply: { headline: CoachRunHeadline; offer?: CoachRunOffer };
  week?: CoachRunWeekDay[];
}

const dateOfKey = (key: string): LocalDate => {
  const [year, month, day] = key.split("-").map(Number) as [number, number, number];
  return {
    year, month, day, key,
    ordinal: Math.trunc(Date.UTC(year, month - 1, day) / 86_400_000),
    weekDay: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
};

/** The item a result belongs to: its title and goal. */
export function resultItem(store: CoachStore, kind: "routine" | "commitment", itemId: string): { title: string; goalId?: string } | undefined {
  const item = kind === "routine" ? store.getRoutine(itemId) : store.getCommitment(itemId);
  return item ? { title: item.title, ...(item.goalId ? { goalId: item.goalId } : {}) } : undefined;
}

/** The measure entry linked to a result, with its goal's label; absent when either is gone. */
export function resultMeasure(store: CoachStore, record: CoachPracticeResult): CoachPracticeResultDto["measure"] {
  if (!record.measureEntryId) return undefined;
  const entry = store.getMeasureEntry(record.measureEntryId);
  const measure = entry ? store.getGoal(entry.goalId)?.measure : undefined;
  if (!entry || !measure) return undefined;
  return { goalId: entry.goalId, label: measure.label, ...(measure.unit ? { unit: measure.unit } : {}), value: entry.value, entryId: entry.id };
}

export function toResultDto(store: CoachStore, record: CoachPracticeResult): CoachPracticeResultDto {
  const item = resultItem(store, record.kind, record.itemId);
  const goal = item?.goalId ? store.getGoal(item.goalId) : undefined;
  const dto: CoachPracticeResultDto = {
    id: record.id, kind: record.kind, itemId: record.itemId, date: record.date, outcome: record.outcome,
    ...(record.stepsDone !== undefined ? { stepsDone: record.stepsDone } : {}),
    ...(record.stepsTotal !== undefined ? { stepsTotal: record.stepsTotal } : {}),
    ...(record.activeSeconds !== undefined ? { activeSeconds: record.activeSeconds } : {}),
    ...(record.feel ? { feel: record.feel } : {}),
    ...(record.note ? { note: record.note } : {}),
    ...(record.offerState ? { offerState: record.offerState } : {}),
    ...(record.adjustment ? { adjustment: record.adjustment } : {}),
    createdAt: record.createdAt, updatedAt: record.updatedAt,
  };
  const measure = resultMeasure(store, record);
  if (measure) dto.measure = measure;
  if (goal?.measure) {
    const entries = store.listMeasureEntries(goal.id, 60);
    const own = record.measureEntryId ? entries.findIndex((entry) => entry.id === record.measureEntryId) : -1;
    const last = own >= 0 ? entries[own + 1] : record.measureEntryId ? undefined : entries[0];
    const earlier = store.listPracticeResults({ kind: record.kind, itemId: record.itemId, toDate: record.date, limit: 20 })
      .find((other) => other.id !== record.id && other.date < record.date);
    dto.measureField = {
      goalId: goal.id, label: goal.measure.label, ...(goal.measure.unit ? { unit: goal.measure.unit } : {}),
      baseline: goal.measure.baseline, target: goal.measure.target,
      ...(last ? { last: last.value } : {}),
      expanded: earlier !== undefined && resultMeasure(store, earlier) !== undefined,
    };
  }
  return dto;
}

/** The 7-day strip of one routine ending at `date`, oldest first. */
function routineWeek(store: CoachStore, routine: CoachRoutine, date: LocalDate, timeZone: string, todayKey: string): { days: CoachRunWeekDay[]; done: number; due: number } {
  const days = [-6, -5, -4, -3, -2, -1, 0].map((delta) => shiftLocalDate(date, delta, timeZone));
  const occurrences = new Map(store.listRoutineOccurrences({ routineId: routine.id, dateKeys: days.map((day) => day.key), limit: 20 })
    .map((occurrence) => [occurrence.dateKey, occurrence]));
  const results = new Map(store.listPracticeResults({ kind: "routine", itemId: routine.id, fromDate: days[0]!.key, toDate: date.key, limit: 20 })
    .map((result) => [result.date, result]));
  let done = 0;
  let due = 0;
  const strip = days.map((day): CoachRunWeekDay => {
    const isDue = routineDueOn(routine, day, timeZone);
    if (isDue) due += 1;
    const occurrence = occurrences.get(day.key);
    if (occurrence?.status === "done") {
      done += 1;
      const outcome = results.get(day.key)?.outcome
        ?? (occurrence.reason === "easy" ? "easy" : occurrence.reason === "partial" ? "partial" : "done");
      return { date: day.key, state: outcome };
    }
    if (occurrence?.status === "skipped") return { date: day.key, state: "missed" };
    if (!isDue) return { date: day.key, state: "rest" };
    return { date: day.key, state: day.key >= todayKey ? "open" : "missed" };
  });
  return { days: strip, done, due };
}

export function buildResultResponse(store: CoachStore, record: CoachPracticeResult, now: number): CoachResultResponse {
  const timeZone = store.profile().timeZone;
  const date = dateOfKey(record.date);
  const item = resultItem(store, record.kind, record.itemId);
  const title = item?.title ?? "";
  const routine = record.kind === "routine" ? store.getRoutine(record.itemId) : undefined;
  const priorResult = store.listPracticeResults({ kind: record.kind, itemId: record.itemId, toDate: record.date, limit: 5 })
    .some((other) => other.id !== record.id && other.date < record.date);

  let measure: Parameters<typeof pickHeadline>[0]["measure"];
  const linked = resultMeasure(store, record);
  if (linked) {
    const goalMeasure = store.getGoal(linked.goalId)!.measure!;
    const entries = store.listMeasureEntries(linked.goalId, 60);
    const own = entries.findIndex((entry) => entry.id === linked.entryId);
    measure = {
      baseline: goalMeasure.baseline, target: goalMeasure.target, ...(goalMeasure.unit ? { unit: goalMeasure.unit } : {}),
      value: linked.value,
      earlier: entries.slice(own + 1).map((entry) => entry.value).reverse(),
    };
  }

  let dueBefore: Array<{ date: string; resolved: "done" | "skipped" | "none" }> | undefined;
  let hasEarlierDone: boolean | undefined;
  let week: { done: number; due: number } | undefined;
  let strip: CoachRunWeekDay[] | undefined;
  let earlierDoneOccurrence = false;
  if (routine) {
    const keys = Array.from({ length: 14 }, (_, i) => shiftLocalDate(date, -(i + 1), timeZone));
    const occurrences = new Map(store.listRoutineOccurrences({ routineId: routine.id, dateKeys: keys.map((day) => day.key), limit: 30 })
      .map((occurrence) => [occurrence.dateKey, occurrence.status]));
    dueBefore = keys.filter((day) => routineDueOn(routine, day, timeZone))
      .map((day) => ({ date: day.key, resolved: occurrences.get(day.key) ?? "none" }));
    const all = store.listRoutineOccurrences({ routineId: routine.id, limit: 500 });
    earlierDoneOccurrence = all.some((occurrence) => occurrence.status === "done" && occurrence.dateKey < record.date);
    hasEarlierDone = earlierDoneOccurrence;
    const computed = routineWeek(store, routine, date, timeZone, localDateAt(now, timeZone).key);
    week = { done: computed.done, due: computed.due };
    strip = computed.days;
  }

  const reply: CoachResultResponse["reply"] = {
    headline: pickHeadline({
      kind: record.kind, title, date: record.date, outcome: record.outcome,
      ...(record.stepsDone !== undefined ? { stepsDone: record.stepsDone } : {}),
      ...(record.stepsTotal !== undefined ? { stepsTotal: record.stepsTotal } : {}),
      ...(record.activeSeconds !== undefined ? { activeSeconds: record.activeSeconds } : {}),
      ...(measure ? { measure } : {}),
      first: !priorResult && !earlierDoneOccurrence,
      ...(dueBefore ? { dueBefore } : {}),
      ...(hasEarlierDone !== undefined ? { hasEarlierDone } : {}),
      ...(week ? { week } : {}),
    }),
  };
  const offer = routine ? offerFor(store, routine, record) : undefined;
  if (offer) reply.offer = offer;
  return { result: toResultDto(store, record), reply, ...(strip ? { week: strip } : {}) };
}

/** The offer a result currently earns, or `undefined`. */
export function offerFor(store: CoachStore, routine: CoachRoutine, record: CoachPracticeResult): CoachRunOffer | undefined {
  return pickOffer({
    date: record.date, outcome: record.outcome, ...(record.feel ? { feel: record.feel } : {}),
    routine: { title: routine.title, ...(routine.minutes !== undefined ? { minutes: routine.minutes } : {}), ...(routine.steps ? { steps: routine.steps } : {}) },
    results: store.listPracticeResults({ kind: "routine", itemId: routine.id, limit: 60 }),
  });
}

/** Apply an offer to the routine: the target step (and the practice minutes with a timed step) or the practice minutes. */
export function applyOffer(store: CoachStore, routine: CoachRoutine, offer: CoachRunOffer): void {
  if (offer.stepIndex === undefined) {
    if (!("minutes" in offer.to)) return;
    store.updateRoutine(routine.id, { minutes: offer.to.minutes });
    return;
  }
  const steps: CoachStep[] = (routine.steps ?? []).map((step) => ({ ...step }));
  const step = steps[offer.stepIndex];
  if (!step) return;
  let minutes: number | undefined;
  if ("minutes" in offer.to && "minutes" in offer.from) {
    step.minutes = offer.to.minutes;
    if (routine.minutes !== undefined) minutes = Math.min(240, Math.max(1, routine.minutes + offer.to.minutes - offer.from.minutes));
  } else if ("reps" in offer.to) {
    step.reps = offer.to.reps;
  }
  store.updateRoutine(routine.id, { steps, ...(minutes !== undefined ? { minutes } : {}) });
}

export { sameAmount };

/** A practice done without opening it: what the page's ring sends to `POST /results`. No time is known, so none is told. */
export function recordPracticeDone(store: CoachStore, routine: CoachRoutine, dateKey: string): CoachPracticeResult {
  const steps = routine.steps?.length || (routine.minutes ? 1 : 0);
  store.setRoutineOccurrence({ routineId: routine.id, dateKey, status: "done" });
  return store.savePracticeResult({
    kind: "routine", itemId: routine.id, date: dateKey, outcome: "done", ...(steps ? { stepsDone: steps, stepsTotal: steps } : {}), activeSeconds: 0,
  });
}
