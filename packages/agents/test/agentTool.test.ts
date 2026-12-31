import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, SpaceContext, SpaceRole, ToolExecutionContext } from "@polyth/contracts";
import { serverServiceKey } from "@polyth/plugins";
import { createScheduleService, type ScheduleTask } from "../src/index.ts";
import registerPackage, { scheduleTaskAccess } from "../src/serverEntry.ts";
import { AGENTS_SKILL_ID, AGENTS_TOOL_ID, AGENTS_TOOL_NAME, agentsSkill, clockTimerAnswer, createAgentsTool } from "../src/agentTool.ts";

const projects: Record<string, { id: string; name: string; spaceId: string }> = {
  prj_food: { id: "prj_food", name: "nutricompass", spaceId: "spc_a" },
  prj_other: { id: "prj_other", name: "other", spaceId: "spc_b" },
};
const member = (userId: string, spaceId: string, role: SpaceRole = "member"): SpaceContext => ({
  spaceId, spaceSlug: spaceId, userId, role, deployment: "server-trusted", storageDir: "/tmp/x",
});
const members: Record<string, SpaceContext> = {
  "usr_ada:spc_a": member("usr_ada", "spc_a"),
  "usr_bob:spc_a": member("usr_bob", "spc_a"),
  "usr_vic:spc_a": member("usr_vic", "spc_a", "viewer"),
};

function fixture(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "polyth-agents-tool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const woken: Array<{ id: string; input?: string }> = [];
  const service = createScheduleService({ file: join(root, "schedule.json"), runner: { async run() {} }, now: () => 1_000 });
  const runNow = service.runNow.bind(service);
  service.runNow = async (id, opts) => {
    woken.push({ id, ...(opts?.input ? { input: opts.input } : {}) });
    return service.get(id) ?? runNow(id, opts);
  };
  const tool = createAgentsTool({
    service,
    personSpace: (userId, spaceId) => members[`${userId}:${spaceId}`],
    project: async (space, id) => projects[id]?.spaceId === space.spaceId ? projects[id] : undefined,
    access: scheduleTaskAccess,
  });
  const call = (input: JsonObject, ctx: Partial<ToolExecutionContext> = {}) => tool.execute!(input, {
    sessionId: "ses_chat", projectId: "prj_food", cwd: "/food", spaceId: "spc_a", actorUserId: "usr_ada", ...ctx,
  });
  return { service, tool, call, woken };
}

const OTTO = {
  action: "create",
  name: "Otto",
  description: "Caring nutrition and health companion",
  charter: "You are Otto, a caring nutrition companion.",
  icon: "assist",
  color: "green",
  notebook: "Knows: the fridge has eggs.",
  heartbeat: { everyMinutes: 240, timeZone: "Europe/Kyiv", activeFrom: 540, activeTo: 1260, checklist: "Ask what was eaten if quiet." },
};

test("the skill routes 'create an agent in Polyth' to the tool instead of a child session or harness file", () => {
  const descriptor = agentsSkill.descriptor;
  const instructions = descriptor.kind === "skill" ? descriptor.instructions : "";
  assert.match(instructions, new RegExp(AGENTS_TOOL_NAME));
  assert.match(instructions, /not a delegated child session/);
  assert.equal(agentsSkill.descriptor.id.startsWith(`${agentsSkill.descriptor.owner}.`), true);
});

test("create makes an owned, on-demand Polyth Agent with rolling memory, heartbeat and notebook", async (t) => {
  const { service, call } = fixture(t);
  const result = await call(OTTO);
  const id = String(result.metadata?.agentId);
  const task = service.get(id)!;
  assert.equal(task.title, "Otto");
  assert.equal(task.projectId, "prj_food");
  assert.equal(task.spaceId, "spc_a");
  assert.equal(task.ownerUserId, "usr_ada");
  assert.equal(task.prompt, OTTO.charter);
  assert.equal(task.manualOnly, true);
  assert.equal(task.target?.mode, "dedicated-session");
  assert.equal(task.heartbeat?.everyMinutes, 240);
  assert.equal(task.icon, "assist");
  assert.equal(task.color, "green");
  assert.equal(task.notebook, OTTO.notebook);
  assert.equal(task.enabled, true);
  assert.match(result.output, /Created Polyth Agent “Otto”/);
  assert.match(result.output, /heartbeat every 240 min 09:00–21:00/);

  const listed = await call({ action: "list" });
  assert.match(listed.output, /1 Polyth Agent in project nutricompass/);
  assert.match(listed.output, new RegExp(id));
});

