/**
 * Coach moments: the morning question, the evening summary and the weekly
 * notice. Deterministic, on the package's own timer, no model turn and no
 * session. Settings live in `coach_moments`; each delivery is a `coach_outreach`
 * row of the same kind, so the card, the answer and `recentOutreach` are the
 * one history outreach already has. Pure rules over the store.
 */
import type { JsonObject } from "@polyth/contracts";
import type { CoachMoment, CoachMomentKind, CoachOutreach, CoachReminderPrefs, CoachStore } from "./index.ts";
import {
  isCoachTimeZone, localDateAt, localDayWindow, localInstant, localMinuteOfDay, routineDueOn, shiftLocalDate, startOfLocalDay,
} from "./home.ts";
import type { CoachReminderSettings } from "./onboarding.ts";
import type { OutreachDue } from "./outreach.ts";
import { message } from "./outreachCopy.ts";
import type { NoticeAction, NoticeContent } from "./outreachNotice.ts";
import { resultMeasure } from "./results.ts";
import { activeHoldFor } from "./holds.ts";
import { openReview } from "./lines/health.ts";

const HOUR = 3_600_000;

export const MOMENT_KINDS = ["morning", "evening", "weekly"] as const;
export const isMomentKind = (kind: string): kind is CoachMomentKind => (MOMENT_KINDS as readonly string[]).includes(kind);

export const DEFAULT_MORNING_MINUTE = 8 * 60;
export const DEFAULT_EVENING_MINUTE = 21 * 60;
export const DEFAULT_WEEKLY_DAY = 0;
export const DEFAULT_WEEKLY_MINUTE = 18 * 60;
/** A moment later than this past its time is recorded as dropped (`late`), not sent. */
export const MOMENT_LATE_MS = 2 * HOUR;
/** Items an evening card names; the rest is "+N". */
const SHOWN = 3;
const LEFT_MAX = 20;

const zoneOf = (store: CoachStore): string => {
  const zone = store.profile().timeZone;
  return isCoachTimeZone(zone) ? zone : "UTC";
};

/** The stored setting of a moment, or its default (off) when it was never saved. */
export function momentOf(store: CoachStore, kind: CoachMomentKind): CoachMoment {
  const stored = store.moments().find((moment) => moment.kind === kind);
  if (stored) return stored;
  if (kind === "morning") return { kind, enabled: false, minuteOfDay: DEFAULT_MORNING_MINUTE };
  if (kind === "evening") return { kind, enabled: false, minuteOfDay: DEFAULT_EVENING_MINUTE };
  return { kind, enabled: false, minuteOfDay: DEFAULT_WEEKLY_MINUTE, weekday: DEFAULT_WEEKLY_DAY };
}

/** The settings in the shape the reminder routes and the widgets already speak. */
export function readMomentSettings(store: CoachStore): CoachReminderSettings {
  const morning = momentOf(store, "morning");
  const evening = momentOf(store, "evening");
  const weekly = momentOf(store, "weekly");
  return {
    dailyCheckIn: { enabled: morning.enabled, minuteOfDay: morning.minuteOfDay },
    weeklyReview: { enabled: weekly.enabled, day: weekly.weekday ?? DEFAULT_WEEKLY_DAY, minuteOfDay: weekly.minuteOfDay },
    eveningWrapUp: { enabled: evening.enabled, minuteOfDay: evening.minuteOfDay },
    timeZone: store.profile().timeZone,
  };
}

const invalid = (text: string): Error => Object.assign(new Error(text), { code: "invalid-input" });

/** Quiet hours never swallow the hour the person has just chosen. */
export function quietAround(quiet: CoachReminderPrefs["quietHours"], at: number): CoachReminderPrefs["quietHours"] {
  if (!quiet) return null;
  const { startMinute: start, endMinute: end } = quiet;
  const inside = start > end ? at >= start || at < end : at >= start && at < end;
  if (!inside) return quiet;
  // A morning hour ends the quiet, a late one puts off its beginning.
  const next = at < 12 * 60 ? { startMinute: start, endMinute: at } : { startMinute: (at + 30) % 1440, endMinute: end };
  return next.startMinute === next.endMinute ? null : next;
}

