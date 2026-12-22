// The day as one ordered thread. Pure: no DOM, no React, no network. The page
// hands it the Coach home, the day's calendar events and "now"; it answers with
// the sections in reading order (CONTRACT §1, SPEC "Day order").
import type { CoachCalendarEventDto, CoachCommitmentDto, CoachDueRoutineDto, CoachEasyVersionDto, CoachHeldDto, CoachHomeDto, CoachStepDto } from "./api.ts";
import { cadenceLabel } from "./planModel.ts";
import { coachLocalDateKey, coachLocalEpoch } from "./coachTime.ts";
import { t } from "./strings.ts";

export type FeedKind = "task" | "routine" | "event";

export interface FeedRow {
  /** Unique across kinds, stable between renders. */
  key: string;
  kind: FeedKind;
  id: string;
  title: string;
  done: boolean;
  /** Done a moment ago and still sitting in its place, waiting for Undo. */
  held: boolean;
  focal: boolean;
  /** Start as an epoch instant, for timed rows. */
  startMs?: number;
  allDay: boolean;
  /** Start time as the person reads it; empty for untimed rows. */
  time: string;
  /** Right-hand label for a row without a time (`Sun`, `Dec 18`, `No date`). */
  dayLabel: string;
  /** Meta parts after the repeat mark: goal, duration. */
  meta: string[];
  /** The same parts with the start time first, for a narrow container. */
  metaNarrow: string[];
  repeat: boolean;
  /** `Yesterday` and friends: the quiet attention ink. */
  attention: string;
  goalId?: string;
  estimateMinutes?: number;
  /** A pending reminder exists (the small bell beside the time). */
  bell: boolean;
  /** The task's own pending reminder, ISO, to restore on Undo. */
  reminderAt: string | null;
  dueAt?: number;
  /** The day the task is planned for (epoch), when it has one. */
  plannedFor?: number;
  duration: string;
  /** It waits for the sake of health: the reason, in the person's own words. */
  health?: CoachHeldDto;
  /** Put off for today; it can still be brought back. */
  declined?: boolean;
  /** A practice's (or task's) steps, easy version and length, when the server sent them. */
  steps?: CoachStepDto[];
  easy?: CoachEasyVersionDto;
  minutes?: number;
}

export interface FeedHold {
  id: string;
  kind: "task" | "routine";
  /** Where the row sat, so it stays put until the hold ends. */
  section: "earlier" | "timed" | "anytime";
  index: number;
}

export interface DayFeed {
  earlier: FeedRow[];
  timed: FeedRow[];
  anytime: FeedRow[];
  done: FeedRow[];
  /** Practices the person said "not today" to: they can still be brought back. */
  declined: FeedRow[];
  upcoming: FeedRow[];
  count: { done: number; total: number };
  focalKey: string | null;
  overloaded: boolean;
  /** Nothing at all yet: no goal, no task, no routine. */
  firstRun: boolean;
  /** Nothing planned for today (but the Coach is not new). */
  emptyDay: boolean;
  /** Everything due today is done. */
  allDone: boolean;
}

const NB = " ";
/** Non-breaking spaces around a dot and inside `1 h`, `30 min`, `3:00 PM`. */
export function nb(text: string): string {
  return text.replace(/(\d) (h|min|AM|PM|am|pm)\b/g, `$1${NB}$2`).replace(/ (h|min)\b/g, `${NB}$1`);
}

const timeFormatters = new Map<string, Intl.DateTimeFormat>();
export function formatClockTime(epoch: number, timeZone: string): string {
  let f = timeFormatters.get(timeZone);
  if (!f) {
    try { f = new Intl.DateTimeFormat(undefined, { timeStyle: "short", timeZone }); }
    catch { f = new Intl.DateTimeFormat(undefined, { timeStyle: "short" }); }
    timeFormatters.set(timeZone, f);
  }
  return f.format(epoch);
}

