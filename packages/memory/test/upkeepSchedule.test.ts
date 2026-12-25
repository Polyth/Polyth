import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { SpaceContext } from "@polyth/contracts";
import { MEMORY_UPKEEP_DEFAULTS, type MemoryLayerGrant, type MemoryUpkeepSettings } from "../src/contracts.ts";
import { agentUpkeepScope, createMemoryStore, personalUpkeepScope, type MemoryScope, type MemoryStore, type MemoryWriteOptions } from "../src/store.ts";
import { createUpkeepController, thresholdDue, upkeepRoutes } from "../src/upkeepService.ts";
import { nextScheduledRun, zonedClock } from "../src/upkeepSchedule.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const zero = () => 0;
const schedule = (over: Partial<MemoryUpkeepSettings>): MemoryUpkeepSettings => ({ ...MEMORY_UPKEEP_DEFAULTS, ...over });

test("interval: N hours after the last run, due now when overdue, jitter bounded", () => {
  const settings = schedule({ cadence: "interval", everyHours: 6 });
  const at = Date.UTC(2026, 5, 10, 12);
  assert.equal(nextScheduledRun(settings, at, at, zero), at + 6 * HOUR);
  assert.equal(nextScheduledRun(settings, at, at - 9 * HOUR, zero), at, "overdue: due at once");
  assert.equal(nextScheduledRun(settings, at, undefined, zero), at, "never ran: due at once");
  assert.equal(nextScheduledRun(settings, at, at, () => 0.999) - (at + 6 * HOUR) < 30 * 60 * 1000, true);
  assert.equal(nextScheduledRun(schedule({ everyHours: 1 }), at, at, () => 0.999) - (at + HOUR) <= HOUR / 12, true, "an hourly run jitters by minutes, not half an hour");
});

test("daily and weekly: the chosen hour on the chooser's clock", () => {
  const from = Date.UTC(2026, 5, 10, 12); // Wednesday
  // Kyiv is UTC+3 in June: 03:00 there is midnight UTC.
  assert.equal(nextScheduledRun(schedule({ cadence: "daily", hour: 3, timeZone: "Europe/Kyiv" }), from, undefined, zero), Date.UTC(2026, 5, 11, 0));
  // Monday 09:00 in New York (UTC-4 in June).
  assert.equal(nextScheduledRun(schedule({ cadence: "weekly", weekday: 1, hour: 9, timeZone: "America/New_York" }), from, undefined, zero), Date.UTC(2026, 5, 15, 13));
  // A zone 5:45 off UTC still has a 06:00.
  assert.equal(nextScheduledRun(schedule({ cadence: "daily", hour: 6, timeZone: "Asia/Kathmandu" }), from, undefined, zero), Date.UTC(2026, 5, 11, 0, 15));
  const next = nextScheduledRun(schedule({ cadence: "daily", hour: 3, timeZone: "Europe/Kyiv" }), from, undefined, () => 0.999);
  assert.equal(zonedClock(next, "Europe/Kyiv").hour, 3, "jitter stays inside the chosen hour");
});

test("a fixed-time run never runs twice in one night, even when clocks go back", () => {
  const daily = schedule({ cadence: "daily", hour: 3, timeZone: "Europe/Kyiv" });
  // 25 Oct 2026: Kyiv's 03:00 comes twice, at 00:00Z (summer time) and 01:00Z.
  const first = Date.UTC(2026, 9, 25, 0, 5);
  const next = nextScheduledRun(daily, first, first, zero);
  assert.equal(next, Date.UTC(2026, 9, 26, 1), "the repeated 03:00 is skipped; the next is the following night (UTC+2)");
  // A manual run just before the hour does not make the scheduled one run right after it.
  const manual = Date.UTC(2026, 5, 10, 23, 50); // 02:50 in Kyiv
  assert.equal(nextScheduledRun(daily, manual, manual, zero), Date.UTC(2026, 5, 12, 0));
});

