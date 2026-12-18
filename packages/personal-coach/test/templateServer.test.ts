import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { Project, RouteRequest, SpaceContext } from "@polyth/contracts";
import { serverServiceKey } from "@polyth/plugins";
import { createCoachStore } from "../src/index.ts";
import type { CoachScheduleTask } from "../src/onboarding.ts";
import registerPackage from "../src/serverEntry.ts";
import { COACH_TEMPLATE_ID } from "../src/template.ts";
import { fakePeople, legacyPersonFile } from "./fakePeople.ts";
import { coachRow, ordinaryRow } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";

const space = (root: string, userId = "alice"): SpaceContext => ({
  spaceId: "space-a", spaceSlug: "space-a", userId, role: "member", deployment: "local-trusted", storageDir: root,
});

function memorySchedule() {
  let next = 1;
  const tasks: Array<CoachScheduleTask & Record<string, unknown>> = [];
  const service = {
    list: (projectId?: string) => tasks.filter((task) => projectId === undefined || task.projectId === projectId),
    create(input: Record<string, unknown>) { const task = { id: `t${next++}`, ...input } as CoachScheduleTask & Record<string, unknown>; tasks.push(task); return task; },
    remove(id: string) { const i = tasks.findIndex((t) => t.id === id); if (i < 0) return false; tasks.splice(i, 1); return true; },
  };
  return { service, tasks };
}

function fakeHost(options: { withTemplates?: boolean; projects?: Project[]; listed?: Array<{ id: string; spaceId: string; ownerUserId?: string }> } = {}) {
  const root = tempDir(join(tmpdir(), "polyth-coach-server-"));
  const registry = createCapabilityContributionRegistry();
  const schedule = memorySchedule();
  const services = new Map<string, unknown>();
  services.set(serverServiceKey("harness.capabilities").id, registry);
  services.set(serverServiceKey("agents").id, schedule.service);
  const registered: Array<{ id: string; visibility?: string; onProjectCreated?: (project: { id: string; spaceId: string; ownerUserId: string }) => void }> = [];
  const disposed: string[] = [];
  const projects: Project[] = options.projects ?? [];
  const visible = (userId: string) => projects.filter((project) => !project.composition?.template || project.id.endsWith("-" + userId[0]) || userId === "alice");
  const host = {
    pluginId: "personal-coach",
    services: {
      provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); },
      get: (key: { id: string }) => services.get(key.id),
      require: (key: { id: string }) => services.get(key.id),
    },
    people: fakePeople(root),
    projects: { get: async (id: string) => projects.find((project) => project.id === id), list: async () => projects },
    forSpace: (ctx: SpaceContext) => ({
      projects: { get: async (id: string) => visible(ctx.userId).find((project) => project.id === id) },
      sessions: {},
    }),
    personSpaceContext: (userId: string) => space(root, userId),
    events: { append: async () => ({ seq: 1 }) },
    ...(options.withTemplates === false ? {} : {
      projectTemplates: {
        ...(options.listed ? { projects: () => options.listed } : {}),
        register: (definition: { id: string; visibility?: string; onProjectCreated?: (project: { id: string; spaceId: string; ownerUserId: string }) => void }) => {
          registered.push(definition);
          return () => { disposed.push(definition.id); };
        },
      },
    }),
  };
  const pkg = registerPackage(host as unknown as Parameters<typeof registerPackage>[0]);
  return { root, registry, schedule, projects, registered, disposed, pkg };
}

const toolIds = (registry: ReturnType<typeof createCapabilityContributionRegistry>, projectId: string) =>
  registry.resolve({ sessionId: "s", spaceId: "space-a", projectId, cwd: "/tmp" })
    .filter((item) => item.kind === "tool" && item.name === "coach_list_goals");

const request = (root: string, path: string, method: string, body: Record<string, unknown>, userId = "alice"): RouteRequest => {
  const url = new URL(`http://local${path}`);
  if (method === "GET") url.searchParams.set("projectId", String(body.projectId ?? ""));
  return {
    req: {} as never, res: {} as never, path: url.pathname, method, url,
    ingress: { kind: "internal", serviceId: "test" },
    principal: { kind: "internal-service", serviceId: "test" },
    space: space(root, userId),
    requireCapability: () => {},
    body: async () => body,
    json: () => {},
  } as unknown as RouteRequest;
};

