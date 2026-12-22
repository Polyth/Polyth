import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import { BEHAVIOR, registerCoachCapabilities } from "../src/capabilities.ts";
import { PLAN_BUILDING, registerCoachOnboardingCapabilities } from "../src/onboarding.ts";
import type { JsonObject } from "@polyth/contracts";
import { createCoachStore } from "../src/index.ts";

const projectId = "__polyth_pkg_0123456789abcdef0123456789abcdef";
const ctx = { spaceId: "space-a", projectId, cwd: "/tmp/x" };
const fresh = () => createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-instr-")), "coach.db"));

test("BEHAVIOR leads, prefers consistency over streaks and never invents scores", () => {
  assert.ok(BEHAVIOR.startsWith("You are the person's coach inside Polyth Personal Coach. Lead them: know their starting point, keep one clear plan, say what to do today and how, follow up when something slips, and show real progress."));
  assert.ok(BEHAVIOR.includes("Consistency over streaks"));
  assert.ok(BEHAVIOR.includes("never invent scores"));
  assert.ok(!BEHAVIOR.includes("streak pressure"));
  // Unrelated rules stay.
  assert.ok(BEHAVIOR.includes("Never set a reminder the person did not ask for"));
  assert.ok(BEHAVIOR.includes("Do not present yourself as a therapist"));
});

test("the plan-building instruction is registered with the onboarding instruction", () => {
  for (const needle of ["coach_propose_goal", "measure", "easy version", "Never call coach_finish_onboarding"]) {
    assert.ok(PLAN_BUILDING.includes(needle), needle);
  }
  const registry = createCapabilityContributionRegistry();
  registerCoachOnboardingCapabilities({
    registry, space: { spaceId: "space-a" }, projectId,
    storeFor: async () => fresh(),
  });
  const instruction = registry.resolve(ctx).find((item) => item.kind === "instruction" && item.title === "Personal Coach onboarding") as { text?: string } | undefined;
  assert.ok(instruction?.text?.includes(PLAN_BUILDING));
});

test("propose tools accept the new fields and reject invalid ones", async () => {
  const store = fresh();
  const registry = createCapabilityContributionRegistry();
  registerCoachCapabilities({ registry, space: { spaceId: "space-a" }, projectId, storeFor: async () => store });
  const run = (name: string, input: JsonObject) => {
    const tool = registry.resolve(ctx).find((item) => item.kind === "tool" && item.name === name)!;
    return registry.executor(tool.id)!(input, { sessionId: "s1", ...ctx });
  };
  const goal = await run("coach_propose_goal", { title: "Run", measure: { label: "Distance", unit: "km", baseline: 1, target: 5 } });
  assert.deepEqual(JSON.parse(goal.output).payload.measure, { label: "Distance", unit: "km", baseline: 1, target: 5 });
  const again = await run("coach_propose_goal", { title: "Run further", replaces: JSON.parse(goal.output).id });
  assert.equal(store.listProposals().find((one) => one.id === JSON.parse(goal.output).id)!.replacedBy, JSON.parse(again.output).id);
  await assert.rejects(() => run("coach_propose_goal", { title: "Run", measure: { label: "Distance", baseline: 5, target: 5 } }), (e: { code?: string }) => e.code === "invalid-input");

  const routine = await run("coach_propose_routine", {
    title: "Run", cadence: { kind: "daily" }, preferredMinuteOfDay: 360, minutes: 20,
    steps: [{ title: "Warm up", minutes: 5, cue: "Shoes by the door" }], easy: { minutes: 5, summary: "Walk" },
  });
  const payload = JSON.parse(routine.output).payload;
  assert.equal(payload.minutes, 20);
  assert.equal(payload.steps.length, 1);
  assert.equal(payload.easy.minutes, 5);
  await assert.rejects(() => run("coach_propose_routine", { title: "Run", cadence: { kind: "daily" }, minutes: 0 }), (e: { code?: string }) => e.code === "invalid-input");
  await assert.rejects(() => run("coach_propose_routine", { title: "Run", cadence: { kind: "daily" }, steps: [{ minutes: 3 }] }), (e: { code?: string }) => e.code === "invalid-input");
  await assert.rejects(() => run("coach_propose_commitment", { title: "Stretch", steps: Array.from({ length: 13 }, (_, i) => ({ title: `s${i}` })) }), (e: { code?: string }) => e.code === "invalid-input");
  const commitment = await run("coach_propose_commitment", { title: "Stretch", steps: [{ title: "Hamstrings", sets: 2, reps: 10 }], easy: { minutes: 2, summary: "One" } });
  assert.equal(JSON.parse(commitment.output).payload.easy.minutes, 2);
  store.close();
});