/** Whether a property schema admits `null`: a harness that validates the
 *  arguments against it drops an unexpected null before the tool sees it. */
const allowsNull = (schema: JsonObject | undefined): boolean => {
  const anyOf = schema?.anyOf as JsonObject[] | undefined;
  if (anyOf?.some((branch) => branch.type === "null")) return true;
  return Array.isArray(schema?.type) && (schema.type as string[]).includes("null");
};

test("update turns a heartbeat off, and the schema admits the null that does it", async (t) => {
  const { service, tool, call } = fixture(t);
  const id = String((await call(OTTO)).metadata?.agentId);
  assert.equal(service.get(id)?.heartbeat?.everyMinutes, 240);
  const descriptor = tool.descriptor;
  if (descriptor.kind !== "tool") throw new Error(`expected a tool, got ${descriptor.kind}`);
  const properties = (descriptor.inputSchema as JsonObject).properties as Record<string, JsonObject>;
  assert.equal(allowsNull(properties.heartbeat), true);
  assert.equal(allowsNull(properties.schedule), true);

  await call({ action: "update", agentId: id, heartbeat: null });
  assert.equal(service.get(id)?.heartbeat, undefined);
  assert.doesNotMatch((await call({ action: "get", agentId: id })).output, /heartbeat every/);
});

