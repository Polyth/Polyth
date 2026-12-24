import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Project, RouteRequest, SpaceContext } from "@polyth/contracts";
import { RUNTIME_SYSTEM_PRINCIPAL_ID, serverServiceKey } from "@polyth/plugins";
import { standingDay, standingSearch, standingContents, type StandingRecord } from "@polyth/standing-chat/server";
import { createScheduleService, type ScheduleRunSettlement, type ScheduleRunner, type ScheduleService } from "../src/index.ts";
import { createAgentBook } from "../src/book.ts";
import { RunArchive, archiveFileFor } from "../src/runArchive.ts";
import { runKind } from "../src/runEntries.ts";
import { pendingFeedback } from "../src/agentPrompt.ts";
import registerPackage from "../src/serverEntry.ts";
import { CORE_REMOTE_ACCESS, validateRemoteAccessPolicy } from "../../server/src/remotePolicy.ts";

function root(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "polyth-standing-book-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function settled(svc: ScheduleService, id: string): Promise<void> {
  for (let i = 0; i < 200 && svc.runsOf(id)[0]?.status === "running"; i += 1) await flush();
  await flush();
}

/** An agent whose runs end as told, on a clock the test moves. */
function agentWithClock(file: string, results: ScheduleRunSettlement[] = []) {
  let now = 1_000;
  const runner: ScheduleRunner = {
    async run() { return { sessionId: "ses", markerSeq: 1 }; },
    async settle() { return results.shift() ?? { status: "ok", summary: "Report: update — Done" }; },
  };
  const svc = createScheduleService({ file, runner, now: () => now });
  const agent = svc.create({ projectId: "p", prompt: "Check.", kind: "every", everyMinutes: 60, manualOnly: true });
  /** One run at that time, finished. */
  const runAt = async (at: number, input?: string): Promise<string> => {
    now = at;
    await svc.runNow(agent.id, input ? { input } : undefined);
    await settled(svc, agent.id);
    return svc.runsOf(agent.id)[0]!.runId;
  };
  return { svc, agent, runAt, setNow: (at: number) => { now = at; } };
}

const emptySessions = {} as never;
const everything = { from: 0, to: Number.MAX_SAFE_INTEGER };
const recordsOf = async (book: ReturnType<typeof createAgentBook>): Promise<readonly StandingRecord[]> => await book.records!(everything);
const plainOf = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

test("nothing is lost over 200 runs: the newest in the document, the rest in the archive", async (t) => {
  const file = join(root(t), "schedule.json");
  const { svc, agent, runAt } = agentWithClock(file);
  for (let i = 0; i < 200; i += 1) await runAt(10_000 + i * 1_000);
  assert.equal(svc.get(agent.id)!.history!.length, 50);
  assert.ok(existsSync(archiveFileFor(file)), "the archive is beside the document");
  const archive = new RunArchive(archiveFileFor(file));
  t.after(() => archive.close());
  assert.equal(archive.runs(agent.id, everything.from, everything.to).length, 150);
  const book = createAgentBook(svc.get(agent.id)!, { archive });
  assert.equal(new Set((await recordsOf(book)).map((record) => record.id)).size, 200);
  assert.equal((await book.records!({ ...everything, use: "count" })).length, 200, "counted without their data");
  assert.equal(book.recordsSince, 10_000);
});

test("a run that still asks for something stays in the document until it is answered", async (t) => {
  const file = join(root(t), "schedule.json");
  const { svc, agent, runAt } = agentWithClock(file, [{ status: "ok", summary: "Needs you: sign the letter\nReport: update — Letter ready" }]);
  const asking = await runAt(10_000);
  for (let i = 1; i <= 60; i += 1) await runAt(10_000 + i * 1_000);
  const inDocument = () => svc.get(agent.id)!.history!.some((run) => run.runId === asking);
  assert.ok(inDocument(), "sixty newer runs do not push it out");
  svc.setNeedDone(agent.id, asking, 0, true);
  await runAt(90_000);
  assert.equal(inDocument(), false);
  assert.equal(svc.get(agent.id)!.history!.length, 50);
  // Answered by mistake: it is asked again, and the page sees it again.
  svc.setNeedDone(agent.id, asking, 0, false);
  assert.ok(inDocument());
});

