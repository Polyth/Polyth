import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { SpaceContext, SpaceRole, ToolExecutionContext } from "@polyth/contracts";
import { registerCoachCapabilities } from "../src/capabilities.ts";
import { configureCoachReminders, readCoachReminders, pauseUnownedCoachSchedules, type CoachScheduleService, type CoachScheduleTask } from "../src/onboarding.ts";
import { personalCoachReminderRoutes } from "../src/reminderRoutes.ts";
import { createPersonalCoachService } from "../src/service.ts";
import { fakePeople, personFile } from "./fakePeople.ts";
import { coachRow, fakeProjects, notFoundShape, ordinaryRow, scoped } from "./projectHarness.ts";

const person = (root: string, userId: string, spaceId = "space-a", role: SpaceRole = "member"): SpaceContext => ({
  spaceId,
  spaceSlug: spaceId,
  userId,
  role,
  deployment: "local-trusted",
  storageDir: root,
});

function harness() {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-people-"));
  const coach = createPersonalCoachService({
    // Each person reads only their own Coach projects, as a private template's projects behave.
    projectsFor: fakeProjects({
      alice: [coachRow("coach-a1", "space-a"), coachRow("coach-a2", "space-a"), coachRow("coach-s2", "space-b"), ordinaryRow("plain", "space-a")],
      bob: [coachRow("coach-b1", "space-a")],
      carol: [coachRow("coach-c1", "space-a")],
    }),
    people: () => fakePeople(root),
  });
  return { root, coach };
}

test("two people in one Space keep separate Coach data", async () => {
  const { root, coach } = harness();
  (await coach.forProject(person(root, "alice"), "coach-a1")).createGoal({ title: "Alice private goal" });
  assert.equal((await coach.forProject(person(root, "bob"), "coach-b1")).listGoals().length, 0);
  (await coach.forProject(person(root, "bob"), "coach-b1")).createGoal({ title: "Bob goal" });
  assert.deepEqual((await coach.forProject(person(root, "alice"), "coach-a1")).listGoals().map((g) => g.title), ["Alice private goal"]);
  assert.ok(existsSync(personFile(root, "alice", "space-a", "coach-a1")));
  assert.ok(existsSync(personFile(root, "bob", "space-a", "coach-b1")));
  coach.close();
});

test("two Coach projects of one person have independent stores", async () => {
  const { root, coach } = harness();
  const alice = person(root, "alice");
  (await coach.forProject(alice, "coach-a1")).createGoal({ title: "First project goal" });
  assert.equal((await coach.forProject(alice, "coach-a2")).listGoals().length, 0);
  (await coach.forProject(alice, "coach-a2")).createGoal({ title: "Second project goal" });
  assert.deepEqual((await coach.forProject(alice, "coach-a1")).listGoals().map((g) => g.title), ["First project goal"]);
  assert.notEqual(personFile(root, "alice", "space-a", "coach-a1"), personFile(root, "alice", "space-a", "coach-a2"));
  assert.ok(existsSync(personFile(root, "alice", "space-a", "coach-a2")));
  coach.close();
});

test("another member cannot reach a person's Coach project store by its id", async () => {
  const { root, coach } = harness();
  (await coach.forProject(person(root, "alice"), "coach-a1")).createGoal({ title: "Private" });
  // Bob knows a valid Coach project id of Alice's; every answer is the same not-found.
  const shapes: unknown[] = [];
  for (const attempt of [
    () => coach.forProject(person(root, "bob"), "coach-a1"),
    () => coach.reviewForProject(person(root, "bob"), "coach-a1"),
    () => coach.resetForProject(person(root, "bob"), "coach-a1"),
    () => coach.forProject(person(root, "alice"), "plain"), // not a Coach project
    () => coach.forProject(person(root, "alice"), "no-such-project"),
    () => coach.forProject(person(root, "alice"), undefined),
    () => coach.forProject(person(root, "alice"), "coach-a1/../coach-a2"),
    () => coach.forProject(person(root, "alice", "space-a"), "coach-s2"), // a project of another Space
  ]) {
    await assert.rejects(attempt, (cause) => { shapes.push(notFoundShape(cause)); return true; });
  }
  for (const shape of shapes) assert.deepEqual(shape, { code: "not-found", message: "Coach project not found" });
  assert.equal((await coach.forProject(person(root, "alice"), "coach-a1")).listGoals().length, 1);
  coach.close();
});

