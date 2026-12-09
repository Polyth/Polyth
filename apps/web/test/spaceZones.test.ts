// Every Space at once in the navigator (spaceZones.ts): where each Space goes
// around the open one, what each shows, and that the other Spaces' projects
// are read per Space by naming it to the server, never filtered here.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type { JoinedSpaceDto, Project, SpaceSummaryDto } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";

register("./tsxHooks.mjs", import.meta.url);
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => { store.set(key, value); },
  removeItem: (key: string) => { store.delete(key); },
};
const {
  handOverSpaceZone,
  navigatorSpaces,
  orderSpaceProjects,
  refreshSpaceZones,
  rememberSpaceProjectOrder,
  setSpacePref,
  shownSpaceProjects,
  spaceZoneProjects,
  SPACE_NAVIGATOR_PREFS_KEY,
  SPACE_PROJECT_ORDER_KEY,
  __getSpaceZonesStateForTest,
  __setSpaceZonesStateForTest,
} = await import("../src/spaceZones.ts");
const { mergeProjectOrder } = await import("../src/sidebarPrefs.ts");
const { __setSpacesStateForTest } = await import("../src/spaces.ts");

const own = (id: string, name: string): SpaceSummaryDto => ({
  id, name, slug: id, createdAt: 1, updatedAt: 1, isDefault: id === "spc_home", role: "owner", memberCount: 1,
});
const there = (id: string, name: string): JoinedSpaceDto => ({
  id, name, role: "member", memberCount: 2, serverLabel: "worker", connectionId: "conn-1", online: true,
});
const project = (id: string, extra: Partial<Project> = {}): Project => ({ id, name: id, path: `/p/${id}`, ...extra } as Project);

const home = own("spc_home", "Personal");
const work = own("spc_work", "Work");
const team = there("rmt_0123456789abcdef01234567", "Team");

test("one Space: no zones, the navigator stays as it was", () => {
  const layout = navigatorSpaces({ spaces: [home], joined: [], activeSpaceId: "spc_home" }, {});
  assert.equal(layout.enabled, false);
});

test("home leads without a heading; the other Spaces follow in Settings order", () => {
  const layout = navigatorSpaces({ spaces: [home, work], joined: [team], activeSpaceId: "spc_home" }, {});
  assert.equal(layout.enabled, true);
  assert.equal(layout.activeIsHome, true);
  assert.deepEqual(layout.before.map((s) => s.id), []);
  assert.deepEqual(layout.after.map((s) => s.id), ["spc_work", team.id]);
});

test("away from home the order holds: the Spaces before the open one stay above it", () => {
  const layout = navigatorSpaces({ spaces: [home, work], joined: [team], activeSpaceId: "spc_work" }, {});
  assert.equal(layout.activeIsHome, false);
  assert.equal(layout.active?.id, "spc_work");
  assert.deepEqual(layout.before.map((s) => s.id), ["spc_home"]);
  assert.deepEqual(layout.after.map((s) => s.id), [team.id]);
});

test("a hidden Space leaves the navigator; the open one never does", () => {
  const prefs = { spc_work: { mode: "hidden" as const }, spc_home: { mode: "hidden" as const } };
  const layout = navigatorSpaces({ spaces: [home, work], joined: [team], activeSpaceId: "spc_home" }, prefs);
  assert.equal(layout.active?.id, "spc_home");
  assert.deepEqual(layout.after.map((s) => s.id), [team.id]);
});

test("a Space shows all its projects, the chosen ones, or none; private rooms never", () => {
  const projects = [project("a"), project("b"), project("room", { parentProjectId: "a" })];
  assert.deepEqual(shownSpaceProjects(projects, {}).map((p) => p.id), ["a", "b"]);
  assert.deepEqual(shownSpaceProjects(projects, { mode: "chosen", chosen: ["b", "room"] }).map((p) => p.id), ["b"]);
  assert.deepEqual(shownSpaceProjects(projects, { mode: "hidden" }), []);
  // The same rule holds for the open Space; the project open there stays.
  assert.deepEqual(shownSpaceProjects(projects, { mode: "chosen", chosen: ["b"] }, "a").map((p) => p.id), ["a", "b"]);
});

