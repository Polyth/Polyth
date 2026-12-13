import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SpaceContext } from "@polyth/contracts";
import { DatabaseSync } from "node:sqlite";
import { createCoachStore } from "../src/index.ts";
import { createPersonalCoachService } from "../src/service.ts";
import { fakePeople, legacyPersonFile, personFile } from "./fakePeople.ts";
import { coachRow, fakeProjects } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";

const alice = (root: string): SpaceContext => ({
  spaceId: "space-a", spaceSlug: "space-a", userId: "alice", role: "member", deployment: "local-trusted", storageDir: root,
});
const spaceDir = (root: string) => dirname(legacyPersonFile(root, "alice", "space-a"));
const markerFile = (root: string) => join(spaceDir(root), "legacy-adopted.json");
const intentFile = (root: string) => join(spaceDir(root), "legacy-adopting.json");

function setup(options: { onAdopted?: (projectId: string) => void } = {}) {
  const root = tempDir(join(tmpdir(), "polyth-coach-adopt-"));
  const adopted: string[] = [];
  const make = () => createPersonalCoachService({
    projectsFor: fakeProjects({ alice: [coachRow("coach-a1", "space-a"), coachRow("coach-a2", "space-a")], bob: [coachRow("coach-b1", "space-a")] }),
    people: () => fakePeople(root),
    onLegacyAdopted: (_person, projectId) => { adopted.push(projectId); options.onAdopted?.(projectId); },
  });
  const seedLegacy = (userId = "alice", title = "Legacy goal") => {
    const file = legacyPersonFile(root, userId, "space-a");
    const store = createCoachStore(file);
    store.createGoal({ title });
    store.close();
    return file;
  };
  return { root, adopted, make, seedLegacy };
}

const goals = async (coach: ReturnType<ReturnType<typeof setup>["make"]>, root: string, project: string) =>
  (await coach.forProject(alice(root), project)).listGoals().map((goal) => goal.title);

test("the first project store opened adopts the legacy store; the marker records it", async () => {
  const t = setup();
  const legacy = t.seedLegacy();
  const coach = t.make();
  assert.deepEqual(await goals(coach, t.root, "coach-a1"), ["Legacy goal"]);
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(legacy + "-wal"), false);
  assert.equal(existsSync(intentFile(t.root)), false);
  const marker = JSON.parse(readFileSync(markerFile(t.root), "utf8")) as { projectId: string; adoptedAt: number };
  assert.equal(marker.projectId, "coach-a1");
  assert.ok(marker.adoptedAt > 0);
  assert.ok(existsSync(personFile(t.root, "alice", "space-a", "coach-a1")));
  assert.equal(existsSync(personFile(t.root, "alice", "space-a", "coach-a1") + ".adopting"), false);
  assert.deepEqual(t.adopted, ["coach-a1"]);
  coach.close();
});

test("a second Coach project of the same person starts empty", async () => {
  const t = setup();
  t.seedLegacy();
  const coach = t.make();
  assert.deepEqual(await goals(coach, t.root, "coach-a1"), ["Legacy goal"]);
  assert.deepEqual(await goals(coach, t.root, "coach-a2"), []);
  coach.close();
  // Even when the second project is opened first after a restart, the adopter stays the first.
  const again = t.make();
  assert.deepEqual(await goals(again, t.root, "coach-a2"), []);
  assert.deepEqual(await goals(again, t.root, "coach-a1"), ["Legacy goal"]);
  again.close();
});

test("re-running is idempotent: nothing is adopted or announced twice", async () => {
  const t = setup();
  t.seedLegacy();
  const first = t.make();
  await goals(first, t.root, "coach-a1");
  first.close();
  const second = t.make();
  assert.deepEqual(await goals(second, t.root, "coach-a1"), ["Legacy goal"]);
  assert.deepEqual(t.adopted, ["coach-a1"]);
  second.close();
});

