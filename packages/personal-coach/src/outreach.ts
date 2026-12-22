/**
 * Coach stage 3: deterministic outreach. Pure rules over the store's records:
 * when the coach writes first (after a skip, after silence), the "not twice"
 * line, the daily cap and the gates. No model call, no I/O besides the store.
 */
import type { JsonObject } from "@polyth/contracts";
import type { CoachOutreach, CoachReminderPrefs, CoachRoutine, CoachStore } from "./index.ts";
import {
  isCoachTimeZone, localDateAt, localDayWindow, localInstant, localMinuteOfDay, routineDueOn, shiftLocalDate,
  type LocalDate,
} from "./home.ts";
import { momentCandidates } from "./moments.ts";
import { nextWeekBuild } from "./weeks.ts";
import { activeHoldFor, holdAppliesOn } from "./holds.ts";
import { nextReview } from "./lines.ts";

const MIN = 60_000;
export const NOON_ANCHOR = 13 * 60;
export const EVENING_ANCHOR = 19 * 60;
/** Initiatives go out from 07:00 to 21:30 local. */
export const INITIATIVE_FROM_MINUTE = 7 * 60;
export const INITIATIVE_UNTIL_MINUTE = 21 * 60 + 30;
/** Coach messages per local day, reminders and scheduled chats included. */
export const DAILY_CAP = 3;
export const SILENCE_DAYS = { active: 3, moderate: 7 } as const;
export const SILENCE_BACKOFF_MS = 7 * 24 * 60 * MIN;
export const SILENCE_MAX_IN_A_ROW = 2;
const SILENCE_SEND_MINUTE = 10 * 60;
/**
 * An after-skip or silence message older than this past its moment is dropped
 * (reason `late`); for silence the next day's evaluation decides again.
 */
export const INITIATIVE_LATE_MS = 2 * 60 * MIN;
/** A requested easy-later reminder waits this long for a late server. */
export const EASY_LATER_LATE_MS = 6 * 60 * MIN;

export type OutreachHoldReason = "cap" | "quiet" | "rhythm" | "disabled";

export const zoneOf = (store: CoachStore): string => {
  const zone = store.profile().timeZone;
  return isCoachTimeZone(zone) ? zone : "UTC";
};

export const inQuiet = (minute: number, quiet: CoachReminderPrefs["quietHours"]): boolean => {
  if (!quiet) return false;
  return quiet.startMinute > quiet.endMinute
    ? minute >= quiet.startMinute || minute < quiet.endMinute
    : minute >= quiet.startMinute && minute < quiet.endMinute;
};

export interface OutreachDue {
  kind: CoachOutreach["kind"];
  key: string;
  routineId?: string;
  dateKey: string;
  atMs: number;
  /** The persisted row, when one already exists (pending). */
  rowId?: string;
  payload: JsonObject;
  /** Not a message: the timer builds this week's summary at the weekly moment, even with the notice off (`weeks.ts`). */
  build?: { weekKey: string };
  /** Not a notice either: the day has come to look at a held practice again, asked in the conversation (`lines.ts`). */
  review?: true;
}

const easyMinutesOf = (routine: CoachRoutine): number | undefined => routine.easy?.minutes;

/** Routines that are active, timed and due on `date`. */
const timedDueOn = (store: CoachStore, date: LocalDate, zone: string): CoachRoutine[] =>
  store.listRoutines("active").filter((routine) => routine.preferredMinuteOfDay !== undefined && routineDueOn(routine, date, zone));

/** A routine is practiced on a day by a result of any outcome or a done occurrence. */
export function practicedOn(store: CoachStore, routineId: string, dateKey: string): boolean {
  if (store.findPracticeResult("routine", routineId, dateKey)) return true;
  return store.getRoutineOccurrence(routineId, dateKey)?.status === "done";
}

/** Resolved on a day: practiced or skipped. */
export const resolvedOn = (store: CoachStore, routineId: string, dateKey: string): boolean =>
  practicedOn(store, routineId, dateKey) || store.getRoutineOccurrence(routineId, dateKey) !== undefined;