test("thresholdDue: over a limit, an hour after the last run, and only for growth", () => {
  const limits = { maxNotes: 100, maxKib: 0 };
  const at = Date.UTC(2026, 5, 10);
  assert.equal(thresholdDue(limits, { notes: 100, bytes: 0 }, undefined, at), false, "at the limit is not over it");
  assert.equal(thresholdDue(limits, { notes: 101, bytes: 0 }, undefined, at), true);
  const last = { finishedAt: at - 30 * 60 * 1000, usage: { before: { notes: 140, bytes: 0 }, after: { notes: 120, bytes: 0 } } };
  assert.equal(thresholdDue(limits, { notes: 130, bytes: 0 }, last, at), false, "too soon after the last run");
  const older = { ...last, finishedAt: at - 2 * HOUR };
  assert.equal(thresholdDue(limits, { notes: 120, bytes: 0 }, older, at), false, "what upkeep could not tidy does not make it run again");
  assert.equal(thresholdDue(limits, { notes: 121, bytes: 0 }, older, at), true);
  assert.equal(thresholdDue({ maxNotes: 0, maxKib: 1 }, { notes: 1, bytes: 1025 }, undefined, at), true, "size counts in KiB");
  assert.equal(thresholdDue({ maxNotes: 0, maxKib: 0 }, { notes: 10_000, bytes: 1e9 }, undefined, at), false, "no limit, no threshold run");
});

// ---- controller ------------------------------------------------------------

const space: SpaceContext = { spaceId: "space-s", spaceSlug: "space-s", userId: "person-1", role: "owner", deployment: "local-trusted", storageDir: "/nonexistent" };
const scope: MemoryScope = { spaceId: space.spaceId, projectId: "project-s", principalId: space.userId };
const agent: MemoryWriteOptions = { authoredBy: { kind: "agent", sessionId: "session-1" } };

const harness = (extraProjects: Array<Record<string, unknown>> = []) => {
  const clock = { at: Date.UTC(2026, 5, 10, 12) };
  const db = new DatabaseSync(":memory:");
  const store: MemoryStore = createMemoryStore(db, space.spaceId, () => clock.at);
  const policy = store.getPolicy(scope);
  store.updatePolicy(scope, { projectId: scope.projectId, expectedSettingsRevision: policy.settingsRevision, patch: { mode: "auto" } });
  const projects = [{ id: scope.projectId, spaceId: space.spaceId, path: "/nonexistent", name: "Schedule" }, ...extraProjects];
  const host = {
    forSpace: () => ({ projects: { get: async (id: string) => projects.find((project) => project.id === id), list: async () => projects } }),
    projects: { list: async () => projects },
    systemSpaceContext: () => ({ ...space, userId: "system" }),
    smallModel: () => undefined,
  } as never;
  const controller = createUpkeepController(host, {
    scope: async (_space, projectId) => ({ store, scope: { ...scope, projectId } }),
    spaceStore: async () => store,
  }, () => clock.at);
  const save = (title: string, body: string, options: MemoryWriteOptions = agent, at: MemoryScope = scope) =>
    store.create(at, { projectId: at.projectId, title, body, lifecycle: "active", userLocked: true, sources: [{ kind: "session", sessionId: "session-1" }] }, options).memoryId!;
  return { clock, db, store, controller, save, close() { store.close(); db.close(); } };
};

test("changing the schedule moves the next run at once; a run reschedules by the cadence", async () => {
  const h = harness();
  try {
    let view = await h.controller.view(space, scope.projectId);
    assert.equal(view.settings.cadence, "interval");
    assert.equal(view.settings.everyHours, 24);
    view = await h.controller.update(space, scope.projectId, view.revision, { ownRules: true, cadence: "daily", hour: 3, timeZone: "Europe/Kyiv" });
    assert.equal(zonedClock(view.nextRunAt!, "Europe/Kyiv").hour, 3);
    assert.equal(view.nextRunAt! - Date.UTC(2026, 5, 11, 0) < 15 * 60 * 1000 && view.nextRunAt! >= Date.UTC(2026, 5, 11, 0), true);
    await assert.rejects(h.controller.update(space, scope.projectId, view.revision, { timeZone: "Mars/Olympus" }), /timeZone/);
    await assert.rejects(h.controller.update(space, scope.projectId, view.revision, { cadence: "hourly" as never }), /cadence/);
    await assert.rejects(h.controller.update(space, scope.projectId, view.revision, { everyHours: 0 }), /everyHours/);

    assert.equal(await h.controller.tick(), 0, "not due yet");
    h.clock.at = view.nextRunAt! + 1;
    assert.equal(await h.controller.tick(), 1);
    view = await h.controller.view(space, scope.projectId);
    assert.equal(view.lastRun?.trigger, "schedule");
    assert.equal(view.nextRunAt! - h.clock.at > 23 * HOUR, true, "next night");

    view = await h.controller.update(space, scope.projectId, view.revision, { enabled: false });
    h.clock.at += 3 * DAY;
    assert.equal(await h.controller.tick(), 0, "off: no scheduled run");
  } finally { h.close(); }
});

