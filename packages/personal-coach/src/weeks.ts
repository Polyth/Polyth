/**
 * Coach stage 4: the weekly summary. Built from the records of one local ISO
 * week, once per `week_key` (`coach_weeks`), whatever the notification
 * setting. Five cards, every number counted from records (`facts.ts` and the
 * practice results): days with practice, the goal's change, best day and best
 * practice, one observation only when the data supports it, and next week's
 * focus as real pending proposals. No model turn: the one turn is the
 * person's "discuss" (`weekRoutes.ts`).
 */
import type { JsonObject } from "@polyth/contracts";
import { dayFacts, type DayFacts } from "./facts.ts";
import { pathGoal, snapshotOf } from "./factsLoad.ts";
import {
  isCoachTimeZone, localDateAt, localDayWindow, localInstant, localMinuteOfDay, shiftLocalDate, type LocalDate,
} from "./home.ts";
import type { CoachProposal, CoachRoutine, CoachStore, CoachWeekRecord } from "./index.ts";
import { momentOf } from "./moments.ts";
import { clock, resolveCoachLocale } from "./outreachCopy.ts";
import { applyOffer, offerFor } from "./results.ts";
import { offerTarget, sameAmount, type CoachRunAmount, type CoachRunOffer } from "./runReply.ts";
import { weekCopyCatalogs, type WeekCopyId } from "./weeksCopy.ts";

export const WEEK_SCHEMA = "polyth.personal-coach.week.v1";
/** The observation needs this many timed records, and each half of the day at least `OBS_MIN_EACH`. */
export const WEEK_OBS = { minRecords: 6, minEach: 2, minDiff: 0.2, morningBefore: 12 * 60, eveningFrom: 17 * 60 } as const;
export const WEEK_FOCUS_MAX = 2;
/** The preferred time a "move" proposal suggests. */
export const WEEK_MOVE_MINUTES = { morning: 8 * 60, evening: 19 * 60 } as const;
const MARK_PREFIX = "weeks:skip:";
const LIMIT = 500;

const isoDay = (date: LocalDate): number => date.weekDay === 0 ? 7 : date.weekDay;

export interface WeekRange { weekKey: string; from: LocalDate; to: LocalDate; days: LocalDate[] }

/** The local ISO week (Monday to Sunday) containing `date`, keyed `YYYY-Www`. */
export function weekRangeOf(date: LocalDate, timeZone: string): WeekRange {
  const monday = shiftLocalDate(date, 1 - isoDay(date), timeZone);
  const thursday = shiftLocalDate(monday, 3, timeZone);
  const jan1 = Math.trunc(Date.UTC(thursday.year, 0, 1) / 86_400_000);
  const week = Math.floor((thursday.ordinal - jan1) / 7) + 1;
  const days = [0, 1, 2, 3, 4, 5, 6].map((d) => shiftLocalDate(monday, d, timeZone));
  return { weekKey: `${thursday.year}-W${String(week).padStart(2, "0")}`, from: days[0]!, to: days[6]!, days };
}

const zoneOf = (store: CoachStore): string => {
  const zone = store.profile().timeZone;
  return isCoachTimeZone(zone) ? zone : "UTC";
};

const copyOf = (locale: string | undefined, id: WeekCopyId, values: Record<string, string | number> = {}): string => {
  const catalog = weekCopyCatalogs[resolveCoachLocale(locale)] ?? weekCopyCatalogs.en!;
  return catalog[id].replace(/\{(\w+)\}/g, (whole, key: string) => values[key] === undefined ? whole : String(values[key]));
};

/** The week in one plain sentence. "Most days" needs four of them and more than half of the planned ones. */
export function weekDaysPhrase(locale: string | undefined, practiceDays: number, plannedDays: number): string {
  if (plannedDays === 0) return copyOf(locale, "daysNone");
  const catalog = weekCopyCatalogs[resolveCoachLocale(locale)] ?? weekCopyCatalogs.en!;
  const id = practiceDays === 0 ? "daysQuiet" : practiceDays >= 4 && practiceDays * 2 > plannedDays ? "daysMost" : "daysSome";
  return catalog[id] ?? copyOf(locale, "daysPhrase", { days: practiceDays, planned: plannedDays });
}