test("what the person says of an old report reaches the archive, the search and the next wake", async (t) => {
  const file = join(root(t), "schedule.json");
  const { svc, agent, runAt } = agentWithClock(file);
  const first = await runAt(10_000);
  for (let i = 1; i <= 55; i += 1) await runAt(10_000 + i * 1_000);
  const archive = new RunArchive(archiveFileFor(file));
  t.after(() => archive.close());
  assert.equal(archive.get(agent.id, first)?.runId, first);
  svc.setFeedback(agent.id, first, { verdict: "down", note: "Say it shorter" });
  assert.deepEqual(pendingFeedback(svc.get(agent.id)!.history).map((run) => run.runId), [first], "the next wake is told");
  const found = await standingSearch(createAgentBook(svc.get(agent.id)!, { archive }), emptySessions, 100_000, { q: "shorter" });
  assert.deepEqual(found.hits.map((hit) => hit.id), [`${first}:report`]);
  await runAt(90_000);
  await runAt(91_000);
  assert.equal(archive.get(agent.id, first)?.feedback?.delivered, true, "told, it goes back to the archive with the verdict");
  assert.throws(() => svc.setFeedback(agent.id, "missing", { verdict: "up" }), /run not found/);

  assert.equal(svc.remove(agent.id), true);
  assert.deepEqual(archive.lines(agent.id, everything.from, everything.to), [], "an agent takes its past with it");
});

test("two Spaces never see each other's archive", async (t) => {
  const dir = root(t);
  const spaceFile = (spaceId: string) => join(dir, "spaces", spaceId, "schedule.json");
  let now = 10_000;
  const svc = createScheduleService({
    file: join(dir, "schedule.json"), spaceFile, spaceIds: ["spc_a", "spc_b"], now: () => now,
    runner: { async run() { return { sessionId: "ses", markerSeq: 1 }; }, async settle() { return { status: "ok", summary: "Report: update — Done" }; } },
  });
  const agents = ["a", "b"].map((id) => svc.create({ projectId: `p${id}`, spaceId: `spc_${id}`, prompt: id, kind: "every", everyMinutes: 60, manualOnly: true }));
  for (let i = 0; i < 55; i += 1) {
    now = 10_000 + i * 1_000;
    for (const { id } of agents) { await svc.runNow(id); await settled(svc, id); }
  }
  const archives = ["a", "b"].map((id) => new RunArchive(archiveFileFor(spaceFile(`spc_${id}`))));
  t.after(() => { for (const archive of archives) archive.close(); });
  archives.forEach((archive, here) => agents.forEach((agent, whose) => {
    assert.equal(archive.runs(agent.id, everything.from, everything.to).length, here === whose ? 5 : 0);
  }));
  assert.equal((await recordsOf(createAgentBook(svc.get(agents[0]!.id)!, { archive: archives[0]! }))).length, 55);
});

test("an entry stays the same when its run moves to the archive, and is still found", async (t) => {
  const file = join(root(t), "schedule.json");
  const { svc, agent, runAt } = agentWithClock(file, [
    { status: "ok", summary: "The draft is ready.\nArtifact: docs/draft.md — Nightly draft\nReport: update — Draft ready" },
  ]);
  const first = await runAt(Date.parse("2026-12-20T09:00:00Z"), "Please draft");
  const archive = new RunArchive(archiveFileFor(file));
  t.after(() => archive.close());
  const day = async () => plainOf(await standingDay(createAgentBook(svc.get(agent.id)!, { archive }), emptySessions, "2026-12-20"));
  const before = await day();
  for (let i = 1; i <= 55; i += 1) await runAt(Date.parse("2026-12-21T09:00:00Z") + i * 1_000);
  assert.ok(archive.get(agent.id, first));
  assert.deepEqual(await day(), before);
  for (const [q, id] of [["Draft ready", `${first}:report`], ["Nightly draft", `${first}:report`], ["Please", `${first}:you`]] as const) {
    const { hits } = await standingSearch(createAgentBook(svc.get(agent.id)!, { archive }), emptySessions, Date.now(), { q });
    assert.deepEqual(hits.map((hit) => hit.id), [id], q);
  }
});

