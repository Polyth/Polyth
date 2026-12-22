import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoachStore } from "../src/index.ts";
import { createCoachProposalReviewStore } from "../src/proposals.ts";
import { startCoachPlan } from "../src/planStart.ts";

function setup() {
  const file = join(mkdtempSync(join(tmpdir(), "polyth-coach-start-")), "coach.db");
  const store = createCoachStore(file);
  const review = createCoachProposalReviewStore(file);
  const goal = store.createProposal({ type: "goal", payload: { title: "Run 5 km", measure: { label: "Distance", baseline: 1, target: 5 } } });
  const routine = store.createProposal({ type: "routine", payload: { title: "Morning run", cadence: { kind: "daily" }, preferredMinuteOfDay: 360 } });
  return { store, review, goal, routine };
}
const run = (h: ReturnType<typeof setup>, ids: string[]) => startCoachPlan({ store: h.store, review: h.review, proposalIds: ids });
const EVENING_ON = { kind: "evening", enabled: true, minuteOfDay: 1260 };
const WEEKLY_ON = { kind: "weekly", enabled: true, minuteOfDay: 1080, weekday: 0 };

test("accepts pending proposals, skips the rest, completes onboarding with an active rhythm", () => {
  const h = setup();
  h.review.reject(h.routine.id);
  const result = run(h, [h.goal.id, h.routine.id, "unknown-id"]);
  assert.deepEqual(result.accepted, [h.goal.id]);
  assert.deepEqual(result.skipped, [h.routine.id, "unknown-id"]);
  assert.equal(result.profile.rhythm, "active");
  assert.equal(result.profile.onboardingState, "complete");
  assert.equal(typeof result.profile.rhythmConsentAt, "number");
  assert.equal(h.store.listGoals().length, 1);
  assert.deepEqual(result.reminders, { evening: true, weekly: true });
  assert.deepEqual(h.store.moments(), [EVENING_ON, { kind: "morning", enabled: false, minuteOfDay: 480 }, WEEKLY_ON].sort((a, b) => a.kind.localeCompare(b.kind)), "evening 21:00 and Sunday 18:00 on, the morning left off");
});

test("prefs defaults fill only unset values", () => {
  const h = setup();
  h.store.setReminderPrefs({ taskLeadMinutes: 30, quietHours: { startMinute: 60, endMinute: 120 } });
  run(h, []);
  assert.deepEqual(h.store.reminderPrefs(), {
    enabled: true, taskLeadMinutes: 30, practiceLeadMinutes: 10, quietHours: { startMinute: 60, endMinute: 120 },
  });
  const fresh = setup();
  run(fresh, []);
  assert.deepEqual(fresh.store.reminderPrefs(), {
    enabled: true, taskLeadMinutes: 10, practiceLeadMinutes: 10, quietHours: { startMinute: 1320, endMinute: 480 },
  });
  const loud = setup();
  loud.store.setReminderPrefs({ quietHours: null });
  run(loud, []);
  assert.equal(loud.store.reminderPrefs().quietHours, null, "switched off by the person, they stay off");
});

test("a double tap duplicates nothing and keeps the consent instant", async () => {
  const h = setup();
  const first = run(h, [h.goal.id, h.routine.id]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = run(h, [h.goal.id, h.routine.id]);
  assert.deepEqual(second.accepted, []);
  assert.deepEqual(second.skipped, [h.goal.id, h.routine.id]);
  assert.equal(second.profile.rhythmConsentAt, first.profile.rhythmConsentAt);
  assert.equal(h.store.moments().length, 3);
  assert.equal(h.store.listGoals().length, 1);
  assert.equal(h.store.listRoutines().length, 1);
  assert.deepEqual(h.store.moments().filter((moment) => moment.enabled), [EVENING_ON, WEEKLY_ON]);
});

test("a time the person already chose stays, and an existing morning is not switched off or on", () => {
  const h = setup();
  h.store.setMoment({ kind: "evening", enabled: false, minuteOfDay: 22 * 60 });
  h.store.setMoment({ kind: "weekly", enabled: false, minuteOfDay: 17 * 60, weekday: 6 });
  h.store.setMoment({ kind: "morning", enabled: true, minuteOfDay: 7 * 60 + 15 });
  run(h, []);
  assert.deepEqual(h.store.moments(), [
    { kind: "evening", enabled: true, minuteOfDay: 22 * 60 },
    { kind: "morning", enabled: true, minuteOfDay: 7 * 60 + 15 },
    { kind: "weekly", enabled: true, minuteOfDay: 17 * 60, weekday: 6 },
  ]);
});