export const weekDiscussShown = (locale: string | undefined): string => copyOf(locale, "discussShown");

const round1 = (n: number): number => Math.round(n * 10) / 10;

export interface WeekObservation { kind: "morning" | "evening"; morningMinutes: number; eveningMinutes: number; records: number; text: string }

/** Morning (before 12:00) against evening (from 17:00): average active minutes per record. */
export function observationOf(
  records: readonly { minuteOfDay: number; activeSeconds: number }[],
  locale: string | undefined,
): WeekObservation | undefined {
  const timed = records.filter((r) => r.activeSeconds > 0);
  const morning = timed.filter((r) => r.minuteOfDay < WEEK_OBS.morningBefore);
  const evening = timed.filter((r) => r.minuteOfDay >= WEEK_OBS.eveningFrom);
  if (timed.length < WEEK_OBS.minRecords || morning.length < WEEK_OBS.minEach || evening.length < WEEK_OBS.minEach) return undefined;
  const avg = (rows: typeof timed): number => rows.reduce((a, r) => a + r.activeSeconds, 0) / rows.length / 60;
  const m = avg(morning);
  const e = avg(evening);
  const hi = Math.max(m, e);
  if (hi === 0 || Math.abs(m - e) / hi < WEEK_OBS.minDiff) return undefined;
  const kind = m > e ? "morning" : "evening";
  const a = round1(hi);
  const b = round1(Math.min(m, e));
  return {
    kind, morningMinutes: round1(m), eveningMinutes: round1(e), records: timed.length,
    text: copyOf(locale, kind === "morning" ? "obsMorning" : "obsEvening", { a, b }),
  };
}

export interface WeekProposalRef {
  id: string;
  kind: "time" | "raise" | "easy";
  routineId: string;
  summary: string;
  reason: string;
}

const amountText = (amount: CoachRunAmount, locale: string | undefined): string =>
  "minutes" in amount ? `${amount.minutes} ${copyOf(locale, "unitMin")}`
    : `${amount.sets ? `${amount.sets}×` : ""}${amount.reps}${amount.unit ? ` ${amount.unit}` : ""}`;

interface FocusInput {
  store: CoachStore;
  weekKey: string;
  locale: string | undefined;
  /** Routines with done days in the week, most practiced first. */
  practiced: { routine: CoachRoutine; doneDays: number }[];
  observation: WeekObservation | undefined;
  results: ReturnType<CoachStore["listPracticeResults"]>;
}

/** 1–2 changes as real pending proposals, each carrying the week key. */
function createFocus(input: FocusInput): WeekProposalRef[] {
  const { store, weekKey, locale } = input;
  const out: WeekProposalRef[] = [];
  const add = (kind: WeekProposalRef["kind"], routine: CoachRoutine, summary: string, reason: string, changes: JsonObject): void => {
    if (out.length >= WEEK_FOCUS_MAX) return;
    const proposal = store.createProposal({
      type: "plan-change",
      payload: { summary: summary.slice(0, 480), title: routine.title.slice(0, 200), weekKey, changes: { weekKey, kind, routineId: routine.id, ...changes } },
      reason,
    });
    out.push({ id: proposal.id, kind, routineId: routine.id, summary, reason });
  };

  // 1. Raise a step by the stage-2 progression rule (the offer the run screen would make).
  for (const { routine } of input.practiced) {
    const latest = input.results.filter((r) => r.kind === "routine" && r.itemId === routine.id && r.outcome === "done")
      .sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt - a.updatedAt)[0];
    const offer = latest ? offerFor(store, routine, latest) : undefined;
    if (offer && offer.direction === "up") {
      add("raise", routine, copyOf(locale, "focusRaise", { title: routine.title, from: amountText(offer.from, locale), to: amountText(offer.to, locale) }),
        copyOf(locale, "reasonRaise"), { offer: JSON.parse(JSON.stringify(offer)) as JsonObject });
      break;
    }
  }
  // 2. Move a practice toward the better time of day.
  if (input.observation) {
    const better = input.observation.kind;
    const target = WEEK_MOVE_MINUTES[better];
    const worse = (minute: number): boolean => better === "morning" ? minute >= WEEK_OBS.eveningFrom : minute < WEEK_OBS.morningBefore;
    const routine = input.practiced.map((p) => p.routine).find((r) => r.preferredMinuteOfDay !== undefined && worse(r.preferredMinuteOfDay));
    if (routine) {
      add("time", routine, copyOf(locale, "focusTime", { title: routine.title, time: clock(target) }),
        copyOf(locale, "reasonTime"), { preferredMinuteOfDay: target });
    }
  }
  // 3. The easy version on hard days, after two hard records of a practice that has one.
  for (const { routine } of input.practiced) {
    if (!routine.easy) continue;
    const hard = input.results.filter((r) => r.kind === "routine" && r.itemId === routine.id && r.feel === "hard").length;
    if (hard >= 2) {
      add("easy", routine, copyOf(locale, "focusEasy", { title: routine.title }), copyOf(locale, "reasonEasy"), {});
      break;
    }
  }
  return out;
}