test("the home group has no heading open or not: the layout names it", () => {
  for (const activeSpaceId of ["spc_home", "spc_work"]) {
    const layout = navigatorSpaces({ spaces: [home, work], joined: [team], activeSpaceId }, {});
    assert.equal(layout.homeId, "spc_home", activeSpaceId);
  }
});

test("a Space's group keeps the order it was last listed in while open", () => {
  const projects = [project("c"), project("a"), project("b"), project("new")];
  // Unknown projects keep the server's order after the remembered ones.
  assert.deepEqual(orderSpaceProjects(projects, ["b", "a", "c"]).map((p) => p.id), ["b", "a", "c", "new"]);
  assert.deepEqual(orderSpaceProjects(projects, undefined).map((p) => p.id), ["c", "a", "b", "new"]);
  assert.deepEqual(orderSpaceProjects(projects, ["gone", "a"]).map((p) => p.id), ["a", "c", "b", "new"]);

  rememberSpaceProjectOrder("spc_work", ["b", "a"]);
  rememberSpaceProjectOrder("spc_home", ["h1"]);
  assert.deepEqual(__getSpaceZonesStateForTest().order.spc_work, ["b", "a"]);
  assert.deepEqual(JSON.parse(store.get(SPACE_PROJECT_ORDER_KEY)!), { spc_home: ["h1"], spc_work: ["b", "a"] });
  const before = __getSpaceZonesStateForTest();
  rememberSpaceProjectOrder("spc_work", ["b", "a"]);
  assert.equal(__getSpaceZonesStateForTest(), before, "the same order is not a change");
});

test("arranging one Space keeps every other Space's order", () => {
  assert.deepEqual(mergeProjectOrder(["w1", "h2", "w2", "h1"], ["h1", "h2"]), ["h1", "h2", "w1", "w2"]);
  assert.deepEqual(mergeProjectOrder([], ["a", "b"]), ["a", "b"]);
});

test("the Space being left hands its projects to its group at once, ready", () => {
  __setSpaceZonesStateForTest({ lists: {} });
  assert.equal(spaceZoneProjects("spc_home"), null, "never read: the switch asks the server");
  handOverSpaceZone("spc_home", [project("h1"), project("h2")]);
  assert.equal(__getSpaceZonesStateForTest().lists.spc_home?.status, "ready");
  assert.deepEqual(spaceZoneProjects("spc_home")?.map((p) => p.id), ["h1", "h2"]);
});

test("a group on screen stays as it is while it is read again; a read asked meanwhile still runs", async () => {
  const original = api.listProjectsInSpace;
  let release: () => void = () => {};
  const asked: string[] = [];
  const statuses: Array<string | undefined> = [];
  api.listProjectsInSpace = async (spaceId: string) => {
    asked.push(spaceId);
    statuses.push(__getSpaceZonesStateForTest().lists.spc_home?.status);
    await new Promise<void>((resolve) => { release = resolve; });
    return [project(`${spaceId}-fresh`)];
  };
  try {
    __setSpaceZonesStateForTest({ lists: { spc_home: { status: "ready", projects: [project("h1")] } } });
    __setSpacesStateForTest({ status: "ready", spaces: [home, work], joined: [], activeSpaceId: "spc_work", switching: false });
    const first = refreshSpaceZones(true);
    assert.deepEqual(statuses, ["ready"], "no blink to loading");
    const second = refreshSpaceZones(true);
    release();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await second;
    assert.deepEqual(asked, ["spc_home", "spc_home"], "the forced read waited for the one out, then ran");
    assert.deepEqual(spaceZoneProjects("spc_home")?.map((p) => p.id), ["spc_home-fresh"]);
  } finally {
    api.listProjectsInSpace = original;
  }
});

test("preferences are this device's, kept per Space id, and the default leaves no trace", () => {
  setSpacePref("spc_work", { mode: "chosen", chosen: ["b"] });
  setSpacePref("spc_work", { folded: true });
  assert.deepEqual(JSON.parse(store.get(SPACE_NAVIGATOR_PREFS_KEY)!), { spc_work: { mode: "chosen", chosen: ["b"], folded: true } });
  setSpacePref("spc_work", { mode: "all", folded: false, chosen: undefined });
  assert.deepEqual(JSON.parse(store.get(SPACE_NAVIGATOR_PREFS_KEY)!), {});
});

