// The day thread's order, focal row, count and narrow meta: pure, no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoachHomeDto } from "../widgets/api.ts";
import { buildDayFeed, conversationTitle, currentReminderChoice, reminderChoiceAt, rowLabel } from "../widgets/dayFeed.ts";
import { coachLocalEpoch, coachMove } from "../widgets/coachTime.ts";

const TZ = "Europe/Kyiv";
const DATE = "2026-12-12";
const at = (hh: number, mm = 0) => coachLocalEpoch(DATE, hh * 60 + mm, TZ);
const NOW = at(14, 10);

const home = (patch: Partial<CoachHomeDto["today"]> = {}, extra: Partial<CoachHomeDto> = {}): CoachHomeDto => ({
  revision: 1, date: DATE,
  profile: { tone: "balanced", initiative: "balanced", timeZone: TZ, challengeAssumptions: false, onboardingState: "complete", updatedAt: 1 },
  today: {
    actions: [
      { id: "read", title: "Read 20 pages", status: "open", plannedFor: NOW, estimateMinutes: 25, goalId: "g2" },
      { id: "check", title: "Write the checklist", status: "open", plannedFor: NOW, dueAt: at(15), estimateMinutes: 90, goalId: "g1", reminder: { at: new Date(at(14, 50)).toISOString(), state: "pending" } },
      { id: "mom", title: "Call mom", status: "open", plannedFor: NOW },
    ],
    total: 3,
    routines: [
      { routine: { id: "walk", title: "Evening walk", cadence: { kind: "daily" }, preferredMinuteOfDay: 19 * 60, status: "active" }, dateKey: DATE },
      { routine: { id: "vit", title: "Vitamins", cadence: { kind: "daily" }, status: "active" }, dateKey: DATE, status: "done" },
    ],
    done: [{ id: "run", title: "Easy run", status: "done", plannedFor: at(7, 30), dueAt: at(7, 30), completedAt: at(8) }],
    count: { done: 2, total: 6 },
    ...patch,
  },
  attention: { overdue: [{ id: "inv", title: "Send the invoice", status: "open", plannedFor: coachLocalEpoch("2026-12-11", 600, TZ) }], overdueTotal: 1, overloaded: false },
  upcoming: { next: { id: "up1", title: "Long run", status: "open", plannedFor: coachLocalEpoch("2026-12-13", 540, TZ) }, items: [{ id: "up2", title: "Standing desk", status: "open" }], total: 2 },
  activeGoals: [{ id: "g1", title: "Ship the side project", status: "active", priority: 3 }],
  activeGoalTotal: 1,
  goalTitles: { g1: "Ship the side project", g2: "24 books" },
  suggestionCount: 0, reviewDue: false,
  ...extra,
});

const event = (id: string, title: string, start: number, end: number) => ({
  id, calendarId: "c", title, start: new Date(start).toISOString(), end: new Date(end).toISOString(), allDay: false, status: "confirmed", busy: true,
});

test("the day reads earlier → timed (tasks, routines, events together) → anytime → done → upcoming", () => {
  const feed = buildDayFeed({ home: home(), now: NOW, events: [event("dent", "Dentist", at(17, 30), at(18, 30)), event("gone", "Standup", at(9), at(9, 30))] });
  assert.deepEqual(feed.earlier.map((r) => r.id), ["inv"]);
  assert.equal(feed.earlier[0]!.attention.length > 0, true);
  assert.deepEqual(feed.timed.map((r) => r.id), ["check", "dent", "walk"]);
  assert.deepEqual(feed.anytime.map((r) => r.id), ["read", "mom"]);
  assert.deepEqual(feed.done.map((r) => r.id), ["run", "vit"]);
  assert.deepEqual(feed.upcoming.map((r) => r.id), ["up1", "up2"]);
  assert.equal(feed.timed.some((r) => r.id === "gone"), false, "an ended event is hidden");
});

test("the first open item is the focal row and the count is the server's", () => {
  const feed = buildDayFeed({ home: home(), now: NOW });
  assert.equal(feed.focalKey, "task:check");
  assert.equal(feed.timed.find((r) => r.id === "check")!.focal, true);
  assert.deepEqual(feed.count, { done: 2, total: 6 });
  // an event is never focal even when it comes first
  const withEvent = buildDayFeed({ home: home(), now: NOW, events: [event("e", "Call", at(14, 30), at(15))] });
  assert.equal(withEvent.focalKey, "task:check".replace("check", withEvent.timed.find((r) => r.kind !== "event")!.id));
  assert.equal(withEvent.timed[0]!.kind, "event");
});