/**
 * The slot an after-skip message offers: the first anchor (13:00, 19:00) at
 * least an hour after `detectionMs`, an hour from every other practice of the
 * day, outside quiet hours and no later than 21:30.
 */
export function afterSkipSlot(
  store: CoachStore, routine: CoachRoutine, date: LocalDate, detectionMs: number,
): { minute: number; atMs: number; variant: "noon" | "evening" } | undefined {
  const zone = zoneOf(store);
  const quiet = store.reminderPrefs().quietHours;
  const others = timedDueOn(store, date, zone).filter((other) => other.id !== routine.id)
    .map((other) => localInstant(date, other.preferredMinuteOfDay!, zone));
  for (const minute of [NOON_ANCHOR, EVENING_ANCHOR]) {
    const atMs = localInstant(date, minute, zone);
    if (atMs < detectionMs + 60 * MIN) continue;
    if (others.some((start) => Math.abs(atMs - start) < 60 * MIN)) continue;
    if (inQuiet(minute, quiet) || minute > INITIATIVE_UNTIL_MINUTE) continue;
    return { minute, atMs, variant: minute === NOON_ANCHOR ? "noon" : "evening" };
  }
  return undefined;
}

/** After-skip messages not yet recorded for today (rhythm `active`). */
export function afterSkipCandidates(store: CoachStore, nowMs: number): OutreachDue[] {
  const profile = store.profile();
  if (profile.rhythm !== "active") return [];
  const zone = zoneOf(store);
  const today = localDateAt(nowMs, zone);
  const holds = store.listPracticeHolds({ activeOnly: true });
  const out: OutreachDue[] = [];
  for (const routine of timedDueOn(store, today, zone)) {
    const easyMinutes = easyMinutesOf(routine);
    if (easyMinutes === undefined) continue;
    const key = `after-skip:${routine.id}:${today.key}`;
    if (store.findOutreachByKey(key)) continue;
    if (activeHoldFor(holds, routine.id, today.key)) continue;
    if (resolvedOn(store, routine.id, today.key)) continue;
    const startMs = localInstant(today, routine.preferredMinuteOfDay!, zone);
    const detectionMs = startMs + Math.max(60, (routine.minutes ?? 0) + 30) * MIN;
    const slot = afterSkipSlot(store, routine, today, detectionMs);
    if (!slot) continue;
    out.push({
      kind: "after-skip", key, routineId: routine.id, dateKey: today.key, atMs: detectionMs,
      payload: { minutes: easyMinutes, slotMinute: slot.minute, slotAt: slot.atMs, variant: slot.variant },
    });
  }
  return out;
}

/** The previous due day of a routine before `today` was missed or skipped (looks back up to 60 days). */
export function previousDueMissed(store: CoachStore, routine: CoachRoutine, today: LocalDate, zone: string): boolean {
  for (let back = 1; back <= 60; back++) {
    const date = shiftLocalDate(today, -back, zone);
    if (date.ordinal < localDateAt(routine.createdAt, zone).ordinal) return false;
    if (!routineDueOn(routine, date, zone)) continue;
    return !practicedOn(store, routine.id, date.key);
  }
  return false;
}

/** Whether the practice reminder of `routine` on `date` carries the "not twice" line. */
export function notTwiceApplies(store: CoachStore, routine: CoachRoutine, dateKey: string): boolean {
  const rhythm = store.profile().rhythm;
  if (rhythm !== "active" && rhythm !== "moderate") return false;
  const zone = zoneOf(store);
  const date = dateFromKey(dateKey, zone);
  return previousDueMissed(store, routine, date, zone);
}

const dateFromKey = (key: string, zone: string): LocalDate => {
  const [year, month, day] = key.split("-").map(Number) as [number, number, number];
  return localDateAt(localInstant({ year, month, day }, 12 * 60, zone), zone);
};

