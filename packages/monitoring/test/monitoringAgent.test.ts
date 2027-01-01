import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Project, SpaceContext, SpaceStorage, ToolExecutionContext } from "@polyth/contracts";
import { AGENT_EVENT_SOURCES, type AgentEventPublication, type ServerPackageHost } from "@polyth/plugins";
import { DENIED_RULE, type MonitoringPolicy, type MonitoringSnapshot } from "../src/contracts.ts";
import { AGENTS_SERVICE_KEY, createResponders, RESPONDER_TRIGGER_ID, type AgentLike } from "../src/agent.ts";
import { createMonitoringAlerts, decideDispatch, stepAlerts } from "../src/alerts.ts";
import { failure, policyStore } from "../src/policy.ts";
import { createMonitoringService } from "../src/service.ts";

const fixtures = resolve(import.meta.dirname, "../../../.scratch/monitoring/tests");
mkdirSync(fixtures, { recursive: true });
const directory = (t: test.TestContext) => {
  const root = mkdtempSync(join(fixtures, "agent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const storage = (root: string): SpaceStorage => ({ root,
  packageDir(id) { const dir = join(root, "packages", id); mkdirSync(dir, { recursive: true }); return dir; },
  path: (rel) => join(root, rel),
});

function fakeAgents() {
  const tasks: AgentLike[] = [];
  const created: Array<Record<string, unknown>> = [];
  const runs: Array<{ id: string; input?: string }> = [];
  const sessions: Record<string, string> = {};
  let failCreate = false;
  return {
    tasks, created, runs, sessions,
    failNextCreates() { failCreate = true; },
    list: (projectId?: string) => tasks.filter((task) => !projectId || task.projectId === projectId),
    get: (id: string) => tasks.find((task) => task.id === id),
    create(input: Record<string, unknown>): AgentLike {
      created.push(input);
      if (failCreate) throw Object.assign(new Error("unconfirmed"), { code: "unavailable" });
      const task = { id: `agent-${created.length}`, projectId: input.projectId as string, spaceId: input.spaceId as string, title: input.title as string,
        enabled: input.enabled !== false, eventTriggers: input.eventTriggers as AgentLike["eventTriggers"] };
      tasks.push(task);
      return task;
    },
    update: (id: string, patch: { prompt: string }) => Object.assign(tasks.find((task) => task.id === id)!, patch),
    runNow: async (id: string, opts?: { input?: string }) => { runs.push({ id, input: opts?.input }); return {}; },
    agentForSession: (sessionId: string) => sessions[sessionId] ? { agentId: sessions[sessionId]! } : undefined,
  };
}

const T0 = 10_000_000;
const MIN = 60_000;

test("a warning is told once per episode, after it lasted the policy's sustain time", () => {
  const timing = { sustainMs: 0, repeatMs: 15 * MIN };
  let step = stepAlerts(undefined, ["load"], T0, timing);
  assert.deepEqual(step.due, [], "the first sample is a baseline");
  step = stepAlerts(step.state, ["load"], T0 + MIN, timing);
  assert.deepEqual(step.due, []);
  step = stepAlerts(step.state, [], T0 + 2 * MIN, timing);
  step = stepAlerts(step.state, ["load"], T0 + 3 * MIN, timing);
  assert.deepEqual(step.due, [], "back inside the repeat window: the same episode");
  step = stepAlerts(step.state, [], T0 + 4 * MIN, timing);
  step = stepAlerts(step.state, ["load", "memory"], T0 + 19 * MIN, timing);
  assert.deepEqual(step.due, ["load", "memory"], "absent for the whole window: a new episode; a new warning is news");

  const held = { sustainMs: 5 * MIN, repeatMs: 15 * MIN };
  step = stepAlerts(undefined, [], T0, held);
  step = stepAlerts(step.state, ["memory"], T0 + MIN, held);
  step = stepAlerts(step.state, ["memory"], T0 + 5 * MIN, held);
  assert.deepEqual(step.due, [], "four minutes is not five");
  step = stepAlerts(step.state, ["memory"], T0 + 6 * MIN, held);
  assert.deepEqual(step.due, ["memory"]);
  step = stepAlerts(step.state, ["memory"], T0 + 7 * MIN, held);
  assert.deepEqual(step.due, [], "told once");

  step = stepAlerts(undefined, [], T0, held);
  step = stepAlerts(step.state, ["disk"], T0 + MIN, held);
  step = stepAlerts(step.state, [], T0 + 3 * MIN, held);
  step = stepAlerts(step.state, ["disk"], T0 + 4 * MIN, held);
  step = stepAlerts(step.state, ["disk"], T0 + 8 * MIN, held);
  assert.deepEqual(step.due, [], "a gap restarts the sustain clock");
  step = stepAlerts(step.state, ["disk"], T0 + 9 * MIN, held);
  assert.deepEqual(step.due, ["disk"]);
});

test("the dispatch: the Monitoring agent while active, nothing while paused, a chat without one", () => {
  const access = { metrics: true, services: true, logs: false, processes: false };
  const base = { alert: { type: "load-high" as const }, access, subscribed: false, claimedElsewhere: false };
  assert.deepEqual(decideDispatch({ ...base, responder: "active" }), { action: "agent", ping: false });
  assert.deepEqual(decideDispatch({ ...base, responder: "active", subscribed: true }), { action: "agent", ping: true }, "the project's own agents hear it too");
  assert.deepEqual(decideDispatch({ ...base, responder: "paused" }), { action: "none", reason: "paused" });
  assert.deepEqual(decideDispatch({ ...base, responder: "paused", subscribed: true }), { action: "ping" });
  for (const responder of ["unavailable", "none", "removed"] as const) assert.deepEqual(decideDispatch({ ...base, responder }), { action: "session" });
  assert.deepEqual(decideDispatch({ ...base, responder: "active", agent: false }), { action: "none", reason: "off" });
  assert.deepEqual(decideDispatch({ ...base, responder: "active", claimedElsewhere: true }), { action: "none", reason: "duplicate" });
  assert.deepEqual(decideDispatch({ ...base, responder: "active", access: { ...access, metrics: false } }), { action: "none", reason: "denied" });
  assert.deepEqual(decideDispatch({ ...base, alert: { type: "endpoint-down" }, responder: "active", access: { ...access, metrics: false } }), { action: "none", reason: "denied" },
    "address checks are readings: the metrics grant");
  assert.deepEqual(decideDispatch({ ...base, responder: "active", incident: { sessionId: "chat", open: true } }), { action: "notify", sessionId: "chat" },
    "a person's chat already on the incident keeps it");
});

test("watched signals and timing survive an older writer; bad values are refused", (t) => {
  const store = policyStore(storage(directory(t)));
  const old = { agentAccess: { metrics: true, services: false, logs: false }, serviceUnits: [], logPaths: [], memoryWarningPercent: 85, loadWarningRatio: 1 };
  const first = store.put("p", { ...old, watch: { memory: false, load: true, disk: true, service: false }, sustainMinutes: 5, repeatMinutes: 60 }, 0);
  assert.deepEqual([first.watch, first.sustainMinutes, first.repeatMinutes], [{ memory: false, load: true, disk: true, service: false }, 5, 60]);
  const second = store.put("p", old, 1);
  assert.deepEqual([second.watch, second.sustainMinutes, second.repeatMinutes], [{ memory: false, load: true, disk: true, service: false }, 5, 60]);
  assert.throws(() => store.put("p", { ...old, sustainMinutes: 61 }, 2), { code: "invalid-input" });
  assert.throws(() => store.put("p", { ...old, repeatMinutes: 4 }, 2), { code: "invalid-input" });
  assert.throws(() => store.put("p", { ...old, watch: { memory: true } }, 2), { code: "invalid-input" });
  assert.equal(store.get("p").revision, 2);
});

test("only the instance owner points an address check at a private address; the stored reach is server-owned", (t) => {
  const store = policyStore(storage(directory(t)));
  const old = { agentAccess: { metrics: true, services: false, logs: false }, serviceUnits: [], logPaths: [], memoryWarningPercent: 85, loadWarningRatio: 1 };
  const check = { id: "health", name: "Health", kind: "http", target: "http://127.0.0.1:8080/health", enabled: true };
  assert.throws(() => store.put("p", { ...old, endpoints: [check] }, 0, "admin", "public"), { code: "forbidden" });
  assert.equal(store.put("p", { ...old, endpoints: [{ ...check, network: "public" }] }, 0, "owner", "any").endpoints![0]!.network, "any");
  const kept = store.put("p", { ...old, endpoints: [{ ...check, name: "Health page", network: "public" }] }, 1, "admin", "public");
  assert.deepEqual([kept.endpoints![0]!.name, kept.endpoints![0]!.network], ["Health page", "any"], "an unchanged target keeps what the owner allowed");
  assert.throws(() => store.put("p", { ...old, endpoints: [{ ...check, target: "http://10.0.0.5/" }] }, 2, "admin", "public"), { code: "forbidden" });
  assert.equal(store.put("p", old, 2, "admin", "public").endpoints!.length, 1, "an older writer keeps the checks");
});

function responderHost(root: string, agents: ReturnType<typeof fakeAgents> | undefined, sources?: unknown) {
  return {
    systemSpaceContext: (spaceId: string) => ({ spaceId }),
    spaceStorage: (space: { spaceId: string }) => storage(join(root, space.spaceId)),
    services: { get: (key: { id: string }) => key.id === AGENTS_SERVICE_KEY.id ? agents : key.id === AGENT_EVENT_SOURCES.id ? sources : undefined },
  } as unknown as ServerPackageHost;
}

test("the Monitoring agent is made once, visible, waking on Monitoring only for events routed to it", (t) => {
  const root = directory(t);
  const agents = fakeAgents();
  const responders = createResponders(responderHost(root, agents));
  assert.equal(responders.of("s").state, "none");
  const made = responders.ensure("s", "p", "u1", { locale: "uk" });
  assert.equal(made.state, "active");
  const input = agents.created[0]!;
  assert.equal(input.ownerUserId, "u1");
  assert.equal(input.title, "Моніторинг");
  assert.equal(input.manualOnly, true);
  assert.deepEqual(input.target, { mode: "dedicated-session" });
  // Not an agent a person made: the person's default does not apply to it.
  assert.equal(input.conversations, "manual");
  const trigger = (input.eventTriggers as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual([trigger.id, trigger.kind, trigger.source], [RESPONDER_TRIGGER_ID, "integration", "monitoring"]);
  assert.deepEqual(trigger.filters, [{ field: "route", op: "equals", value: "agent" }]);
  assert.ok((trigger.on as string[]).includes("endpoint-down"));
  assert.match(String(input.prompt), /machine/);
  assert.equal(responders.ensure("s", "q", "u2").agent!.id, made.agent!.id, "one per Space");
  assert.equal(agents.created.length, 1);

  agents.tasks[0]!.enabled = false;
  assert.equal(responders.of("s").state, "paused");
  agents.tasks[0]!.enabled = true;
  const wakes = agents.tasks[0]!.eventTriggers;
  agents.tasks[0]!.eventTriggers = [];
  assert.equal(responders.of("s").state, "paused", "a person took Monitoring's wake off it");
  agents.tasks[0]!.eventTriggers = wakes;

  rmSync(join(root, "s", "packages", "monitoring", "agent.json"));
  assert.equal(responders.of("s").state, "active", "a lost record finds the agent again by its wake");
  assert.ok(existsSync(join(root, "s", "packages", "monitoring", "agent.json")));

  agents.tasks.length = 0;
  assert.equal(responders.of("s").state, "removed");
  assert.equal(responders.ensure("s", "p", "u1").state, "removed", "a removed agent is not made again by itself");
  assert.equal(responders.ensure("s", "p", "u1", { again: true }).state, "active", "a person may make it again");
  assert.equal(agents.created.length, 2);
});

test("a charter with the old rule about denied operations gets the new one; the rest of it stays the person's", (t) => {
  const agents = fakeAgents();
  const responders = createResponders(responderHost(directory(t), agents));
  responders.ensure("s", "p", "u1");
  agents.tasks[0]!.prompt = "Mine.\nNever bypass a denied Monitoring operation using shell, SSH, files or another agent. Do not change your own access policy.\nMine too.";
  responders.of("s");
  assert.equal(agents.tasks[0]!.prompt, `Mine.\n${DENIED_RULE}\nMine too.`);
});

test("without the Agents package, or with it disabled, there is no Monitoring agent; the loop never repeats an uncertain create", (t) => {
  const root = directory(t);
  assert.equal(createResponders(responderHost(root, undefined)).of("s").state, "unavailable");
  const disabled = new Proxy({}, { get() { throw Object.assign(new Error("planner is not enabled"), { code: "unavailable" }); } });
  assert.equal(createResponders(responderHost(root, disabled as never)).of("s").state, "unavailable");
  const agents = fakeAgents();
  agents.failNextCreates();
  const responders = createResponders(responderHost(root, agents));
  assert.throws(() => responders.ensure("s", "p", "u1", { fromLoop: true }));
  assert.equal(responders.ensure("s", "p", "u1", { fromLoop: true }).state, "none");
  assert.equal(agents.created.length, 1);
});

const reading = (warnings: MonitoringSnapshot["warnings"]): MonitoringSnapshot => ({
  host: { projectId: "p", name: "Web", kind: "local", supported: true, fileTailsAvailable: true, hostLogsAvailable: true, canEditPolicy: true, machineId: "local", processesAvailable: true },
  sampledAt: 0, warnings, servicesAvailable: true,
  metrics: { hostname: "web-1", platform: "linux", cpuCount: 2, load: [3, 3, 3], memoryTotal: 100, memoryAvailable: 5, uptimeSeconds: 1, disks: [{ mount: "/", size: 100, used: 95, available: 5 }] },
  services: [{ unit: "nginx.service", state: "failed" }],
});

test("the loop makes the Monitoring agent, wakes it with an event only it receives, and falls back to a labelled chat once it is removed", async (t) => {
  const root = directory(t);
  const agents = fakeAgents();
  const published: AgentEventPublication[] = [];
  const sources = { register: () => ({ dispose() {} }), publish: (event: AgentEventPublication) => published.push(event), subscribed: () => [], subscriptions: () => [] };
  const created: Array<Record<string, unknown>> = [];
  let warnings: MonitoringSnapshot["warnings"] = [];
  const host = {
    ...responderHost(root, agents, sources),
    projects: { list: async () => [{ id: "p", spaceId: "s", name: "Web" }] },
    forSpace: () => ({ sessions: {
      create: async (input: Record<string, unknown>) => { created.push(input); return { id: `chat-${created.length}` }; },
      send: async () => ({}),
      snapshot: async () => ({ status: "idle" }),
    } }),
  } as unknown as ServerPackageHost;
  const policy = { agentAccess: { metrics: true, services: true, logs: false, processes: false }, onIncident: { agent: true, notifyUserId: "u1" },
    memoryWarningPercent: 85, loadWarningRatio: 1, diskWarningPercent: 90 } as unknown as MonitoringPolicy;
  const service = { policy: async () => policy, snapshot: async () => reading(warnings) };
  let clock = T0;
  const alerts = createMonitoringAlerts(host, service as never, 60_000, undefined, () => clock);
  await alerts.tick();
  assert.equal(agents.created.length, 1, "a machine handing incidents to an agent gets the Monitoring agent, visibly");
  assert.equal(agents.created[0]!.ownerUserId, "u1", "acting for whoever turned the agent on");
  assert.equal(published.length, 0);

  warnings = ["load"]; clock += MIN;
  await alerts.tick();
  assert.equal(created.length, 0, "no hidden chat");
  assert.equal(published.length, 1);
  const event = published[0]!;
  assert.deepEqual([event.type, event.projectId, event.target], ["load-high", "p", { agentId: "agent-1", triggerId: RESPONDER_TRIGGER_ID }]);
  assert.deepEqual([event.fields?.machine, event.fields?.route], ["p", "agent"]);
  assert.match(event.fields!.text!, /machine: "p"/);
  const stored = JSON.parse(readFileSync(join(root, "s", "packages", "monitoring", "incidents.json"), "utf8")) as { projects: Record<string, { agentId?: string; sessionId?: string }> };
  assert.deepEqual([stored.projects.p!.agentId, stored.projects.p!.sessionId], ["agent-1", undefined]);

  agents.tasks[0]!.enabled = false;
  warnings = ["load", "memory"]; clock += MIN;
  await alerts.tick();
  assert.deepEqual([published.length, created.length], [1, 0], "a paused Monitoring agent means nobody is woken");

  agents.tasks.length = 0;
  warnings = ["load", "memory", "service"]; clock += MIN;
  await alerts.tick();
  assert.equal(agents.created.length, 1, "a removed agent is not made again by the loop");
  assert.deepEqual(created.map((item) => item.title), ["Monitoring · Service down on Web"]);
  alerts.stop();
});

test("only the Monitoring agent reads another machine, and only one that hands it its incidents", async (t) => {
  const root = directory(t);
  const one: SpaceContext = { spaceId: "one", spaceSlug: "one", userId: "owner", role: "owner", deployment: "local-trusted", storageDir: join(root, "one") };
  const projects = [
    { id: "a", spaceId: "one", name: "Home", path: root },
    { id: "b", spaceId: "one", name: "Routed", path: root, remote: { kind: "ssh", connectionId: "c" } },
    { id: "c", spaceId: "one", name: "Not routed", path: root, remote: { kind: "ssh", connectionId: "c" } },
    { id: "x", spaceId: "two", name: "Foreign", path: root, remote: { kind: "ssh", connectionId: "c" } },
  ] as unknown as Project[];
  const agents = fakeAgents();
  const host = {
    pluginId: "monitoring", deployment: "local-trusted",
    services: { get: (key: { id: string }) => key.id === AGENTS_SERVICE_KEY.id ? agents : undefined },
    projects: { list: async () => projects },
    spaceStorage: (space: SpaceContext) => storage(space.storageDir),
    systemSpaceContext: (id: string) => id === "one" ? one : (() => { throw failure("not-found", "Space not found"); })(),
    forSpace: (space: SpaceContext) => ({
      projects: { get: async (id: string) => projects.find((p) => p.id === id && p.spaceId === space.spaceId), list: async () => projects.filter((p) => p.spaceId === space.spaceId) },
      sessions: { snapshot: async (id: string) => ({ spaceId: "one", projectId: id === "foreign" ? "x" : "a" }) },
    }),
  } as unknown as ServerPackageHost;
  const service = createMonitoringService(host);
  service.enable();
  const allow = { agentAccess: { metrics: true, services: false, logs: false }, serviceUnits: [], logPaths: [], memoryWarningPercent: 85, loadWarningRatio: 1 };
  await service.putPolicy(one, "b", { ...allow, onIncident: { agent: true } }, 0, { locale: "en" });
  await service.putPolicy(one, "c", { ...allow, onIncident: { agent: false } }, 0);
  assert.equal(agents.created.length, 1, "saving a machine that hands incidents to an agent made the Monitoring agent");
  assert.equal(agents.created[0]!.projectId, "b");
  agents.sessions["agent-run"] = "agent-1";
  const asAgent: ToolExecutionContext = { spaceId: "one", sessionId: "agent-run", projectId: "a", cwd: root };
  const asOther: ToolExecutionContext = { ...asAgent, sessionId: "someone" };

  const read = await service.agentRead({ action: "policy", machine: "b" }, asAgent) as { machine: string };
  assert.equal(read.machine, "b");
  await assert.rejects(service.agentRead({ action: "policy", machine: "c" }, asAgent), { code: "not-found" });
  await assert.rejects(service.agentRead({ action: "policy", machine: "x" }, asAgent), { code: "not-found" }, "a foreign Space's machine does not exist");
  await assert.rejects(service.agentRead({ action: "policy", machine: "b" }, asOther), { code: "forbidden" });
  await assert.rejects(service.agentRead({ action: "policy", machine: 7 }, asAgent), { code: "invalid-input" });
  const own = await service.agentRead({ action: "policy" }, asOther) as { machine: string };
  assert.equal(own.machine, "a", "without machine: the current project, for anyone");

  const listed = await service.agentRead({ action: "machines" }, asAgent) as { monitoringAgent: boolean; machines: Array<{ machine: string }> };
  assert.deepEqual([listed.monitoringAgent, listed.machines.map((item) => item.machine)], [true, ["a", "b"]]);
  const other = await service.agentRead({ action: "machines" }, asOther) as { monitoringAgent: boolean; machines: Array<{ machine: string }> };
  assert.deepEqual([other.monitoringAgent, other.machines.map((item) => item.machine)], [false, ["a"]]);

  const state = await service.agentState(one);
  assert.deepEqual([state.state, state.agentId, state.projectId, state.projectName, state.machines?.map((item) => item.projectId)], ["active", "agent-1", "b", "Routed", ["b"]]);
  await assert.rejects(service.createAgent({ ...one, role: "member" } as SpaceContext, "a"), { code: "forbidden" });
});
