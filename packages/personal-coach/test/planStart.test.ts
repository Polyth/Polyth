import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoachStore } from "../src/index.ts";
import { createCoachProposalReviewStore } from "../src/proposals.ts";
import type { CoachScheduleService, CoachScheduleTask } from "../src/onboarding.ts";
import { startCoachPlan } from "../src/planStart.ts";

function fakeSchedule() {
  let next = 1;
  const tasks: Array<CoachScheduleTask & Record<string, unknown>> = [];
  const service: CoachScheduleService = {
    list: (projectId) => tasks.filter((t) => projectId === undefined || t.projectId === projectId),
    create(input) { const task = { id: `task-${next++}`, ...input }; tasks.push(task); return task; },
    update(id, patch) { const task = tasks.find((t) => t.id === id)!; Object.assign(task, patch); return task; },
    setEnabled(id, enabled) { const task = tasks.find((t) => t.id === id)!; task.enabled = enabled; return task; },
    remove(id) { const i = tasks.findIndex((t) => t.id === id); if (i < 0) return false; tasks.splice(i, 1); return true; },
    preview: () => ({ runs: [1] }),
  };
  return { service, tasks };
}

function setup() {
  const file = join(mkdtempSync(join(tmpdir(), "polyth-coach-start-")), "coach.db");
  const store = createCoachStore(file);
  const review = createCoachProposalReviewStore(file);
  const goal = store.createProposal({ type: "goal", payload: { title: "Run 5 km", measure: { label: "Distance", baseline: 1, target: 5 } } });
  const routine = store.createProposal({ type: "routine", payload: { title: "Morning run", cadence: { kind: "daily" }, preferredMinuteOfDay: 360 } });
  return { store, review, goal, routine };
}
const run = (h: ReturnType<typeof setup>, schedule: CoachScheduleService | undefined, ids: string[]) =>
  startCoachPlan({ store: h.store, review: h.review, schedule, projectId: "coach-1", userId: "user", projectName: "Coach", proposalIds: ids });

test("accepts pending proposals, skips the rest, completes onboarding with an active rhythm", () => {
  const h = setup();
  const { service, tasks } = fakeSchedule();
  h.review.reject(h.routine.id);
  const result = run(h, service, [h.goal.id, h.routine.id, "unknown-id"]);
  assert.deepEqual(result.accepted, [h.goal.id]);
  assert.deepEqual(result.skipped, [h.routine.id, "unknown-id"]);
  assert.equal(result.profile.rhythm, "active");
  assert.equal(result.profile.onboardingState, "complete");
  assert.equal(typeof result.profile.rhythmConsentAt, "number");
  assert.equal(h.store.listGoals().length, 1);
  assert.deepEqual(result.reminders, { evening: true, weekly: true, schedule: "ok" });
  assert.equal(tasks.length, 2);
});

test("prefs defaults fill only unset values", () => {
  const h = setup();
  h.store.setReminderPrefs({ taskLeadMinutes: 30, quietHours: { startMinute: 60, endMinute: 120 } });
  run(h, undefined, []);
  assert.deepEqual(h.store.reminderPrefs(), {
    enabled: true, taskLeadMinutes: 30, practiceLeadMinutes: 10, quietHours: { startMinute: 60, endMinute: 120 },
  });
  const fresh = setup();
  run(fresh, undefined, []);
  assert.deepEqual(fresh.store.reminderPrefs(), {
    enabled: true, taskLeadMinutes: 10, practiceLeadMinutes: 10, quietHours: { startMinute: 1320, endMinute: 420 },
  });
});

test("a double tap duplicates nothing and keeps the consent instant", async () => {
  const h = setup();
  const { service, tasks } = fakeSchedule();
  const first = run(h, service, [h.goal.id, h.routine.id]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = run(h, service, [h.goal.id, h.routine.id]);
  assert.deepEqual(second.accepted, []);
  assert.deepEqual(second.skipped, [h.goal.id, h.routine.id]);
  assert.equal(second.profile.rhythmConsentAt, first.profile.rhythmConsentAt);
  assert.equal(tasks.length, 2);
  assert.equal(h.store.listGoals().length, 1);
  assert.equal(h.store.listRoutines().length, 1);
  const crons = tasks.map((t) => (t.cadence as { expression: string }).expression).sort();
  assert.deepEqual(crons, ["0 18 * * 0", "0 21 * * *"]);
  assert.equal(tasks.some((t) => String(t.title).toLowerCase().includes("daily")), false);
});

test("missing Schedule reports unavailable and still completes onboarding", () => {
  const h = setup();
  const result = run(h, undefined, [h.goal.id]);
  assert.deepEqual(result.reminders, { evening: false, weekly: false, schedule: "unavailable" });
  assert.deepEqual(result.accepted, [h.goal.id]);
  assert.equal(h.store.profile().onboardingState, "complete");
  assert.equal(h.store.profile().rhythm, "active");
});