test("other Spaces' projects are read by naming each Space to the server; the open one is not read", async () => {
  const original = api.listProjectsInSpace;
  const asked: string[] = [];
  api.listProjectsInSpace = async (spaceId: string) => {
    asked.push(spaceId);
    if (spaceId === team.id) throw new Error("offline");
    return [project(`${spaceId}-1`)];
  };
  try {
    __setSpaceZonesStateForTest({ lists: {} });
    __setSpacesStateForTest({ status: "ready", spaces: [home, work], joined: [team], activeSpaceId: "spc_home", switching: false });
    await refreshSpaceZones(true);
    assert.deepEqual(asked.sort(), ["rmt_0123456789abcdef01234567", "spc_work"]);
    const lists = __getSpaceZonesStateForTest().lists;
    assert.equal(lists.spc_work?.status, "ready");
    assert.deepEqual(lists.spc_work?.projects.map((p) => p.id), ["spc_work-1"]);
    assert.equal(lists[team.id]?.status, "error", "an unreachable Space says so, it does not vanish");
  } finally {
    api.listProjectsInSpace = original;
  }
});

test("the request names the Space in the header the server checks", async () => {
  const original = globalThis.fetch;
  let header: string | null = null;
  globalThis.fetch = (async (_path: string, init?: RequestInit) => {
    header = new Headers(init?.headers).get("x-polyth-space");
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await api.listProjectsInSpace("spc_work");
    assert.equal(header, "spc_work");
  } finally {
    globalThis.fetch = original;
  }
});

test("a closed Space's group is ordered as its open list would be, over the same recent chats", async () => {
  const { orderSpaceGroup } = await import("../src/spaceZones.ts");
  const ids = (list: readonly { id: string }[]) => list.map((entry) => entry.id);
  const now = Date.now();
  const row = (id: string, projectId: string, ago: number, status = "idle") =>
    ({ id, projectId, title: id, status, createdAt: now - ago, updatedAt: now - ago, lastTurnAt: now - ago }) as never;
  const projects = [project("bravo"), project("alpha"), project("charlie")];
  const activity = [row("c1", "charlie", 60_000), row("b1", "bravo", 3_600_000)];
  // Tree "recent": newest chat first, projects without one by name.
  assert.deepEqual(ids(orderSpaceGroup(projects, "recent", [], "tree", activity, false)), ["charlie", "bravo", "alpha"]);
  // Phone "recent": a project needing the person first, then the newest.
  const waiting = [...activity, row("a1", "alpha", 7_200_000, "working")];
  assert.deepEqual(ids(orderSpaceGroup(projects, "recent", [], "phone", waiting, false)), ["alpha", "charlie", "bravo"]);
  // "frequent" ranks by the same chats; ties keep the order they came in.
  assert.deepEqual(ids(orderSpaceGroup(projects, "frequent", [], "tree", activity, false)), ["charlie", "bravo", "alpha"]);
  // Name and manual order need no chats.
  assert.deepEqual(ids(orderSpaceGroup(projects, "name", [], "tree", undefined, true)), ["alpha", "bravo", "charlie"]);
  const { orderProjects } = await import("../src/sidebarPrefs.ts");
  assert.deepEqual(ids(orderSpaceGroup(projects, "manual", ["charlie", "alpha"], "phone", undefined, false)), ids(orderProjects(projects, "manual", ["charlie", "alpha"])));
  // Without its recent chats a group keeps the order it was last listed in,
  // and a Space never opened here lists what the sort does with no chats.
  assert.deepEqual(ids(orderSpaceGroup(projects, "recent", [], "tree", undefined, true)), ["bravo", "alpha", "charlie"]);
  assert.deepEqual(ids(orderSpaceGroup(projects, "recent", [], "tree", undefined, false)), ["alpha", "bravo", "charlie"]);
  assert.deepEqual(ids(orderSpaceGroup(projects, "recent", [], "phone", undefined, false)), ["bravo", "alpha", "charlie"]);
});

test("a closed Space's recent chats are read with its list, naming the Space", async () => {
  const { spaceActivity } = await import("../src/projectRecency.ts");
  const { setProjectSortMode } = await import("../src/sidebarPrefs.ts");
  const originalProjects = api.listProjectsInSpace;
  const originalSummaries = api.listSessionSummaries;
  const asked: (string | undefined)[] = [];
  api.listProjectsInSpace = async (spaceId: string) => [project(`${spaceId}-1`)];
  api.listSessionSummaries = (async (input: { fromTime?: number; limit?: number }, _signal?: AbortSignal, spaceId?: string) => {
    asked.push(spaceId);
    assert.ok(input.fromTime && input.limit, "a bounded page");
    return { sessions: [{ id: "w1", projectId: `${spaceId}-1`, title: "", status: "idle", createdAt: 1, updatedAt: 1 }], complete: true, revision: 1 };
  }) as typeof api.listSessionSummaries;
  try {
    setProjectSortMode("recent");
    __setSpaceZonesStateForTest({ lists: {} });
    __setSpacesStateForTest({ status: "ready", spaces: [own("spc_home", "Home"), own("spc_read", "Read")], joined: [], activeSpaceId: "spc_home", switching: false });
    await refreshSpaceZones(true);
    assert.deepEqual(asked, ["spc_read"], "the open Space is not read here");
    assert.deepEqual(spaceActivity("spc_read")?.map((row) => row.id), ["w1"]);
  } finally {
    api.listProjectsInSpace = originalProjects;
    api.listSessionSummaries = originalSummaries;
  }
});

test("the recent chats request names the Space through the account-scoped client too", async () => {
  const original = globalThis.fetch;
  const headers: (string | null)[] = [];
  globalThis.fetch = (async (_path: string, init?: RequestInit) => {
    headers.push(new Headers(init?.headers).get("x-polyth-space"));
    return new Response(JSON.stringify({ sessions: [], complete: true, revision: 1 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await api.listSessionSummaries({ limit: 1 }, undefined, "spc_work");
    await api.listSessionSummaries({ limit: 1 });
    assert.deepEqual(headers, ["spc_work", null]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a closed Space's open projects keep their chats: handed over, then read naming the Space", async () => {
  const { handOverSpaceRows, readSpaceProjectRows, spaceRows, takeSpaceRows } = await import("../src/spaceZones.ts");
  const original = api.listSessionSummaries;
  const asked: { spaceId?: string; projectId?: string; archived?: boolean }[] = [];
  const row = (id: string, projectId: string) => ({ id, projectId, title: id, status: "idle", createdAt: 1, updatedAt: 1 }) as never;
  api.listSessionSummaries = (async (input: { projectId?: string; archived?: boolean }, _signal?: AbortSignal, spaceId?: string) => {
    asked.push({ spaceId, projectId: input.projectId, archived: input.archived });
    return { sessions: input.archived ? [row("old", "p1")] : [row("fresh", "p1")], complete: true, revision: 1 };
  }) as typeof api.listSessionSummaries;
  try {
    __setSpacesStateForTest({ status: "ready", spaces: [own("spc_home", "Home"), own("spc_rows", "Rows")], joined: [], activeSpaceId: "spc_home", switching: false });
    handOverSpaceRows("spc_rows", [row("left", "p1"), row("other", "p2")], new Set(["p2"]));
    assert.deepEqual(spaceRows("spc_rows").rows.map((r) => r.id), ["left", "other"]);
    assert.ok(spaceRows("spc_rows").archived.has("p2"));
    await readSpaceProjectRows("spc_rows", "p1");
    assert.equal(asked.length, 0, "rows just handed over are fresh");
    await readSpaceProjectRows("spc_rows", "p1", true);
    assert.deepEqual(asked.map((a) => a.spaceId), ["spc_rows", "spc_rows"], "both reads name the Space");
    assert.deepEqual(spaceRows("spc_rows").rows.map((r) => r.id), ["other", "fresh"], "the project's rows are its page now");
    assert.ok(spaceRows("spc_rows").archived.has("p1"), "it has archived chats");
    assert.deepEqual(takeSpaceRows("spc_rows").rows.map((r) => r.id), ["other", "fresh"]);
    assert.deepEqual(spaceRows("spc_rows").rows, [], "the Space that opens takes them back");
  } finally {
    api.listSessionSummaries = original;
  }
});
