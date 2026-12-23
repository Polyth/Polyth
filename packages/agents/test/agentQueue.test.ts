// The person's messages that wait behind a run at work: changed or taken back
// one by one, held by a stop, and sent now.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScheduleService, rollingKeyOf, type AgentWake, type ScheduleRunner, type ScheduleRunSettlement, type ScheduleTask } from "../src/index.ts";

const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const inbox = (name: string) => ({ id: `att-${name}`, name, mime: "image/png", size: 10, kind: "image", path: `_inbox/${name}` });
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

function setup(t: { after(fn: () => void): void }, overlapPolicy?: "queue") {
  const dir = mkdtempSync(join(tmpdir(), "polyth-agent-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "schedule.json");
  const wakes: AgentWake[] = [];
  const pending: Array<(result: ScheduleRunSettlement) => void> = [];
  const runner: ScheduleRunner = {
    async run(task, _runId, wake) { wakes.push(wake); return { sessionId: `s${wakes.length}`, markerSeq: 1, key: rollingKeyOf(task) }; },
    settle: (_task, _run, signal) => new Promise((resolve, reject) => {
      pending.push(resolve);
      signal.addEventListener("abort", () => reject(Object.assign(new Error("detached"), { name: "AbortError" })), { once: true });
    }),
  };
  const make = () => createScheduleService({ file, runner });
  const svc = make();
  const agent = svc.create({ projectId: "p", prompt: "x", kind: "every", everyMinutes: 60, ...(overlapPolicy ? { overlapPolicy } : { manualOnly: true }) });
  return {
    svc, agent, wakes, make,
    saved: () => JSON.parse(readFileSync(file, "utf8")).tasks[0] as ScheduleTask,
    say: (id: string, input: string, attachments: unknown[] = []) => svc.runNow(agent.id, { input, clientId: id, ...(attachments.length ? { attachments } : {}) }),
    texts: () => (svc.get(agent.id)!.queued ?? []).map((message) => message.text),
    finish: async () => { pending.shift()!({ status: "ok" }); await flush(); },
  };
}

test("a waiting message is changed or taken back with its own files; the others go as they were", async (t) => {
  const { svc, agent, say, finish, wakes, saved } = setup(t);
  await svc.runNow(agent.id);
  await say("a", "First", [inbox("a.png")]);
  await say("b", "Second", [inbox("b.png"), inbox("c.png")]);
  await say("c", "Third", [inbox("d.png")]);
  await svc.changeQueued(agent.id, "a", "  First, but better ");
  await svc.changeQueued(agent.id, "b", null);
  assert.equal(saved().queuedStart!.input, "First, but better\n\nThird");
  assert.deepEqual(saved().queued!.map(({ id, text, attachments }) => [id, text, attachments]), [["a", "First, but better", 1], ["c", "Third", 1]]);
  await finish();
  assert.equal(wakes[1]!.input, "First, but better\n\nThird");
  assert.deepEqual(wakes[1]!.attachments!.map((file) => file.name), ["a.png", "d.png"]);
  assert.deepEqual(svc.runsOf(agent.id)[0]!.messages!.map((message) => message.id), ["a", "c"]);
});

test("the last one taken back: nothing starts; a message the agent has begun with is refused", async (t) => {
  const { svc, agent, say, finish, wakes, saved } = setup(t);
  await svc.runNow(agent.id);
  await say("a", "Never mind");
  await svc.changeQueued(agent.id, "a", null);
  assert.deepEqual([saved().queuedStart, saved().queued], [undefined, undefined]);
  await finish();
  assert.equal(wakes.length, 1);
  await say("b", "Now");
  await assert.rejects(svc.changeQueued(agent.id, "b", "Too late"), code("already-read"));
  await assert.rejects(svc.changeQueued(agent.id, "b", null), code("already-read"));
  assert.equal(wakes[1]!.input, "Now");
});

test("a change that races the run's start lands before it or is refused, never both", async (t) => {
  const { svc, agent, say, finish, wakes } = setup(t);
  await svc.runNow(agent.id);
  await say("a", "Before");
  const [change] = await Promise.allSettled([svc.changeQueued(agent.id, "a", "After"), finish()]);
  await flush();
  assert.equal(wakes.length, 2);
  assert.equal(wakes[1]!.input, change.status === "fulfilled" ? "After" : "Before");
});

test("words without letters or files are no message", async (t) => {
  const { svc, agent, say, texts } = setup(t);
  await svc.runNow(agent.id);
  await say("a", "Words");
  await assert.rejects(svc.changeQueued(agent.id, "a", "   "), code("invalid-input"));
  assert.deepEqual(texts(), ["Words"]);
});

test("a stop holds what waits: it goes when the person sends it, and survives a restart", async (t) => {
  const { svc, agent, say, finish, wakes, saved, make } = setup(t);
  await svc.runNow(agent.id);
  await say("a", "Later");
  assert.deepEqual(svc.requestStop(agent.id), ["s1"]);
  await finish();
  assert.equal(wakes.length, 1, "stopped means stopped");
  assert.deepEqual([saved().queuedHeld, saved().queued!.length], [true, 1]);
  const again = make();
  again.start();
  t.after(() => again.stop());
  await flush();
  assert.equal(wakes.length, 1, "a restart sends nothing the person held");
  assert.deepEqual(svc.sendQueued(agent.id), [], "nothing is in the way");
  svc.start();
  t.after(() => svc.stop());
  await flush();
  assert.equal(wakes.at(-1)!.input, "Later");
  assert.deepEqual([saved().queuedHeld, saved().queued], [undefined, undefined]);
});

test("held words can still be changed and stay held; writing again takes them along", async (t) => {
  const { svc, agent, say, finish, wakes, saved } = setup(t);
  svc.start();
  t.after(() => svc.stop());
  await svc.runNow(agent.id);
  await say("a", "One");
  svc.requestStop(agent.id);
  await finish();
  await svc.changeQueued(agent.id, "a", "One, better");
  assert.equal(saved().queuedHeld, true);
  assert.equal(wakes.length, 1);
  await say("b", "Two");
  await flush();
  assert.equal(wakes[1]!.input, "One, better\n\nTwo");
  assert.equal(saved().queuedHeld, undefined);
});

test("sent now: the run in the way is stopped and the words follow at once", async (t) => {
  const { svc, agent, say, finish, wakes } = setup(t);
  svc.start();
  t.after(() => svc.stop());
  await svc.runNow(agent.id);
  await say("a", "Stop that, do this");
  assert.deepEqual(svc.sendQueued(agent.id), ["s1"]);
  assert.equal(svc.runsOf(agent.id)[0]!.stopped, true);
  await finish();
  assert.equal(wakes.length, 2);
  assert.equal(wakes[1]!.input, "Stop that, do this");
  assert.deepEqual(svc.sendQueued(agent.id), [], "with nothing waiting it stops nothing");
  assert.equal(svc.runsOf(agent.id)[0]!.stopped, undefined);
});

test("words that joined a waiting wake of the schedule leave it behind when they are taken back", async (t) => {
  const { svc, agent, say, finish, wakes } = setup(t, "queue");
  await svc.runNow(agent.id);
  const task = svc.get(agent.id)!;
  task.nextRunAt = Date.now() - 1;
  await svc.tick();
  await say("a", "And this");
  await svc.changeQueued(agent.id, "a", null);
  assert.equal(svc.get(agent.id)!.queued, undefined);
  await finish();
  assert.deepEqual([wakes.length, wakes[1]!.trigger, wakes[1]!.input], [2, "schedule", undefined]);
});

test("what the person pressed stands in the talk; the agent reads the whole of it", async (t) => {
  const { runLines } = await import("../src/runEntries.ts");
  const { svc, agent, finish, wakes } = setup(t);
  await svc.runNow(agent.id);
  await svc.runNow(agent.id, { input: "Yes, go ahead: merge #7", shown: " Yes,\n go ", clientId: "a" });
  assert.equal(svc.get(agent.id)!.queued![0]!.shown, "Yes, go");
  await finish();
  assert.equal(wakes[1]!.input, "Yes, go ahead: merge #7");
  assert.equal(runLines(svc.runsOf(agent.id)[0]!)[0]!.text, "Yes, go");
});

test("the routes: only the owner changes or sends what waits; what is already read says so", async (t) => {
  const { scheduleRoutes } = await import("../src/serverEntry.ts");
  const { svc } = setup(t);
  const project = { id: "p", path: "/p", name: "P", createdAt: 1, spaceId: "spc" };
  const agent = svc.create({ projectId: "p", spaceId: "spc", ownerUserId: "usr_ada", prompt: "x", kind: "every", everyMinutes: 60, manualOnly: true });
  const stopped: string[][] = [];
  const routes = scheduleRoutes({
    schedule: svc,
    forSpace: () => ({ projects: { list: async () => [project], get: async () => project }, sessions: { snapshot: async () => { throw new Error("none"); } } }) as never,
    stop: async (task, sendQueued) => { const sessions = sendQueued ? svc.sendQueued(task.id) : svc.requestStop(task.id); stopped.push(sessions); return sessions.length; },
  });
  const call = async (userId: string, path: string, method: string, body: Record<string, unknown> = {}, role = "member") => {
    let status = 0;
    let payload: Partial<ScheduleTask> & { error?: string } = {};
    const known = await routes({
      path, method, url: new URL(`http://localhost${path}`), body: async () => body,
      json(answer: number, value: typeof payload) { status = answer; payload = value; },
      space: { spaceId: "spc", spaceSlug: "a", userId, role, deployment: "server-trusted", storageDir: "/tmp/a" },
    } as never);
    return { status: known ? status : 0, payload };
  };
  const queue = `/api/schedule/${agent.id}/queued`;
  await svc.runNow(agent.id);
  assert.equal((await call("usr_ada", `/api/schedule/${agent.id}/run`, "POST", { input: "Wait", clientId: "m:1" })).status, 200);
  assert.equal((await call("usr_bob", `${queue}/m:1`, "PATCH", { text: "hijack" })).status, 404);
  assert.notEqual((await call("usr_root", `${queue}/m:1`, "DELETE", {}, "admin")).status, 200, "an admin sees that it is there, not what it is told");
  assert.notEqual((await call("usr_root", queue, "POST", {}, "admin")).status, 200);
  assert.equal((await call("usr_ada", `${queue}/m:1`, "PATCH")).status, 400);
  assert.equal((await call("usr_ada", `${queue}/%E0%A4%A`, "DELETE")).status, 400);
  const changed = await call("usr_ada", `${queue}/${encodeURIComponent("m:1")}`, "PATCH", { text: "Wait a bit" });
  assert.deepEqual([changed.status, changed.payload.queued!.map((message) => message.text)], [200, ["Wait a bit"]]);
  assert.deepEqual([(await call("usr_ada", queue, "POST")).status, stopped], [200, [["s1"]]]);
  assert.equal((await call("usr_ada", `${queue}/m:1`, "DELETE")).status, 200);
  const late = await call("usr_ada", `${queue}/m:1`, "PATCH", { text: "Again" });
  assert.deepEqual([late.status, late.payload.error], [409, "already-read"]);
});
