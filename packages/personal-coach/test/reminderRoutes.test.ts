import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import type {
  CoachScheduleService,
  CoachScheduleTask,
} from "../src/onboarding.ts";
import { personalCoachReminderRoutes } from "../src/reminderRoutes.ts";
import { createPersonalCoachService } from "../src/service.ts";
import { fakePeople } from "./fakePeople.ts";
import { COACH_PROJECT, coachRow, fakeProjects, scoped } from "./projectHarness.ts";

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

function harness(schedule: CoachScheduleService | undefined) {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-reminders-"));
  const ctx = space(root);
  const anchor = coachRow(COACH_PROJECT, ctx.spaceId, "Morning");
  const second = coachRow("coach-2", ctx.spaceId, "Evening");
  const coach = createPersonalCoachService({
    projectsFor: fakeProjects({ user: [anchor, second] }),
    people: () => fakePeople(root),
  });
  const prepared: string[] = [];
  const route = personalCoachReminderRoutes({
    coach,
    schedule: () => schedule,
    ensureCapabilities: async (_space, projectId) => { prepared.push(projectId); },
  });
  return { root, ctx, anchor, coach, prepared, route };
}

async function invoke(
  route: RouteHandler,
  ctx: SpaceContext,
  method: string,
  input: Record<string, unknown> = {},
  projectId: string | null = COACH_PROJECT,
  path = "/api/personal-coach/reminders",
): Promise<{ status: number; value: unknown }> {
  let status = 0;
  let value: unknown;
  const { url, body } = scoped(path, method, input, projectId);
  const handled = await route({
    req: {} as never,
    res: {} as never,
    path,
    method,
    url,
    ingress: { kind: "internal", serviceId: "test" },
    principal: { kind: "internal-service", serviceId: "test" },
    space: ctx,
    requireCapability: () => {},
    body: async () => body,
    json: (code, response) => { status = code; value = response; },
  });
  assert.equal(handled, true);
  return { status, value };
}