test("every message stands at the time it was said, with its own files, also while the agent works", async (t) => {
  const file = join(root(t), "schedule.json");
  let now = Date.parse("2026-12-20T09:00:00Z");
  const start = now;
  const ends: Array<(result: ScheduleRunSettlement) => void> = [];
  const runner: ScheduleRunner = {
    async run() { return { sessionId: "ses", markerSeq: 1 }; },
    settle: () => new Promise((resolve) => { ends.push(resolve); }),
  };
  const svc = createScheduleService({ file, runner, now: () => now });
  const agent = svc.create({ projectId: "p", prompt: "Check.", kind: "every", everyMinutes: 60, manualOnly: true });
  const upload = (name: string) => ({ id: name, name, mime: "text/plain", size: 1, kind: "file", path: `_inbox/${name}` });
  const day = async () => (await standingDay(createAgentBook(svc.get(agent.id)!), emptySessions, "2026-12-20")).entries;

  await svc.runNow(agent.id, { input: "Look at the orders", clientId: "one" });
  assert.deepEqual((await day()).map(({ kind, text, clientId }) => [kind, text, clientId]), [["you", "Look at the orders", "one"]], "its words are there before it answers");

  now = start + 60_000;
  await svc.runNow(agent.id, { input: "And the letters", clientId: "two", attachments: [upload("a.txt")] });
  await svc.runNow(agent.id, { input: "And the letters", clientId: "two", attachments: [upload("a.txt")] });
  now = start + 120_000;
  await svc.runNow(agent.id, { clientId: "three", attachments: [upload("b.txt"), upload("c.txt")] });
  assert.deepEqual(svc.get(agent.id)!.queued!.map(({ id, at }) => [id, at - start]), [["two", 60_000], ["three", 120_000]], "a message sent again is not said twice");

  now = start + 300_000;
  ends.shift()!({ status: "ok", summary: "Report: quiet — Nothing new" });
  for (let i = 0; i < 200 && !ends.length; i += 1) await flush();
  await svc.runNow(agent.id, { input: "And the letters", clientId: "two" });
  assert.equal(svc.get(agent.id)!.queued, undefined, "nor when its run has begun");
  now = start + 400_000;
  ends.shift()!({ status: "ok", summary: "All read.\nReport: update — Letters read" });
  await settled(svc, agent.id);

  const entries = await day();
  assert.deepEqual(entries.map(({ kind, at, clientId, attachments }) => [kind, at - start, clientId, attachments?.map((item) => item.name)]), [
    ["you", 0, "one", undefined],
    ["you", 60_000, "two", ["a.txt"]],
    ["you", 120_000, "three", ["b.txt", "c.txt"]],
    ["report", 300_000, undefined, undefined],
    ["report", 400_000, undefined, undefined],
  ], "an answer to the person is a report even when there is nothing new, at the moment it was there to read");
  await assert.rejects(svc.runNow(agent.id, { input: "x", clientId: "no spaces" }), /clientId/);
});

test("messages saved for later keep their ids through a restart", async (t) => {
  const file = join(root(t), "schedule.json");
  const now = () => 50_000;
  const runner: ScheduleRunner = { async run() { return { sessionId: "ses", markerSeq: 1 }; }, async settle() { return { status: "ok", summary: "Report: update — Done" }; } };
  const before = createScheduleService({ file, runner, now });
  const agent = before.create({ projectId: "p", prompt: "Check.", kind: "every", everyMinutes: 60, manualOnly: true });
  before.stop();
  await before.runNow(agent.id, { input: "First", clientId: "one" });
  await before.runNow(agent.id, { input: "Second", clientId: "two" });

  const after = createScheduleService({ file, runner, now });
  after.start();
  t.after(() => after.stop());
  for (let i = 0; i < 200 && after.runsOf(agent.id)[0]?.status !== "ok"; i += 1) await flush();
  assert.equal(after.runsOf(agent.id)[0]!.input, "First\n\nSecond");
  const said = (await recordsOf(createAgentBook(after.get(agent.id)!))).filter((record) => record.kind === "you");
  assert.deepEqual(said.map(({ text, clientId }) => [text, clientId]), [["First", "one"], ["Second", "two"]]);
});

test("a message that could not be sent is a failure to see, a missed check is not", () => {
  const run = { runId: "r", startedAt: 1, finishedAt: 1, status: "skipped" as const };
  assert.equal(runKind(run), "quiet");
  assert.equal(runKind({ ...run, input: "Look" }), "failed");
  assert.equal(runKind({ ...run, status: "running" }), null);
  assert.equal(runKind({ ...run, status: "ok", stopped: true }), "failed");
});

