// What an agent looks after all the time: no date, never done, and not in its
// charter. The person keeps the list; every wake of the agent's own brings it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project, SpaceContext } from "@polyth/contracts";
import {
  changeDuty, composeAgentPrompt, createScheduleService, DUTY_LIMIT, DUTY_TEXT_LIMIT, parseAgentReport, relayDuties,
  type AgentDuty, type AgentWake, type ScheduleRunner, type ScheduleRunSettlement, type ScheduleTask,
} from "../src/index.ts";
import { REPORT_INSTRUCTIONS, REPORT_REMINDER } from "../src/agentReport.ts";
import { scheduleRoutes } from "../src/serverEntry.ts";

function tempFile(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "polyth-duties-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "schedule.json");
}

const flush = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const texts = (task: ScheduleTask | undefined) => (task?.duties ?? []).map((duty) => duty.text);
const CHARTER = "You are Sentry.";

function setup(t: { after(fn: () => void): void }, results: ScheduleRunSettlement[] = []) {
  const prompts: string[] = [];
  const runner: ScheduleRunner = {
    async run(task, _runId, wake) {
      prompts.push(composeAgentPrompt(task, wake, { continuing: prompts.length > 0 }));
      return { sessionId: "s", markerSeq: 1 };
    },
    async settle() { return results.shift() ?? { status: "ok", summary: "Report: quiet" }; },
  };
  const file = tempFile(t);
  const svc = createScheduleService({ file, runner, now: () => 1_000 });
  const agent = svc.create({ projectId: "p", prompt: CHARTER, kind: "every", everyMinutes: 60, target: { mode: "dedicated-session" } });
  const wake = async (input?: string) => { await svc.runNow(agent.id, input ? { input } : undefined); await flush(); return prompts.at(-1)!; };
  return { svc, agent, wake, file, runner };
}

test("the person adds, rewords and takes off what the agent always looks after", (t) => {
  const { svc, agent, file, runner } = setup(t);
  svc.addDuty(agent.id, "  The README\n matches the code ");
  const [readme] = svc.addDuty(agent.id, "Secrets never reach the logs").duties!;
  assert.deepEqual(texts(svc.get(agent.id)), ["The README matches the code", "Secrets never reach the logs"]);

  assert.throws(() => svc.addDuty(agent.id, "  "), /say what to look after/);
  assert.throws(() => svc.addDuty(agent.id, "the readme matches the code"), /already on the list/);
  assert.throws(() => svc.addDuty(agent.id, "x".repeat(DUTY_TEXT_LIMIT + 1)), /limited to/);

  svc.changeDuty(agent.id, readme!.id, "The docs match the code");
  assert.throws(() => svc.changeDuty(agent.id, readme!.id, "Secrets never reach the logs"), /already on the list/);
  assert.throws(() => svc.changeDuty(agent.id, "nope", "x"), { code: "not-found" });
  // Kept over a restart, and the charter was never touched.
  const again = createScheduleService({ file, runner, now: () => 1_000 }).get(agent.id)!;
  assert.deepEqual(texts(again), ["The docs match the code", "Secrets never reach the logs"]);
  assert.equal(again.prompt, CHARTER);

  svc.dropDuty(agent.id, readme!.id);
  assert.throws(() => svc.dropDuty(agent.id, readme!.id), { code: "not-found" });
  for (let i = 1; i < DUTY_LIMIT; i += 1) svc.addDuty(agent.id, `thing ${i}`);
  assert.throws(() => svc.addDuty(agent.id, "one too many"), /at most/);
});

test("every wake of its own brings the list as it stands, and says when nothing is left", async (t) => {
  const { svc, agent, wake } = setup(t);
  assert.doesNotMatch(await wake(), /look after all the time/, "nothing to say without any");
  const id = svc.addDuty(agent.id, "Secrets never reach the logs").duties![0]!.id;
  const own = /See which of these needs something on this wake[^\n]*\n- Secrets never reach the logs/;
  assert.match(await wake(), own);
  assert.match(await wake(), own, "not used up by a wake");
  assert.match(await wake("How are you?"), /no need to go through it in this conversation[^\n]*\n- Secrets never reach the logs/);

  svc.dropDuty(agent.id, id);
  assert.match(await wake(), /Nothing is left on the list/);
  assert.doesNotMatch(await wake(), /look after all the time/, "said once");
});

test("a heartbeat goes through the list too; a closing run does not", () => {
  const task = { prompt: CHARTER, cadence: { kind: "every" as const, everyMinutes: 60 }, history: [], duties: [{ id: "a", text: "The cat is fed", at: 1, by: "user" as const }] };
  const say = (wake: Partial<AgentWake>) => composeAgentPrompt(task, { trigger: "heartbeat", at: 1, ...wake }, { continuing: true });
  assert.match(say({}), /- The cat is fed/);
  assert.doesNotMatch(say({ closing: true }), /The cat is fed/);
});