/** Save the settings given (an absent evening leaves the evening as it is). */
export function configureMoments(store: CoachStore, settings: CoachReminderSettings): void {
  if (!isCoachTimeZone(settings.timeZone)) throw invalid("timeZone must be a valid IANA time zone");
  store.setMoment({ kind: "morning", enabled: settings.dailyCheckIn.enabled, minuteOfDay: settings.dailyCheckIn.minuteOfDay });
  store.setMoment({ kind: "weekly", enabled: settings.weeklyReview.enabled, minuteOfDay: settings.weeklyReview.minuteOfDay, weekday: settings.weeklyReview.day });
  if (settings.eveningWrapUp) {
    store.setMoment({ kind: "evening", enabled: settings.eveningWrapUp.enabled, minuteOfDay: settings.eveningWrapUp.minuteOfDay });
  }
}

/** The defaults "Start the plan" sets: evening and Sunday on, the morning left as the person has it. A time they chose stays. */
export function applyPlanMoments(store: CoachStore): void {
  const evening = momentOf(store, "evening");
  const weekly = momentOf(store, "weekly");
  store.setMoment({ ...evening, enabled: true });
  store.setMoment({ ...weekly, enabled: true });
  const morning = momentOf(store, "morning");
  store.setMoment(morning);
}

// ---- candidates and the cap ---------------------------------------------------

/** The moments due today that have no row yet. A disabled moment has none. */
export function momentCandidates(store: CoachStore, nowMs: number): OutreachDue[] {
  const zone = zoneOf(store);
  const today = localDateAt(nowMs, zone);
  const out: OutreachDue[] = [];
  for (const moment of store.moments()) {
    if (!moment.enabled) continue;
    if (moment.kind === "weekly" && (moment.weekday ?? DEFAULT_WEEKLY_DAY) !== today.weekDay) continue;
    const key = `${moment.kind}:${today.key}`;
    if (store.findOutreachByKey(key)) continue;
    out.push({ kind: moment.kind, key, dateKey: today.key, atMs: localInstant(today, moment.minuteOfDay, zone), payload: {} });
  }
  return out;
}

/** Moments still to come today; they count against the daily cap. A skipped, disabled or late one is not here. */
export function reservedMoments(store: CoachStore, nowMs: number): number {
  if (!store.reminderPrefs().enabled) return 0;
  const zone = zoneOf(store);
  const today = localDateAt(nowMs, zone);
  const minute = localMinuteOfDay(nowMs, zone);
  return store.moments().filter((moment) =>
    moment.enabled && moment.minuteOfDay > minute
    && (moment.kind !== "weekly" || (moment.weekday ?? DEFAULT_WEEKLY_DAY) === today.weekDay)
    && !store.findOutreachByKey(`${moment.kind}:${today.key}`)).length;
}

/**
 * Until the morning message of today has gone out, or is known not to, no other
 * notice tells what waited: it takes that along. Only a message that comes before
 * midday is worth the wait.
 */
export function morningTakesAlong(store: CoachStore, nowMs: number): boolean {
  const { enabled, minuteOfDay } = momentOf(store, "morning");
  if (!enabled || minuteOfDay >= 12 * 60 || !store.reminderPrefs().enabled) return false;
  const zone = zoneOf(store);
  const today = localDateAt(nowMs, zone);
  const row = store.findOutreachByKey(`morning:${today.key}`);
  return row ? row.status === "pending" : nowMs <= localInstant(today, minuteOfDay, zone) + MOMENT_LATE_MS;
}

// ---- evening --------------------------------------------------------------------

interface DoneItem { title: string; minutes?: number; feel?: string; measure?: { value: number; unit?: string } }
interface LeftItem { type: "commitment" | "routine"; id: string; title: string; minuteOfDay?: number }

export interface EveningDigest { done: DoneItem[]; left: LeftItem[] }

const feelOf = (value: unknown): string | undefined => value === "easy" || value === "ok" || value === "hard" ? value : undefined;

