import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { JsonObject, Project, RouteRequest, SpaceContext } from "@polyth/contracts";
import { SERVER_VOICE_NOTICES, serverServiceKey } from "@polyth/plugins";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import registerPackage from "../src/serverEntry.ts";
import {
  createTaskReminderScheduler,
  quietDeliveryAt,
  REMINDER_TIMER_CAP_MS,
  type ReminderNotices,
} from "../src/taskReminders.ts";
import { fakePeople } from "./fakePeople.ts";
import { coachRow } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";

const T0 = Date.parse("2030-01-01T09:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number): string => new Date(ms).toISOString();
const OWNER = { userId: "alice", spaceId: "space-a" };

interface FakeTimer { ms: number; run(): void | Promise<void>; cancelled: boolean; done: boolean }
function timerKit() {
  const timers: FakeTimer[] = [];
  return {
    timers,
    setTimer(run: () => void | Promise<void>, ms: number) {
      const timer: FakeTimer = { ms, run, cancelled: false, done: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    /** The timer armed right now: the last one, unless it was cancelled or already fired. */
    armed(): FakeTimer | undefined {
      const last = timers.at(-1);
      return last && !last.cancelled && !last.done ? last : undefined;
    },
    async fire(): Promise<void> {
      const timer = this.armed();
      assert.ok(timer, "a timer is armed");
      timer.done = true;
      await timer.run();
    },
  };
}

function schedulerHarness(options: { notices?: ReminderNotices | undefined; projects?: () => Array<{ id: string; spaceId: string; ownerUserId?: string }> | undefined } = {}) {
  const clock = { t: T0 };
  const dir = tempDir(join(tmpdir(), "polyth-coach-del-"));
  const stores = new Map<string, CoachStore>();
  const storeCalls: string[] = [];
  const logs: string[] = [];
  const delivered: Array<{ account: unknown; notice: Record<string, unknown> }> = [];
  const failures = { deliver: 0 };
  const hasNotices = "notices" in options ? options.notices : undefined;
  const notices: ReminderNotices | undefined = "notices" in options ? hasNotices : {
    async deliver(account, notice) {
      if (failures.deliver > 0) { failures.deliver--; throw new Error("down"); }
      delivered.push({ account, notice });
    },
  };
  const kit = timerKit();
  const storeOf = (projectId: string): CoachStore => {
    let store = stores.get(projectId);
    if (!store) { store = createCoachStore(join(dir, `${projectId}.db`), { now: () => clock.t }); stores.set(projectId, store); }
    return store;
  };
  const brokenStores = new Set<string>();
  const scheduler = createTaskReminderScheduler({
    now: () => clock.t,
    setTimer: kit.setTimer.bind(kit),
    notices: () => notices,
    storeFor: async (_owner, projectId) => {
      storeCalls.push(projectId);
      if (brokenStores.has(projectId)) throw new Error("cannot open");
      return storeOf(projectId);
    },
    projectName: async () => "Morning",
    listProjects: options.projects ?? (() => undefined),
    log: (message) => logs.push(message),
  });
  return { clock, kit, scheduler, storeOf, storeCalls, logs, delivered, failures, brokenStores };
}

test("delivers once at the instant with the exact notice, then records it", async () => {
  const h = schedulerHarness();
  const store = h.storeOf("p1");
  const task = store.createCommitment({ title: `  ${"T".repeat(200)}  ` });
  store.setReminder(task.id, iso(T0 + 10 * MIN));
  h.scheduler.learn("p1", OWNER);
  await h.scheduler.refresh("p1");
  assert.equal(h.kit.armed()!.ms, 10 * MIN);
  h.clock.t = T0 + 10 * MIN;
  await h.kit.fire();
  assert.equal(h.delivered.length, 1);
  assert.deepEqual(h.delivered[0]!.account, OWNER);
  assert.deepEqual(h.delivered[0]!.notice, {
    key: `personal-coach:reminder:p1:${task.id}:${iso(T0 + 10 * MIN)}`,
    title: "T".repeat(120),
    body: "Coach · Morning",
    projectId: "p1",
  });
  assert.equal(store.getCommitment(task.id)!.reminder!.state, "delivered");
  assert.equal(h.kit.armed(), undefined, "nothing left to arm");
});

test("a completed task or a cleared reminder is never delivered", async () => {
  const h = schedulerHarness();
  const store = h.storeOf("p1");
  const done = store.createCommitment({ title: "Done" });
  const cleared = store.createCommitment({ title: "Cleared" });
  const stale = store.createCommitment({ title: "Completed behind the index's back" });
  store.setReminder(done.id, iso(T0 + MIN));
  store.setReminder(cleared.id, iso(T0 + 2 * MIN));
  store.setReminder(stale.id, iso(T0 + 3 * MIN));
  h.scheduler.learn("p1", OWNER);
  await h.scheduler.refresh("p1");
  store.completeCommitment(done.id);
  store.setReminder(cleared.id, null);
  await h.scheduler.refresh("p1");
  store.completeCommitment(stale.id); // no refresh: the index still points at it
  h.clock.t = T0 + 10 * MIN;
  await h.kit.fire();
  assert.equal(h.delivered.length, 0);
  assert.equal(h.kit.armed(), undefined);
});

test("late delivery within 6 h; beyond that it is recorded missed and nothing is sent", async () => {
  const h = schedulerHarness();
  const store = h.storeOf("p1");
  const within = store.createCommitment({ title: "Within" });
  const beyond = store.createCommitment({ title: "Beyond" });
  store.setReminder(within.id, iso(T0 + 4 * HOUR));
  store.setReminder(beyond.id, iso(T0 + HOUR));
  h.scheduler.learn("p1", OWNER);
  await h.scheduler.refresh("p1"); // earliest is `beyond`
  h.clock.t = T0 + 7 * HOUR + MIN; // server was down: beyond is 6 h 1 min late, within is 3 h late
  await h.kit.fire();
  assert.equal(store.getCommitment(beyond.id)!.reminder!.state, "missed");
  assert.equal(store.getCommitment(within.id)!.reminder!.state, "delivered");
  assert.deepEqual(h.delivered.map((item) => item.notice.title), ["Within"]);
});

test("a rejected deliver stays pending and retries after 1, 5, 15 and then every 30 minutes", async () => {
  const h = schedulerHarness();
  const store = h.storeOf("p1");
  const task = store.createCommitment({ title: "Retry me" });
  store.setReminder(task.id, iso(T0 + MIN));
  h.scheduler.learn("p1", OWNER);
  await h.scheduler.refresh("p1");
  h.failures.deliver = 5;
  h.clock.t = T0 + MIN;
  const waits: number[] = [];
  for (let i = 0; i < 5; i++) {
    await h.kit.fire();
    assert.equal(store.getCommitment(task.id)!.reminder!.state, "pending");
    const armed = h.kit.armed()!;
    waits.push(armed.ms / MIN);
    h.clock.t += armed.ms;
  }
  assert.deepEqual(waits, [1, 5, 15, 30, 30]);
  await h.kit.fire(); // the service is back
  assert.equal(h.delivered.length, 1);
  assert.equal(store.getCommitment(task.id)!.reminder!.state, "delivered");
});

test("an absent notice service leaves it pending and retries with backoff", async () => {
  const h = schedulerHarness({ notices: undefined });
  const store = h.storeOf("p1");
  const task = store.createCommitment({ title: "No service" });
  store.setReminder(task.id, iso(T0 + MIN));
  h.scheduler.learn("p1", OWNER);
  await h.scheduler.refresh("p1");
  h.clock.t = T0 + MIN;
  await h.kit.fire();
  assert.equal(store.getCommitment(task.id)!.reminder!.state, "pending");
  assert.equal(h.kit.armed()!.ms, MIN);
});

test("one timeout never exceeds 6 h and re-arms without delivering early", async () => {
  const h = schedulerHarness();
  const store = h.storeOf("p1");
  const task = store.createCommitment({ title: "Far away" });
  store.setReminder(task.id, iso(T0 + 20 * HOUR));
  h.scheduler.learn("p1", OWNER);
  await h.scheduler.refresh("p1");
  assert.equal(h.kit.armed()!.ms, REMINDER_TIMER_CAP_MS);
  h.clock.t = T0 + 6 * HOUR;
  await h.kit.fire();
  assert.equal(h.delivered.length, 0);
  assert.equal(h.kit.armed()!.ms, 6 * HOUR);
});

test("dispose clears the timer and the index", async () => {
  const h = schedulerHarness();
  const store = h.storeOf("p1");
  const task = store.createCommitment({ title: "x" });
  store.setReminder(task.id, iso(T0 + HOUR));
  h.scheduler.learn("p1", OWNER);
  await h.scheduler.refresh("p1");
  const armed = h.kit.armed()!;
  h.scheduler.dispose();
  assert.equal(armed.cancelled, true);
  await h.scheduler.refresh("p1");
  assert.equal(h.kit.armed(), undefined);
});

test("startup walk: skips entries without an owner, tolerates a broken store, drops a vanished project without opening it", async () => {
  let listed: Array<{ id: string; spaceId: string; ownerUserId?: string }> = [
    { id: "ownerless", spaceId: "space-a" },
    { id: "broken", spaceId: "space-a", ownerUserId: "alice" },
    { id: "ok", spaceId: "space-a", ownerUserId: "alice" },
  ];
  const h = schedulerHarness({ projects: () => listed });
  h.brokenStores.add("broken");
  const store = h.storeOf("ok");
  const task = store.createCommitment({ title: "Walked" });
  store.setReminder(task.id, iso(T0 + HOUR));
  await h.scheduler.start();
  assert.deepEqual(h.storeCalls, ["broken", "ok"]);
  assert.deepEqual(h.logs, ["Coach reminders: could not read project broken"]);
  assert.equal(h.kit.armed()!.ms, HOUR);

  listed = [];
  h.storeCalls.length = 0;
  h.clock.t = T0 + HOUR;
  await h.kit.fire();
  assert.deepEqual(h.storeCalls, [], "the vanished project's store is not opened");
  assert.equal(h.delivered.length, 0);
  assert.equal(h.kit.armed(), undefined);
});

// ── through the package: route, tool, isolation, teardown ─────────────────

const space = (root: string, userId: string): SpaceContext => ({
  spaceId: "space-a", spaceSlug: "space-a", userId, role: "member", deployment: "local-trusted", storageDir: root,
});

function packageHarness() {
  const root = tempDir(join(tmpdir(), "polyth-coach-pkg-"));
  const clock = { t: Date.now() };
  const kit = timerKit();
  const registry = createCapabilityContributionRegistry();
  const services = new Map<string, unknown>();
  services.set(serverServiceKey("harness.capabilities").id, registry);
  const sent: Array<{ account: unknown; notice: Record<string, unknown> }> = [];
  services.set(SERVER_VOICE_NOTICES.id, {
    deliver: async (account: unknown, notice: Record<string, unknown>) => { sent.push({ account, notice }); },
  } as ReminderNotices);
  // alice's private Coach project; bob has his own and cannot see alice's.
  const projects: Project[] = [coachRow("coach-alice", "space-a", "Alice Coach"), coachRow("coach-bob", "space-a", "Bob Coach")];
  const owners: Record<string, string> = { "coach-alice": "alice", "coach-bob": "bob" };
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
      projects: { get: async (id: string) => projects.find((project) => project.id === id && owners[id] === ctx.userId) },
      sessions: {},
    }),
    personSpaceContext: (userId: string) => space(root, userId),
    events: { append: async () => ({ seq: 1 }) },
    projectTemplates: {
      register: () => () => undefined,
      projects: () => projects.map((project) => ({ id: project.id, spaceId: "space-a", ownerUserId: owners[project.id]! })),
    },
  };
  const pkg = registerPackage(host as unknown as Parameters<typeof registerPackage>[0], {
    now: () => clock.t,
    setTimer: kit.setTimer.bind(kit),
  });
  const call = async (userId: string, path: string, method: string, body: Record<string, unknown>): Promise<unknown> => {
    let answer: unknown;
    const url = new URL(`http://local${path}`);
    if (method === "GET") url.searchParams.set("projectId", String(body.projectId ?? ""));
    const request = {
      req: {} as never, res: {} as never, path, method, url,
      ingress: { kind: "internal", serviceId: "test" },
      principal: { kind: "internal-service", serviceId: "test" },
      space: space(root, userId),
      requireCapability: () => {},
      body: async () => body,
      json: (_code: number, value: unknown) => { answer = value; },
    } as unknown as RouteRequest;
    assert.equal(await pkg.routes!(request), true);
    return answer;
  };
  const tool = (name: string, projectId: string) => {
    const item = registry.resolve({ sessionId: "s", spaceId: "space-a", projectId, cwd: "/tmp" })
      .find((entry) => entry.kind === "tool" && entry.name === name)!;
    return { item, run: (value: JsonObject, actorUserId = "alice") =>
      registry.executor(item.id)!(value, { sessionId: "s", spaceId: "space-a", projectId, cwd: "/tmp", actorUserId }) };
  };
  return { root, clock, kit, pkg, sent, call, tool, registry };
}

