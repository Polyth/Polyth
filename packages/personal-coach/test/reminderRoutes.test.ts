import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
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

function harness() {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-reminders-"));
  const ctx = space(root);
  const anchor = coachRow(COACH_PROJECT, ctx.spaceId, "Morning");
  const second = coachRow("coach-2", ctx.spaceId, "Evening");
  const coach = createPersonalCoachService({
    projectsFor: fakeProjects({ user: [anchor, second] }),
    people: () => fakePeople(root),
  });
  const route = personalCoachReminderRoutes({
    coach,
    ensureCapabilities: async () => {},
  });
  return { root, ctx, anchor, coach, route };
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

const PREFS_PATH = "/api/personal-coach/reminders/prefs";
const putPrefs = (h: ReturnType<typeof harness>, input: Record<string, unknown>, projectId: string | null = COACH_PROJECT) =>
  invoke(h.route, h.ctx, "PUT", input, projectId, PREFS_PATH);
const FULL = { dailyCheckIn: true, dailyMinuteOfDay: 480, weeklyReview: true, weeklyDay: 0, weeklyMinuteOfDay: 1080 };
const NO_PREFS = { enabled: true, taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: { startMinute: 1320, endMinute: 480 } };

test("reminder settings round-trip through the coach moments, with no Schedule", async () => {
  const h = harness();
  const store = await h.coach.forProject(h.ctx, COACH_PROJECT);
  store.updateProfile({ timeZone: "Europe/Kyiv", onboardingState: "complete" });

  const initial = await invoke(h.route, h.ctx, "GET");
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.value, {
    settings: {
      dailyCheckIn: { enabled: false, minuteOfDay: 480 },
      weeklyReview: { enabled: false, day: 0, minuteOfDay: 1080 },
      eveningWrapUp: { enabled: false, minuteOfDay: 1260 },
      timeZone: "Europe/Kyiv",
    },
    prefs: NO_PREFS,
  });

  const saved = await invoke(h.route, h.ctx, "PUT", { ...FULL, dailyMinuteOfDay: 8 * 60 + 30 });
  assert.equal(saved.status, 200);
  assert.deepEqual(store.moments(), [
    { kind: "morning", enabled: true, minuteOfDay: 510 },
    { kind: "weekly", enabled: true, minuteOfDay: 1080, weekday: 0 },
  ]);
  const reread = await invoke(h.route, h.ctx, "GET");
  assert.deepEqual((reread.value as { settings: unknown }).settings, {
    dailyCheckIn: { enabled: true, minuteOfDay: 510 },
    weeklyReview: { enabled: true, day: 0, minuteOfDay: 1080 },
    eveningWrapUp: { enabled: false, minuteOfDay: 1260 },
    timeZone: "Europe/Kyiv",
  });
  // What it answers may be sent back as it is, with one thing changed.
  const answered = (reread.value as { settings: { dailyCheckIn: object } }).settings;
  const sentBack = await invoke(h.route, h.ctx, "PUT", { ...answered, dailyCheckIn: { enabled: true, minuteOfDay: 545 } });
  assert.deepEqual((sentBack.value as { settings: unknown }).settings, { ...answered, dailyCheckIn: { enabled: true, minuteOfDay: 545 } });
  h.coach.close();
});

test("an hour chosen inside the quiet ones moves them; the others and switched-off ones do not", async () => {
  const h = harness();
  const store = await h.coach.forProject(h.ctx, COACH_PROJECT);
  store.updateProfile({ onboardingState: "complete", timeZone: "Europe/Kyiv" });
  const put = async (patch: Record<string, unknown>) => ((await invoke(h.route, h.ctx, "PUT", { ...FULL, ...patch })).value as { prefs: { quietHours: unknown } }).prefs.quietHours;
  assert.deepEqual(await put({}), { startMinute: 1320, endMinute: 480 }, "8:00 is not quiet any more");
  assert.deepEqual(await put({ dailyMinuteOfDay: 390 }), { startMinute: 1320, endMinute: 390 }, "a morning at 6:30 ends them");
  assert.deepEqual(await put({ dailyMinuteOfDay: 390, eveningWrapUp: true, eveningMinuteOfDay: 1350 }), { startMinute: 1380, endMinute: 390 }, "an evening at 22:30 puts them off");
  assert.deepEqual(await put({ dailyMinuteOfDay: 390, weeklyReview: false, weeklyMinuteOfDay: 120 }), { startMinute: 1380, endMinute: 390 }, "what is off is sent at no hour");
  store.setReminderPrefs({ quietHours: { startMinute: 1320, endMinute: 600 } });
  assert.deepEqual(await put({ dailyMinuteOfDay: 390 }), { startMinute: 1320, endMinute: 600 }, "quiet hours set over an hour of before are the person's word");
  store.setReminderPrefs({ quietHours: null });
  assert.equal(await put({ dailyMinuteOfDay: 60 }), null);
  h.coach.close();
});

test("a read retries the one-time move off Schedule before it answers", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-reminders-"));
  const ctx = space(root);
  const coach = createPersonalCoachService({
    projectsFor: fakeProjects({ user: [coachRow(COACH_PROJECT, ctx.spaceId, "Morning")] }),
    people: () => fakePeople(root),
  });
  const store = await coach.forProject(ctx, COACH_PROJECT);
  const moved: string[] = [];
  const route = personalCoachReminderRoutes({
    coach, ensureCapabilities: async () => {},
    migrate: async (_space, projectId) => { moved.push(projectId); store.setMoment({ kind: "evening", enabled: true, minuteOfDay: 1290 }); },
  });
  const read = await invoke(route, ctx, "GET");
  assert.deepEqual(moved, [COACH_PROJECT]);
  assert.deepEqual((read.value as { settings: { eveningWrapUp: unknown } }).settings.eveningWrapUp, { enabled: true, minuteOfDay: 1290 });
  coach.close();
});