test("a threshold run starts when notes outgrow the limit, and not again for what it could not tidy", async () => {
  const h = harness();
  try {
    let view = await h.controller.view(space, scope.projectId);
    view = await h.controller.update(space, scope.projectId, view.revision, { ownRules: true, enabled: false, maxNotes: 3 });
    for (let index = 0; index < 4; index++) h.save(`Distinct fact ${index}`, `Fact number ${index} about a different subsystem entirely: ${"alpha beta gamma delta".split(" ")[index]}.`);
    assert.equal(view.usage?.notes, 0);
    assert.equal(await h.controller.tick(), 1, "four notes, limit three: runs although the schedule is off");
    view = await h.controller.view(space, scope.projectId);
    assert.equal(view.lastRun?.trigger, "threshold");
    assert.deepEqual(view.lastRun?.usage?.before, view.lastRun?.usage?.after, "nothing to tidy");
    assert.equal(view.usage?.notes, 4);
    assert.equal(view.usage!.bytes > 0, true);

    h.clock.at += 2 * HOUR;
    assert.equal(await h.controller.tick(), 0, "still over the limit, but nothing grew");
    h.save("Fifth fact", "Another unrelated fact about the release pipeline and its signing keys.");
    assert.equal(await h.controller.tick(), 1, "it grew: runs again");
    h.save("Sixth fact", "Yet another unrelated fact about the documentation build and its links.");
    assert.equal(await h.controller.tick(), 0, "at most once an hour");
  } finally { h.close(); }
});

test("projects follow the Space's rules until they take their own; a rules change moves their next run at once", async () => {
  const h = harness([
    { id: "project-own", spaceId: space.spaceId, path: "/nonexistent", name: "Own" },
    { id: "project-new", spaceId: space.spaceId, path: "/nonexistent", name: "New" },
  ]);
  try {
    let follower = await h.controller.view(space, scope.projectId);
    assert.equal(follower.ownRules, false);
    let own = await h.controller.view(space, "project-own");
    own = await h.controller.update(space, "project-own", own.revision, { ownRules: true, cadence: "interval", everyHours: 6 });
    assert.equal(own.ownRules, true);
    // Turning a model pass on is the project's own choice, even on the Space's rules.
    follower = await h.controller.update(space, scope.projectId, follower.revision, { modelReview: true, everyHours: 1 });
    assert.equal(follower.settings.modelReview, true);
    assert.equal(follower.settings.everyHours, 24, "a following project's schedule is the Space's");

    let rules = await h.controller.defaults(space);
    assert.deepEqual(rules.settings, { ...MEMORY_UPKEEP_DEFAULTS });
    rules = await h.controller.updateDefaults(space, rules.revision, { cadence: "weekly", weekday: 0, hour: 22, timeZone: "Europe/Kyiv", maxNotes: 500, modelReview: true });
    assert.equal(rules.settings.modelReview, false, "the Space's rules never send notes to a model");
    await assert.rejects(h.controller.updateDefaults(space, "1", { maxNotes: 250 }), (cause: { code?: string }) => cause.code === "conflict");

    follower = await h.controller.view(space, scope.projectId);
    assert.deepEqual([follower.settings.cadence, follower.settings.maxNotes, follower.settings.modelReview], ["weekly", 500, true]);
    assert.deepEqual([zonedClock(follower.nextRunAt!, "Europe/Kyiv").weekday, zonedClock(follower.nextRunAt!, "Europe/Kyiv").hour], [0, 22], "moved to Sunday 22:00 at once");
    own = await h.controller.view(space, "project-own");
    assert.deepEqual([own.settings.cadence, own.settings.everyHours, own.settings.maxNotes], ["interval", 6, 0], "own rules stay");
    const fresh = await h.controller.view(space, "project-new");
    assert.deepEqual([fresh.ownRules, fresh.settings.cadence, fresh.settings.modelReview], [false, "weekly", false], "a new project follows, model off");
    assert.equal(zonedClock(fresh.nextRunAt!, "Europe/Kyiv").hour, 22, "a fixed time keeps its time from the first run");

    // Own rules start from the Space's as they stand; going back follows them again.
    let other = await h.controller.update(space, "project-new", fresh.revision, { ownRules: true });
    assert.deepEqual([other.settings.cadence, other.settings.maxNotes], ["weekly", 500]);
    other = await h.controller.update(space, "project-new", other.revision, { maxNotes: 100 });
    other = await h.controller.update(space, "project-new", other.revision, { ownRules: false });
    assert.equal(other.settings.maxNotes, 500);

    const overview = await h.controller.overview(space);
    assert.deepEqual(overview.projects.map((project) => [project.projectId, project.ownRules]).sort(), [["project-new", false], ["project-own", true], ["project-s", false]]);
  } finally { h.close(); }
});