test("route and tool set, clear and deliver a reminder only to the project's owner", async () => {
  const h = packageHarness();
  await h.pkg.onEnable?.();
  const created = await h.call("alice", "/api/personal-coach/commitments", "POST", { projectId: "coach-alice", title: "Water plants", plannedFor: h.clock.t + 3 * HOUR }) as { id: string };
  const at = iso(h.clock.t + 10 * MIN);
  const set = await h.call("alice", `/api/personal-coach/commitments/${created.id}/reminder`, "PUT", { projectId: "coach-alice", at }) as { reminder: unknown };
  assert.deepEqual(set.reminder, { at, state: "pending" });
  assert.equal(h.kit.armed()!.ms, 10 * MIN);

  // The tool sets a later one (replacing), and a bad value is refused.
  const setTool = h.tool("coach_set_reminder", "coach-alice");
  assert.equal(setTool.item.kind === "tool" && setTool.item.mutating, true);
  const later = iso(h.clock.t + 20 * MIN);
  const viaTool = JSON.parse((await setTool.run({ commitmentId: created.id, at: later })).output) as { reminder: unknown };
  assert.deepEqual(viaTool.reminder, { at: later, state: "pending" });
  await assert.rejects(setTool.run({ commitmentId: created.id, at: "soon" }), { code: "invalid-input" });
  assert.equal(h.kit.armed()!.ms, 20 * MIN);

  h.clock.t += 20 * MIN;
  await h.kit.fire();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0]!.account, { userId: "alice", spaceId: "space-a" });
  assert.deepEqual(h.sent[0]!.notice, {
    key: `personal-coach:reminder:coach-alice:${created.id}:${later}`,
    title: "Water plants",
    body: "Coach · Alice Coach",
    projectId: "coach-alice",
  });
  await h.pkg.onDisable?.();
});

