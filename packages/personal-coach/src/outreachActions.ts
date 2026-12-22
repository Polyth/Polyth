/**
 * One action handler for the notification buttons and the Today card. It
 * resolves its store only for a Coach project of the caller's Space; anything
 * else is `stale`, never a different answer for a foreign or missing id.
 */
import type { SpaceContext } from "@polyth/contracts";
import type { CoachOutreach, CoachPracticeHold, CoachRoutine, CoachStore } from "./index.ts";
import { activeHoldFor, allowsEasier, heldView } from "./holds.ts";
import { localDateAt, localInstant, localMinuteOfDay, routineDueOn, shiftLocalDate } from "./home.ts";
import { clock, message } from "./outreachCopy.ts";
import { startIntent, TAP } from "./outreachNotice.ts";
import { practicedOn, zoneOf } from "./outreach.ts";
import { answerMoment, isMomentKind, momentIntent, questionOf, weekIntent } from "./moments.ts";
import { recordPracticeDone } from "./results.ts";
import { quietDeliveryAt } from "./taskReminders.ts";

export interface CoachActionOutcome {
  status: "done" | "answered" | "stale";
  /** For `answered`: the action that decided it earlier. */
  actionId?: string;
  message?: string;
  open?: { projectId: string; sessionId?: string; intent?: string };
}

export interface CoachActionDeps {
  /** The caller's own store for a Coach project of their Space; throws `not-found` otherwise. */
  storeFor(account: { userId: string; spaceId: string }, projectId: string): Promise<CoachStore>;
  now(): number;
}

const HOUR = 60 * 60_000;

/** Why it rests, as the day says it. "Waiting for a doctor's word" says it whole. */
function restsText({ reason, doctor }: CoachPracticeHold, locale: string): string {
  const [first = "", ...rest] = reason.trim().replace(/[.!…]+$/, "");
  const words = first.toLocaleUpperCase(locale) + rest.join("");
  return doctor ? `${words}.` : message(locale, "coach.path.practice.waits", { reason: words });
}

/** What a button was pressed on. */
export type CoachActionTarget =
  | { type: "outreach"; outreachId: string }
  | { type: "practice"; routineId: string; dateKey: string }
  | { type: "task"; commitmentId: string; at: string };

/** Parse the key of a Coach notification (`personal-coach:<kind>:<projectId>:<id>[:<rest>]`). */
export function parseNoticeKey(key: string): { projectId: string; target: CoachActionTarget | { type: "matters"; at: number } } | undefined {
  const parts = key.split(":");
  if (parts[0] !== "personal-coach" || parts.length < 4) return undefined;
  const [, kind, projectId, id] = parts as [string, string, string, string];
  const rest = parts.slice(4).join(":");
  if (!projectId || !id) return undefined;
  if (kind === "matters" && parts.length === 4 && /^\d+$/.test(id)) return { projectId, target: { type: "matters", at: Number(id) } };
  if (kind === "outreach" && parts.length === 4) return { projectId, target: { type: "outreach", outreachId: id } };
  if (kind === "practice" && /^\d{4}-\d{2}-\d{2}$/.test(rest)) return { projectId, target: { type: "practice", routineId: id, dateKey: rest } };
  if (kind === "reminder" && rest) return { projectId, target: { type: "task", commitmentId: id, at: rest } };
  return undefined;
}