test("the Coach template is registered private on enable and removed on disable", async () => {
  const h = fakeHost();
  await h.pkg.onEnable?.();
  assert.equal(h.registered.length, 1);
  assert.equal(h.registered[0]!.id, COACH_TEMPLATE_ID);
  assert.equal(h.registered[0]!.visibility, "private");
  assert.equal(typeof h.registered[0]!.onProjectCreated, "function");
  assert.deepEqual(h.disposed, []);
  await h.pkg.onDisable?.();
  assert.deepEqual(h.disposed, [COACH_TEMPLATE_ID]);
});

test("a host without project templates enables and disables cleanly", async () => {
  const h = fakeHost({ withTemplates: false });
  await h.pkg.onEnable?.();
  await h.pkg.onDisable?.();
  assert.deepEqual(h.registered, []);
});

test("startup registers agent tools for every Coach project, and only for those", async () => {
  const h = fakeHost({ projects: [coachRow("coach-a1", "space-a"), coachRow("coach-a2", "space-a"), ordinaryRow("plain", "space-a")] });
  await h.pkg.onEnable?.();
  assert.equal(toolIds(h.registry, "coach-a1").length, 1);
  assert.equal(toolIds(h.registry, "coach-a2").length, 1);
  assert.equal(toolIds(h.registry, "plain").length, 0);
  await h.pkg.onDisable?.();
  assert.equal(toolIds(h.registry, "coach-a1").length, 0, "disable removes the registrations");
});

test("a Coach project created later gets its tools on the first route call, and tools use that project's store", async () => {
  const h = fakeHost({ projects: [coachRow("coach-a1", "space-a")] });
  await h.pkg.onEnable?.();
  h.projects.push(coachRow("coach-a9", "space-a"), ordinaryRow("plain", "space-a"));
  assert.equal(toolIds(h.registry, "coach-a9").length, 0);
  let answer: unknown;
  const call = request(h.root, "/api/personal-coach/goals", "POST", { projectId: "coach-a9", title: "Late goal" });
  call.json = (_code, value) => { answer = value; };
  assert.equal(await h.pkg.routes!(call), true);
  assert.ok(answer);
  assert.equal(toolIds(h.registry, "coach-a9").length, 1);
  // The tool reads the calling session's project and person.
  const tool = toolIds(h.registry, "coach-a9")[0]!;
  const base = { sessionId: "s", spaceId: "space-a", projectId: "coach-a9", cwd: "/tmp" };
  const result = JSON.parse((await h.registry.executor(tool.id)!({}, { ...base, actorUserId: "alice" })).output) as { goals: Array<{ title: string }> };
  assert.deepEqual(result.goals.map((goal) => goal.title), ["Late goal"]);
  const other = toolIds(h.registry, "coach-a1")[0]!;
  const empty = JSON.parse((await h.registry.executor(other.id)!({}, { ...base, projectId: "coach-a1", actorUserId: "alice" })).output) as { goals: unknown[] };
  assert.equal(empty.goals.length, 0);
  // A route call for an ordinary or unknown project is refused and registers nothing.
  for (const projectId of ["plain", "nope"]) {
    await assert.rejects(
      () => h.pkg.routes!(request(h.root, "/api/personal-coach/goals", "POST", { projectId, title: "x" })),
      (cause: Error & { code?: string }) => cause.code === "not-found" && cause.message === "Coach project not found",
    );
  }
  assert.equal(toolIds(h.registry, "plain").length, 0);
  await h.pkg.onDisable?.();
});

test("tools refuse when the session's project is not the person's Coach project", async () => {
  const h = fakeHost({ projects: [coachRow("coach-a1", "space-a"), ordinaryRow("plain", "space-a")] });
  await h.pkg.onEnable?.();
  const tool = toolIds(h.registry, "coach-a1")[0]!;
  const run = h.registry.executor(tool.id)!;
  const base = { sessionId: "s", spaceId: "space-a", projectId: "coach-a1", cwd: "/tmp" };
  // A different member does not see this private project: the same not-found as any unknown project.
  await assert.rejects(
    () => run({}, { ...base, actorUserId: "bob" }),
    (cause: Error & { code?: string }) => cause.code === "not-found",
  );
  await assert.rejects(() => run({}, base), (cause: Error & { code?: string }) => cause.code === "forbidden");
  await h.pkg.onDisable?.();
});