/** The send minute of a silence message on a day: 10:00, or the end of quiet hours when later. */
export function silenceSendMinute(quiet: CoachReminderPrefs["quietHours"]): number {
  if (quiet && inQuiet(SILENCE_SEND_MINUTE, quiet) && quiet.endMinute > SILENCE_SEND_MINUTE) return quiet.endMinute;
  return SILENCE_SEND_MINUTE;
}

/** The shortest easy version among the active routines. */
export function shortestEasy(store: CoachStore): { routine: CoachRoutine; minutes: number } | undefined {
  let best: { routine: CoachRoutine; minutes: number } | undefined;
  for (const routine of store.listRoutines("active")) {
    const minutes = easyMinutesOf(routine);
    if (minutes !== undefined && (!best || minutes < best.minutes)) best = { routine, minutes };
  }
  return best;
}

/** The newest instant the person did anything: records, or chat messages when known. */
export function lastActivityMs(store: CoachStore, chatMessageAt?: number): number {
  const profile = store.profile();
  return Math.max(store.lastActivityAt(), chatMessageAt ?? 0, profile.rhythmConsentAt ?? 0);
}

/** The next silence message, or none (Silence in the README). */
export function silenceCandidate(store: CoachStore, nowMs: number, chatMessageAt?: number): OutreachDue | undefined {
  const profile = store.profile();
  const rhythm = profile.rhythm;
  if ((rhythm !== "active" && rhythm !== "moderate") || profile.onboardingState !== "complete") return undefined;
  const needed = SILENCE_DAYS[rhythm];
  const zone = zoneOf(store);
  const quiet = store.reminderPrefs().quietHours;
  const last = lastActivityMs(store, chatMessageAt);
  if (last === 0) return undefined;
  const lastDate = localDateAt(last, zone);
  const today = localDateAt(nowMs, zone);
  if (store.listPracticeHolds({ activeOnly: true }).some((hold) => holdAppliesOn(hold, today.key))) return undefined;

  const rows = store.listOutreach({ kind: "silence", limit: 30 });
  const sent = rows.filter((row) => row.status === "sent" && (row.sentAt ?? 0) > last);
  if (sent.length >= SILENCE_MAX_IN_A_ROW) return undefined;
  const lastSent = rows.filter((row) => row.status === "sent").reduce((best, row) => Math.max(best, row.sentAt ?? 0), 0);
  const lastSnooze = rows.reduce((best, row) => row.action === "not-now" ? Math.max(best, row.actedAt ?? 0) : best, 0);
  const notBefore = Math.max(lastSent, lastSnooze) > 0 ? Math.max(lastSent, lastSnooze) + SILENCE_BACKOFF_MS : 0;

  const lateToday = localMinuteOfDay(nowMs, zone) > INITIATIVE_UNTIL_MINUTE;
  let day = shiftLocalDate(lastDate, needed + 1, zone);
  const base = lateToday ? shiftLocalDate(today, 1, zone) : today;
  if (day.ordinal < base.ordinal) day = base;
  const minute = silenceSendMinute(quiet);
  for (let step = 0; step < 16; step++, day = shiftLocalDate(day, 1, zone)) {
    const atMs = localInstant(day, minute, zone);
    if (atMs < notBefore) continue;
    const key = `silence:${day.key}`;
    if (store.findOutreachByKey(key)) continue;
    const days = day.ordinal - lastDate.ordinal - 1;
    const easy = shortestEasy(store);
    return {
      kind: "silence", key, dateKey: day.key, atMs,
      ...(easy ? { routineId: easy.routine.id } : {}),
      payload: { days, ...(easy ? { minutes: easy.minutes } : {}) },
    };
  }
  return undefined;
}

/** Pending rows (an easy-later request, or an outreach persisted before its delivery was confirmed). */
export function pendingOutreach(store: CoachStore): OutreachDue[] {
  return store.listOutreach({ status: "pending", limit: 50 }).map((row) => ({
    kind: row.kind, key: row.key, ...(row.routineId ? { routineId: row.routineId } : {}),
    dateKey: row.dateKey, atMs: row.dueAt, rowId: row.id, payload: row.payload,
  }));
}

