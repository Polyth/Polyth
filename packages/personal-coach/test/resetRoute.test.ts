import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import {
  configureCoachReminders,
  type CoachScheduleService,
  type CoachScheduleTask,
} from "../src/onboarding.ts";
import { personalCoachResetRoute } from "../src/resetRoute.ts";
import { createPersonalCoachService } from "../src/service.ts";
import { fakePeople } from "./fakePeople.ts";
import { COACH_PROJECT, coachRow, fakeProjects } from "./projectHarness.ts";

const space = (root: string): SpaceContext => ({
  spaceId: "space-a",
  spaceSlug: "space-a",
  userId: "user",
  role: "owner",
  deployment: "local-trusted",
  storageDir: root,
});

function fakeSchedule() {
  let next = 1;
  const tasks: Array<CoachScheduleTask & Record<string, unknown>> = [];
  const service: CoachScheduleService = {
    list: (projectId) => tasks.filter((task) => projectId === undefined || task.projectId === projectId),
    create(input) {
      const task = { id: `task-${next++}`, ...input };
      tasks.push(task);
      return task;
    },
    update(id, patch) {
      const task = tasks.find((item) => item.id === id);
      if (!task) throw Object.assign(new Error("missing task"), { code: "not-found" });
      Object.assign(task, patch);
      return task;
    },
    setEnabled(id, enabled) {
      const task = tasks.find((item) => item.id === id);
      if (!task) throw Object.assign(new Error("missing task"), { code: "not-found" });
      task.enabled = enabled;
      return task;
    },
    remove(id) {
      const index = tasks.findIndex((item) => item.id === id);
      if (index < 0) return false;
      tasks.splice(index, 1);
      return true;
    },
    preview: () => ({ runs: [1, 2] }),
  };
  return { service, tasks };
}

async function invoke(route: RouteHandler, ctx: SpaceContext, projectId = COACH_PROJECT): Promise<{ status: number; value: unknown }> {
  let status = 0;
  let value: unknown;
  const handled = await route({
    req: {} as never,
    res: {} as never,
    path: "/api/personal-coach/reset",
    method: "POST",
    url: new URL("http://local/api/personal-coach/reset"),
    ingress: { kind: "internal", serviceId: "test" },
    principal: { kind: "internal-service", serviceId: "test" },
    space: ctx,
    requireCapability: () => {},
    body: async () => ({ projectId }),
    json: (code, response) => { status = code; value = response; },
  });
  assert.equal(handled, true);
  return { status, value };
}

const setup = (root: string) => {
  const ctx = space(root);
  const one = coachRow(COACH_PROJECT, ctx.spaceId, "Morning");
  const two = coachRow("coach-2", ctx.spaceId, "Evening");
  const coach = createPersonalCoachService({
    projectsFor: fakeProjects({ user: [one, two] }),
    people: () => fakePeople(root),
  });
  return { ctx, coach };
};

test("reset removes this project's Coach schedules and state, and no other project's", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-reset-route-"));
  const { ctx, coach } = setup(root);
  const store = await coach.forProject(ctx, COACH_PROJECT);
  store.updateProfile({
    timeZone: "Europe/Kyiv",
    tone: "direct",
    onboardingState: "complete",
  });
  store.createGoal({ title: "Private goal" });
  const sibling = await coach.forProject(ctx, "coach-2");
  sibling.createGoal({ title: "Sibling goal" });
  const schedule = fakeSchedule();
  const settings = {
    timeZone: "Europe/Kyiv",
    dailyCheckIn: { enabled: true, minuteOfDay: 510 },
    weeklyReview: { enabled: true, day: 0, minuteOfDay: 1080 },
  };
  configureCoachReminders(schedule.service, COACH_PROJECT, ctx.userId, settings, "Morning");
  configureCoachReminders(schedule.service, "coach-2", ctx.userId, settings, "Evening");
  // A non-Coach task on the same project is not owned by Reset.
  schedule.service.create({
    projectId: COACH_PROJECT,
    ownerUserId: ctx.userId,
    prompt: "Other package/system work",
    cadence: { kind: "cron", expression: "0 12 * * *", timeZone: "Europe/Kyiv" },
    target: { mode: "new-session-per-run" },
    overlapPolicy: "skip",
    title: "Other scheduled work",
    enabled: true,
  });

  const route = personalCoachResetRoute({ coach, schedule: () => schedule.service });
  const response = await invoke(route, ctx);

  assert.equal(response.status, 200);
  assert.equal(store.listGoals().length, 0);
  assert.equal(store.profile().onboardingState, "new");
  assert.equal(store.profile().tone, "direct");
  assert.equal(store.profile().timeZone, "Europe/Kyiv");
  assert.deepEqual(
    schedule.tasks.map((task) => `${task.projectId}:${task.title}`),
    ["coach-2:Coach · Daily check-in · Evening", "coach-2:Coach · Weekly review · Evening", `${COACH_PROJECT}:Other scheduled work`],
  );
  assert.equal(sibling.listGoals().length, 1, "another Coach project is untouched");
  coach.close();
});

test("reset works without Schedule", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-reset-route-"));
  const { ctx, coach } = setup(root);
  (await coach.forProject(ctx, COACH_PROJECT)).createGoal({ title: "Goal" });
  const route = personalCoachResetRoute({ coach, schedule: () => undefined });

  await invoke(route, ctx);
  assert.equal((await coach.forProject(ctx, COACH_PROJECT)).listGoals().length, 0);
  coach.close();
});

test("reset refuses a project that is not the caller's Coach project", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-reset-route-"));
  const { ctx, coach } = setup(root);
  const route = personalCoachResetRoute({ coach, schedule: () => undefined });
  await assert.rejects(() => invoke(route, ctx, "someone-elses"), (cause: Error & { code?: string }) => cause.code === "not-found");
  coach.close();
});