function durationLabel(minutes?: number): string {
  if (!minutes || minutes <= 0) return "";
  if (minutes < 60) return t("coach.day.durationM", { count: minutes });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? t("coach.day.durationHM", { hours, minutes: rest }) : t("coach.day.durationH", { count: hours });
}

const dayDiff = (a: string, b: string): number => {
  const parse = (key: string) => { const [y, m, d] = key.split("-").map(Number); return Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1); };
  return Math.round((parse(a) - parse(b)) / 86_400_000);
};

function shortDay(epoch: number, timeZone: string, today: string): string {
  const key = coachLocalDateKey(epoch, timeZone);
  const diff = dayDiff(key, today);
  try {
    if (diff >= 1 && diff <= 5) return new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone }).format(epoch);
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone }).format(epoch);
  } catch { return key; }
}

const effective = (c: CoachCommitmentDto): number | undefined => c.dueAt ?? c.plannedFor;

function blank(partial: Pick<FeedRow, "key" | "kind" | "id" | "title"> & Partial<FeedRow>): FeedRow {
  return {
    done: false, held: false, focal: false, allDay: false, time: "", dayLabel: "", meta: [], metaNarrow: [],
    repeat: false, attention: "", bell: false, reminderAt: null, duration: "", ...partial,
  };
}

function withNarrow(row: FeedRow): FeedRow {
  row.metaNarrow = row.time ? [row.time, ...row.meta] : row.meta;
  return row;
}

export interface BuildInput {
  home: CoachHomeDto;
  /** Today's calendar events; `undefined` while loading or when the read failed. */
  events?: readonly CoachCalendarEventDto[] | undefined;
  now: number;
  holds?: ReadonlyMap<string, FeedHold> | undefined;
}