export interface WeekCardDays { id: "days"; practiceDays: number; plannedDays: number; days: DayFacts[]; phrase: string }
export interface WeekCardGoal {
  id: "goal"; goalId: string; title: string; label: string; unit?: string; baseline: number; target: number;
  start: number | null; end: number | null; delta: number | null; series: { at: number; dateKey: string; value: number }[];
}
export interface WeekCardBest {
  id: "best"; day: { dateKey: string; done: number } | null; practice: { routineId: string; title: string; doneDays: number } | null;
}
export interface WeekCardObservation extends WeekObservation { id: "observation" }
export interface WeekCardFocus { id: "focus"; proposals: WeekProposalRef[] }
export type WeekCard = WeekCardDays | WeekCardGoal | WeekCardBest | WeekCardObservation | WeekCardFocus;

export interface WeekPayload {
  schema: typeof WEEK_SCHEMA;
  weekKey: string;
  from: string;
  to: string;
  timeZone: string;
  locale: string;
  cards: WeekCard[];
  [key: string]: unknown;
}

const doneCountOf = (days: readonly DayFacts[]): { practiceDays: number; plannedDays: number } => ({
  practiceDays: days.filter((d) => d.state === "done" || d.state === "partial").length,
  plannedDays: days.filter((d) => d.state === "done" || d.state === "partial" || d.state === "missed").length,
});

/** Whether the week has any record worth summarizing. */
function weekHasData(store: CoachStore, range: WeekRange, timeZone: string, days: readonly DayFacts[]): boolean {
  if (days.some((d) => d.done > 0)) return true;
  if (store.listPracticeResults({ fromDate: range.from.key, toDate: range.to.key, limit: 1 }).length > 0) return true;
  const goal = pathGoal(store, undefined);
  if (!goal?.measure) return false;
  const window = { start: localDayWindow(range.from, timeZone).start, end: localDayWindow(range.to, timeZone).end };
  return store.listMeasureEntries(goal.id, LIMIT).some((e) => e.createdAt >= window.start && e.createdAt < window.end);
}

export interface BuiltWeek { payload: WeekPayload; hasData: boolean }

/**
 * The cards of `range` from the store's records, with the focus proposals
 * created in the store (`createProposals: false` reads without writing).
 */