test("a foreign or non-coach project gets the common not-found from the route and the tool", async () => {
  const h = packageHarness();
  await h.pkg.onEnable?.();
  const mine = await h.call("alice", "/api/personal-coach/commitments", "POST", { projectId: "coach-alice", title: "Mine" }) as { id: string };
  const attempts: Array<unknown> = [];
  for (const projectId of ["coach-alice", "plain-project", "does-not-exist"]) {
    attempts.push(await h.call("bob", `/api/personal-coach/commitments/${mine.id}/reminder`, "PUT", { projectId, at: iso(h.clock.t + HOUR) }).then(() => "answered", (cause: { code?: string; message?: string }) => `${cause.code}:${cause.message}`));
  }
  assert.deepEqual(attempts, Array(3).fill("not-found:Coach project not found"));
  // Bob's tool on alice's project is refused too, and nothing was armed for her task.
  await assert.rejects(h.tool("coach_set_reminder", "coach-alice").run({ commitmentId: mine.id, at: iso(h.clock.t + HOUR) }, "bob"));
  assert.equal(h.kit.armed(), undefined);
  assert.equal((await h.call("alice", "/api/personal-coach/home", "GET", { projectId: "coach-alice" }) as { projectName?: string }).projectName, "Alice Coach");
  await h.pkg.onDisable?.();
});