test("the same person has separate data in each Space", async () => {
  const { root, coach } = harness();
  (await coach.forProject(person(root, "alice", "space-a"), "coach-a1")).createGoal({ title: "Work goal" });
  assert.equal((await coach.forProject(person(root, "alice", "space-b"), "coach-s2")).listGoals().length, 0);
  coach.close();
});

test("system work and malformed ids are refused", async () => {
  const { root, coach } = harness();
  for (const userId of ["system:schedule", "", "../alice"]) {
    await assert.rejects(() => coach.forProject(person(root, userId), "coach-a1"), (cause: Error) => cause.message.length > 0);
  }
  await assert.rejects(
    () => coach.forProject({ ...person(root, "alice"), authority: { kind: "system" } } as SpaceContext, "coach-a1"),
    (cause: Error & { code?: string }) => cause.code === "forbidden",
  );
  coach.close();
});

test("a host without person storage fails closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-people-"));
  const coach = createPersonalCoachService({
    projectsFor: fakeProjects({ alice: [coachRow("coach-a1", "space-a")] }),
    people: () => undefined,
  });
  await assert.rejects(() => coach.forProject(person(root, "alice"), "coach-a1"), (cause: Error & { code?: string }) => cause.code === "unavailable");
});

test("agent tools open the store of the session's project and the acting person, and refuse elsewhere", async () => {
  const { root, coach } = harness();
  const registry = createCapabilityContributionRegistry();
  const members = new Map([["alice", person(root, "alice")], ["bob", person(root, "bob")]]);
  const storeFor = async (ctx: ToolExecutionContext) => {
    const found = ctx.actorUserId ? members.get(ctx.actorUserId) : undefined;
    if (!found) throw Object.assign(new Error("no acting person"), { code: "forbidden" });
    return coach.forProject(found, ctx.projectId);
  };
  for (const projectId of ["coach-a1", "coach-a2", "plain"]) {
    registerCoachCapabilities({ registry, space: { spaceId: "space-a" }, projectId, storeFor });
  }
  (await coach.forProject(members.get("alice")!, "coach-a1")).createGoal({ title: "Alice goal one" });
  (await coach.forProject(members.get("alice")!, "coach-a2")).createGoal({ title: "Alice goal two" });
  const baseFor = (projectId: string) => ({ sessionId: "s", spaceId: "space-a", projectId, cwd: "/tmp" });
  const runIn = async (projectId: string, actorUserId?: string) => {
    const base = baseFor(projectId);
    const list = registry.resolve(base).find((item) => item.kind === "tool" && item.name === "coach_list_goals")!;
    return registry.executor(list.id)!({}, { ...base, ...(actorUserId ? { actorUserId } : {}) });
  };
  const titles = async (projectId: string, user: string) =>
    (JSON.parse((await runIn(projectId, user)).output) as { goals: Array<{ title: string }> }).goals.map((g) => g.title);
  assert.deepEqual(await titles("coach-a1", "alice"), ["Alice goal one"]);
  assert.deepEqual(await titles("coach-a2", "alice"), ["Alice goal two"]);
  await assert.rejects(() => runIn("coach-a1"), (cause: Error & { code?: string }) => cause.code === "forbidden");
  // Bob's turn in Alice's project, and any turn in a project that is not a Coach project: refused.
  await assert.rejects(() => runIn("coach-a1", "bob"), (cause: Error & { code?: string }) => cause.code === "not-found");
  await assert.rejects(() => runIn("plain", "alice"), (cause: Error & { code?: string }) => cause.code === "not-found");
  coach.close();
});