export function buildWeek(store: CoachStore, range: WeekRange, now: number, opts: { createProposals?: boolean } = {}): BuiltWeek {
  const timeZone = zoneOf(store);
  const locale = store.locale() ?? "en";
  const snapshot = snapshotOf(store, now);
  const days = range.days.map((day) => dayFacts(snapshot, day));
  const { practiceDays, plannedDays } = doneCountOf(days);
  const cards: WeekCard[] = [];

  cards.push({
    id: "days", practiceDays, plannedDays, days,
    phrase: weekDaysPhrase(locale, practiceDays, plannedDays),
  });

  const goal = pathGoal(store, undefined);
  if (goal?.measure) {
    const m = goal.measure;
    const window = { start: localDayWindow(range.from, timeZone).start, end: localDayWindow(range.to, timeZone).end };
    const entries = store.listMeasureEntries(goal.id, LIMIT).map((e) => ({ at: e.createdAt, value: e.value })).sort((a, b) => a.at - b.at);
    const inWeek = entries.filter((e) => e.at >= window.start && e.at < window.end);
    const before = entries.filter((e) => e.at < window.start).pop();
    const start = before ? before.value : m.baseline;
    const end = inWeek.length > 0 ? inWeek[inWeek.length - 1]!.value : null;
    cards.push({
      id: "goal", goalId: goal.id, title: goal.title, label: m.label, ...(m.unit ? { unit: m.unit } : {}),
      baseline: m.baseline, target: m.target, start: inWeek.length > 0 ? start : null, end,
      delta: end === null ? null : Number((end - start).toFixed(4)),
      series: inWeek.map((e) => ({ at: e.at, dateKey: localDateAt(e.at, timeZone).key, value: e.value })),
    });
  }

  const doneBy = new Map<string, number>();
  for (const o of snapshot.occurrences) {
    if (o.status === "done" && o.dateKey >= range.from.key && o.dateKey <= range.to.key) doneBy.set(o.routineId, (doneBy.get(o.routineId) ?? 0) + 1);
  }
  const practiced = snapshot.routines.filter((r) => (doneBy.get(r.id) ?? 0) > 0)
    .map((routine) => ({ routine, doneDays: doneBy.get(routine.id)! }))
    .sort((a, b) => b.doneDays - a.doneDays || a.routine.title.localeCompare(b.routine.title));
  const bestDay = days.filter((d) => d.done > 0).sort((a, b) => b.done - a.done || a.dateKey.localeCompare(b.dateKey))[0];
  const bestPractice = practiced[0];
  cards.push({
    id: "best",
    day: bestDay ? { dateKey: bestDay.dateKey, done: bestDay.done } : null,
    practice: bestPractice ? { routineId: bestPractice.routine.id, title: bestPractice.routine.title, doneDays: bestPractice.doneDays } : null,
  });

  const results = store.listPracticeResults({ fromDate: range.from.key, toDate: range.to.key, limit: LIMIT });
  const observation = observationOf(
    results.map((r) => ({ minuteOfDay: localMinuteOfDay(r.createdAt, timeZone), activeSeconds: r.activeSeconds ?? 0 })),
    locale,
  );
  if (observation) cards.push({ id: "observation", ...observation });

  const proposals = opts.createProposals === false ? [] : createFocus({ store, weekKey: range.weekKey, locale, practiced, observation, results });
  cards.push({ id: "focus", proposals });

  const hasData = weekHasData(store, range, timeZone, days);
  return {
    hasData,
    payload: { schema: WEEK_SCHEMA, weekKey: range.weekKey, from: range.from.key, to: range.to.key, timeZone, locale: resolveCoachLocale(locale), cards },
  };
}

// ---- building: idempotent per week ---------------------------------------------

/** Builds `range` once. `undefined` when the week has no records (nothing to say; remembered so it is not re-read). */
export function ensureWeek(store: CoachStore, range: WeekRange, now: number, ended: boolean): CoachWeekRecord | undefined {
  const found = store.getWeekByKey(range.weekKey);
  if (found) return found;
  const mark = store.kvGet(MARK_PREFIX + range.weekKey);
  // A finished week with no records stays empty; an unfinished one may still get some.
  if (mark === "ended" || (mark === "partial" && !ended)) return undefined;
  const built = buildWeek(store, range, now, { createProposals: false });
  if (!built.hasData) {
    try { store.kvSet(MARK_PREFIX + range.weekKey, ended ? "ended" : "partial"); } catch { /* it is re-read next time */ }
    return undefined;
  }
  const full = buildWeek(store, range, now);
  return store.createWeek({ weekKey: range.weekKey, payload: full.payload as unknown as JsonObject }).week;
}

/** The moment of the weekly setting inside `range`, epoch ms (enabled or not: the build never depends on the notice). */
export function weekMomentAt(store: CoachStore, range: WeekRange): number {
  const moment = momentOf(store, "weekly");
  const day = range.days.find((d) => d.weekDay === (moment.weekday ?? 0)) ?? range.to;
  return localInstant(day, moment.minuteOfDay, zoneOf(store));
}

/**
 * The weeks that are due at `now`: the one that ended before today, and the
 * current one once its weekly moment has passed. Never more than those two.
 */