export function buildDayFeed({ home, events, now, holds }: BuildInput): DayFeed {
  const timeZone = home.profile.timeZone || "UTC";
  const today = home.date;
  const goalTitle = (goalId?: string): string => {
    if (!goalId) return "";
    return home.goalTitles?.[goalId] ?? home.activeGoals.find((g) => g.id === goalId)?.title ?? "";
  };

  const taskRow = (c: CoachCommitmentDto, extra: Partial<FeedRow> = {}): FeedRow => {
    const title = goalTitle(c.goalId);
    const duration = durationLabel(c.estimateMinutes);
    const reminderAt = c.reminder && c.reminder.state === "pending" ? c.reminder.at : null;
    return withNarrow(blank({
      key: `task:${c.id}`, kind: "task", id: c.id, title: c.title,
      ...(c.goalId ? { goalId: c.goalId } : {}),
      ...(c.estimateMinutes ? { estimateMinutes: c.estimateMinutes } : {}),
      ...(c.plannedFor !== undefined ? { plannedFor: c.plannedFor } : {}),
      ...(c.dueAt ? { dueAt: c.dueAt, startMs: c.dueAt, time: formatClockTime(c.dueAt, timeZone) } : {}),
      meta: [title, duration].filter(Boolean), duration,
      ...(c.steps?.length ? { steps: c.steps } : {}),
      ...(c.easy ? { easy: c.easy } : {}),
      ...(c.estimateMinutes ? { minutes: c.estimateMinutes } : {}),
      bell: reminderAt !== null, reminderAt,
      ...(c.held ? { health: c.held } : {}),
      done: c.status === "done",
      ...extra,
    }));
  };

  const routineRow = (due: CoachDueRoutineDto, extra: Partial<FeedRow> = {}): FeedRow => {
    const r = due.routine;
    const minute = r.preferredMinuteOfDay;
    const startMs = minute === undefined ? undefined : coachLocalEpoch(today, minute, timeZone);
    const cadence = cadenceLabel(r.cadence)
      ?? (r.cadence.kind === "daily" ? t("coach.day.daily") : r.cadence.kind === "weekly" ? t("coach.cadence.weekly") : t("coach.cadence.interval"));
    return withNarrow(blank({
      key: `routine:${r.id}`, kind: "routine", id: r.id, title: r.title, repeat: true,
      ...(r.goalId ? { goalId: r.goalId } : {}),
      ...(startMs !== undefined ? { startMs, time: formatClockTime(startMs, timeZone) } : {}),
      ...(r.steps?.length ? { steps: r.steps } : {}),
      ...(r.easy ? { easy: r.easy } : {}),
      ...(r.minutes ? { minutes: r.minutes } : {}),
      ...(due.held ? { health: due.held } : {}),
      meta: [cadence, goalTitle(r.goalId)].filter(Boolean),
      done: due.status === "done",
      ...extra,
    }));
  };

  const eventRow = (e: CoachCalendarEventDto): FeedRow | null => {
    const startMs = e.allDay ? undefined : Date.parse(e.start);
    const endMs = e.allDay ? undefined : Date.parse(e.end);
    if (!e.allDay && (!Number.isFinite(startMs) || !Number.isFinite(endMs))) return null;
    if (endMs !== undefined && endMs <= now) return null; // ended events leave the day
    const minutes = startMs !== undefined && endMs !== undefined ? Math.round((endMs - startMs) / 60_000) : 0;
    return withNarrow(blank({
      key: `event:${e.id}`, kind: "event", id: e.id, title: e.title || t("coach.day.busy"),
      allDay: e.allDay,
      ...(startMs !== undefined ? { startMs, time: formatClockTime(startMs, timeZone) } : { time: t("coach.day.allDay") }),
      duration: durationLabel(minutes),
    }));
  };

  // ---- today's open things
  const openTasks = home.today.actions.filter((c) => c.status === "open");
  const routines = home.today.routines;
  const doneTasks = [...(home.today.done ?? [])];
  const doneRoutines = routines.filter((d) => d.status === "done");

  const timed: FeedRow[] = [];
  const anytime: FeedRow[] = [];
  const place = (row: FeedRow) => (row.startMs !== undefined ? timed : anytime).push(row);
  for (const c of openTasks) place(taskRow(c));
  for (const d of routines) if (!d.status) place(routineRow(d));
  const heldDone = new Set<string>();
  const heldEarlier: Array<{ item: CoachCommitmentDto; index: number }> = [];
  if (holds) {
    // From the first place to the last: each finds the ones before it already standing.
    for (const [id, hold] of [...holds].sort(([, a], [, b]) => a.index - b.index)) {
      const isTask = hold.kind === "task";
      const c = isTask ? doneTasks.find((x) => x.id === id) : undefined;
      const d = isTask ? undefined : doneRoutines.find((x) => x.routine.id === id);
      if (!c && !d) continue;
      const row = c ? taskRow(c, { held: true, done: true }) : routineRow(d!, { held: true, done: true });
      heldDone.add(row.key);
      if (c && hold.section === "earlier") { heldEarlier.push({ item: c, index: hold.index }); continue; }
      if (row.startMs !== undefined) timed.push(row);
      else anytime.splice(Math.min(hold.index, anytime.length), 0, row);
    }
  }
  timed.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));

  // Events join the timed rows; the all-day ones lead the day.
  const eventRows = (events ?? []).map(eventRow).filter((r): r is FeedRow => r !== null);
  const allDay = eventRows.filter((r) => r.allDay);
  const merged = [...timed, ...eventRows.filter((r) => !r.allDay)].sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
  const timedAll = [...allDay, ...merged];

  const doneRows = [
    ...doneTasks.map((c) => taskRow(c, { done: true })),
    ...doneRoutines.map((d) => routineRow(d, { done: true })),
  ].filter((r) => !heldDone.has(r.key));

  // ---- the focal row: the first open (or just-ticked) item of the day
  const focal = [...timedAll, ...anytime].find((r) => r.kind !== "event" && (!r.done || r.held)) ?? null;
  if (focal) focal.focal = true;

  // ---- earlier days and upcoming
  const yesterdayKey = coachShiftDay(today, -1);
  const earlierRow = (c: CoachCommitmentDto, extra: Partial<FeedRow> = {}): FeedRow => {
    const at = effective(c);
    const key = at ? coachLocalDateKey(at, timeZone) : "";
    const label = !key ? "" : key === yesterdayKey ? t("coach.day.yesterday") : shortDay(at!, timeZone, today);
    // The row's own label (`Yesterday`) stands in for its time.
    const row = taskRow(c, { attention: label, time: "", ...extra });
    row.metaNarrow = row.meta;
    return row;
  };
  const earlier = home.attention.overdue.filter((c) => c.status === "open").map((c) => earlierRow(c));
  for (const { item, index } of heldEarlier) earlier.splice(Math.min(index, earlier.length), 0, earlierRow(item, { held: true, done: true }));
  const upcomingItems = [...(home.upcoming.next ? [home.upcoming.next] : []), ...home.upcoming.items];
  const upcoming = upcomingItems.map((c) => {
    const at = effective(c);
    return taskRow(c, { dayLabel: at ? shortDay(at, timeZone, today) : t("coach.day.noDate"), time: "", startMs: undefined, metaNarrow: [] });
  }).map((row) => { row.metaNarrow = row.meta; return row; });

  // ---- the count: the server's, never recomputed differently
  const openToday = timedAll.filter((r) => r.kind !== "event" && !r.done).length + anytime.filter((r) => !r.done).length;
  const count = home.today.count ?? (() => {
    const done = doneRows.length + heldDone.size;
    return { done, total: done + openToday };
  })();

  const hasAnyTask = openTasks.length + doneRows.length + heldDone.size + routines.length + earlier.length + upcoming.length > 0;
  const firstRun = !hasAnyTask && home.activeGoals.length === 0 && home.activeGoalTotal === 0;
  const todayOpen = openToday;
  const emptyDay = !firstRun && todayOpen === 0 && doneRows.length + heldDone.size === 0;
  const allDone = !firstRun && todayOpen === 0 && doneRows.length + heldDone.size > 0;

  return {
    earlier, timed: timedAll, anytime, done: doneRows,
    declined: routines.filter((due) => due.status === "skipped").map((due) => routineRow(due, { declined: true })),
    upcoming, count,
    focalKey: focal?.key ?? null,
    overloaded: home.attention.overloaded,
    firstRun, emptyDay, allDone,
  };
}

