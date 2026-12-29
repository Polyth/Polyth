import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { projectRecencyScores, rankProjectsByRecentSessions } from "../src/projectRecency.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const projects = [{ id: "alpha" }, { id: "beta" }, { id: "gamma" }, { id: "delta" }];
let next = 0;
const chat = (projectId: string, daysAgo: number, extra: { parentId?: string; id?: string } = {}) => ({
  id: extra.id ?? `s${next++}`,
  projectId,
  createdAt: NOW - daysAgo * DAY,
  lastTurnAt: NOW - daysAgo * DAY,
  ...(extra.parentId ? { parentId: extra.parentId } : {}),
});
const ids = (list: readonly { id: string }[]) => list.map((project) => project.id);

test("projects with more recent chats come first; the rest keep registry order", () => {
  const ranked = rankProjectsByRecentSessions(projects, [
    chat("gamma", 1), chat("gamma", 2), chat("gamma", 3),
    chat("beta", 0),
  ], NOW);
  assert.deepEqual(ids(ranked), ["gamma", "beta", "alpha", "delta"]);
});

test("older chats count less, and chats past the window not at all", () => {
  const ranked = rankProjectsByRecentSessions(projects, [
    chat("alpha", 20), chat("alpha", 21), chat("alpha", 22),
    chat("beta", 0), chat("beta", 1),
    chat("delta", 45), chat("delta", 46), chat("delta", 47), chat("delta", 48),
  ], NOW);
  assert.deepEqual(ids(ranked), ["beta", "alpha", "gamma", "delta"]);
  assert.equal(projectRecencyScores([chat("delta", 45)], NOW).has("delta"), false);
});

test("equal scores fall back to the most recent chat", () => {
  const ranked = rankProjectsByRecentSessions(projects, [
    { id: "a", projectId: "alpha", createdAt: NOW - DAY },
    { id: "b", projectId: "beta", createdAt: NOW - DAY, lastTurnAt: NOW - DAY + 1 },
  ], NOW);
  assert.equal(ranked[0]?.id, "beta");
});

test("delegated children and duplicate rows do not inflate a project", () => {
  const scores = projectRecencyScores([
    chat("alpha", 0, { id: "root" }),
    chat("alpha", 0, { id: "root" }),
    chat("alpha", 0, { parentId: "root" }),
  ], NOW);
  assert.equal(scores.get("alpha")?.score, 1);
});

test("the new-session context bar lists projects in recency order", async () => {
  const composer = await readFile(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");
  assert.match(composer, /newChatProjects\(rootProjects\(projects\)\)/, "without the projects written to on their own page");
  assert.match(composer, /useRecentlyActiveProjects\(chatProjects, !session, spaceId\)/);
  assert.match(composer, /projectChoices: ProjectContextChoice\[\] = \[\.\.\.activeRoom, \.\.\.rankedProjects\]\.map/);
});

test("a Space's recent chats stand in for the ones not loaded; a loaded chat is the live copy", async () => {
  const { activityByProject, latestActivityByProject, withSpaceActivity } = await import("../src/projectRecency.ts");
  const row = (id: string, projectId: string, at: number, status = "idle") =>
    ({ id, projectId, title: id, status, createdAt: at, updatedAt: at, lastTurnAt: at }) as never;
  const loaded = [row("x", "alpha", 50)];
  const page = [row("x", "alpha", 10), row("y", "beta", 30), row("z", "beta", 40, "archived")];
  const merged = withSpaceActivity(loaded, page);
  assert.deepEqual(merged.map((s: { id: string }) => s.id), ["x", "y", "z"]);
  assert.equal(withSpaceActivity(loaded, undefined), loaded, "no page, no copy");
  assert.deepEqual(Object.fromEntries(latestActivityByProject(merged)), { alpha: 50, beta: 40 });
  const unloaded = activityByProject(page, new Set(["x"]));
  assert.deepEqual([...unloaded.keys()], ["beta"]);
  assert.deepEqual(unloaded.get("beta")?.map((s) => s.id), ["y"], "archived chats do not rank");
});

test("a Space's recent chats are read once while fresh, joining a read on its way", async () => {
  const { api } = await import("@polyth/session/web-api");
  const { refreshSpaceActivity, setSpaceActivity, spaceActivity } = await import("../src/projectRecency.ts");
  const original = api.listSessionSummaries;
  const asked: (string | undefined)[] = [];
  api.listSessionSummaries = (async (_input: unknown, _signal?: AbortSignal, spaceId?: string) => {
    asked.push(spaceId);
    return { sessions: [{ id: `r${asked.length}`, projectId: "p", title: "", status: "idle", createdAt: 1, updatedAt: 1 }], complete: true, revision: 1 };
  }) as typeof api.listSessionSummaries;
  try {
    await Promise.all([refreshSpaceActivity("spc_fresh"), refreshSpaceActivity("spc_fresh")]);
    assert.deepEqual(asked, ["spc_fresh"], "one read for both");
    await refreshSpaceActivity("spc_fresh");
    assert.equal(asked.length, 1, "a fresh page is not read again");
    await refreshSpaceActivity("spc_fresh", true);
    assert.equal(asked.length, 2, "unless asked to");
    await refreshSpaceActivity("");
    assert.deepEqual(asked.slice(2), [undefined], "no Space named: the server's own");
    setSpaceActivity("spc_left", [], 0);
    await refreshSpaceActivity("spc_left");
    assert.equal(asked.at(-1), "spc_left", "a stale page is read again");
    assert.deepEqual(spaceActivity("spc_left")?.map((s) => s.id), [`r${asked.length}`]);
  } finally {
    api.listSessionSummaries = original;
  }
});