function memorySchedule() {
  let next = 1;
  const tasks: Array<CoachScheduleTask & Record<string, unknown>> = [];
  const service: CoachScheduleService = {
    list: (projectId) => tasks.filter((task) => projectId === undefined || task.projectId === projectId),
    create(input) { const task = { id: `t${next++}`, ...input }; tasks.push(task); return task; },
    update(id, patch) { const task = tasks.find((t) => t.id === id)!; Object.assign(task, patch); return task; },
    setEnabled(id, enabled) { const task = tasks.find((t) => t.id === id)!; task.enabled = enabled; return task; },
    remove(id) { const i = tasks.findIndex((t) => t.id === id); if (i < 0) return false; tasks.splice(i, 1); return true; },
    preview: () => ({}),
  };
  return { service, tasks };
}

test("reminders are scoped to the person; legacy unowned tasks are replaced or paused", () => {
  const { service, tasks } = memorySchedule();
  const settings = {
    timeZone: "Europe/Kyiv",
    dailyCheckIn: { enabled: true, minuteOfDay: 480 },
    weeklyReview: { enabled: false, day: 0, minuteOfDay: 1080 },
  };
  service.create({ projectId: "p", ownerUserId: "", prompt: "old", cadence: { kind: "cron", expression: "0 8 * * *", timeZone: "UTC" }, target: { mode: "new-session-per-run" }, overlapPolicy: "skip", title: "Coach · Daily check-in", enabled: true });
  delete tasks[0]!.ownerUserId;
  assert.equal(pauseUnownedCoachSchedules(service, "p"), 1);
  assert.equal(tasks[0]!.enabled, false);
  configureCoachReminders(service, "p", "alice", settings);
  assert.equal(tasks.filter((t) => t.ownerUserId === "alice").length, 1);
  assert.equal(tasks.some((t) => !t.ownerUserId), false, "legacy task was replaced");
  assert.equal(readCoachReminders(service, "p", "alice", "Europe/Kyiv").dailyCheckIn.enabled, true);
  assert.equal(readCoachReminders(service, "p", "bob", "Europe/Kyiv").dailyCheckIn.enabled, false);
  configureCoachReminders(service, "p", "bob", { ...settings, dailyCheckIn: { enabled: false, minuteOfDay: 480 } });
  assert.equal(tasks.filter((t) => t.ownerUserId === "alice").length, 1, "bob cannot remove alice's reminder");
});

test("PUT /reminders/prefs: a valid foreign project id is refused like an unknown one and changes nothing", async () => {
  const { root, coach } = harness();
  const route = personalCoachReminderRoutes({ coach, schedule: () => undefined, ensureCapabilities: async () => {} });
  const put = async (userId: string, projectId: string | null) => {
    const path = "/api/personal-coach/reminders/prefs";
    const { url, body } = scoped(path, "PUT", { enabled: false, taskLeadMinutes: 60 }, projectId);
    return route({
      req: {} as never, res: {} as never, path, method: "PUT", url,
      ingress: { kind: "internal", serviceId: "test" },
      principal: { kind: "internal-service", serviceId: "test" },
      space: person(root, userId), requireCapability: () => {},
      body: async () => body, json: () => {},
    });
  };
  const shapes: unknown[] = [];
  for (const [userId, projectId] of [["bob", "coach-a1"], ["bob", "no-such-project"], ["alice", "plain"]] as const) {
    await assert.rejects(() => put(userId, projectId), (cause) => { shapes.push(notFoundShape(cause)); return true; });
  }
  for (const shape of shapes) assert.deepEqual(shape, { code: "not-found", message: "Coach project not found" });
  assert.deepEqual((await coach.forProject(person(root, "alice"), "coach-a1")).reminderPrefs(), { enabled: true, taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: null });
  assert.deepEqual((await coach.forProject(person(root, "bob"), "coach-b1")).reminderPrefs(), { enabled: true, taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: null });
  coach.close();
});
