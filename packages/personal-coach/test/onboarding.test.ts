import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import { createCoachStore } from "../src/index.ts";
import { isCoachScheduleTitle, registerCoachOnboardingCapabilities } from "../src/onboarding.ts";

const projectId = "__polyth_pkg_onboarding0123456789";
const context = {
  sessionId: "coach-session",
  spaceId: "space-a",
  projectId,
  cwd: "/tmp/coach",
  actorUserId: "user",
};
const fresh = () => createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-onboarding-")), "coach.db"));

function finishTool(store: ReturnType<typeof fresh>) {
  const registry = createCapabilityContributionRegistry();
  const set = registerCoachOnboardingCapabilities({
    registry,
    space: { spaceId: "space-a" },
    projectId,
    storeFor: async () => store,
  });
  const descriptor = registry.resolve(context).find(
    (item) => item.kind === "tool" && item.name === "coach_finish_onboarding",
  )!;
  return { set, execute: registry.executor(descriptor.id)! };
}

test("finish onboarding requires explicit reminder choices and stores confirmed preferences", async () => {
  const store = fresh();
  const { set, execute } = finishTool(store);
  await assert.rejects(
    () => execute({ timeZone: "Europe/Kyiv" }, context),
    (cause: Error & { code?: string }) => cause.code === "invalid-input",
  );
  assert.equal(store.profile().onboardingState, "new");

  await execute({
    timeZone: "Europe/Kyiv",
    tone: "direct",
    initiative: "balanced",
    challengeAssumptions: true,
    dailyCheckIn: false,
    weeklyReview: false,
  }, context);
  assert.deepEqual(store.profile(), {
    ...store.profile(),
    tone: "direct",
    initiative: "balanced",
    challengeAssumptions: true,
    timeZone: "Europe/Kyiv",
    onboardingState: "complete",
  });
  await set.dispose();
  store.close();
});

test("explicit reminder opt-in saves the morning and weekly moments, without duplicates and without Schedule", async () => {
  const store = fresh();
  const { set, execute } = finishTool(store);
  const input = {
    timeZone: "Europe/Kyiv",
    dailyCheckIn: true,
    dailyMinuteOfDay: 8 * 60 + 30,
    weeklyReview: true,
    weeklyDay: 0,
    weeklyMinuteOfDay: 18 * 60,
  };
  await execute(input, context);
  const expected = [
    { kind: "morning", enabled: true, minuteOfDay: 510 },
    { kind: "weekly", enabled: true, minuteOfDay: 1080, weekday: 0 },
  ];
  assert.deepEqual(store.moments(), expected);
  await execute(input, context);
  assert.deepEqual(store.moments(), expected, "a retry updates the same two moments");
  await set.dispose();
  store.close();
});

test("a turn with no acting person cannot finish onboarding or schedule reminders", async () => {
  const store = fresh();
  const registry = createCapabilityContributionRegistry();
  const set = registerCoachOnboardingCapabilities({
    registry,
    space: { spaceId: "space-a" },
    projectId,
    storeFor: async (ctx) => {
      if (!ctx.actorUserId) throw Object.assign(new Error("no acting person"), { code: "forbidden" });
      return store;
    },
  });
  const tool = registry.resolve(context).find((item) => item.kind === "tool" && item.name === "coach_finish_onboarding")!;
  const { actorUserId: _actor, ...system } = context;
  await assert.rejects(
    () => registry.executor(tool.id)!({ timeZone: "Europe/Kyiv", dailyCheckIn: true, dailyMinuteOfDay: 480, weeklyReview: false }, system),
    (cause: Error & { code?: string }) => cause.code === "forbidden",
  );
  assert.deepEqual(store.moments(), []);
  assert.equal(store.profile().onboardingState, "new");
  await set.dispose();
  store.close();
});

test("onboarding tools are isolated to the Coach project and Space", async () => {
  const store = fresh();
  const registry = createCapabilityContributionRegistry();
  const set = registerCoachOnboardingCapabilities({
    registry,
    space: { spaceId: "space-a" },
    projectId,
    storeFor: async () => store,
  });
  assert.ok(registry.resolve(context).some((item) => item.kind === "tool" && item.name === "coach_finish_onboarding"));
  assert.equal(registry.resolve({ ...context, projectId: "normal-project" }).length, 0);
  assert.equal(registry.resolve({ ...context, spaceId: "space-b" }).length, 0);
  await set.dispose();
  store.close();
});

test("the finishing tool never needs Schedule, and the earlier task titles are still recognized for the cleanup", async () => {
  const store = fresh();
  const { set, execute } = finishTool(store);
  store.setReminderPrefs({ enabled: false });
  await execute({ timeZone: "UTC", dailyCheckIn: true, dailyMinuteOfDay: 480, weeklyReview: false }, context);
  assert.deepEqual(store.moments().map((moment) => [moment.kind, moment.enabled]), [["morning", true], ["weekly", false]], "the choice is kept while the master switch is off");
  assert.ok(isCoachScheduleTitle("Coach · Evening wrap-up"));
  assert.ok(isCoachScheduleTitle("Coach · Evening wrap-up · Morning"));
  assert.equal(isCoachScheduleTitle("Coach · Evening"), false);
  await set.dispose();
  store.close();
});