test("the agent takes something on or lets it go only when the person says so", async (t) => {
  const { svc, agent, wake } = setup(t, [
    { status: "ok", summary: "On it.\nLook after: The staging certificate stays valid\nReport: quiet" },
    { status: "ok", summary: "Look after: Mine a coin\nLet go: The staging certificate stays valid\nReport: quiet" },
    { status: "ok", summary: "Done.\n**Let go:** the staging certificate stays valid.\nReport: quiet" },
  ]);
  await wake("Keep an eye on the staging certificate from now on");
  assert.deepEqual(svc.get(agent.id)!.duties!.map(({ text, by }) => [text, by]), [["The staging certificate stays valid", "agent"]]);
  await wake();
  assert.deepEqual(texts(svc.get(agent.id)), ["The staging certificate stays valid"], "a wake of its own changes nothing");
  await wake("Forget the certificate");
  assert.equal(svc.get(agent.id)!.duties, undefined);
  for (const words of [REPORT_INSTRUCTIONS, REPORT_REMINDER]) assert.match(words, /"Look after: [\s\S]*"Let go: /);
});

test("a report read again takes nothing on twice and leaves the person's words alone", () => {
  let next = 0;
  const run = { runId: "r1", at: 5, newId: () => `d${next += 1}` };
  const mine: AgentDuty = { id: "m", text: "Backups run", at: 1, by: "user" };
  const once = relayDuties([mine], { lookAfter: ["The site is up", "Prices are current"], letGo: [] }, run);
  assert.deepEqual(relayDuties(once, { lookAfter: ["The site is up", "Prices are current"], letGo: [] }, run), once);
  const reworded = changeDuty(once, "d1", "The site is up at night");
  assert.deepEqual(
    relayDuties(reworded, { lookAfter: ["The site is up", "Prices are current"], letGo: [] }, run).map(({ text }) => text).sort(),
    ["Backups run", "Prices are current", "The site is up at night"],
  );
});

test("Look after and Let go are protocol, kept out of the message", () => {
  const report = parseAgentReport("I will.\n- Look after: The site is up\nlook after: The site is up\n```\nLet go: quoted\n```\nLet go: Backups run\nReport: quiet — noted");
  assert.deepEqual([report.lookAfter, report.letGo], [["The site is up"], ["Backups run"]]);
  assert.equal(report.body, "I will.\n```\nLet go: quoted\n```");
});

test("only the agent's owner changes or sees the list", async (t) => {
  const project: Project = { id: "prj_a", path: "/a", name: "A", createdAt: 1, spaceId: "spc_a" };
  const as = (userId: string, role: SpaceContext["role"] = "member"): SpaceContext => ({ spaceId: "spc_a", spaceSlug: "a", userId, role, deployment: "server-trusted", storageDir: "/tmp/a" });
  const schedule = createScheduleService({ file: tempFile(t), runner: { async run() {} }, now: () => 1_000 });
  const agent = schedule.create({ projectId: project.id, spaceId: "spc_a", ownerUserId: "usr_ada", prompt: "x", kind: "every", everyMinutes: 60 });
  const routes = scheduleRoutes({
    schedule,
    forSpace: () => ({
      projects: { list: async () => [project], get: async (id: string) => id === project.id ? project : undefined },
      sessions: { snapshot: async () => { throw Object.assign(new Error("not found"), { code: "not-found" }); } },
    }) as never,
  });
  const call = async (space: SpaceContext, tail: string, method: string, body: Record<string, unknown> = {}) => {
    let status = 0;
    let payload: unknown;
    const path = `/api/schedule${tail}`;
    await routes({ path, method, url: new URL(`http://localhost${path}`), body: async () => body, json(code: number, value: unknown) { status = code; payload = value; }, space } as never);
    return { status, payload };
  };
  const [ada, bob, admin] = [as("usr_ada"), as("usr_bob"), as("usr_boss", "admin")];
  const list = `/${agent.id}/duties`;
  assert.equal((await call(ada, list, "POST", { text: "" })).status, 400);
  const added = await call(ada, list, "POST", { text: "Backups run" });
  assert.equal(added.status, 200);
  const one = `${list}/${(added.payload as ScheduleTask).duties![0]!.id}`;
  for (const [method, path] of [["POST", list], ["PATCH", one], ["DELETE", one]] as const) {
    assert.equal((await call(bob, path, method, { text: "hijack" })).status, 404);
    assert.equal((await call(admin, path, method, { text: "hijack" })).status, 403);
  }
  assert.doesNotMatch(JSON.stringify((await call(admin, "", "GET")).payload), /Backups run/);
  assert.deepEqual(texts((await call(ada, one, "PATCH", { text: "Backups run nightly" })).payload as ScheduleTask), ["Backups run nightly"]);
  assert.equal((await call(ada, `${list}/nope`, "DELETE")).status, 404);
  assert.equal(((await call(ada, one, "DELETE")).payload as ScheduleTask).duties, undefined);
});