test("adopting the legacy store moves the person's reminders from the hidden workspace into the project's moments", async () => {
  const legacyWorkspace: Project = {
    id: "__polyth_pkg_legacy", name: "workspace", createdAt: 1, spaceId: "space-a",
    path: "/data/space/packages/personal-coach/workspace",
  };
  const h = fakeHost({ projects: [coachRow("coach-a1", "space-a", "Morning"), legacyWorkspace] });
  const legacyCron = { kind: "cron", expression: "30 8 * * *", timeZone: "Europe/Kyiv" };
  h.schedule.service.create({
    projectId: legacyWorkspace.id, ownerUserId: "alice", prompt: "old", cadence: legacyCron as never,
    target: { mode: "new-session-per-run" }, overlapPolicy: "skip", title: "Coach · Daily check-in", enabled: true,
  });
  h.schedule.service.create({
    projectId: legacyWorkspace.id, ownerUserId: "bob", prompt: "old", cadence: legacyCron as never,
    target: { mode: "new-session-per-run" }, overlapPolicy: "skip", title: "Coach · Daily check-in", enabled: true,
  });
  const store = createCoachStore(legacyPersonFile(h.root, "alice", "space-a"));
  store.createGoal({ title: "Legacy goal" });
  store.close();
  await h.pkg.onEnable?.();
  await h.pkg.routes!(request(h.root, "/api/personal-coach/goals", "POST", { projectId: "coach-a1", title: "New" }));
  assert.deepEqual(
    h.schedule.tasks.map((task) => [task.projectId, task.ownerUserId, task.title, task.enabled]),
    [[legacyWorkspace.id, "bob", "Coach · Daily check-in", true]],
    "alice's task is gone from Schedule; bob's stays where it was",
  );
  const moved = createCoachStore(join(h.root, "people", "alice", "packages", "personal-coach", "spaces", "space-a", "projects", "coach-a1", "coach.db"));
  try {
    assert.deepEqual(moved.moments(), [{ kind: "morning", enabled: true, minuteOfDay: 8 * 60 + 30 }], "the daily check-in became the morning moment, at its time");
    assert.equal(moved.momentsMigrated(), true);
  } finally { moved.close(); }
  await h.pkg.onDisable?.();
});

test("the same not-found for every refused project, and nothing is created for it", async () => {
  const h = fakeHost({ projects: [
    coachRow("coach-a1", "space-a"),
    coachRow("coach-other-space", "space-b"), // a valid Coach project, in ANOTHER Space
    ordinaryRow("plain", "space-a"),
  ] });
  await h.pkg.onEnable?.();
  const shapes: unknown[] = [];
  for (const projectId of ["coach-other-space", "plain", "nope", "", "../coach-a1"]) {
    for (const [method, path] of [["GET", "/api/personal-coach/home"], ["POST", "/api/personal-coach/goals"]] as const) {
      await assert.rejects(
        () => h.pkg.routes!(request(h.root, path, method, { projectId, title: "x" })),
        (cause) => { shapes.push({ code: (cause as { code?: string }).code, message: (cause as Error).message }); return true; },
      );
    }
  }
  for (const shape of shapes) assert.deepEqual(shape, { code: "not-found", message: "Coach project not found" });
  assert.equal(shapes.length, 10);
  const projectsDir = join(h.root, "people", "alice", "packages", "personal-coach", "spaces");
  assert.equal(existsSync(projectsDir), false, "no store directory was created for any refused project");
  await h.pkg.onDisable?.();
});