test("only the person whose store it is can adopt it", async () => {
  const t = setup();
  const legacy = t.seedLegacy("alice");
  const coach = t.make();
  const bob = { ...alice(t.root), userId: "bob" };
  assert.deepEqual((await coach.forProject(bob, "coach-b1")).listGoals(), []);
  assert.ok(existsSync(legacy), "Alice's legacy store stays until Alice opens a project");
  assert.equal(existsSync(markerFile(t.root)), false);
  coach.close();
});

test("a failing step after the marker never fails the request; it is retried on a later open", async () => {
  let failing = true;
  const t = setup({ onAdopted: () => { if (failing) throw new Error("hook broke"); } });
  const legacy = t.seedLegacy();
  const first = t.make();
  assert.deepEqual(await goals(first, t.root, "coach-a1"), ["Legacy goal"], "Coach opens with the adopted data");
  first.close();
  assert.ok(existsSync(markerFile(t.root)));
  assert.ok(existsSync(legacy), "legacy files stay until the hook succeeds");
  failing = false;
  const second = t.make();
  assert.deepEqual(await goals(second, t.root, "coach-a2"), [], "another project opening finishes it but adopts nothing");
  assert.equal(existsSync(legacy), false);
  assert.deepEqual(await goals(second, t.root, "coach-a1"), ["Legacy goal"]);
  assert.deepEqual(t.adopted, ["coach-a1", "coach-a1"], "the hook re-runs until the legacy files are gone");
  second.close();
});

test("crash after the marker: a re-run removes the legacy files and a leftover temporary copy", async () => {
  const t = setup();
  const legacy = t.seedLegacy();
  const target = personFile(t.root, "alice", "space-a", "coach-a1");
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(legacy, target);
  writeFileSync(target + ".adopting", "leftover");
  writeFileSync(markerFile(t.root), JSON.stringify({ projectId: "coach-a1", adoptedAt: 1 }));
  const coach = t.make();
  assert.deepEqual(await goals(coach, t.root, "coach-a1"), ["Legacy goal"]);
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(target + ".adopting"), false);
  coach.close();
});

test("crash between the copy and the marker: the intent finishes for the project it named", async () => {
  const t = setup();
  const legacy = t.seedLegacy();
  // State after the link but before the marker: the project store is complete, the legacy store intact.
  const target = personFile(t.root, "alice", "space-a", "coach-a1");
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(legacy, target);
  writeFileSync(intentFile(t.root), JSON.stringify({ projectId: "coach-a1" }));
  const coach = t.make();
  assert.deepEqual(await goals(coach, t.root, "coach-a2"), [], "a different project must not adopt a second copy");
  assert.equal(JSON.parse(readFileSync(markerFile(t.root), "utf8")).projectId, "coach-a1");
  assert.equal(existsSync(legacy), false);
  assert.deepEqual(await goals(coach, t.root, "coach-a1"), ["Legacy goal"]);
  coach.close();
});

test("crash while copying: a partial temporary file is discarded and the adoption restarts", async () => {
  const t = setup();
  const legacy = t.seedLegacy();
  const target = personFile(t.root, "alice", "space-a", "coach-a1");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target + ".adopting", "partial");
  writeFileSync(intentFile(t.root), JSON.stringify({ projectId: "coach-a1" }));
  const coach = t.make();
  assert.deepEqual(await goals(coach, t.root, "coach-a1"), ["Legacy goal"]);
  assert.equal(existsSync(target + ".adopting"), false);
  assert.equal(existsSync(legacy), false);
  coach.close();
});

test("an abandoned intent naming a project that never got a store does not block another project", async () => {
  const t = setup();
  t.seedLegacy();
  writeFileSync(intentFile(t.root), JSON.stringify({ projectId: "coach-a1" }));
  const coach = t.make();
  assert.deepEqual(await goals(coach, t.root, "coach-a2"), ["Legacy goal"]);
  assert.equal(JSON.parse(readFileSync(markerFile(t.root), "utf8")).projectId, "coach-a2");
  coach.close();
});