/** What the day's records say; `undefined` when there is nothing at all (the evening stays silent). */
export function eveningDigest(store: CoachStore, nowMs: number): EveningDigest | undefined {
  const zone = zoneOf(store);
  const today = localDateAt(nowMs, zone);
  const window = localDayWindow(today, zone);
  const done: DoneItem[] = [];
  const seen = new Set<string>();
  for (const result of store.listPracticeResults({ fromDate: today.key, toDate: today.key, limit: 50 })) {
    const title = result.kind === "routine" ? store.getRoutine(result.itemId)?.title : store.getCommitment(result.itemId)?.title;
    if (!title) continue;
    seen.add(`${result.kind}:${result.itemId}`);
    const minutes = result.activeSeconds ? Math.max(1, Math.round(result.activeSeconds / 60)) : undefined;
    const measure = resultMeasure(store, result);
    done.push({
      title, ...(minutes ? { minutes } : {}), ...(feelOf(result.feel) ? { feel: result.feel! } : {}),
      ...(measure ? { measure: { value: measure.value, ...(measure.unit ? { unit: measure.unit } : {}) } } : {}),
    });
  }
  for (const item of store.listDoneBetween(window, 50)) {
    if (seen.has(`commitment:${item.id}`)) continue;
    seen.add(`commitment:${item.id}`);
    done.push({ title: item.title });
  }
  for (const occurrence of store.listOccurrencesForDay(today.key)) {
    if (occurrence.status !== "done" || seen.has(`routine:${occurrence.routineId}`)) continue;
    const title = store.getRoutine(occurrence.routineId)?.title;
    if (title) { seen.add(`routine:${occurrence.routineId}`); done.push({ title }); }
  }
  const left: LeftItem[] = [];
  const holds = store.listPracticeHolds({ activeOnly: true });
  for (const item of store.listBucket("today", window, LEFT_MAX)) {
    if (activeHoldFor(holds, item.id, today.key)) continue;
    left.push({ type: "commitment", id: item.id, title: item.title, ...(item.dueAt !== undefined ? { minuteOfDay: localMinuteOfDay(item.dueAt, zone) } : {}) });
  }
  for (const routine of store.listRoutines("active")) {
    if (!routineDueOn(routine, today, zone) || seen.has(`routine:${routine.id}`)) continue;
    if (activeHoldFor(holds, routine.id, today.key)) continue;
    if (store.getRoutineOccurrence(routine.id, today.key) || store.findPracticeResult("routine", routine.id, today.key)) continue;
    left.push({ type: "routine", id: routine.id, title: routine.title, ...(routine.preferredMinuteOfDay !== undefined ? { minuteOfDay: routine.preferredMinuteOfDay } : {}) });
  }
  if (done.length === 0 && left.length === 0) return undefined;
  return { done, left: left.slice(0, LEFT_MAX) };
}

/** Whether the week has anything to look at (the weekly moment stays silent otherwise). */
export const weeklyHasData = (store: CoachStore, nowMs: number): boolean => store.lastActivityAt() >= nowMs - 7 * 24 * HOUR;

/** The payload an evening row keeps: only what its text and buttons need. */
export const eveningPayload = (digest: EveningDigest): JsonObject => ({
  done: digest.done.slice(0, 10).map((item) => ({ title: item.title.slice(0, 120), ...(item.minutes ? { minutes: item.minutes } : {}), ...(item.feel ? { feel: item.feel } : {}), ...(item.measure ? { measure: item.measure } : {}) })),
  doneCount: digest.done.length,
  left: digest.left.map((item) => ({ type: item.type, id: item.id, title: item.title.slice(0, 120), ...(item.minuteOfDay !== undefined ? { minuteOfDay: item.minuteOfDay } : {}) })),
});

const leftOf = (payload: JsonObject): LeftItem[] =>
  (Array.isArray(payload.left) ? payload.left : []).flatMap((raw) => {
    const item = raw as Partial<LeftItem> | null;
    return item && (item.type === "commitment" || item.type === "routine") && typeof item.id === "string" && typeof item.title === "string"
      ? [{ type: item.type, id: item.id, title: item.title, ...(typeof item.minuteOfDay === "number" ? { minuteOfDay: item.minuteOfDay } : {}) }] : [];
  });

const doneOf = (payload: JsonObject): DoneItem[] =>
  (Array.isArray(payload.done) ? payload.done : []).flatMap((raw) => {
    const item = raw as { title?: unknown; minutes?: unknown; feel?: unknown; measure?: { value?: unknown; unit?: unknown } } | null;
    return item && typeof item.title === "string"
      ? [{
        title: item.title, ...(typeof item.minutes === "number" ? { minutes: item.minutes } : {}), ...(feelOf(item.feel) ? { feel: feelOf(item.feel)! } : {}),
        ...(item.measure && typeof item.measure.value === "number"
          ? { measure: { value: item.measure.value, ...(typeof item.measure.unit === "string" ? { unit: item.measure.unit } : {}) } } : {}),
      }] : [];
  });

const listOf = (names: string[], total: number): string =>
  names.slice(0, SHOWN).join(", ") + (total > SHOWN ? ` +${total - SHOWN}` : "");

