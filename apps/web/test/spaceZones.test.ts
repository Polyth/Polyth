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
  navigatorSpaces,
  refreshSpaceZones,
  setSpacePref,
  shownSpaceProjects,
  SPACE_NAVIGATOR_PREFS_KEY,
  __getSpaceZonesStateForTest,
  __setSpaceZonesStateForTest,
} = await import("../src/spaceZones.ts");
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