test("reschedule and complete through the routes, then teardown keep the one timer honest", async () => {
  const h = packageHarness();
  await h.pkg.onEnable?.();
  const task = await h.call("alice", "/api/personal-coach/commitments", "POST", { projectId: "coach-alice", title: "Stretch", plannedFor: h.clock.t + 2 * HOUR }) as { id: string };
  await h.call("alice", `/api/personal-coach/commitments/${task.id}/reminder`, "PUT", { projectId: "coach-alice", at: iso(h.clock.t + HOUR) });
  const moved = await h.call("alice", `/api/personal-coach/commitments/${task.id}/reschedule`, "POST", { projectId: "coach-alice", plannedFor: h.clock.t + 4 * HOUR }) as { reminder: { at: string } };
  assert.equal(moved.reminder.at, iso(h.clock.t + 3 * HOUR));
  assert.equal(h.kit.armed()!.ms, 3 * HOUR);
  await h.call("alice", `/api/personal-coach/commitments/${task.id}/complete`, "POST", { projectId: "coach-alice" });
  assert.equal(h.kit.armed(), undefined);

  await assert.rejects(
    h.call("alice", `/api/personal-coach/commitments/${task.id}/reminder`, "PUT", { projectId: "coach-alice", at: iso(h.clock.t + HOUR) }),
    { code: "conflict" },
  );

  const other = await h.call("alice", "/api/personal-coach/commitments", "POST", { projectId: "coach-alice", title: "Other" }) as { id: string };
  await h.call("alice", `/api/personal-coach/commitments/${other.id}/reminder`, "PUT", { projectId: "coach-alice", at: iso(h.clock.t + HOUR) });
  const live = h.kit.armed()!;
  await h.pkg.onDisable?.();
  assert.equal(live.cancelled, true, "disable clears the timer");
});