/** One line of the structured evening card. */
export interface EveningItem { title: string; state: "done" | "left"; detail: string }
export interface EveningItems { items: EveningItem[]; doneCount: number; leftCount: number }

const clock = (minute: number): string => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

/** The intent a weekly notice opens: that week's story when the row names one, else the Week tab. */
export function weekIntent(row: CoachOutreach): string {
  const id = row.payload.weekId;
  return typeof id === "string" && id !== "" ? `week:${id}` : "week";
}

/** After strong pain the morning message asks "How is it now?": the line that asks it in the conversation. */
export const questionOf = (row: CoachOutreach): string | undefined =>
  row.kind === "morning" && typeof row.payload.line === "string" ? row.payload.line : undefined;

/** The intent that leads to what the coach wrote, on the day it stands in. */
export function momentIntent(store: CoachStore, row: CoachOutreach, nowMs: number): string {
  const question = questionOf(row);
  if (question) {
    // The notice of an earlier morning leads to the question as it stands today.
    const line = openReview(store, nowMs) ?? store.getLine(question);
    return line && line.data.replaced !== true ? `line:${localDateAt(line.createdAt, zoneOf(store)).key}:${line.id}` : "today";
  }
  return `moment:${localDateAt(row.sentAt ?? row.dueAt, zoneOf(store)).key}:${row.id}`;
}

/** The evening row as items for the card: every number comes from the row's recorded payload. */
export function eveningItems(row: CoachOutreach, locale: string): EveningItems | undefined {
  if (row.kind !== "evening") return undefined;
  const done = doneOf(row.payload);
  const left = leftOf(row.payload);
  const items: EveningItem[] = [
    ...done.map((item): EveningItem => ({
      title: item.title, state: "done",
      detail: [
        item.measure ? `${item.measure.value}${item.measure.unit ? ` ${item.measure.unit}` : ""}` : "",
        item.minutes ? message(locale, "coach.reminders.shortMinutes", { count: item.minutes }) : "",
        item.feel ? message(locale, `coach.run.feel.${item.feel}` as "coach.run.feel.ok").toLowerCase() : "",
      ].filter(Boolean).join(", "),
    })),
    ...left.map((item): EveningItem => ({
      title: item.title, state: "left",
      detail: item.minuteOfDay !== undefined
        ? message(locale, "coach.moment.evening.leftAt", { time: clock(item.minuteOfDay) })
        : message(locale, "coach.moment.evening.leftStays"),
    })),
  ];
  const doneCount = typeof row.payload.doneCount === "number" ? row.payload.doneCount : done.length;
  return { items, doneCount, leftCount: left.length };
}

// ---- text and buttons --------------------------------------------------------

const clip = (text: string, max: number): string => text.trim().slice(0, max);