test("a project someone gave its own schedule keeps it when projects start following the Space's rules", () => {
  const h = harness();
  try {
    const put = (projectId: string, revision: number, settings: Record<string, unknown>) => h.db.prepare("INSERT INTO memory_upkeep(space_id, project_id, settings, revision, tracking_since) VALUES(?,?,?,?,?)")
      .run(space.spaceId, projectId, JSON.stringify({ ...MEMORY_UPKEEP_DEFAULTS, ...settings }), revision, h.clock.at);
    put("project-untouched", 1, {});
    put("project-model-only", 3, { modelReview: true });
    put("project-weekly", 2, { cadence: "weekly" });
    h.db.exec("ALTER TABLE memory_upkeep DROP COLUMN own_rules");
    const again = createMemoryStore(h.db, space.spaceId, () => h.clock.at);
    try {
      const own = (projectId: string) => again.upkeepState({ ...scope, projectId }).ownRules;
      assert.deepEqual([own("project-untouched"), own("project-model-only"), own("project-weekly")], [false, false, true]);
      assert.equal(again.upkeepState({ ...scope, projectId: "project-model-only" }).settings.modelReview, true, "model passes stay the project's");
    } finally { again.close(); }
  } finally { h.close(); }
});

test("overview lists the projects the caller can open, not sub-projects or the people room", async () => {
  const h = harness([
    { id: "project-child", spaceId: space.spaceId, path: "/nonexistent", name: "Child", parentProjectId: scope.projectId },
    { id: "people-room", spaceId: space.spaceId, path: "/nonexistent/room.json", name: "People", people: true },
  ]);
  try {
    h.save("A fact", "Something durable about the build that agents keep needing.");
    const overview = await h.controller.overview(space);
    assert.deepEqual(overview.projects.map((project) => project.projectId), [scope.projectId]);
    assert.equal(overview.projects[0]!.usage.notes, 1);
    assert.equal(overview.projects[0]!.name, "Schedule");
  } finally { h.close(); }
});

// ---- a person's own notes --------------------------------------------------

const mine = (userId: string, projectId?: string): MemoryLayerGrant => ({ layer: "person", userId, ...(projectId ? { projectId } : {}) });
const withLayers = (...layers: MemoryLayerGrant[]): MemoryScope => ({ ...scope, layers: [{ layer: "project" }, ...layers] });