export function ensureWeeks(store: CoachStore, now: number): CoachWeekRecord[] {
  const zone = zoneOf(store);
  const today = localDateAt(now, zone);
  const current = weekRangeOf(today, zone);
  const previous = weekRangeOf(shiftLocalDate(current.from, -1, zone), zone);
  const out: CoachWeekRecord[] = [];
  const before = ensureWeek(store, previous, now, true);
  if (before) out.push(before);
  if (now >= weekMomentAt(store, current)) {
    const week = ensureWeek(store, current, now, false);
    if (week) out.push(week);
  }
  return out;
}

/** The week a weekly moment at `atMs` speaks of, built if needed; `undefined` when it has no records or the build fails. */
export function weekForMoment(store: CoachStore, atMs: number, now: number): CoachWeekRecord | undefined {
  try {
    const zone = zoneOf(store);
    const range = weekRangeOf(localDateAt(atMs, zone), zone);
    return ensureWeek(store, range, now, range.to.ordinal < localDateAt(now, zone).ordinal);
  } catch { return undefined; }
}

/** Never throws: a failed build must not break a screen that only wanted to look. */
export function ensureWeeksSafe(store: CoachStore, now: number): void {
  try { ensureWeeks(store, now); } catch { /* the next look retries */ }
}

/**
 * The week the timer builds at the weekly moment, like the notice itself only
 * on the moment's own weekday (a server that was off then catches up lazily:
 * `ensureWeeks`). `undefined` when it is built, settled or has no records.
 */
export function nextWeekBuild(store: CoachStore, now: number): { key: string; weekKey: string; atMs: number; dateKey: string } | undefined {
  const zone = zoneOf(store);
  const today = localDateAt(now, zone);
  const range = weekRangeOf(today, zone);
  if (today.weekDay !== (momentOf(store, "weekly").weekday ?? 0)) return undefined;
  if (store.getWeekByKey(range.weekKey) || store.kvGet(MARK_PREFIX + range.weekKey) === "partial") return undefined;
  // Nothing person-made since the week began: nothing to build, no timer item.
  if (store.lastActivityAt() < localDayWindow(range.from, zone).start) return undefined;
  const at = weekMomentAt(store, range);
  return { key: `weekbuild:${range.weekKey}`, weekKey: range.weekKey, atMs: at, dateKey: today.key };
}

// ---- reading -------------------------------------------------------------------

export interface WeekListItem {
  id: string; weekKey: string; from: string; to: string; createdAt: number; acceptedAt?: number;
  headline: { practiceDays: number; plannedDays: number; goal?: { label: string; unit?: string; delta: number | null } };
  pendingProposals: number;
}

const cardOf = <T extends WeekCard["id"]>(payload: JsonObject, id: T): Extract<WeekCard, { id: T }> | undefined =>
  (Array.isArray(payload.cards) ? payload.cards : []).find((c) => (c as { id?: unknown })?.id === id) as Extract<WeekCard, { id: T }> | undefined;

const proposalIdsOf = (payload: JsonObject): string[] => (cardOf(payload, "focus")?.proposals ?? []).map((p) => p.id);

export function weekListItem(store: CoachStore, week: CoachWeekRecord): WeekListItem {
  const days = cardOf(week.payload, "days");
  const goal = cardOf(week.payload, "goal");
  const status = new Map(store.listProposals().map((p) => [p.id, p.status] as const));
  return {
    id: week.id, weekKey: week.weekKey, from: String(week.payload.from ?? ""), to: String(week.payload.to ?? ""),
    createdAt: week.createdAt, ...(week.acceptedAt !== undefined ? { acceptedAt: week.acceptedAt } : {}),
    headline: {
      practiceDays: days?.practiceDays ?? 0, plannedDays: days?.plannedDays ?? 0,
      ...(goal ? { goal: { label: goal.label, ...(goal.unit ? { unit: goal.unit } : {}), delta: goal.delta } } : {}),
    },
    pendingProposals: proposalIdsOf(week.payload).filter((id) => status.get(id) === "pending").length,
  };
}