const NIGHT = { startMinute: 22 * 60, endMinute: 7 * 60 };

test("quiet hours: a notice inside them waits for their end, re-armed rather than polled, and lateness counts from the end", async () => {
  const h = schedulerHarness();
  const store = h.storeOf("p1");
  store.setReminderPrefs({ quietHours: NIGHT });
  const at = T0 + 14.5 * HOUR; // 23:30 UTC
  const task = store.createCommitment({ title: "Night" });
  store.setReminder(task.id, iso(at));
  h.scheduler.learn("p1", OWNER);
  await h.scheduler.refresh("p1");
  h.clock.t = at;
  await h.kit.fire();
  assert.equal(h.delivered.length, 0, "held by quiet hours");
  assert.equal(store.getCommitment(task.id)!.reminder!.state, "pending");
  // 7.5 h to the end, capped like any other wait: a real delay, not a zero-delay loop.
  assert.equal(h.kit.armed()!.ms, REMINDER_TIMER_CAP_MS);
  const timersBefore = h.kit.timers.length;
  h.clock.t = Date.parse("2030-01-02T07:00:00.000Z"); // 7.5 h after the moment: past the 6 h limit unless measured from the end
  await h.kit.fire();
  assert.equal(h.delivered.length, 1);
  assert.equal(store.getCommitment(task.id)!.reminder!.state, "delivered");
  assert.ok(h.kit.timers.length - timersBefore <= 1);
});

