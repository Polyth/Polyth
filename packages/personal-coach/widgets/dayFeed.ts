// The day as one ordered thread. Pure: no DOM, no React, no network. The page
// hands it the Coach home, the day's calendar events and "now"; it answers with
// the sections in reading order (CONTRACT §1, SPEC "Day order").
import type { CoachCalendarEventDto, CoachCommitmentDto, CoachDueRoutineDto, CoachEasyVersionDto, CoachHomeDto, CoachStepDto } from "./api.ts";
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
  /** A practice's (or task's) steps, easy version and length, when the server sent them. */
  steps?: CoachStepDto[];
  easy?: CoachEasyVersionDto;
  minutes?: number;
}

export interface FeedHold {
  id: string;
  kind: "task" | "routine";
  /** Where the row sat, so it stays put until the hold ends. */
  section: "timed" | "anytime";
  index: number;
}

export interface DayFeed {
  earlier: FeedRow[];
  timed: FeedRow[];
  anytime: FeedRow[];
  done: FeedRow[];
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
export const joinMeta = (parts: readonly string[]): string => parts.filter(Boolean).map(nb).join(`${NB}·${NB}`);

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
  if (holds) {
    for (const [id, hold] of holds) {
      const isTask = hold.kind === "task";
      const c = isTask ? doneTasks.find((x) => x.id === id) : undefined;
      const d = isTask ? undefined : doneRoutines.find((x) => x.routine.id === id);
      if (!c && !d) continue;
      const row = c ? taskRow(c, { held: true, done: true }) : routineRow(d!, { held: true, done: true });
      heldDone.add(row.key);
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
  const earlier = home.attention.overdue.filter((c) => c.status === "open").map((c) => {
    const at = effective(c);
    const key = at ? coachLocalDateKey(at, timeZone) : "";
    const label = !key ? "" : key === yesterdayKey ? t("coach.day.yesterday") : shortDay(at!, timeZone, today);
    // The row's own label (`Yesterday`) stands in for its time.
    const row = taskRow(c, { attention: label, time: "" });
    row.metaNarrow = row.meta;
    return row;
  });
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
    earlier, timed: timedAll, anytime, done: doneRows, upcoming, count,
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

/** The row body's accessible name: `title, time, options`. */
export function rowLabel(row: FeedRow, options: string, none: string): string {
  return `${row.title}, ${row.time || row.dayLabel || none}, ${options}`;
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

/** `Saturday, December 12`: the projection's own day, in the host locale, never shifted by a zone. */
/** `Sat, Dec 12`: for a lane too narrow for the long form. */
export function briefDay(key: string): string {
  const [year, month, day] = key.split("-").map(Number);
  if (!year || !month || !day) return key;
  try {
    return new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }).format(new Date(year, month - 1, day));
  } catch { return key; }
}

export function longDay(key: string): string {
  const [year, month, day] = key.split("-").map(Number);
  if (!year || !month || !day) return key;
  try {
    return new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" }).format(new Date(year, month - 1, day));
  } catch { return key; }
}

/** The first open (or just-ticked) task or practice of the day: the Next-up card's subject. */
export function focalOf(feed: DayFeed): { row: FeedRow; section: "timed" | "anytime"; index: number } | null {
  const timed = feed.timed.findIndex((r) => r.focal);
  if (timed >= 0) return { row: feed.timed[timed]!, section: "timed", index: timed };
  const anytime = feed.anytime.findIndex((r) => r.focal);
  return anytime >= 0 ? { row: feed.anytime[anytime]!, section: "anytime", index: anytime } : null;
}

/** `low | okay | good | great` today, from the latest mood check-in (energy = [1,3,4,5][mood-1]). */
export function moodOfToday(home: CoachHomeDto, timeZone: string): 1 | 2 | 3 | 4 | null {
  const c = home.checkIn;
  if (!c || c.kind !== "mood" || coachLocalDateKey(c.createdAt, timeZone) !== home.date) return null;
  return ({ 1: 1, 3: 2, 4: 3, 5: 4 } as const)[c.energy as 1] ?? null;
}

/**
 * The coach's one line for the top of Today (SPEC W4). Low energy replaces the
 * focus with the easy version (or the smallest step); yesterday's miss is
 * acknowledged without blame.
 */
export function coachLine(feed: DayFeed, home: CoachHomeDto, mood: number | null): { text: string; easy: boolean } {
  const focal = [...feed.timed, ...feed.anytime].find((r) => r.kind !== "event" && !r.done) ?? null;
  const slipped = home.week?.length ? home.week[home.week.length - 2]?.status === "missed" : false;
  if (mood === 1 && focal && !focal.done) {
    return focal.easy
      ? { text: t("coach.card.lowEasy", { minutes: focal.easy.minutes }), easy: true }
      : { text: t("coach.card.lowSmall"), easy: false };
  }
  if (feed.allDone) return { text: t("coach.card.allDone"), easy: false };
  const base = focal && !focal.done
    ? (focal.time && focal.kind !== "event"
      ? t("coach.card.focusTimed", { title: focal.title, time: focal.time })
      : t("coach.card.focus", { title: focal.title }))
    : t("coach.card.nothing");
  return { text: slipped ? `${base} ${t("coach.card.slipped")}` : base, easy: false };
}