test("an existing project store is never overwritten and the legacy store stays", async () => {
  const t = setup();
  const legacy = t.seedLegacy();
  const target = personFile(t.root, "alice", "space-a", "coach-a1");
  const own = createCoachStore(target);
  own.createGoal({ title: "Own goal" });
  own.close();
  const coach = t.make();
  assert.deepEqual(await goals(coach, t.root, "coach-a1"), ["Own goal"]);
  assert.ok(existsSync(legacy));
  assert.equal(existsSync(markerFile(t.root)), false);
  assert.deepEqual(t.adopted, []);
  coach.close();
});

const lockedLegacy = (t: ReturnType<typeof setup>) => {
  // A second process holds a read snapshot while newer frames are written, so
  // the WAL cannot be fully merged: the checkpoint reports busy without throwing.
  const legacy = t.seedLegacy();
  const holder = new DatabaseSync(legacy);
  holder.exec("BEGIN");
  holder.prepare("SELECT count(*) FROM coach_goals").get();
  const writer = createCoachStore(legacy);
  writer.createGoal({ title: "Late goal" });
  return { legacy, release: () => { holder.exec("ROLLBACK"); holder.close(); writer.close(); } };
};

test("a busy legacy store aborts the adoption: retryable error, nothing created, no empty store opened", async () => {
  const t = setup();
  const lock = lockedLegacy(t);
  const coach = t.make();
  await assert.rejects(
    () => goals(coach, t.root, "coach-a1"),
    (cause: Error & { code?: string }) => cause.code === "unavailable" && !cause.message.includes(t.root) && !/\//.test(cause.message),
  );
  const projectDir = dirname(personFile(t.root, "alice", "space-a", "coach-a1"));
  assert.equal(existsSync(projectDir), false, "nothing is created in the project directory");
  assert.equal(existsSync(markerFile(t.root)), false);
  assert.equal(existsSync(intentFile(t.root)), false);
  assert.ok(existsSync(lock.legacy));
  lock.release();
  // Later, with the other process gone, the same request adopts everything, the late write included.
  assert.deepEqual((await goals(coach, t.root, "coach-a1")).toSorted(), ["Late goal", "Legacy goal"]);
  assert.equal(existsSync(lock.legacy), false);
  coach.close();
});

test("an unreadable legacy file is left untouched and does not block Coach", async () => {
  const t = setup();
  const legacy = legacyPersonFile(t.root, "alice", "space-a");
  mkdirSync(dirname(legacy), { recursive: true });
  writeFileSync(legacy, "this is not a database, just text padded to a page ".repeat(100));
  const coach = t.make();
  assert.deepEqual(await goals(coach, t.root, "coach-a1"), []);
  assert.ok(existsSync(legacy));
  assert.equal(existsSync(markerFile(t.root)), false);
  coach.close();
});

test("where hard links are unsupported the adoption falls back to a rename and still never overwrites", async () => {
  const t = setup();
  const legacy = t.seedLegacy();
  const make = () => createPersonalCoachService({
    projectsFor: fakeProjects({ alice: [coachRow("coach-a1", "space-a"), coachRow("coach-a2", "space-a")] }),
    people: () => fakePeople(t.root),
    linkFile: () => { throw Object.assign(new Error("links unsupported"), { code: "EPERM" }); },
  });
  const coach = make();
  assert.deepEqual(await goals(coach, t.root, "coach-a1"), ["Legacy goal"]);
  assert.equal(existsSync(legacy), false);
  coach.close();
  // And with a store already in place the fallback refuses to replace it.
  const again = setup();
  const legacy2 = again.seedLegacy();
  const own = createCoachStore(personFile(again.root, "alice", "space-a", "coach-a1"));
  own.createGoal({ title: "Own goal" });
  own.close();
  const guarded = createPersonalCoachService({
    projectsFor: fakeProjects({ alice: [coachRow("coach-a1", "space-a")] }),
    people: () => fakePeople(again.root),
    linkFile: () => { throw Object.assign(new Error("links unsupported"), { code: "EPERM" }); },
  });
  assert.deepEqual(await goals(guarded, again.root, "coach-a1"), ["Own goal"]);
  assert.ok(existsSync(legacy2));
  guarded.close();
});