test("quiet runs, facts and the most telling gist", async (t) => {
  const { svc, agent, runAt } = agentWithClock(join(root(t), "schedule.json"), [
    { status: "ok", summary: "Report: quiet — Nothing to report" },
    { status: "ok", summary: "A long body of observations that goes on and on.\nReport: update — Long observation" },
    { status: "ok", summary: "Reviewed.\nArtifact: docs/report.md — Report file\nReport: update — Artifact ready" },
    { status: "ok", summary: "Choose this next.\nNeeds your OK: upgrade now — risky\nReport: update — Needs a decision" },
    { status: "failed", error: "boom" },
  ]);
  for (let i = 0; i < 5; i += 1) await runAt(Date.parse("2026-12-20T09:00:00Z") + i * 60_000);
  const book = createAgentBook(svc.get(agent.id)!);
  const entries = await recordsOf(book);
  const quiet = entries.find((entry) => entry.kind === "quiet")!;
  assert.deepEqual(Object.keys(quiet.data as object).sort(), ["endedAt", "runId", "startedAt", "trigger"]);
  const facts = book.facts!({ from: "2026-12-20", to: "2026-12-20", days: ["2026-12-20"] }) as { days: Record<string, Record<string, unknown>>; spans: Record<string, Record<string, unknown>> };
  assert.equal(facts.days["2026-12-20"]!.reports, 3);
  assert.equal(facts.days["2026-12-20"]!.quiet, 1);
  assert.equal(facts.days["2026-12-20"]!.failed, 1);
  assert.equal(facts.days["2026-12-20"]!.gist, "Needs a decision", "a decision outranks an artifact and a long body");
  assert.equal(facts.spans["week:2026-12-14"]!.reports, 3);
  assert.equal(facts.spans["month:2026-12"]!.failed, 1);
});

test("search words never contain the charter, tokens, host paths or tool output", async (t) => {
  const file = join(root(t), "schedule.json");
  const { svc, agent, runAt } = agentWithClock(file, [
    {
      status: "ok",
      summary: "Body words here.\nNeeds you: do this — detail — https://example.com/do\nArtifact: docs/out.md — Out file\nReport: update — Clear headline",
      tokens: { input: 987654, output: 123456 },
      cost: 0.4242,
      timeline: [{ at: 1, text: "tool output SECRET_TOOL_OUTPUT" }],
    },
    { status: "failed", error: "failed at /home/host-private/project" },
  ]);
  svc.update(agent.id, { prompt: "TOP_SECRET_CHARTER" });
  const first = await runAt(10_000);
  svc.setFeedback(agent.id, first, { verdict: "down", note: "My feedback note" });
  svc.setNeedDone(agent.id, first, 0, true);
  for (let i = 1; i <= 55; i += 1) await runAt(10_000 + i * 1_000);
  const archive = new RunArchive(archiveFileFor(file));
  t.after(() => archive.close());
  const words = archive.lines(agent.id, everything.from, everything.to).map((line) => line.words ?? "").join("\n");
  for (const shown of ["Clear headline", "Body words here", "do this", "https://example.com/do", "Out file", "docs/out.md", "My feedback note"]) {
    assert.ok(words.includes(shown), `words keep the shown field: ${shown}`);
  }
  for (const hidden of ["TOP_SECRET_CHARTER", "987654", "123456", "0.4242", "SECRET_TOOL_OUTPUT", "/home/host-private", "ses"]) {
    assert.equal(words.includes(hidden), false, `words must not contain: ${hidden}`);
  }
});

test("a run the locked archive could not take stays in the document until it can", async (t) => {
  const file = join(root(t), "schedule.json");
  t.mock.method(console, "warn", () => {});
  const { svc, agent, runAt } = agentWithClock(file);
  const first = await runAt(10_000);
  for (let i = 1; i <= 50; i += 1) await runAt(10_000 + i * 1_000);
  const archive = new RunArchive(archiveFileFor(file));
  t.after(() => archive.close());
  assert.ok(archive.get(agent.id, first));
  const second = svc.get(agent.id)!.history!.at(-1)!.runId;

  const other = new DatabaseSync(archiveFileFor(file));
  t.after(() => other.close());
  other.exec("BEGIN IMMEDIATE");
  await runAt(90_000);
  assert.equal(archive.get(agent.id, second), undefined);
  assert.equal(svc.get(agent.id)!.history!.at(-1)!.runId, second, "nothing else has it");
  other.exec("COMMIT");

  await runAt(91_000);
  assert.equal(svc.get(agent.id)!.history!.length, 50);
  assert.ok(archive.get(agent.id, second), "the next run archives it");
});