function coachShiftDay(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const v = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, (d ?? 1) + days));
  return `${String(v.getUTCFullYear()).padStart(4, "0")}-${String(v.getUTCMonth() + 1).padStart(2, "0")}-${String(v.getUTCDate()).padStart(2, "0")}`;
}

/** The title of a day conversation: Today / Yesterday for those days. */
export function conversationTitle(
  conversation: { kind: string; dayKey: string; title: string },
  today: string,
  labels: { today: string; yesterday: string },
): string {
  if (conversation.kind === "day") {
    if (conversation.dayKey === today) return labels.today;
    if (conversation.dayKey === coachShiftDay(today, -1)) return labels.yesterday;
  }
  return conversation.title;
}

/** Reminder choices as instants (ISO), relative to a task's time. */
export type ReminderChoice = "at-time" | "ten-before" | "hour-before" | "none" | "custom";
const MINUTE = 60_000;
export function reminderChoiceAt(choice: "at-time" | "ten-before" | "hour-before", dueAt: number): string {
  const offset = choice === "at-time" ? 0 : choice === "ten-before" ? 10 * MINUTE : 60 * MINUTE;
  return new Date(dueAt - offset).toISOString();
}

/** Which choice the task's pending reminder currently is. */
export function currentReminderChoice(reminderAt: string | null, dueAt?: number): ReminderChoice {
  if (!reminderAt) return "none";
  const at = Date.parse(reminderAt);
  if (dueAt !== undefined && Number.isFinite(at)) {
    const diff = dueAt - at;
    if (diff === 0) return "at-time";
    if (diff === 10 * MINUTE) return "ten-before";
    if (diff === 60 * MINUTE) return "hour-before";
  }
  return "custom";
}