test("personal upkeep: off until included, the Space's rules without model or file checks, the person's own notes only", async () => {
  const h = harness();
  try {
    const body = "Serve the docs preview from port 4310 so it never clashes with the web dev server.";
    const here = withLayers(mine("person-1", scope.projectId), mine("person-1"));
    const a = h.save("Docs preview port", body, { ...agent, placement: mine("person-1", scope.projectId) }, here);
    const b = h.save("Docs preview port", `${body} `, { ...agent, placement: mine("person-1", scope.projectId) }, here);
    // The same words bound to another project are recalled there: kept.
    const elsewhere = withLayers(mine("person-1", "project-other"));
    const c = h.save("Docs preview port", body, { ...agent, placement: mine("person-1", "project-other") }, { ...elsewhere, projectId: "project-other" });
    // Someone else's twin and the project's twin are not this person's to tidy.
    const theirs = withLayers(mine("person-2", scope.projectId));
    const d = h.save("Docs preview port", body, { ...agent, placement: mine("person-2", scope.projectId) }, { ...theirs, principalId: "person-2" });
    const e = h.save("Docs preview port", body);
    const f = h.save("Docs preview port", `${body}!`);

    let view = await h.controller.personalView(space);
    assert.deepEqual([view.included, view.settings.enabled, view.settings.maxNotes], [false, false, 0], "nothing runs until the person includes them");
    assert.equal(view.usage?.notes, 3);
    view = await h.controller.personalUpdate(space, view.revision, { included: true, modelReview: true, modelConsolidation: true, checkFileReferences: true, everyHours: 2 });
    assert.deepEqual([view.included, view.settings.enabled, view.settings.everyHours], [true, true, 24], "the Space's rules, whatever else the patch says");
    assert.deepEqual([view.settings.modelReview, view.settings.modelConsolidation, view.settings.checkFileReferences], [false, false, false], "model passes and file checks never run on personal notes");

    const report = await h.controller.personalRun(space);
    assert.equal(report.merged, 1);
    const lifecycle = (id: string, at: MemoryScope) => h.store.get(at, id)?.lifecycle;
    assert.deepEqual([lifecycle(a, here), lifecycle(b, here)].sort(), ["active", "superseded"]);
    assert.equal(lifecycle(c, { ...elsewhere, projectId: "project-other" }), "active");
    assert.equal(lifecycle(d, { ...theirs, principalId: "person-2" }), "active");
    assert.deepEqual([lifecycle(e, scope), lifecycle(f, scope)], ["active", "active"], "the project's notes are the project's upkeep");

    view = await h.controller.personalUndo(space, report.runId);
    assert.equal(view.lastRun?.undone?.reverted, 1);
    assert.deepEqual([lifecycle(a, here), lifecycle(b, here)], ["active", "active"]);
    assert.equal(h.store.personalUpkeepOwners().join(), "person-1");
  } finally { h.close(); }
});

test("the scheduler runs a person's upkeep when it is due", async () => {
  const h = harness();
  try {
    let view = await h.controller.personalView(space);
    assert.equal(await h.controller.tick(), 0, "off: never scheduled");
    const rules = await h.controller.defaults(space);
    await h.controller.updateDefaults(space, rules.revision, { everyHours: 12 });
    view = await h.controller.personalUpdate(space, view.revision, { included: true });
    assert.equal(await h.controller.tick(), 2, "neither ever ran: the project on the new schedule and the person once included are due at once");
    view = await h.controller.personalView(space);
    assert.equal(view.lastRun?.trigger, "schedule");
    h.clock.at += 13 * HOUR;
    await h.controller.tick(); // the project's first run is due by now as well
    assert.equal((await h.controller.personalView(space)).lastRun?.finishedAt, h.clock.at, "twelve hours on, again");
  } finally { h.close(); }
});

test("a personal upkeep scope reaches no one else's notes", () => {
  const h = harness();
  try {
    const forged: MemoryScope = { ...personalUpkeepScope(space.spaceId, "person-2"), principalId: "person-1" };
    assert.throws(() => h.store.upkeepState(forged), (cause: { code?: string }) => cause.code === "forbidden");
    const wider: MemoryScope = { ...personalUpkeepScope(space.spaceId, "person-1"), layers: [{ layer: "project" }, mine("person-1")] };
    assert.throws(() => h.store.upkeepRecords(wider), (cause: { code?: string }) => cause.code === "forbidden");
    assert.throws(() => h.store.upkeepState({ ...scope, projectId: "@defaults" }), (cause: { code?: string }) => cause.code === "forbidden");
  } finally { h.close(); }
});