test("a just-ticked row stays in its place and stays focal until its hold ends", () => {
  const h = home();
  h.today.actions = h.today.actions.filter((c) => c.id !== "check");
  h.today.done = [{ id: "check", title: "Write the checklist", status: "done", plannedFor: NOW, dueAt: at(15), completedAt: NOW }, ...h.today.done!];
  const held = buildDayFeed({ home: h, now: NOW, holds: new Map([["check", { id: "check", kind: "task", section: "timed", index: 0 }]]) });
  assert.equal(held.timed[0]!.id, "check");
  assert.equal(held.timed[0]!.done && held.timed[0]!.held, true);
  assert.equal(held.timed[0]!.focal, true);
  assert.equal(held.done.some((r) => r.id === "check"), false);
  const released = buildDayFeed({ home: h, now: NOW });
  assert.equal(released.timed.some((r) => r.id === "check"), false);
  assert.equal(released.done[0]!.id, "check");
  assert.equal(released.focalKey, "routine:walk");
});

test("narrow meta puts the start time first; routines carry the repeat mark's label", () => {
  const feed = buildDayFeed({ home: home(), now: NOW });
  const check = feed.timed.find((r) => r.id === "check")!;
  assert.equal(check.metaNarrow[0], check.time);
  assert.deepEqual(check.meta.slice(0, 1), ["Ship the side project"]);
  assert.equal(check.bell, true);
  const walk = feed.timed.find((r) => r.id === "walk")!;
  assert.equal(walk.repeat, true);
  assert.equal(walk.meta[0], "Every day");
  assert.equal(rowLabel(check, "options", "no time"), `Write the checklist, ${check.time}, options`);
  assert.equal(rowLabel(feed.anytime[0]!, "options", "no time"), "Read 20 pages, no time, options");
});

test("first run, empty day and all done are told apart", () => {
  const empty = home({ actions: [], total: 0, routines: [], done: [], count: { done: 0, total: 0 } }, {
    attention: { overdue: [], overdueTotal: 0, overloaded: false }, upcoming: { items: [], total: 0 }, activeGoals: [], activeGoalTotal: 0,
  });
  assert.equal(buildDayFeed({ home: empty, now: NOW }).firstRun, true);
  const withGoal = { ...empty, activeGoals: [{ id: "g", title: "G", status: "active" as const, priority: 1 as const }], activeGoalTotal: 1 };
  const feed = buildDayFeed({ home: withGoal, now: NOW });
  assert.equal(feed.firstRun, false);
  assert.equal(feed.emptyDay, true);
  const finished = home({ actions: [], total: 0, routines: [], count: { done: 1, total: 1 } });
  assert.equal(buildDayFeed({ home: finished, now: NOW }).allDone, true);
});

test("conversation titles: Today and Yesterday for day chats, the session title otherwise", () => {
  const labels = { today: "Today", yesterday: "Yesterday" };
  assert.equal(conversationTitle({ kind: "day", dayKey: DATE, title: "Saturday, Dec 12" }, DATE, labels), "Today");
  assert.equal(conversationTitle({ kind: "day", dayKey: "2026-12-11", title: "x" }, DATE, labels), "Yesterday");
  assert.equal(conversationTitle({ kind: "day", dayKey: "2026-12-06", title: "Sunday, Dec 6" }, DATE, labels), "Sunday, Dec 6");
  assert.equal(conversationTitle({ kind: "review", dayKey: DATE, title: "Coach · Weekly review" }, DATE, labels), "Coach · Weekly review");
});

test("reminder choices become instants relative to the task's time and are recognised back", () => {
  const due = at(15);
  assert.equal(Date.parse(reminderChoiceAt("ten-before", due)), due - 600_000);
  assert.equal(Date.parse(reminderChoiceAt("hour-before", due)), due - 3_600_000);
  assert.equal(Date.parse(reminderChoiceAt("at-time", due)), due);
  assert.equal(currentReminderChoice(reminderChoiceAt("ten-before", due), due), "ten-before");
  assert.equal(currentReminderChoice(null, due), "none");
  assert.equal(currentReminderChoice(new Date(due - 7 * 60_000).toISOString(), due), "custom");
});

test("moving a task with a time keeps its local clock time on the new day, DST-safe", () => {
  // 2026-03-28 is the Saturday before Kyiv's clocks go forward on Sunday the 29th.
  const now = coachLocalEpoch("2026-03-28", 12 * 60, TZ);
  const due = coachLocalEpoch("2026-03-28", 9 * 60, TZ);
  const move = coachMove(TZ, "tomorrow", { dueAt: due }, now);
  assert.equal(move.plannedFor, coachLocalEpoch("2026-03-29", 0, TZ));
  assert.equal(move.dueAt, coachLocalEpoch("2026-03-29", 9 * 60, TZ));
  assert.deepEqual(coachMove(TZ, "tomorrow", {}, now), { plannedFor: coachLocalEpoch("2026-03-29", 0, TZ) });
  assert.deepEqual(coachMove(TZ, { day: "2026-04-05" }, {}, now), { plannedFor: coachLocalEpoch("2026-04-05", 0, TZ) });
  const later = coachMove(TZ, "later", {}, now);
  assert.equal(later.dueAt! > now, true);
});