test("a Coach project that is gone loses its registrations and reminders (its store stays)", async () => {
  const h = fakeHost({ projects: [coachRow("coach-a1", "space-a"), coachRow("coach-a2", "space-a")] });
  const cron = { kind: "cron", expression: "0 8 * * *", timeZone: "UTC" } as never;
  for (const projectId of ["coach-a1", "coach-a2", "coach-ghost"]) {
    h.schedule.service.create({
      projectId, ownerUserId: "alice", prompt: "p", cadence: cron, target: { mode: "new-session-per-run" },
      overlapPolicy: "skip", title: "Coach · Daily check-in · X", enabled: true,
    });
  }
  await h.pkg.onEnable?.();
  assert.deepEqual(h.schedule.tasks.map((task) => task.projectId), ["coach-a1", "coach-a2"], "startup removes the ghost project's reminder");
  assert.equal(toolIds(h.registry, "coach-a2").length, 1);
  // Route path: coach-a2 is deleted while the process runs.
  h.projects.splice(h.projects.findIndex((p) => p.id === "coach-a2"), 1);
  await assert.rejects(
    () => h.pkg.routes!(request(h.root, "/api/personal-coach/home", "GET", { projectId: "coach-a2" })),
    (cause: Error & { code?: string }) => cause.code === "not-found",
  );
  assert.equal(toolIds(h.registry, "coach-a2").length, 0);
  assert.deepEqual(h.schedule.tasks.map((task) => task.projectId), ["coach-a1"]);
  // A project that merely is not this person's is NOT forgotten.
  await assert.rejects(() => h.pkg.routes!(request(h.root, "/api/personal-coach/home", "GET", { projectId: "coach-a1" }, "mallory")));
  assert.equal(toolIds(h.registry, "coach-a1").length, 1);
  await h.pkg.onDisable?.();
});

test("onProjectCreated registers the new project's tools before any route call", async () => {
  const h = fakeHost({ projects: [] });
  await h.pkg.onEnable?.();
  h.projects.push(coachRow("coach-new", "space-a"));
  assert.equal(toolIds(h.registry, "coach-new").length, 0);
  await h.registered[0]!.onProjectCreated!({ id: "coach-new", spaceId: "space-a", ownerUserId: "alice" });
  const tool = toolIds(h.registry, "coach-new")[0]!;
  const base = { sessionId: "chat-from-the-navigator", spaceId: "space-a", projectId: "coach-new", cwd: "/tmp" };
  // A chat made directly through the session service has the Coach tools and behavior instruction.
  const resolved = h.registry.resolve(base);
  assert.ok(resolved.some((item) => item.kind === "instruction" && item.owner === "personal-coach"));
  assert.equal(JSON.parse((await h.registry.executor(tool.id)!({}, { ...base, actorUserId: "alice" })).output).goals.length, 0);
  // A chat in an ordinary project has neither.
  const plain = h.registry.resolve({ ...base, projectId: "plain" });
  assert.equal(plain.filter((item) => item.owner === "personal-coach").length, 0);
  await h.pkg.onDisable?.();
});

test("startup moves each person's Coach tasks into their moments once, and removes the unowned and the ghost ones", async () => {
  const h = fakeHost({
    projects: [coachRow("coach-a1", "space-a", "Morning")],
    listed: [{ id: "coach-a1", spaceId: "space-a", ownerUserId: "alice" }],
  });
  const cron = (expression: string) => ({ kind: "cron", expression, timeZone: "Europe/Kyiv" }) as never;
  const add = (projectId: string, title: string, extra: Record<string, unknown> = {}) => h.schedule.service.create({
    projectId, ownerUserId: "alice", prompt: "p", cadence: cron("30 8 * * *"), target: { mode: "new-session-per-run" },
    overlapPolicy: "skip", title, enabled: true, ...extra,
  });
  add("coach-a1", "Coach · Daily check-in · Morning");
  add("coach-a1", "Coach · Evening wrap-up · Morning", { cadence: cron("0 22 * * *") });
  add("coach-a1", "Coach · Weekly review · Morning", { ownerUserId: undefined });
  add("coach-ghost", "Coach · Daily check-in · X");
  add("coach-a1", "Somebody else's task");
  await h.pkg.onEnable?.();
  assert.deepEqual(h.schedule.tasks.map((task) => task.title), ["Somebody else's task"]);
  const file = join(h.root, "people", "alice", "packages", "personal-coach", "spaces", "space-a", "projects", "coach-a1", "coach.db");
  const store = createCoachStore(file);
  try {
    assert.deepEqual(store.moments(), [
      { kind: "evening", enabled: true, minuteOfDay: 22 * 60 },
      { kind: "morning", enabled: true, minuteOfDay: 8 * 60 + 30 },
    ]);
    assert.equal(store.momentsMigrated(), true);
  } finally { store.close(); }
  await h.pkg.onDisable?.();
  // A second start finds nothing to do.
  await h.pkg.onEnable?.();
  assert.equal(h.schedule.tasks.length, 1);
  await h.pkg.onDisable?.();
});