/** The text and buttons of a moment row, from its record only. */
export function momentContent(row: CoachOutreach, locale: string): NoticeContent {
  if (row.kind === "morning" && questionOf(row)) {
    // Answered where it is asked: one tap on a locked screen must not lift the hold.
    const open: NoticeAction = { id: "open", title: message(locale, "coach.moment.evening.open"), mode: "open" };
    return { title: message(locale, "coach.moment.morning.title"), body: message(locale, "coach.line.release.q"), actions: [open], noticeActions: [open] };
  }
  if (row.kind === "morning") {
    const mood = (n: number): NoticeAction => ({ id: `mood-${n}`, title: message(locale, `coach.card.mood.${n}` as "coach.card.mood.1"), mode: "background" });
    return {
      title: message(locale, "coach.moment.morning.title"),
      body: message(locale, "coach.moment.morning.body"),
      actions: [mood(1), mood(2), mood(3), mood(4)],
      noticeActions: [
        { id: "mood-3", title: message(locale, "coach.moment.morning.good"), mode: "background" },
        { id: "mood-1", title: message(locale, "coach.moment.morning.hard"), mode: "background" },
      ],
    };
  }
  if (row.kind === "weekly") {
    const view: NoticeAction = { id: "open", title: message(locale, "coach.moment.weekly.view"), mode: "open" };
    return { title: message(locale, "coach.moment.weekly.title"), body: message(locale, "coach.moment.weekly.body"), actions: [view], noticeActions: [view] };
  }
  const done = doneOf(row.payload);
  const left = leftOf(row.payload);
  const doneCount = typeof row.payload.doneCount === "number" ? row.payload.doneCount : done.length;
  const doneNames = done.map((item) => {
    const detail = [
      item.minutes ? message(locale, "coach.reminders.shortMinutes", { count: item.minutes }) : "",
      item.feel ? message(locale, `coach.run.feel.${item.feel}` as "coach.run.feel.ok").toLowerCase() : "",
    ].filter(Boolean).join(", ");
    return detail ? `${item.title} (${detail})` : item.title;
  });
  const body = [
    doneCount > 0 ? message(locale, "coach.moment.evening.done", { list: listOf(doneNames, doneCount) }) : "",
    left.length > 0 ? message(locale, "coach.moment.evening.left", { list: listOf(left.map((item) => item.title), left.length) }) : "",
    left.length > 0 ? message(locale, "coach.moment.evening.offer") : "",
  ].filter(Boolean).join(" ");
  const actions: NoticeAction[] = [];
  const noticeActions: NoticeAction[] = [{ id: "open", title: message(locale, "coach.moment.evening.open"), mode: "open" }];
  if (left.length > 0) {
    actions.push({ id: "move-tomorrow", title: clip(message(locale, "coach.moment.evening.moveTomorrow"), 24), mode: "background" });
    noticeActions.unshift({ id: "move-tomorrow", title: clip(message(locale, "coach.moment.evening.tomorrowShort"), 24), mode: "background" });
    if (left.length === 1 && left[0]!.type === "routine") {
      actions.push({ id: "open-run", title: message(locale, "coach.notice.start"), mode: "open" });
    }
    actions.push({ id: "dismiss", title: message(locale, "coach.moment.evening.dismiss"), mode: "background" });
  } else {
    actions.push({ id: "dismiss", title: message(locale, "coach.moment.evening.dismiss"), mode: "background" });
  }
  return { title: clip(message(locale, "coach.moment.evening.title"), 120), body, actions, noticeActions };
}

// ---- answers ---------------------------------------------------------------------

export interface MomentAnswer { message: string; open?: string }

/** A button on a moment row; `undefined` = stale (nothing to do). The caller records the answer. */
export function answerMoment(store: CoachStore, row: CoachOutreach, actionId: string, nowMs: number): MomentAnswer | undefined {
  const locale = store.locale() ?? "en";
  if (row.kind === "morning") {
    if (questionOf(row)) return undefined;
    const match = /^mood-([1-4])$/.exec(actionId);
    if (!match) return undefined;
    store.recordCheckIn({ mood: Number(match[1]) });
    return { message: message(locale, match[1] === "1" ? "coach.moment.morning.answerHard" : "coach.moment.morning.answerGood") };
  }
  if (row.kind !== "evening") return undefined;
  if (actionId === "dismiss") return { message: message(locale, "coach.moment.evening.dismissed") };
  const left = leftOf(row.payload);
  if (actionId === "open-run") {
    const only = left.length === 1 && left[0]!.type === "routine" ? left[0]! : undefined;
    const routine = only ? store.getRoutine(only.id) : undefined;
    return routine && routine.status === "active" ? { message: "", open: `run:${routine.id}:full` } : undefined;
  }
  if (actionId !== "move-tomorrow") return undefined;
  const moved = moveLeftToTomorrow(store, left, nowMs);
  return moved > 0 ? { message: message(locale, "coach.moment.evening.moved", { count: moved }) } : undefined;
}

/** Move what is still open to tomorrow; returns how many items moved. */
export function moveLeftToTomorrow(store: CoachStore, left: readonly LeftItem[], nowMs: number): number {
  const zone = zoneOf(store);
  const today = localDateAt(nowMs, zone);
  const tomorrow = shiftLocalDate(today, 1, zone);
  let moved = 0;
  for (const item of left) {
    if (item.type === "commitment") {
      const commitment = store.getCommitment(item.id);
      if (!commitment || commitment.status !== "open") continue;
      const dueAt = commitment.dueAt === undefined ? undefined
        : localInstant(tomorrow, localMinuteOfDay(commitment.dueAt, zone), zone);
      store.rescheduleCommitment(item.id, startOfLocalDay(tomorrow, zone), "evening", dueAt);
      moved++;
    } else {
      const routine = store.getRoutine(item.id);
      if (!routine || routine.status !== "active") continue;
      if (store.getRoutineOccurrence(item.id, today.key) || store.findPracticeResult("routine", item.id, today.key)) continue;
      store.setRoutineOccurrence({ routineId: item.id, dateKey: today.key, status: "skipped", reason: "evening" });
      moved++;
    }
  }
  return moved;
}