test("quiet hours set after the reminder was indexed apply on the next refresh; outside them nothing moves", async () => {
  const h = schedulerHarness();
  const store = h.storeOf("p1");
  const task = store.createCommitment({ title: "Day" });
  store.setReminder(task.id, iso(T0 + 10 * MIN)); // 09:10 UTC
  h.scheduler.learn("p1", OWNER);
  store.setReminderPrefs({ quietHours: NIGHT });
  await h.scheduler.refresh("p1");
  h.clock.t = T0 + 10 * MIN;
  await h.kit.fire();
  assert.equal(h.delivered.length, 1, "09:10 is outside 22:00–07:00");
});

test("master switch off: a reminder whose moment passes is recorded missed, with no notice", async () => {
  const h = schedulerHarness();
  const store = h.storeOf("p1");
  store.setReminderPrefs({ enabled: false });
  const task = store.createCommitment({ title: "Off" });
  store.setReminder(task.id, iso(T0 + 10 * MIN));
  h.scheduler.learn("p1", OWNER);
  await h.scheduler.refresh("p1");
  h.clock.t = T0 + 10 * MIN;
  await h.kit.fire();
  assert.equal(h.delivered.length, 0);
  assert.equal(store.getCommitment(task.id)!.reminder!.state, "missed");
  assert.equal(h.kit.armed(), undefined);
});

test("quietDeliveryAt follows the profile zone across DST days", () => {
  const ny = "America/New_York";
  // 2027-03-13 23:30 EST, the night the clocks go forward: the end is 07:00 EDT (11:00Z), not 07:00 EST.
  assert.equal(quietDeliveryAt(Date.parse("2027-03-14T04:30:00Z"), ny, NIGHT), Date.parse("2027-03-14T11:00:00Z"));
  // 2027-11-06 23:30 EDT, the night the clocks go back: the end is 07:00 EST (12:00Z).
  assert.equal(quietDeliveryAt(Date.parse("2027-11-07T03:30:00Z"), ny, NIGHT), Date.parse("2027-11-07T12:00:00Z"));
  // After midnight, still inside: same local day's end.
  assert.equal(quietDeliveryAt(Date.parse("2027-03-14T08:00:00Z"), ny, NIGHT), Date.parse("2027-03-14T11:00:00Z"));
  // Outside, or no quiet hours: unchanged. A non-wrapping window works too.
  assert.equal(quietDeliveryAt(Date.parse("2027-03-14T15:00:00Z"), ny, NIGHT), Date.parse("2027-03-14T15:00:00Z"));
  assert.equal(quietDeliveryAt(1_000, ny, null), 1_000);
  assert.equal(quietDeliveryAt(Date.parse("2030-01-01T13:30:00Z"), "UTC", { startMinute: 13 * 60, endMinute: 15 * 60 }), Date.parse("2030-01-01T15:00:00Z"));
});

test("the task notice body names the project, and is just \"Coach\" when the name is missing or is Coach", async () => {
  const { taskNoticeBody } = await import("../src/taskReminders.ts");
  assert.equal(taskNoticeBody("Morning"), "Coach · Morning");
  assert.equal(taskNoticeBody("  Morning "), "Coach · Morning");
  assert.equal(taskNoticeBody("Coach"), "Coach");
  assert.equal(taskNoticeBody(" coach "), "Coach");
  assert.equal(taskNoticeBody(undefined), "Coach");
  assert.equal(taskNoticeBody(""), "Coach");
});