/** The full week with the current status of each focus proposal. */
export function weekDetail(store: CoachStore, week: CoachWeekRecord): JsonObject {
  const status = new Map(store.listProposals().map((p) => [p.id, p.status] as const));
  const cards = (Array.isArray(week.payload.cards) ? week.payload.cards : []).map((card) => {
    const c = card as { id?: string; proposals?: WeekProposalRef[] };
    return c.id === "focus"
      ? { ...c, proposals: (c.proposals ?? []).map((p) => ({ ...p, status: status.get(p.id) ?? "missing" })) }
      : c;
  });
  return {
    id: week.id, weekKey: week.weekKey, createdAt: week.createdAt, ...(week.acceptedAt !== undefined ? { acceptedAt: week.acceptedAt } : {}),
    ...week.payload, cards,
  } as unknown as JsonObject;
}

export const weekProposalIds = proposalIdsOf;

/** What the agent context carries of the newest week: headline numbers only. */
export function weekHeadline(store: CoachStore): JsonObject | undefined {
  const week = store.listWeeks(1)[0];
  if (!week) return undefined;
  const item = weekListItem(store, week);
  const best = cardOf(week.payload, "best");
  return {
    weekKey: week.weekKey, practiceDays: item.headline.practiceDays, plannedDays: item.headline.plannedDays,
    ...(item.headline.goal ? { goal: item.headline.goal as unknown as JsonObject } : {}),
    ...(best?.day ? { bestDay: best.day.dateKey } : {}),
    ...(best?.practice ? { bestPractice: best.practice.title.slice(0, 80) } : {}),
    pendingProposals: item.pendingProposals, accepted: week.acceptedAt !== undefined,
  };
}

// ---- accepting and discussing -------------------------------------------------------

/** The routine change an accepted week proposal stands for; a stale one (the person changed it meanwhile) is left alone. */
export function applyWeekProposal(store: CoachStore, proposal: CoachProposal): boolean {
  const changes = (proposal.payload.changes ?? {}) as { kind?: string; routineId?: string; preferredMinuteOfDay?: number; offer?: CoachRunOffer };
  if (!changes.routineId) return false;
  const routine = store.getRoutine(changes.routineId);
  if (!routine || routine.status !== "active") return false;
  if (changes.kind === "time" && typeof changes.preferredMinuteOfDay === "number") {
    store.updateRoutine(routine.id, { preferredMinuteOfDay: changes.preferredMinuteOfDay });
    return true;
  }
  if (changes.kind === "raise" && changes.offer) {
    const target = offerTarget({ title: routine.title, ...(routine.minutes !== undefined ? { minutes: routine.minutes } : {}), ...(routine.steps ? { steps: routine.steps } : {}) });
    if (!target || !sameAmount(target.from, changes.offer.from)) return false;
    applyOffer(store, routine, changes.offer);
    return true;
  }
  return false;
}

/** The hidden message of "discuss": the summary in words and numbers, from the stored week. */
const WEEK_DISCUSS = "The person wants to talk about their weekly summary (";

/** A message the button of the summary wrote: what it shows are set words, not the person's own. */
export const isWeekDiscuss = (text: string): boolean => text.includes(WEEK_DISCUSS);

export function weekDiscussText(week: CoachWeekRecord): string {
  const days = cardOf(week.payload, "days");
  const goal = cardOf(week.payload, "goal");
  const best = cardOf(week.payload, "best");
  const obs = cardOf(week.payload, "observation");
  const focus = cardOf(week.payload, "focus");
  const lines = [
    `${WEEK_DISCUSS}${week.weekKey}, ${String(week.payload.from)} to ${String(week.payload.to)}). Reply from these recorded numbers only; do not invent others.`,
    days ? `Days with practice: ${days.practiceDays} of ${days.plannedDays} planned.` : "",
    goal ? `Goal "${goal.title}" (${goal.label}${goal.unit ? `, ${goal.unit}` : ""}): ${goal.delta === null ? "no measurement this week" : `${goal.start} to ${goal.end}, change ${goal.delta}`}.` : "",
    best?.day ? `Best day: ${best.day.dateKey} (${best.day.done} done).` : "",
    best?.practice ? `Best practice: "${best.practice.title}" on ${best.practice.doneDays} days.` : "",
    obs ? `Observation: ${obs.text}` : "",
    focus && focus.proposals.length > 0 ? `Next week's proposed changes: ${focus.proposals.map((p) => p.summary).join("; ")}.` : "",
  ];
  return lines.filter(Boolean).join("\n").slice(0, 3_500);
}
