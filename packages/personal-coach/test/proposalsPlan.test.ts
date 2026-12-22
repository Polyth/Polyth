import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoachStore } from "../src/index.ts";
import { createCoachProposalReviewStore } from "../src/proposals.ts";

const freshFile = () => join(mkdtempSync(join(tmpdir(), "polyth-coach-plan-")), "coach.db");
const open = () => {
  const file = freshFile();
  return { coach: createCoachStore(file), review: createCoachProposalReviewStore(file) };
};

test("an accepted goal proposal carries its measure, a routine its steps / easy / minutes", () => {
  const { coach, review } = open();
  const goalProposal = coach.createProposal({
    type: "goal",
    payload: { title: "Run 5 km", measure: { label: "Weight", unit: "kg", baseline: 90, target: 80 } },
  });
  const goal = coach.getGoal(review.accept(goalProposal.id).application!.id)!;
  assert.deepEqual(goal.measure, { label: "Weight", unit: "kg", baseline: 90, target: 80 });

  const routineProposal = coach.createProposal({
    type: "routine",
    payload: {
      title: "Morning run",
      cadence: { kind: "daily" },
      preferredMinuteOfDay: 360,
      minutes: 20,
      steps: [{ title: "Warm up", minutes: 5, cue: "Shoes by the door" }, { title: "Run", minutes: 15 }],
      easy: { minutes: 5, summary: "Walk around the block" },
    },
  });
  const routine = coach.getRoutine(review.accept(routineProposal.id).application!.id)!;
  assert.equal(routine.minutes, 20);
  assert.equal(routine.steps?.length, 2);
  assert.equal(routine.steps?.[0]?.cue, "Shoes by the door");
  assert.deepEqual(routine.easy, { minutes: 5, summary: "Walk around the block" });

  const commitmentProposal = coach.createProposal({
    type: "commitment",
    payload: { title: "Stretch", steps: [{ title: "Hamstrings", sets: 2, reps: 10 }], easy: { minutes: 3, summary: "One stretch" } },
  });
  const commitment = coach.getCommitment(review.accept(commitmentProposal.id).application!.id)!;
  assert.equal(commitment.steps?.[0]?.reps, 10);
  assert.equal(commitment.easy?.minutes, 3);
});

test("invalid measure / steps / easy / minutes are refused when the proposal is created", () => {
  const { coach } = open();
  const refused = (type: "goal" | "routine" | "commitment", payload: Record<string, unknown>) =>
    assert.throws(() => coach.createProposal({ type, payload: payload as never }), (e: Error & { code?: string }) => e.code === "invalid-input");
  refused("goal", { title: "x", measure: { label: "Weight", baseline: 80, target: 80 } });
  refused("goal", { title: "x", measure: { label: "", baseline: 1, target: 2 } });
  const cadence = { kind: "daily" };
  refused("routine", { title: "x", cadence, steps: Array.from({ length: 13 }, (_, i) => ({ title: `s${i}` })) });
  refused("routine", { title: "x", cadence, steps: [{ minutes: 5 }] });
  refused("routine", { title: "x", cadence, minutes: 0 });
  refused("routine", { title: "x", cadence, easy: { minutes: 0, summary: "s" } });
  refused("commitment", { title: "x", steps: "nope" });
});

test("a suggestion that takes another's place says so on the older one, and only a waiting one can be replaced", () => {
  const { coach, review } = open();
  coach.updateProfile({ onboardingState: "complete" });
  const one = (id: string) => coach.listProposals().find((item) => item.id === id)!;
  const first = coach.createProposal({ type: "commitment", payload: { title: "Call the clinic" } });
  const second = coach.createProposal({ type: "commitment", payload: { title: "Write to the clinic" }, replaces: first.id });
  assert.deepEqual([one(first.id).status, one(first.id).replacedBy], ["expired", second.id]);
  assert.deepEqual([one(second.id).status, one(second.id).replacedBy], ["pending", undefined]);
  assert.equal(review.listProposals().find((item) => item.id === first.id)!.replacedBy, second.id, "the review store reads the same");
  assert.throws(() => review.accept(first.id), { code: "conflict" });
  assert.throws(() => coach.createProposal({ type: "goal", payload: { title: "X" }, replaces: first.id }), { code: "conflict" });
  assert.throws(() => coach.createProposal({ type: "goal", payload: { title: "X" }, replaces: "nobody" }), { code: "not-found" });
  assert.equal(coach.listProposals("pending").length, 1, "a refused one leaves nothing behind");
});

test("the same goal or practice suggested again replaces the waiting one by itself; tasks and the first plan do not", () => {
  const { coach } = open();
  const waiting = (type: string) => coach.listProposals("pending").filter((item) => item.type === type).length;
  const walk = { title: "Walk", cadence: { kind: "daily" } };
  coach.createProposal({ type: "routine", payload: walk });
  coach.createProposal({ type: "routine", payload: walk });
  assert.equal(waiting("routine"), 2, "the first plan is put together from its parts");
  coach.updateProfile({ onboardingState: "complete" });
  const last = coach.createProposal({ type: "routine", payload: { ...walk, title: " walk " } });
  assert.deepEqual(coach.listProposals("pending").map((item) => item.id), [last.id]);
  coach.createProposal({ type: "routine", payload: { ...walk, title: "Stretch" } });
  assert.equal(waiting("routine"), 2, "another name is another practice");
  coach.createProposal({ type: "commitment", payload: { title: "Buy shoes" } });
  coach.createProposal({ type: "commitment", payload: { title: "Buy shoes" } });
  assert.equal(waiting("commitment"), 2);
});