test("a stale intent: its project is gone, so the project being opened adopts instead", async () => {
  const t = setup();
  const legacy = t.seedLegacy();
  // Crash between the link and the marker for project "coach-gone", which was then deleted.
  const target = personFile(t.root, "alice", "space-a", "coach-gone");
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(legacy, target);
  writeFileSync(target + ".adopting", "x");
  writeFileSync(intentFile(t.root), JSON.stringify({ projectId: "coach-gone" }));
  const coach = t.make(); // "coach-gone" is not among alice's Coach projects
  assert.deepEqual(await goals(coach, t.root, "coach-a2"), ["Legacy goal"]);
  assert.equal(JSON.parse(readFileSync(markerFile(t.root), "utf8")).projectId, "coach-a2");
  assert.equal(existsSync(target + ".adopting"), false);
  assert.equal(existsSync(legacy), false);
  coach.close();
});

test("two Coach projects opened concurrently during adoption: exactly one adopts", async () => {
  const t = setup();
  t.seedLegacy();
  const coach = t.make();
  const [one, two] = await Promise.all([goals(coach, t.root, "coach-a1"), goals(coach, t.root, "coach-a2")]);
  assert.deepEqual([one, two].toSorted((a, b) => b.length - a.length), [["Legacy goal"], []]);
  assert.equal(t.adopted.length, 1);
  coach.close();
});

test("a store handle held across 33 other stores keeps working (the cache never closes it under a caller)", async () => {
  const root = tempDir(join(tmpdir(), "polyth-coach-handle-"));
  const rows = Array.from({ length: 40 }, (_, i) => coachRow(`coach-p${i}`, "space-a"));
  const coach = createPersonalCoachService({ projectsFor: fakeProjects({ alice: rows }), people: () => fakePeople(root) });
  const held = await coach.forProject(alice(root), "coach-p0");
  const review = await coach.reviewForProject(alice(root), "coach-p0");
  for (let i = 1; i < 40; i++) await coach.forProject(alice(root), `coach-p${i}`);
  held.createGoal({ title: "After eviction" });
  held.setCanonicalSessionId("session-1");
  assert.equal(held.canonicalSessionId(), "session-1");
  assert.ok(review.listPlans !== undefined || typeof review === "object");
  assert.deepEqual((await coach.forProject(alice(root), "coach-p0")).listGoals().map((g) => g.title), ["After eviction"]);
  coach.close();
});

test("a session flow that outlives 33 other stores still records the canonical session, profile and context", async () => {
  const { createCoachSessionFlow } = await import("../src/sessionFlow.ts");
  const root = tempDir(join(tmpdir(), "polyth-coach-flow-"));
  const rows = Array.from({ length: 40 }, (_, i) => coachRow(`coach-p${i}`, "space-a"));
  const coach = createPersonalCoachService({ projectsFor: fakeProjects({ alice: rows }), people: () => fakePeople(root) });
  const contexts: string[] = [];
  const flow = createCoachSessionFlow({
    store: (space, projectId) => coach.forProject(space, projectId),
    prepare: async () => {},
    context: async (id, store) => { contexts.push(`${id}:${store.profile().onboardingState}`); },
    sessions: () => ({
      list: async () => [],
      create: async () => {
        // While the flow awaits, 39 other stores are opened and the oldest is evicted.
        for (let i = 1; i < 40; i++) await coach.forProject(alice(root), `coach-p${i}`);
        return { id: "s1" } as never;
      },
      send: async () => ({ turnId: "t" }) as never,
    }),
  });
  assert.deepEqual(await flow(alice(root), "coach-p0", { resume: true, text: "Start", timeZone: "Europe/Kyiv" }), { sessionId: "s1" });
  const store = await coach.forProject(alice(root), "coach-p0");
  assert.equal(store.canonicalSessionId(), "s1");
  assert.equal(store.profile().onboardingState, "started");
  assert.deepEqual(contexts, ["s1:started"]);
  coach.close();
});