test("a damaged archive never stops runs or the page and is reported once", async (t) => {
  const file = join(root(t), "schedule.json");
  writeFileSync(archiveFileFor(file), "not a sqlite database at all");
  const warn = t.mock.method(console, "warn", () => {});
  const { svc, agent, runAt } = agentWithClock(file);
  for (let i = 0; i < 55; i += 1) await runAt(10_000 + i * 1_000);
  const book = createAgentBook(svc.get(agent.id)!, { archive: new RunArchive(archiveFileFor(file)) });
  assert.ok((await standingContents(book, emptySessions, 1_000_000)).days.length > 0, "the page opens from the document");
  assert.equal((await recordsOf(book)).length, 55, "what the archive cannot take stays in the document");
  assert.equal(warn.mock.callCount(), 1);
});

test("a document whose archive never takes a run keeps the newest 200", async (t) => {
  const file = join(root(t), "schedule.json");
  writeFileSync(archiveFileFor(file), "not a sqlite database at all");
  t.mock.method(console, "warn", () => {});
  const { svc, agent, runAt } = agentWithClock(file);
  for (let i = 0; i < 260; i += 1) await runAt(10_000 + i * 1_000);
  const { history } = svc.get(agent.id)!;
  assert.deepEqual([history!.length, history![0]!.startedAt, history!.at(-1)!.startedAt], [200, 269_000, 70_000]);
});

test("a person without access to the agent gets 404 from the standing routes", async (t) => {
  const dir = root(t);
  const project: Project = { id: "prj", path: join(dir, "project"), name: "P", createdAt: 1, spaceId: "spc_a" };
  const services = new Map<string, unknown>();
  const sessions = { snapshot: async () => { throw Object.assign(new Error("not found"), { code: "not-found" }); } };
  const host = {
    pluginId: "agents",
    deployment: "local-trusted",
    storageDir: join(dir, "shared"),
    projects: { list: async () => [project], get: async (id: string) => id === project.id ? project : undefined },
    systemSpaceContext: (spaceId: string) => ({ spaceId, userId: RUNTIME_SYSTEM_PRINCIPAL_ID, storageDir: join(dir, "spaces", spaceId) }),
    spaceStorage: (ctx: { spaceId: string }) => ({
      root: join(dir, "spaces", ctx.spaceId),
      packageDir: (id: string) => join(dir, "spaces", ctx.spaceId, "packages", id),
      path: (relative: string) => join(dir, "spaces", ctx.spaceId, relative),
    }),
    forSpace: () => ({ projects: host.projects, sessions }),
    store: { projection: async () => undefined, events: async () => [] },
    events: { append: async () => { throw new Error("unused"); } },
    services: {
      provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); },
      get: (key: { id: string }) => services.get(key.id),
    },
  };
  const pkg = registerPackage(host as never);
  // An address the core owns would keep the whole package from starting.
  validateRemoteAccessPolicy("agents", pkg.remoteAccess!, [{ owner: "core", policy: CORE_REMOTE_ACCESS }]);
  await pkg.onEnable!();
  t.after(() => pkg.onDisable!());
  const schedule = services.get(serverServiceKey<ScheduleService>("agents").id) as ScheduleService;
  const ada = schedule.create({ projectId: "prj", spaceId: "spc_a", ownerUserId: "usr_ada", prompt: "a", kind: "every", everyMinutes: 60, manualOnly: true });
  const bob = schedule.create({ projectId: "prj", spaceId: "spc_a", ownerUserId: "usr_bob", prompt: "b", kind: "every", everyMinutes: 60, manualOnly: true });
  const as = (userId: string): SpaceContext => ({ spaceId: "spc_a", spaceSlug: "a", userId, role: "member", deployment: "local-trusted", storageDir: join(dir, "spaces", "spc_a") });
  const call = async (space: SpaceContext, path: string) => {
    let status = 0; let payload: unknown;
    const url = new URL(`http://localhost${path}`);
    await pkg.routes!({ path: url.pathname, url, method: "GET", space, body: async () => ({}), json: (code: number, value: unknown) => { status = code; payload = value; } } as unknown as RouteRequest);
    return { status, payload };
  };
  assert.equal((await call(as("usr_ada"), `/api/agent-standing/contents?agent=${ada.id}`)).status, 200);
  assert.equal((await call(as("usr_ada"), `/api/agent-standing/contents?agent=${bob.id}`)).status, 404);
  assert.equal((await call(as("usr_ada"), `/api/agent-standing/contents?agent=missing`)).status, 404);
});