/** The earliest open outreach item of a project. */
export function nextOutreach(store: CoachStore, nowMs: number, chatMessageAt?: number): OutreachDue | undefined {
  const all = [...pendingOutreach(store), ...afterSkipCandidates(store, nowMs), ...momentCandidates(store, nowMs)];
  const silence = silenceCandidate(store, nowMs, chatMessageAt);
  if (silence) all.push(silence);
  const build = nextWeekBuild(store, nowMs);
  if (build) all.push({ kind: "weekly", key: build.key, dateKey: build.dateKey, atMs: build.atMs, payload: {}, build: { weekKey: build.weekKey } });
  const review = nextReview(store, nowMs);
  if (review) all.push({ kind: "morning", key: review.key, dateKey: review.dateKey, atMs: review.atMs, payload: {}, review: true });
  return all.reduce<OutreachDue | undefined>((best, item) => !best || item.atMs < best.atMs ? item : best, undefined);
}

export interface OutreachGateInput {
  kind: CoachOutreach["kind"];
  enabled: boolean;
  rhythm: "active" | "moderate" | "off" | undefined;
  quiet: CoachReminderPrefs["quietHours"];
  minuteOfDay: number;
  /** Coach messages already delivered today plus scheduled chats still to come today. */
  loadToday: number;
}

/**
 * Whether an outreach message may go out now. `easy-later` is the person's own
 * request: only the master switch can stop it. Initiatives need the rhythm,
 * the 07:00–21:30 window outside quiet hours, and room under the daily cap.
 */
export function outreachGate(input: OutreachGateInput): "ok" | OutreachHoldReason {
  if (!input.enabled) return "disabled";
  if (input.kind === "easy-later") return "ok";
  if (input.kind === "morning" || input.kind === "evening" || input.kind === "weekly") {
    // A moment is the person's own choice of time: no rhythm and no 07:00-21:30 window, only quiet hours and the cap.
    if (inQuiet(input.minuteOfDay, input.quiet)) return "quiet";
    return input.loadToday >= DAILY_CAP ? "cap" : "ok";
  }
  if (input.kind === "after-skip" ? input.rhythm !== "active" : input.rhythm !== "active" && input.rhythm !== "moderate") return "rhythm";
  if (input.minuteOfDay < INITIATIVE_FROM_MINUTE || input.minuteOfDay > INITIATIVE_UNTIL_MINUTE || inQuiet(input.minuteOfDay, input.quiet)) return "quiet";
  if (input.loadToday >= DAILY_CAP) return "cap";
  return "ok";
}

const MATTER_NOTICES = "matters:told";
/** Notices that something in the coach's matters waits: how many went out on that local day. */
const matterNotices = (store: CoachStore, dayKey: string): number => {
  const [day, count] = (store.kvGet(MATTER_NOTICES) ?? "").split(" ");
  return day === dayKey ? Number(count) || 0 : 0;
};
export function countMatterNotice(store: CoachStore, nowMs: number): void {
  const { key } = localDateAt(nowMs, zoneOf(store));
  store.kvSet(MATTER_NOTICES, `${key} ${matterNotices(store, key) + 1}`);
}

/** Coach messages delivered today by the store's own records. */
export function deliveredToday(store: CoachStore, nowMs: number): number {
  const zone = zoneOf(store);
  const today = localDateAt(nowMs, zone);
  const window = localDayWindow(today, zone);
  const outreach = store.listOutreach({ status: "sent", sinceMs: window.start - 24 * 60 * MIN, limit: 100 })
    .filter((row) => (row.sentAt ?? 0) >= window.start && (row.sentAt ?? 0) < window.end).length;
  return store.countPracticeNoticesDelivered(window) + store.countRemindersDelivered(window) + outreach + matterNotices(store, today.key);
}

/** The end of the local day containing `nowMs`. */
export const endOfLocalDay = (store: CoachStore, nowMs: number): number => {
  const zone = zoneOf(store);
  return localDayWindow(localDateAt(nowMs, zone), zone).end;
};
