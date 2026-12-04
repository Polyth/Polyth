import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INCIDENT_QUIET_MS, INCIDENT_WRITE_INTERVAL_MS, incidentStore } from "../src/incidents.ts";

const storageIn = (dir: string) => (spaceId: string) => ({
  root: join(dir, spaceId),
  packageDir: (id: string) => { const path = join(dir, spaceId, "packages", id); mkdirSync(path, { recursive: true }); return path; },
  path: (relative: string) => join(dir, spaceId, relative),
});

const tempDir = (t: { after(fn: () => void): void }): string => {
  const dir = mkdtempSync(join(tmpdir(), "monitoring-incidents-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("incident state is per Space, persisted and expired at the quiet window", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "s", "packages/monitoring/incidents.json");
  const store = incidentStore(storageIn(dir)("s"));
  store.open("p", "chat-1", 1_000);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 2, projects: { p: { sessionId: "chat-1", openedAt: 1_000, lastWarningAt: 1_000, problems: {}, chatAt: 1_000 } } },
    "only ids, problem keys and timestamps reach disk");

  assert.equal(store.active(1_000 + INCIDENT_QUIET_MS - 1, "p")?.sessionId, "chat-1");
  assert.equal(store.active(1_000 + INCIDENT_QUIET_MS, "p"), undefined, "a quiet window expires the incident");

  const restarted = incidentStore(storageIn(dir)("s"));
  assert.equal(restarted.active(2_000, "p")?.sessionId, "chat-1", "a fresh instance reads the same Space's file");
  assert.equal(incidentStore(storageIn(dir)("t")).active(2_000, "p"), undefined, "another Space never sees it");
});

test("a warning refresh writes at most once per interval", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "s", "packages/monitoring/incidents.json");
  const store = incidentStore(storageIn(dir)("s"));
  store.open("p", "chat-1", 0);
  store.touch("p", INCIDENT_WRITE_INTERVAL_MS - 1);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).projects.p.lastWarningAt, 0, "a recent warning does not hit the disk");
  store.touch("p", INCIDENT_WRITE_INTERVAL_MS);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).projects.p.lastWarningAt, INCIDENT_WRITE_INTERVAL_MS);
  assert.equal(incidentStore(storageIn(dir)("s")).active(INCIDENT_WRITE_INTERVAL_MS, "p")?.sessionId, "chat-1",
    "the refreshed timestamp keeps the incident alive across a restart");
});

test("the open count ignores expired incidents and a write drops them", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "s", "packages/monitoring/incidents.json");
  const store = incidentStore(storageIn(dir)("s"));
  store.open("p", "chat-1", 0);
  store.open("q", "chat-2", INCIDENT_QUIET_MS - 1);
  assert.equal(store.openCount(INCIDENT_QUIET_MS), 1, "only incidents inside their window count");
  store.open("r", "chat-3", INCIDENT_QUIET_MS);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8")).projects), ["q", "r"], "a write drops the expired entry");
});

test("a corrupt file is empty state, warns once and is replaced by the next write", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "s", "packages/monitoring/incidents.json");
  mkdirSync(join(dir, "s", "packages/monitoring"), { recursive: true });
  writeFileSync(file, "{not json");
  const store = incidentStore(storageIn(dir)("s"));
  assert.equal(store.active(0, "p"), undefined);
  assert.equal(store.openCount(0), 0);
  store.open("p", "chat-1", 10);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 2, projects: { p: { sessionId: "chat-1", openedAt: 10, lastWarningAt: 10, problems: {}, chatAt: 10 } } });
});

test("records with the wrong shape or a missing file are ignored, never thrown", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "s", "packages/monitoring/incidents.json");
  mkdirSync(join(dir, "s", "packages/monitoring"), { recursive: true });
  assert.equal(incidentStore(storageIn(dir)("s")).active(0, "p"), undefined, "a missing file is empty state");
  writeFileSync(file, JSON.stringify({ v: 1, projects: { p: { sessionId: 7, openedAt: "x" }, q: { sessionId: "chat-2", openedAt: 1, lastWarningAt: 1 } } }));
  const store = incidentStore(storageIn(dir)("s"));
  assert.equal(store.active(2, "p"), undefined, "an invalid record is skipped");
  assert.equal(store.active(2, "q")?.sessionId, "chat-2", "a valid sibling still loads");
});

test("a v1 file reads as v2: the chat is kept, problems are empty and told is unknown", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "s", "packages/monitoring/incidents.json");
  mkdirSync(join(dir, "s", "packages/monitoring"), { recursive: true });
  writeFileSync(file, JSON.stringify({ v: 1, projects: { p: { sessionId: "chat-1", openedAt: 5, lastWarningAt: 6 } } }));
  const item = incidentStore(storageIn(dir)("s")).active(10, "p")!;
  assert.equal(item.sessionId, "chat-1");
  assert.deepEqual({ ...item.problems }, {});
  assert.equal(item.told, undefined);
});

test("problems keep when they began, when they cleared and their peak; a returning one reopens", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "s", "packages/monitoring/incidents.json");
  const store = incidentStore(storageIn(dir)("s"));
  assert.equal(store.sync("p", [], 0), undefined, "no problem, no record");
  store.sync("p", [{ key: "disk:/tmp", kind: "disk", subject: "/tmp", value: 91 }, { key: "load", kind: "load", value: 1.5 }], 1_000);
  store.sync("p", [{ key: "disk:/tmp", kind: "disk", subject: "/tmp", value: 97 }], 2_000);
  const stored = () => JSON.parse(readFileSync(file, "utf8")).projects.p;
  assert.deepEqual(stored().problems["disk:/tmp"], { kind: "disk", subject: "/tmp", since: 1_000, peak: 97 });
  assert.deepEqual(stored().problems.load, { kind: "load", since: 1_000, clearedAt: 2_000, peak: 1.5 });
  store.sync("p", [{ key: "disk:/tmp", kind: "disk", subject: "/tmp", value: 92 }, { key: "load", kind: "load", value: 1.2 }], 3_000);
  assert.deepEqual(stored().problems.load, { kind: "load", since: 1_000, peak: 1.5 }, "a returning key clears clearedAt and keeps its start");
  assert.equal(stored().problems["disk:/tmp"].peak, 97, "a peak never falls");
  assert.equal(store.openCount(3_000), 0, "an incident without a chat is not a chat");
  store.open("p", "chat-1", 4_000, { told: { at: 4_000, keys: ["load"] } });
  assert.equal(store.openCount(4_000), 1);
  assert.deepEqual(incidentStore(storageIn(dir)("s")).active(4_000, "p")?.told, { at: 4_000, keys: ["load"] });
  assert.ok(Object.keys(incidentStore(storageIn(dir)("s")).active(4_000, "p")!.problems).length === 2, "opening a chat keeps the problems");
});

test("a proto-named project or problem key is never stored", (t) => {
  const dir = tempDir(t);
  const store = incidentStore(storageIn(dir)("s"));
  store.sync("__proto__", [{ key: "load", kind: "load" }], 1);
  store.sync("p", [{ key: "__proto__", kind: "load" }, { key: "memory", kind: "memory" }], 1);
  assert.equal(Object.keys(store.active(1, "p")!.problems).join(), "memory");
  assert.equal(({} as Record<string, unknown>).load, undefined);
});