test("reminder mutation requires completed onboarding and validates before saving", async () => {
  const h = harness();
  const store = await h.coach.forProject(h.ctx, COACH_PROJECT);
  await assert.rejects(
    () => invoke(h.route, h.ctx, "PUT", FULL),
    (cause: Error & { code?: string }) => cause.code === "conflict",
  );
  assert.deepEqual(store.moments(), []);

  store.updateProfile({ onboardingState: "complete" });
  await assert.rejects(
    () => invoke(h.route, h.ctx, "PUT", { ...FULL, dailyMinuteOfDay: 2000 }),
    (cause: Error & { code?: string }) => cause.code === "invalid-input",
  );
  assert.deepEqual(store.moments(), []);
  h.coach.close();
});

test("moments are per Coach project", async () => {
  const h = harness();
  for (const id of [COACH_PROJECT, "coach-2"]) {
    (await h.coach.forProject(h.ctx, id)).updateProfile({ onboardingState: "complete" });
    await invoke(h.route, h.ctx, "PUT", { ...FULL, weeklyReview: false }, id);
  }
  await invoke(h.route, h.ctx, "PUT", { ...FULL, dailyCheckIn: false, weeklyReview: false }, COACH_PROJECT);
  const first = await invoke(h.route, h.ctx, "GET", {}, COACH_PROJECT);
  const other = await invoke(h.route, h.ctx, "GET", {}, "coach-2");
  assert.equal((first.value as { settings: { dailyCheckIn: { enabled: boolean } } }).settings.dailyCheckIn.enabled, false);
  assert.equal((other.value as { settings: { dailyCheckIn: { enabled: boolean } } }).settings.dailyCheckIn.enabled, true);
  h.coach.close();
});

test("reminder routes answer the identical not-found for a missing or non-Coach project", async () => {
  const h = harness();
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

test("prefs: only given fields change and invalid values are refused", async () => {
  const h = harness();
  const first = await putPrefs(h, { taskLeadMinutes: 10, practiceLeadMinutes: null, quietHours: { startMinute: 1320, endMinute: 420 } });
  assert.deepEqual((first.value as { prefs: unknown }).prefs,
    { enabled: true, taskLeadMinutes: 10, practiceLeadMinutes: null, quietHours: { startMinute: 1320, endMinute: 420 } });
  const second = await putPrefs(h, { enabled: false });
  assert.deepEqual((second.value as { prefs: unknown }).prefs, {
    enabled: false, taskLeadMinutes: 10, practiceLeadMinutes: null, quietHours: { startMinute: 1320, endMinute: 420 },
  });
  assert.deepEqual((await putPrefs(h, { taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: null })).value, {
    settings: { dailyCheckIn: { enabled: false, minuteOfDay: 480 }, weeklyReview: { enabled: false, day: 0, minuteOfDay: 1080 }, eveningWrapUp: { enabled: false, minuteOfDay: 1260 }, timeZone: "UTC" },
    prefs: { enabled: false, taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: null },
  });
  for (const bad of [{ taskLeadMinutes: 7 }, { enabled: "yes" }, { quietHours: { startMinute: 5, endMinute: 5 } }, { quietHours: { startMinute: -1, endMinute: 5 } }, { quietHours: { startMinute: 0, endMinute: 1440 } }, { quietHours: 3 }]) {
    await assert.rejects(() => putPrefs(h, bad), (cause: Error & { code?: string }) => cause.code === "invalid-input");
  }
  h.coach.close();
});

test("the master switch is a gate: the moments the person chose stay exactly as they are", async () => {
  const h = harness();
  const store = await h.coach.forProject(h.ctx, COACH_PROJECT);
  store.updateProfile({ onboardingState: "complete" });
  await invoke(h.route, h.ctx, "PUT", { ...FULL, eveningWrapUp: true, eveningMinuteOfDay: 21 * 60 + 30 });
  const chosen = store.moments();
  assert.equal(chosen.length, 3);

  const off = (await putPrefs(h, { enabled: false })).value as { settings: Record<string, { enabled: boolean }>; prefs: { enabled: boolean } };
  assert.equal(off.prefs.enabled, false);
  assert.deepEqual(store.moments(), chosen, "nothing was disabled or removed");
  assert.deepEqual([off.settings.dailyCheckIn!.enabled, off.settings.weeklyReview!.enabled, off.settings.eveningWrapUp!.enabled], [true, true, true]);

  const on = (await putPrefs(h, { enabled: true })).value as { settings: Record<string, { enabled: boolean; minuteOfDay: number }> };
  assert.deepEqual(on.settings.eveningWrapUp, { enabled: true, minuteOfDay: 21 * 60 + 30 });
  // The evening fields are independent: turning only the others off leaves it.
  await invoke(h.route, h.ctx, "PUT", { ...FULL, dailyCheckIn: false, weeklyReview: false });
  assert.deepEqual(store.moments().map((moment) => [moment.kind, moment.enabled]), [["evening", true], ["morning", false], ["weekly", false]]);
  h.coach.close();
});

test("prefs route: another project's id is the same not-found as an unknown one", async () => {
  const h = harness();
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