test("routes: personal upkeep is the caller's own, and only members change it", async () => {
  const h = harness();
  try {
    const routes = upkeepRoutes(h.controller);
    const call = async (method: string, path: string, body: Record<string, unknown>, who: Partial<SpaceContext> = {}) => {
      let sent: unknown;
      const handled = await routes({
        method, path, url: new URL(`http://polyth.test${path}`), space: { ...space, ...who },
        body: async () => body, json: (_status: number, value: unknown) => { sent = value; },
      } as never);
      return { handled, sent: sent as { settings: MemoryUpkeepSettings; revision: string; included?: boolean } };
    };
    const first = await call("GET", "/api/memory/upkeep/personal", {}, { userId: "person-2" });
    assert.equal(first.handled, true);
    // A body naming someone else changes nothing about whose notes these are.
    const changed = await call("PUT", "/api/memory/upkeep/personal", { expectedRevision: first.sent.revision, patch: { included: true }, userId: "person-1" }, { userId: "person-2" });
    assert.equal(changed.sent.included, true);
    assert.equal((await h.controller.personalView(space)).included, false, "person-1's stays off");
    await assert.rejects(call("PUT", "/api/memory/upkeep/personal", { expectedRevision: changed.sent.revision, patch: { included: false } }, { userId: "person-2", role: "viewer" }), /member/);
    await assert.rejects(call("PUT", "/api/memory/upkeep/defaults", { expectedRevision: "1", patch: {} }, { role: "viewer" }), /member/);
    const overview = await call("GET", "/api/memory/upkeep/overview", {});
    assert.equal((overview.sent as unknown as { projects: unknown[] }).projects.length, 1);
  } finally { h.close(); }
});

test("the controller tidies each agent's own layer, under the project it writes from", async () => {
  const h = harness();
  try {
    const of = (agentId: string): MemoryScope => ({ ...scope, layers: [{ layer: "agent", agentId }] });
    const keep = (agentId: string, title: string, lifecycle: "active" | "candidate" = "active") =>
      h.store.create(of(agentId), { projectId: scope.projectId, title, body: `${title} is what was noted.`, lifecycle },
        { placement: { layer: "agent", agentId }, authoredBy: { kind: "agent", agentId } }).memoryId!;
    const first = keep("agent-1", "Old guess", "candidate");
    const second = keep("agent-2", "Other guess", "candidate");
    const shared = h.save("Project candidate", "The project layer is another matter.");
    assert.deepEqual(h.store.agentUpkeepOwners().sort(), ["agent-1", "agent-2"]);
    assert.equal(h.store.agentUpkeepProject("agent-1"), scope.projectId);
    h.clock.at += 31 * DAY;
    const before = h.store.upkeepRecords(scope).map((record) => record.id);
    assert.deepEqual(before, [shared], "the project's upkeep never reads an agent's records");

    const off = h.store.getPolicy(scope);
    h.store.updatePolicy(scope, { projectId: scope.projectId, expectedSettingsRevision: off.settingsRevision, patch: { mode: "off" } });
    await h.controller.tick();
    assert.equal(h.store.get(of("agent-1"), first)?.lifecycle, "candidate", "memory off: left alone");
    const on = h.store.getPolicy(scope);
    h.store.updatePolicy(scope, { projectId: scope.projectId, expectedSettingsRevision: on.settingsRevision, patch: { mode: "auto" } });

    assert.equal(await h.controller.tick() >= 2, true);
    assert.equal(h.store.get(of("agent-1"), first)?.lifecycle, "archived");
    assert.equal(h.store.get(of("agent-2"), second)?.lifecycle, "archived");
    const mine = agentUpkeepScope(space.spaceId, "agent-1");
    assert.equal(h.store.upkeepState(mine).lastRun?.expired, 1, "one agent's pass counts only its own records");
    assert.equal(h.store.upkeepState(mine).lastRun?.modelCalls, 0);
    assert.equal(h.store.upkeepState(mine).settings.modelReview, false);
    assert.equal(h.store.get(scope, shared)?.lifecycle, "active");
  } finally { h.close(); }
});