test("a schedule, updates and wakes go through the owner only", async (t) => {
  const { service, call, woken } = fixture(t);
  const { heartbeat: _heartbeat, ...scheduled } = OTTO;
  const id = String((await call({ ...scheduled, schedule: { cron: "0 9 * * *", timeZone: "Europe/Kyiv" } })).metadata?.agentId);
  assert.equal(service.get(id)?.manualOnly, undefined);
  assert.equal(service.get(id)?.cadence.kind, "cron");

  await call({ action: "update", agentId: id, description: "Gentle but firm", schedule: null });
  assert.equal(service.get(id)?.description, "Gentle but firm");
  assert.equal(service.get(id)?.manualOnly, true);

  await call({ action: "run", agentId: id, message: "What should I cook?" });
  assert.deepEqual(woken, [{ id, input: "What should I cook?" }]);

  // Kept for the next wake: nothing runs now, and `get` shows what waits.
  assert.match((await call({ action: "next-wake", agentId: id, message: "Plan Sunday's dinner too" })).output, /its next wake carries it once/);
  assert.equal(woken.length, 1);
  assert.deepEqual(service.get(id)?.nextWake?.map((note) => [note.text, note.by]), [["Plan Sunday's dinner too", "user"]]);
  assert.match((await call({ action: "get", agentId: id })).output, /For the next wake:\n- Plan Sunday's dinner too/);
  await assert.rejects(call({ action: "next-wake", agentId: id }), /needs a message/);

  // What it always looks after: the whole list at once; what stays keeps its record.
  await call({ action: "update", agentId: id, duties: ["The fridge is not empty", "Nobody eats alone"] });
  const kept = service.get(id)!.duties![1]!;
  await call({ action: "update", agentId: id, duties: ["Nobody eats alone", "Herbs are watered"] });
  assert.deepEqual(service.get(id)?.duties?.map((duty) => duty.text), ["Nobody eats alone", "Herbs are watered"]);
  assert.deepEqual(service.get(id)?.duties?.[0], kept);
  assert.match((await call({ action: "get", agentId: id })).output, /Always looks after:\n- Nobody eats alone\n- Herbs are watered/);
  await assert.rejects(call({ action: "update", agentId: id, name: "Half", duties: [7] }), /say what to look after/);
  assert.notEqual(service.get(id)?.title, "Half", "refused before anything changed");
  await call({ action: "update", agentId: id, duties: [] });
  assert.equal(service.get(id)?.duties, undefined);

  // Another member neither reads, changes nor wakes it; they learn only that it is not theirs to see.
  const bob = { actorUserId: "usr_bob" };
  await assert.rejects(call({ action: "get", agentId: id }, bob), { code: "not-found" });
  await assert.rejects(call({ action: "update", agentId: id, name: "Hijack" }, bob), { code: "not-found" });
  await assert.rejects(call({ action: "run", agentId: id }, bob), { code: "not-found" });
  await assert.rejects(call({ action: "next-wake", agentId: id, message: "hijack" }, bob), { code: "not-found" });
  assert.match((await call({ action: "list" }, bob)).output, /No Polyth Agents/);
});

test("create refuses system turns, viewers, foreign projects and bad input", async (t) => {
  const { service, call } = fixture(t);
  await assert.rejects(call(OTTO, { actorUserId: undefined }), { code: "forbidden" });
  await assert.rejects(call(OTTO, { actorUserId: "system:schedule" }), { code: "forbidden" });
  await assert.rejects(call(OTTO, { actorUserId: "usr_vic" }), { code: "forbidden" });
  await assert.rejects(call(OTTO, { actorUserId: "usr_stranger" }), { code: "forbidden" });
  await assert.rejects(call({ ...OTTO, projectId: "prj_other" }), { code: "not-found" });
  await assert.rejects(call({ ...OTTO, charter: " " }), { code: "invalid-input" });
  await assert.rejects(call({ ...OTTO, icon: "skull" }), { code: "invalid-input" });
  await assert.rejects(call({ ...OTTO, memory: "fresh" }), { code: "invalid-input" });
  assert.equal(service.list().length, 0);
});

test("event wakes are set, shown, replaced and removed through the tool; webhooks and scripts stay on the Agents page", async (t) => {
  const { service, call } = fixture(t);
  const issues = { id: "new-reports", kind: "integration", source: "github", on: ["issue-opened"],
    filters: [{ field: "repo", op: "equals", value: "Polyth/nightly-reports" }], pace: { quietMs: 60_000, coalesce: "batch", maxPerHour: 12 } };
  const created = await call({ ...OTTO, heartbeat: undefined, eventTriggers: [issues] } as unknown as JsonObject);
  const id = (created.metadata as { agentId: string }).agentId;
  assert.match(created.output, /1 event wake/);
  assert.deepEqual(service.get(id)!.eventTriggers, [issues]);
  const shown = await call({ action: "get", agentId: id });
  assert.match(shown.output, /Event wakes:\n- \{"id":"new-reports","kind":"integration","source":"github"/);

  await assert.rejects(call({ action: "update", agentId: id, eventTriggers: [{ id: "hook", kind: "webhook", on: [] }] } as unknown as JsonObject), { code: "invalid-input" });
  await assert.rejects(call({ action: "update", agentId: id, eventTriggers: [{ ...issues, script: "return { action: 'run' }" }] } as unknown as JsonObject), { code: "invalid-input" });
  await assert.rejects(call({ action: "update", agentId: id, eventTriggers: [{ ...issues, on: [] }] } as unknown as JsonObject), { code: "invalid-input" });
  await assert.rejects(call({ action: "update", agentId: id, eventTriggers: [{ ...issues }] } as unknown as JsonObject, { actorUserId: "usr_bob" }), { code: "not-found" });

  await call({ action: "update", agentId: id, eventTriggers: [{ ...issues, on: ["issue-opened", "push"] }] } as unknown as JsonObject);
  assert.deepEqual((service.get(id)!.eventTriggers![0] as { on: string[] }).on, ["issue-opened", "push"]);
  await call({ action: "update", agentId: id, eventTriggers: [] } as unknown as JsonObject);
  assert.deepEqual(service.get(id)!.eventTriggers ?? [], []);
});

test("list names the event sources an agent can wake on", async (t) => {
  const { service } = fixture(t);
  const tool = createAgentsTool({
    service,
    personSpace: (userId, spaceId) => members[`${userId}:${spaceId}`],
    project: async (space, id) => projects[id]?.spaceId === space.spaceId ? projects[id] : undefined,
    access: scheduleTaskAccess,
    sources: () => [{ id: "github", label: "GitHub", types: [{ id: "issue-opened", label: "Issue" }, { id: "push", label: "Commits" }], fields: [{ id: "repo", label: "Repo" }] }],
  });
  const listed = await tool.execute!({ action: "list" }, { sessionId: "ses_chat", projectId: "prj_food", cwd: "/food", spaceId: "spc_a", actorUserId: "usr_ada" } as ToolExecutionContext);
  assert.match(listed.output, /- github \(GitHub\): types issue-opened, push; filter fields repo/);
});

test("the package registers the skill and tool on enable and removes them on disable", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-agents-register-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registered = new Map<string, string>();
  const services = new Map<string, unknown>([[serverServiceKey("harness.capabilities").id, {
    register: (owner: string, contribution: { descriptor: { id: string; owner: string } }) => {
      assert.equal(contribution.descriptor.owner, owner);
      registered.set(contribution.descriptor.id, owner);
      return { dispose: () => { registered.delete(contribution.descriptor.id); } };
    },
  }]]);
  const host = {
    pluginId: "agents",
    deployment: "local-trusted",
    storageDir: join(dir, "shared"),
    projects: { list: async () => [], get: async () => undefined },
    systemSpaceContext: (spaceId: string) => ({ spaceId, userId: "system:test", storageDir: join(dir, spaceId) }),
    spaceStorage: (ctx: { spaceId: string }) => ({ root: join(dir, ctx.spaceId), packageDir: (id: string) => join(dir, ctx.spaceId, id), path: (relative: string) => join(dir, relative) }),
    forSpace: () => ({}),
    store: { projection: async () => undefined, events: async () => [] },
    services: {
      provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); },
      get: (key: { id: string }) => services.get(key.id),
    },
  };
  const pkg = registerPackage(host as never);
  await pkg.onEnable!();
  assert.deepEqual([...registered.keys()].sort(), ["agents.matter-result", "agents.matter-say", "agents.matter-start", "agents.matter-tell", "agents.recall", AGENTS_SKILL_ID, AGENTS_TOOL_ID]);
  await pkg.onDisable!();
  assert.equal(registered.size, 0);
});