export function createCoachActionHandler(deps: CoachActionDeps) {
  const stale = (store: CoachStore | undefined, projectId: string): CoachActionOutcome => ({
    status: "stale",
    message: message(store?.locale() ?? "en", "coach.outreach.stale"),
    open: { projectId, intent: "today" },
  });

  const when = (store: CoachStore, routineId: string, todayKey: string): string => {
    const locale = store.locale() ?? "en";
    const routine = store.getRoutine(routineId);
    if (!routine || routine.preferredMinuteOfDay === undefined) return "";
    const zone = zoneOf(store);
    let date = localDateAt(localInstant(parseDay(todayKey), 12 * 60, zone), zone);
    for (let step = 1; step <= 60; step++) {
      date = shiftLocalDate(date, 1, zone);
      if (!routineDueOn(routine, date, zone)) continue;
      const time = clock(routine.preferredMinuteOfDay);
      if (step === 1) return message(locale, "coach.outreach.tomorrowAt", { time });
      const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
      return `${message(locale, `coach.proposal.day.${weekdays[date.weekDay]!}` as const)} ${time}`;
    }
    return "";
  };

  const parseDay = (key: string): { year: number; month: number; day: number } => {
    const [year, month, day] = key.split("-").map(Number) as [number, number, number];
    return { year, month, day };
  };

  const finish = (store: CoachStore, row: CoachOutreach, action: string, text: string, open?: CoachActionOutcome["open"]): CoachActionOutcome => {
    if (!store.answerOutreach(row.id, { action, message: text })) return answered(store, row.id);
    return { status: "done", ...(text ? { message: text } : {}), ...(open ? { open } : {}) };
  };

  const answered = (store: CoachStore, id: string): CoachActionOutcome => {
    const row = store.getOutreach(id);
    return { status: "answered", ...(row?.action ? { actionId: row.action } : {}), ...(row?.outcomeMessage ? { message: row.outcomeMessage } : {}) };
  };

  /**
   * "Already done", from a card or a notice: the record the ring in the day
   * writes, once. What the person did wins over an earlier "not today"; what
   * rests for health is not written down from a reminder.
   */
  const markDone = (store: CoachStore, projectId: string, routine: CoachRoutine, dateKey: string): CoachActionOutcome => {
    const locale = store.locale() ?? "en";
    if (practicedOn(store, routine.id, dateKey)) return { status: "answered", actionId: "done", message: message(locale, "coach.outreach.alreadyDone") };
    const today = localDateAt(deps.now(), zoneOf(store));
    if (routine.status !== "active" || (dateKey !== today.key && dateKey !== shiftLocalDate(today, -1, zoneOf(store)).key)) return stale(store, projectId);
    const hold = activeHoldFor(store.listPracticeHolds({ activeOnly: true }), routine.id, dateKey);
    if (hold) return { status: "stale", message: restsText(hold, locale), open: { projectId, intent: "today" } };
    recordPracticeDone(store, routine, dateKey);
    return { status: "done", message: message(locale, "coach.notice.doneOk") };
  };

  /** A tap leads to the item in the day; one that is gone, to the conversation. It says nothing: nothing was asked. */
  const shown = (projectId: string, itemId: string | undefined): CoachActionOutcome =>
    ({ status: "done", open: { projectId, intent: itemId ? `item:${itemId}` : "today" } });

  const onOutreach = (store: CoachStore, projectId: string, row: CoachOutreach, actionId: string): CoachActionOutcome => {
    const locale = store.locale() ?? "en";
    // Looking is not an answer: it opens as often as it is pressed, and leaves the message its buttons.
    if (actionId === TAP || (actionId === "open" && row.status === "sent" && (row.kind === "evening" || row.kind === "weekly" || questionOf(row) !== undefined))) {
      return { status: "done", open: { projectId, intent: row.kind === "weekly" ? weekIntent(row) : momentIntent(store, row, deps.now()) } };
    }
    if (row.action) {
      const opens = actionId === "start" || actionId === "open-run";
      return { ...answered(store, row.id), ...(opens ? { open: { projectId, intent: momentIntent(store, row, deps.now()) } } : {}) };
    }
    const now = deps.now();
    if (row.expiresAt !== undefined && row.expiresAt <= now) return stale(store, projectId);
    if (row.status !== "sent") return stale(store, projectId);
    if (isMomentKind(row.kind)) {
      const answer = answerMoment(store, row, actionId, now);
      if (!answer) return stale(store, projectId);
      return finish(store, row, actionId, answer.message, answer.open ? { projectId, intent: answer.open } : undefined);
    }
    const routine = row.routineId ? store.getRoutine(row.routineId) : undefined;
    const zone = zoneOf(store);
    const today = localDateAt(now, zone).key;
    const practiceBound = row.kind !== "silence";
    if (actionId === "done" && practiceBound && routine) {
      return store.inOneStep(() => {
        const outcome = markDone(store, projectId, routine, row.dateKey);
        // Its question is answered either way, by this press or by the record it found.
        if (outcome.status !== "stale") store.answerOutreach(row.id, { action: "done", message: outcome.message! });
        return outcome;
      });
    }
    if (practiceBound && (!routine || routine.status === "archived" || practicedOn(store, routine.id, row.dateKey))) return stale(store, projectId);

    if (actionId === "start" && (row.kind === "easy-later" || row.kind === "silence")) {
      if (row.kind === "silence" && routine && routine.status !== "active") return stale(store, projectId);
      return finish(store, row, "start", "", { projectId, intent: startIntent(row) });
    }
    if (actionId === "later" && row.kind === "after-skip") {
      const rests = activeHoldFor(store.listPracticeHolds({ activeOnly: true }), routine!.id, row.dateKey);
      if (rests && !allowsEasier(heldView(rests))) return { status: "stale", message: restsText(rests, locale), open: { projectId, intent: "today" } };
      const slotAt = typeof row.payload.slotAt === "number" ? row.payload.slotAt : now;
      const slotMinute = typeof row.payload.slotMinute === "number" ? row.payload.slotMinute : localMinuteOfDay(slotAt, zone);
      store.createOutreach({
        kind: "easy-later", key: `easy-later:${row.routineId}:${row.dateKey}`, routineId: row.routineId!,
        dateKey: row.dateKey, dueAt: Math.max(slotAt, now),
        payload: { minutes: row.payload.minutes ?? routine!.easy?.minutes ?? 0, slotMinute, from: row.id },
        expiresAt: row.expiresAt ?? now + 12 * HOUR,
      });
      return finish(store, row, "later", message(locale, "coach.outreach.laterSet", { time: clock(slotMinute) }));
    }
    if (actionId === "skip" && (row.kind === "after-skip" || row.kind === "easy-later")) {
      const existing = store.getRoutineOccurrence(routine!.id, row.dateKey);
      if (existing?.status === "done") return stale(store, projectId);
      if (existing?.status !== "skipped") store.setRoutineOccurrence({ routineId: routine!.id, dateKey: row.dateKey, status: "skipped" });
      // A pending easy-later reminder for the same day is no longer wanted.
      const later = store.findOutreachByKey(`easy-later:${routine!.id}:${row.dateKey}`);
      if (later && later.status === "pending") store.markOutreach(later.id, { status: "dropped", reason: "skipped" });
      const next = when(store, routine!.id, today === row.dateKey ? today : row.dateKey);
      return finish(store, row, "skip", next
        ? message(locale, "coach.outreach.skipped", { when: next })
        : message(locale, "coach.outreach.skippedPlain"));
    }
    if (actionId === "not-now" && row.kind === "silence") {
      return finish(store, row, "not-now", message(locale, "coach.outreach.silenceSnoozed"));
    }
    return stale(store, projectId);
  };

  const onPractice = (store: CoachStore, projectId: string, routineId: string, dateKey: string, actionId: string): CoachActionOutcome => {
    const routine = store.getRoutine(routineId);
    if (actionId === TAP) return shown(projectId, routine?.status === "active" ? routineId : undefined);
    if (actionId === "done" && routine) return store.inOneStep(() => markDone(store, projectId, routine, dateKey));
    if (actionId !== "start" && actionId !== "easy") return stale(store, projectId);
    if (!routine || routine.status !== "active" || practicedOn(store, routineId, dateKey)) return stale(store, projectId);
    if (actionId === "easy" && !routine.easy) return stale(store, projectId);
    return { status: "done", open: { projectId, intent: `run:${routineId}:${actionId === "easy" ? "easy" : "full"}` } };
  };

  const onTask = (store: CoachStore, projectId: string, commitmentId: string, at: string, actionId: string): CoachActionOutcome => {
    const locale = store.locale() ?? "en";
    const commitment = store.getCommitment(commitmentId);
    if (actionId === TAP) return shown(projectId, commitment && commitment.status !== "cancelled" ? commitmentId : undefined);
    if (!commitment) return stale(store, projectId);
    if (actionId === "done") {
      if (commitment.status === "done") return { status: "answered", actionId: "done", message: message(locale, "coach.outreach.alreadyDone") };
      if (commitment.status !== "open") return stale(store, projectId);
      store.completeCommitment(commitmentId);
      return { status: "done", message: message(locale, "coach.notice.doneOk") };
    }
    if (actionId === "in-hour") {
      if (commitment.status !== "open") return stale(store, projectId);
      const zone = zoneOf(store);
      const timeOf = (iso: string): string => clock(localMinuteOfDay(Date.parse(iso), zone));
      // Already moved by an earlier press on this notice: the same answer, no second move.
      if (commitment.reminder && commitment.reminder.at !== at) {
        return { status: "answered", actionId: "in-hour", message: message(locale, "coach.notice.snoozed", { time: timeOf(commitment.reminder.at) }) };
      }
      const now = deps.now();
      const base = Date.parse(at);
      let target = (Number.isFinite(base) ? base : now) + HOUR;
      if (target < now + 60_000) target = now + HOUR;
      target = quietDeliveryAt(target, zone, store.reminderPrefs().quietHours);
      const iso = new Date(target).toISOString();
      store.setReminder(commitmentId, iso);
      return { status: "done", message: message(locale, "coach.notice.snoozed", { time: timeOf(iso) }) };
    }
    return stale(store, projectId);
  };

  return {
    /** A press from a notification (`key` identifies the notice) or the Today card. */
    async handle(input: {
      account: { userId: string; spaceId: string };
      projectId?: string;
      target: CoachActionTarget;
      actionId: string;
    }): Promise<CoachActionOutcome> {
      const projectId = input.projectId ?? "";
      let store: CoachStore;
      try {
        store = await deps.storeFor(input.account, projectId);
      } catch {
        // Missing, foreign, not a Coach project: the same answer for all.
        return stale(undefined, projectId);
      }
      const target = input.target;
      if (target.type === "outreach") {
        const row = store.getOutreach(target.outreachId);
        return row ? onOutreach(store, projectId, row, input.actionId) : input.actionId === TAP ? shown(projectId, undefined) : stale(store, projectId);
      }
      if (target.type === "practice") return onPractice(store, projectId, target.routineId, target.dateKey, input.actionId);
      return onTask(store, projectId, target.commitmentId, target.at, input.actionId);
    },
  };
}

export type CoachActionHandler = ReturnType<typeof createCoachActionHandler>;

/** Account of the caller of a route, narrowed. */
export const accountOf = (space: SpaceContext): { userId: string; spaceId: string } => ({ userId: space.userId!, spaceId: space.spaceId });