test("reminder settings round-trip through the existing Schedule service", async () => {
  const schedule = fakeSchedule();
  const h = harness(schedule.service);
  (await h.coach.forProject(h.ctx, COACH_PROJECT)).updateProfile({ timeZone: "Europe/Kyiv", onboardingState: "complete" });

  const initial = await invoke(h.route, h.ctx, "GET");
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.value, {
    available: true,
    settings: {
      dailyCheckIn: { enabled: false, minuteOfDay: 480 },
      weeklyReview: { enabled: false, day: 0, minuteOfDay: 1080 },
      eveningWrapUp: { enabled: false, minuteOfDay: 1260 },
      timeZone: "Europe/Kyiv",
    },
    prefs: { enabled: true, taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: null },
  });

  const saved = await invoke(h.route, h.ctx, "PUT", {
    dailyCheckIn: true,
    dailyMinuteOfDay: 8 * 60 + 30,
    weeklyReview: true,
    weeklyDay: 0,
    weeklyMinuteOfDay: 18 * 60,
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(h.prepared, [h.anchor.id]);
  assert.equal(schedule.tasks.length, 2);
  const daily = schedule.tasks.find((task) => task.title === "Coach · Daily check-in · Morning")!;
  const weekly = schedule.tasks.find((task) => task.title === "Coach · Weekly review · Morning")!;
  assert.deepEqual(daily.cadence, { kind: "cron", expression: "30 8 * * *", timeZone: "Europe/Kyiv" });
  assert.deepEqual(weekly.cadence, { kind: "cron", expression: "0 18 * * 0", timeZone: "Europe/Kyiv" });

  const reread = await invoke(h.route, h.ctx, "GET");
  assert.deepEqual((reread.value as { settings: unknown }).settings, {
    dailyCheckIn: { enabled: true, minuteOfDay: 510 },
    weeklyReview: { enabled: true, day: 0, minuteOfDay: 1080 },
    eveningWrapUp: { enabled: false, minuteOfDay: 1260 },
    timeZone: "Europe/Kyiv",
  });
  h.coach.close();
});

test("reminder mutation requires completed onboarding and validates before scheduling", async () => {
  const schedule = fakeSchedule();
  const h = harness(schedule.service);
  await assert.rejects(
    () => invoke(h.route, h.ctx, "PUT", {
      dailyCheckIn: true,
      dailyMinuteOfDay: 480,
      weeklyReview: false,
      weeklyDay: 0,
      weeklyMinuteOfDay: 1080,
    }),
    (cause: Error & { code?: string }) => cause.code === "conflict",
  );
  assert.equal(schedule.tasks.length, 0);

  (await h.coach.forProject(h.ctx, COACH_PROJECT)).updateProfile({ onboardingState: "complete" });
  await assert.rejects(
    () => invoke(h.route, h.ctx, "PUT", {
      dailyCheckIn: true,
      dailyMinuteOfDay: 2000,
      weeklyReview: false,
      weeklyDay: 0,
      weeklyMinuteOfDay: 1080,
    }),
    (cause: Error & { code?: string }) => cause.code === "invalid-input",
  );
  assert.equal(schedule.tasks.length, 0);
  assert.equal(h.prepared.length, 0, "invalid input must fail before runtime capability preparation");
  h.coach.close();
});

test("reminders are per Coach project and titled with the project's name", async () => {
  const schedule = fakeSchedule();
  const h = harness(schedule.service);
  for (const id of [COACH_PROJECT, "coach-2"]) {
    (await h.coach.forProject(h.ctx, id)).updateProfile({ onboardingState: "complete" });
    await invoke(h.route, h.ctx, "PUT", {
      dailyCheckIn: true, dailyMinuteOfDay: 480, weeklyReview: false, weeklyDay: 0, weeklyMinuteOfDay: 1080,
    }, id);
  }
  assert.deepEqual(schedule.tasks.map((task) => [task.projectId, task.title]), [
    [COACH_PROJECT, "Coach · Daily check-in · Morning"],
    ["coach-2", "Coach · Daily check-in · Evening"],
  ]);
  // Turning one off leaves the other project's reminder alone.
  await invoke(h.route, h.ctx, "PUT", {
    dailyCheckIn: false, dailyMinuteOfDay: 480, weeklyReview: false, weeklyDay: 0, weeklyMinuteOfDay: 1080,
  }, COACH_PROJECT);
  assert.deepEqual(schedule.tasks.map((task) => task.projectId), ["coach-2"]);
  const other = await invoke(h.route, h.ctx, "GET", {}, "coach-2");
  assert.equal((other.value as { settings: { dailyCheckIn: { enabled: boolean } } }).settings.dailyCheckIn.enabled, true);
  h.coach.close();
});

test("reminder routes answer the identical not-found for a missing or non-Coach project", async () => {
  const h = harness(fakeSchedule().service);
  const shapes: unknown[] = [];
  for (const projectId of [null, "nope", "../x"]) {
    await assert.rejects(
      () => invoke(h.route, h.ctx, "GET", {}, projectId),
      (cause) => { shapes.push({ code: (cause as { code?: string }).code, message: (cause as Error).message }); return true; },
    );
  }
  for (const shape of shapes) assert.deepEqual(shape, { code: "not-found", message: "Coach project not found" });
  h.coach.close();
});

test("missing Schedule reports unavailable without registering anything", async () => {
  const h = harness(undefined);
  (await h.coach.forProject(h.ctx, COACH_PROJECT)).updateProfile({ onboardingState: "complete" });
  const response = await invoke(h.route, h.ctx, "GET");
  assert.deepEqual(response.value, { available: false, prefs: { enabled: true, taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: null }, });
  assert.equal(h.prepared.length, 0);
  h.coach.close();
});

const PREFS_PATH = "/api/personal-coach/reminders/prefs";
const putPrefs = (h: ReturnType<typeof harness>, input: Record<string, unknown>, projectId: string | null = COACH_PROJECT) =>
  invoke(h.route, h.ctx, "PUT", input, projectId, PREFS_PATH);
const FULL = { dailyCheckIn: true, dailyMinuteOfDay: 480, weeklyReview: true, weeklyDay: 0, weeklyMinuteOfDay: 1080 };

test("prefs: only given fields change, invalid values are refused, no Schedule needed", async () => {
  const h = harness(undefined);
  const first = await putPrefs(h, { taskLeadMinutes: 10, practiceLeadMinutes: null, quietHours: { startMinute: 1320, endMinute: 420 } });
  assert.deepEqual(first.value, {
    available: false,
    prefs: { enabled: true, taskLeadMinutes: 10, practiceLeadMinutes: null, quietHours: { startMinute: 1320, endMinute: 420 } },
  });
  const second = await putPrefs(h, { enabled: false });
  assert.deepEqual((second.value as { prefs: unknown }).prefs, {
    enabled: false, taskLeadMinutes: 10, practiceLeadMinutes: null, quietHours: { startMinute: 1320, endMinute: 420 },
  });
  assert.deepEqual((await putPrefs(h, { taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: null })).value, {
    available: false, prefs: { enabled: false, taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: null },
  });
  for (const bad of [{ taskLeadMinutes: 7 }, { enabled: "yes" }, { quietHours: { startMinute: 5, endMinute: 5 } }, { quietHours: { startMinute: -1, endMinute: 5 } }, { quietHours: { startMinute: 0, endMinute: 1440 } }, { quietHours: 3 }]) {
    await assert.rejects(() => putPrefs(h, bad), (cause: Error & { code?: string }) => cause.code === "invalid-input");
  }
  assert.equal(h.prepared.length, 0);
  h.coach.close();
});

test("master switch disables the three scheduled chats, remembers the choices and restores them", async () => {
  const schedule = fakeSchedule();
  const h = harness(schedule.service);
  (await h.coach.forProject(h.ctx, COACH_PROJECT)).updateProfile({ onboardingState: "complete" });
  await invoke(h.route, h.ctx, "PUT", { ...FULL, eveningWrapUp: true, eveningMinuteOfDay: 21 * 60 + 30 });
  assert.deepEqual(schedule.tasks.map((task) => [task.title, task.enabled]), [
    ["Coach · Daily check-in · Morning", true],
    ["Coach · Weekly review · Morning", true],
    ["Coach · Evening wrap-up · Morning", true],
  ]);
  assert.deepEqual(schedule.tasks[2]!.cadence, { kind: "cron", expression: "30 21 * * *", timeZone: "UTC" });
  assert.match(String(schedule.tasks[2]!.prompt), /coach_read_context first/);

  const off = (await putPrefs(h, { enabled: false })).value as { settings: Record<string, { enabled: boolean }>; prefs: { enabled: boolean } };
  assert.equal(off.prefs.enabled, false);
  assert.deepEqual(schedule.tasks.map((task) => task.enabled), [false, false, false]);
  // The sheet still shows what the person chose.
  assert.deepEqual([off.settings.dailyCheckIn!.enabled, off.settings.weeklyReview!.enabled, off.settings.eveningWrapUp!.enabled], [true, true, true]);

  // Saving while off keeps the tasks disabled (every configuring path), and the evening choice when its fields are absent.
  await invoke(h.route, h.ctx, "PUT", { ...FULL, weeklyReview: false });
  assert.deepEqual(schedule.tasks.map((task) => [task.title!.split(" · ")[1], task.enabled]), [["Daily check-in", false], ["Evening wrap-up", false]]);

  const on = (await putPrefs(h, { enabled: true })).value as { settings: Record<string, { enabled: boolean; minuteOfDay: number }> };
  assert.deepEqual(schedule.tasks.map((task) => task.enabled), [true, true]);
  assert.equal(on.settings.weeklyReview!.enabled, false);
  assert.deepEqual(on.settings.eveningWrapUp, { enabled: true, minuteOfDay: 21 * 60 + 30 });

  // Evening fields are independent: turning it off removes only it.
  await invoke(h.route, h.ctx, "PUT", { ...FULL, weeklyReview: false, eveningWrapUp: false });
  assert.deepEqual(schedule.tasks.map((task) => task.title!.split(" · ")[1]), ["Daily check-in"]);
  h.coach.close();
});

test("prefs route: another project's id is the same not-found as an unknown one", async () => {
  const h = harness(fakeSchedule().service);
  const shapes: unknown[] = [];
  for (const projectId of [null, "nope", "../x"]) {
    await assert.rejects(
      () => putPrefs(h, { enabled: false }, projectId),
      (cause) => { shapes.push({ code: (cause as { code?: string }).code, message: (cause as Error).message }); return true; },
    );
  }
  for (const shape of shapes) assert.deepEqual(shape, { code: "not-found", message: "Coach project not found" });
  h.coach.close();
});