test("the tool sets light checks and their model, and says so", async (t) => {
  const { service, call } = fixture(t);
  const beatModel = { providerID: "prov", modelID: "small", harnessId: "pi" };
  const made = await call({ ...OTTO, heartbeat: { ...OTTO.heartbeat, light: true }, beatModel });
  const id = String(made.metadata?.agentId);
  assert.equal(service.get(id)!.heartbeat!.light, true);
  assert.deepEqual(service.get(id)!.beatModel, beatModel);
  assert.match(made.output, /heartbeat every 240 min.*, light on small/);
  await call({ action: "update", agentId: id, beatModel: null });
  assert.equal(service.get(id)!.beatModel, undefined);
  await assert.rejects(async () => call({ action: "update", agentId: id, beatModel: { providerID: "prov", modelID: "small" } }), /needs a harness/);
  const plain = await call({ ...OTTO, name: "Plain" });
  assert.doesNotMatch(plain.output, /light/);
});

test("an agent that keeps time with long timers is sent to its own clock; a wait or two is let through", () => {
  const task = {
    id: "a-1", title: "Release watch", cadence: { kind: "cron", expression: "0 * * * *", timeZone: "Europe/Kyiv" }, eventTriggers: [{}, {}],
  } as unknown as ScheduleTask;
  const HOUR = 3600;
  assert.equal(clockTimerAnswer(task, { seconds: HOUR, earlier: [] }), undefined);
  assert.equal(clockTimerAnswer(task, { seconds: HOUR, earlier: [HOUR, 60, 300, 60] }), undefined, "short waits are not a clock");
  assert.equal(clockTimerAnswer(task, { seconds: 600, earlier: [HOUR, HOUR, HOUR] }), undefined);
  const answer = clockTimerAnswer(task, { seconds: HOUR, earlier: [HOUR, HOUR] })!;
  assert.match(answer, /woke you 2 times .*“Release watch”.*wakes you: schedule 0 \* \* \* \* \(Europe\/Kyiv\), 2 event wakes/);
  assert.ok(answer.includes('{"action":"update","agentId":"a-1","schedule":{"cron":"0 * * * *","timeZone":"Europe/Kyiv"}}'));
  assert.match(answer, /finish with your Report line/);
  const file = clockTimerAnswer({ ...task, source: "loop-file", sourcePath: ".agents/agents/watch.md" }, { seconds: HOUR, earlier: [HOUR, HOUR] })!;
  assert.match(file, /set in \.agents\/agents\/watch\.md/);
  assert.doesNotMatch(file, /"action"/, "a file agent is changed in its file");
});
