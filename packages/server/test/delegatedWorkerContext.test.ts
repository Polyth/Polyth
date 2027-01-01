// A chat an agent opened with agent.spawn starts with less text than a chat a
// person opened: what each of them gets, on which harness, and how the server
// knows (never from text).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  AgentCapabilityDescriptor, AgentRuntime, HarnessCapabilityTargetLifetime, HarnessContext, HarnessProvider,
  HarnessProvisioningPlan, ProjectService, RuntimeCapabilities, SessionProjection, SpaceContext,
} from "@polyth/contracts";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { PermissionService } from "@polyth/permissions";
import { ACCOUNT_CONNECTORS_SOURCE_ID, DELEGATED_WORKER_SOURCE_ID, type ContextSourcePolicy } from "@polyth/plugins";
import { createStore } from "@polyth/session";
import { createAgentToolBridge } from "../src/agentTools.ts";
import { createBehaviorService, type BehaviorSection } from "../src/behavior.ts";
import { createCapabilityProvisioningController } from "../src/capabilityProvisioning.ts";
import { createContextSourceStates } from "../src/contextSources.ts";
import { delegatedWorkerSection, delegatedWorkerText, isDelegatedWorker, WORKER_SKILL_OWNERS, workerLeavesOut } from "../src/delegatedWorker.ts";
import { createMcpConfigService } from "../src/mcp.ts";
import { createSessionService } from "../src/sessions.ts";
import { forkableProjection } from "../src/sessions/facts.ts";
import { mockHarnessRegistry } from "./harnessRegistryMock.ts";

const packageSection = (id: string): BehaviorSection => ({ id, owner: id, title: id, text: `## ${id}`, locked: false });
const lockedSection = (id: string): BehaviorSection => ({ ...packageSection(id), locked: true });
const base = { scope: "space" as const, revision: "1" };
const instruction = (id: string, owner: string): AgentCapabilityDescriptor =>
  ({ ...base, id, owner, kind: "instruction", title: id, text: `text of ${id}` });
const skill = (id: string, owner: string): AgentCapabilityDescriptor =>
  ({ ...base, id, owner, kind: "skill", name: id.replaceAll(".", "-"), title: id, description: "d", instructions: "i" });
const tool = (id: string, owner: string): AgentCapabilityDescriptor =>
  ({ ...base, id, owner, kind: "tool", name: id.replaceAll(".", "_"), description: "d", inputSchema: { type: "object" }, trust: "workspace", mutating: true });

const CONTRIBUTIONS: AgentCapabilityDescriptor[] = [
  instruction("git.policy.polyth-ci", "git"),
  instruction("git.policy.polyth-commit-message", "git"),
  instruction("git.policy.polyth-git-publish", "git"),
  instruction("harness-runtime.polyth-delegation-policy", "harness-runtime"),
  instruction("memory.long-term-memory-policy", "memory"),
  instruction("personal-coach.behavior", "personal-coach"),
  instruction("wait.policy.polyth-wait", "wait"),
  skill("browser.skill.polyth-browser", "browser"),
  skill("chat-blocks.skill", "chat-blocks"),
  skill("commands.skill.mine", "commands"),
  skill("harness-runtime.skill.polyth-sessions", "harness-runtime"),
  skill("secure-safe.skill.polyth-secure-safe", "secure-safe"),
  skill("wait.skill.polyth-wait", "wait"),
  skill("web-search.skill.web-search", "web-search"),
  tool("harness-runtime.polyth-control", "harness-runtime"),
  tool("memory.memory_search", "memory"),
];

const PERSON_TEXT = [
  "behavior:custom", "behavior:secure-safe", "behavior:chat-blocks", "behavior:page-apps", "behavior:privacy", "behavior:questions",
  "behavior:chat-links", "behavior:long-running", "behavior:shell-tools", "behavior:global-rules", "behavior:delegation-routing",
];
const WORKER_TEXT = [
  "behavior:custom", "behavior:secure-safe", "behavior:privacy", "behavior:long-running", "behavior:shell-tools", DELEGATED_WORKER_SOURCE_ID,
];
const TOOLS = ["harness-runtime.polyth-control", "memory.memory_search"];
const PERSON_CAPABILITIES = CONTRIBUTIONS.map((item) => item.id);
const WORKER_CAPABILITIES = [
  "browser.skill.polyth-browser", "commands.skill.mine", "git.policy.polyth-commit-message", "personal-coach.behavior",
  "secure-safe.skill.polyth-secure-safe", "wait.policy.polyth-wait", "wait.skill.polyth-wait", "web-search.skill.web-search", ...TOOLS,
];

const CONNECTORS = "claude.ai connectors (mail, calendar and so on)";
const spaceOf = (dir: string): SpaceContext =>
  ({ spaceId: "space-a", spaceSlug: "test", userId: "usr_test", role: "owner", deployment: "local-trusted", storageDir: dir });

async function rig(options: { harnessId?: string; lifetime?: HarnessCapabilityTargetLifetime; policy?: ContextSourcePolicy } = {}) {
  const { harnessId = "claude", lifetime = "session" } = options;
  const dir = mkdtempSync(join(tmpdir(), "polyth-worker-ctx-"));
  const space = spaceOf(dir);
  const registry = createCapabilityContributionRegistry();
  const calls: string[] = [];
  const authorized: string[] = [];
  for (const descriptor of CONTRIBUTIONS) {
    registry.register(descriptor.owner, descriptor.kind === "tool"
      ? { descriptor, execute: async () => { calls.push(descriptor.id); return { output: "ran" }; } }
      : { descriptor });
  }
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    authorize: (subject) => { authorized.push(subject.id); return "allow"; },
  });
  const grants: Array<ReturnType<typeof bridge.mint>> = [];
  const tools = { ...bridge, mint: (input: Parameters<typeof bridge.mint>[0]) => { const grant = bridge.mint(input); grants.push(grant); return grant; } };
  const plans: HarnessProvisioningPlan[] = [];
  const provider = (id: string): HarnessProvider => ({
    descriptor: { id, name: id, priority: 0, integration: "test", ...(id.startsWith("claude") ? { accountConnectors: CONNECTORS } : {}) },
    probe: async () => ({ harnessId: id, installed: true, authenticated: true, healthy: true }),
    createRuntime: async () => ({ dispose: async () => {} }) as AgentRuntime,
    provisioner: {
      support: () => ({
        harnessId: id,
        targetLifetime: lifetime,
        kinds: {
          instruction: { modes: ["native"], mutability: "session-create" },
          skill: { modes: ["native"], mutability: "session-create" },
          tool: { modes: ["mcp"], mutability: "session-create" },
          "mcp-server": { modes: ["native"], mutability: "session-create" },
        },
      }),
      apply: async (_context, plan) => {
        plans.push(plan);
        return { harnessId: id, desiredRevision: plan.desiredRevision, records: [] };
      },
    },
  });
  const harness = provider(harnessId);
  const states = createContextSourceStates(() => {});
  if (options.policy) states.setPolicy("prompt-context", options.policy);
  const behaviorFile = join(dir, "behavior.md");
  const behavior = createBehaviorService({
    file: behaviorFile,
    policyFile: join(dir, "behavior-policy.json"),
    sections: () => [lockedSection("secure-safe"), packageSection("chat-blocks"), packageSection("page-apps")],
  });
  await behavior.put("My own rules.", (await behavior.get()).revision);
  const rows = new Map<string, Partial<SessionProjection>>([
    ["person", { id: "person" }],
    ["worker", { id: "worker", parentId: "person", delegated: true }],
    ["fork", { id: "fork", parentId: "worker", forkOf: "worker", delegated: true }],
    ["nested-create", { id: "nested-create", parentId: "person" }],
    ["automation", { id: "automation", origin: { source: "agents", wake: "schedule", label: "Nightly" } }],
  ]);
  const mcp = createMcpConfigService({ dataDir: dir, deployment: "local-trusted", defaultSpaceId: "space-a", assertProject: () => {} });
  const controller = (file = "status.json") => createCapabilityProvisioningController({
    contributions: registry,
    harnesses: mockHarnessRegistry(harness),
    behavior,
    mcp,
    file: join(dir, file),
    tools,
    toolsEndpoint: () => "http://127.0.0.1:9/internal/agent-tools",
    contextSources: states,
    delegatedWorker: async (sessionId) => isDelegatedWorker(rows.get(sessionId)),
  });
  const contextOf = (sessionId: string): HarnessContext => ({ spaceId: "space-a", projectId: "p", cwd: "/tmp/p", space, sessionId });
  const sourcesOf = async (sessionId: string, which = controller(), by: HarnessProvider = harness) => {
    await which.reconcile(by, contextOf(sessionId));
    const items = plans.at(-1)!.items.map((item) => item.capability);
    const text = items.find((item) => item.id === "polyth.behavior");
    const sections = (await behavior.sections({ worker: true }))
      .filter((section) => text?.kind === "instruction" && text.text.includes(section.text))
      .map((section) => `behavior:${section.id}`);
    const capabilities = items.filter((item) => item.owner !== "polyth").map((item) => item.id).toSorted();
    return { sections, capabilities };
  };
  return { sourcesOf, controller, contextOf, provider, plans, grants, calls, authorized, bridge, harness, behavior, mcp, space };
}

const sorted = (ids: readonly string[]): string[] => [...ids].toSorted();

// The exact sources of each chat on each kind of harness. A harness that runs
// several chats in one process delivers one text to all of them: the full one.
for (const [harnessId, lifetime, chat, text, capabilities] of [
  ["claude", "session", "person", PERSON_TEXT, PERSON_CAPABILITIES],
  ["claude", "session", "worker", WORKER_TEXT, WORKER_CAPABILITIES],
  ["pi", "session", "person", PERSON_TEXT, PERSON_CAPABILITIES],
  ["pi", "session", "worker", WORKER_TEXT, WORKER_CAPABILITIES],
  ["opencode", "physical-runtime", "person", PERSON_TEXT, PERSON_CAPABILITIES],
  ["opencode", "physical-runtime", "worker", PERSON_TEXT, PERSON_CAPABILITIES],
] as const) {
  test(`first prompt of a ${chat} chat on ${harnessId} (${lifetime})`, async () => {
    const { sourcesOf } = await rig({ harnessId, lifetime });
    const got = await sourcesOf(chat);
    assert.deepEqual(got.sections, text);
    assert.deepEqual(got.capabilities, sorted(capabilities));
  });
}

test("a fork, a nested session.create chat and an automation start like a person's chat", async () => {
  const { sourcesOf } = await rig();
  for (const chat of ["fork", "nested-create", "automation", "unknown"]) {
    const got = await sourcesOf(chat);
    assert.deepEqual(got.sections, PERSON_TEXT, chat);
    assert.deepEqual(got.capabilities, sorted(PERSON_CAPABILITIES), chat);
  }
  assert.equal("openedBy" in forkableProjection({ id: "w", openedBy: { sessionId: "p" } } as SessionProjection), false, "a fork is the person's own");
  assert.equal("delegated" in forkableProjection({ id: "w", parentId: "p", delegated: true } as SessionProjection), false,
    "a fork of a worker is a chat of its own");
  const spent = forkableProjection({ id: "w", costTotal: 200, tokenTotals: { input: 9, output: 9 } } as SessionProjection);
  assert.equal("costTotal" in spent || "tokenTotals" in spent, false, "a fork has spent nothing yet");
});

test("a restart and a harness switch keep the worker's shorter start", async () => {
  const { sourcesOf, controller, provider } = await rig();
  const first = controller();
  assert.deepEqual((await sourcesOf("worker", first)).sections, WORKER_TEXT);
  first.dispose();
  assert.deepEqual((await sourcesOf("worker", controller())).sections, WORKER_TEXT, "a new process reads the same marker");
  assert.deepEqual((await sourcesOf("worker", controller("other.json"), provider("pi"))).sections, WORKER_TEXT, "another harness too");
});

const instructionText = (plan: HarnessProvisioningPlan | undefined): string => {
  const item = plan?.items.find((row) => row.capability.id === "polyth.behavior")?.capability;
  return item?.kind === "instruction" ? item.text : "";
};

test("a Claude worker starts without the account's connectors and its text says so; no other chat does", async () => {
  const { sourcesOf, controller, contextOf, plans, mcp, space, provider } = await rig();
  await mcp.create(space, { name: "project-server", transport: { kind: "stdio", command: "fixture", args: [], envKeys: [] } }, "p");
  const which = controller();
  await sourcesOf("worker", which);
  assert.equal(await which.withoutAccountConnectors(contextOf("worker"), "claude"), true);
  assert.ok(instructionText(plans.at(-1)).includes(delegatedWorkerText(CONNECTORS)));
  assert.match(delegatedWorkerText(CONNECTORS), /claude\.ai connectors .*not available/);
  assert.ok(plans.at(-1)!.items.some((item) => item.capability.kind === "mcp-server" && item.capability.name === "project-server"),
    "a server the project configured stays");
  assert.equal((await which.instructionState(contextOf("worker"), "claude")).effective?.digest,
    createHash("sha256").update(instructionText(plans.at(-1)), "utf8").digest("hex"), "the state names the text that was delivered");
  which.dispose();
  assert.equal(await controller().withoutAccountConnectors(contextOf("worker"), "claude"), true, "a restart reads the same answer");

  for (const chat of ["person", "fork", "nested-create", "automation", "unknown"]) {
    const other = controller();
    await sourcesOf(chat, other);
    assert.equal(await other.withoutAccountConnectors(contextOf(chat), "claude"), false, chat);
    assert.doesNotMatch(instructionText(plans.at(-1)), /claude\.ai/, chat);
  }

  const account = provider("claude-work");
  const extra = await rig({ harnessId: "claude-work" });
  assert.equal(account.descriptor.accountConnectors, CONNECTORS);
  assert.equal(await extra.controller().withoutAccountConnectors(extra.contextOf("worker"), "claude-work"), true, "an extra account too");
});

test("a worker on a harness without account connectors is told nothing about them", async () => {
  const { sourcesOf, controller, contextOf, plans } = await rig({ harnessId: "pi" });
  await sourcesOf("worker");
  assert.equal(await controller().withoutAccountConnectors(contextOf("worker"), "pi"), false);
  assert.ok(instructionText(plans.at(-1)).includes(delegatedWorkerSection));
  assert.doesNotMatch(instructionText(plans.at(-1)), /connector/);
});

test("with the shorter start off, a Claude worker keeps the account's connectors", async () => {
  const { sourcesOf, controller, contextOf, plans } = await rig({
    policy: (source) => source.id === ACCOUNT_CONNECTORS_SOURCE_ID ? "on" : undefined,
  });
  await sourcesOf("worker");
  assert.equal(await controller().withoutAccountConnectors(contextOf("worker"), "claude"), false);
  assert.doesNotMatch(instructionText(plans.at(-1)), /claude\.ai/);
});

test("the instruction state and the report describe the worker's own text", async () => {
  const { sourcesOf, controller, contextOf } = await rig();
  const which = controller();
  await sourcesOf("worker", which);
  const state = await which.instructionState(contextOf("worker"), "claude");
  assert.ok(state.effective, "a shortened text has its own identity");
  assert.equal((await which.instructionState(contextOf("person"), "claude")).effective, undefined);
  const report = await which.contextReport(contextOf("worker"), "claude");
  const stateOf = (id: string) => report.find((row) => row.id === id)?.state;
  assert.equal(stateOf("behavior:chat-blocks"), "off");
  assert.equal(stateOf(DELEGATED_WORKER_SOURCE_ID), "on");
  assert.equal(stateOf("memory.long-term-memory-policy"), "off");
  const person = await which.contextReport(contextOf("person"), "claude");
  assert.equal(person.some((row) => row.id === DELEGATED_WORKER_SOURCE_ID), false);

  const shared = await rig({ harnessId: "opencode", lifetime: "physical-runtime" });
  const full = await shared.controller().contextReport(shared.contextOf("worker"), "opencode");
  assert.equal(full.find((row) => row.id === "behavior:chat-blocks")?.state, "on", "a shared runtime reports what it really delivers");
});

test("the policy is told about a worker, and an explicit answer wins either way; locked sections never leave", async () => {
  const asked = new Set<boolean | undefined>();
  const { sourcesOf } = await rig({
    policy: (source, scope) => {
      asked.add(scope.worker);
      if (source.id === "behavior:chat-blocks" || source.id === "chat-blocks.skill") return "on";
      if (source.id === "behavior:long-running" || source.id === "wait.skill.polyth-wait") return "off";
      if (source.id === "behavior:privacy" || source.id === "behavior:secure-safe") return "off";
      return undefined;
    },
  });
  const got = await sourcesOf("worker");
  assert.deepEqual([...asked], [true]);
  assert.ok(got.sections.includes("behavior:chat-blocks"));
  assert.ok(got.capabilities.includes("chat-blocks.skill"));
  assert.equal(got.sections.includes("behavior:long-running"), false);
  assert.equal(got.capabilities.includes("wait.skill.polyth-wait"), false);
  assert.ok(got.sections.includes("behavior:privacy") && got.sections.includes("behavior:secure-safe"));
});

test("a worker keeps every tool as the profile gives it, and a lazy one runs under its own authorization", async () => {
  const { sourcesOf, grants, bridge, calls, authorized } = await rig({
    policy: (source) => source.id === "harness-runtime.polyth-control" ? "lazy" : undefined,
  });
  await sourcesOf("worker");
  const grant = grants.at(-1)!;
  assert.deepEqual(grant.tools.map((item) => item.name).toSorted(), ["memory_memory_search", "polyth_more_tools"]);
  assert.deepEqual(grant.lazyTools?.map((item) => item.id), ["harness-runtime.polyth-control"]);
  let code = 0;
  await bridge.route({
    path: "/internal/agent-tools", method: "POST",
    ingress: { kind: "public-http", listenerId: "public", loopback: true, secure: false },
    req: { headers: { authorization: `Bearer ${grant.token}` } },
    body: async () => ({ id: "polyth.more-tools", arguments: { action: "call", tool: "harness-runtime_polyth-control", arguments: {} } }),
    json: (status: number) => { code = status; },
  } as never);
  assert.equal(code, 200);
  assert.deepEqual(calls, ["harness-runtime.polyth-control"]);
  assert.deepEqual(authorized, ["harness-runtime.polyth-control"]);
});

test("the worker section is short and says who reads, how to finish and who to ask", () => {
  assert.ok(delegatedWorkerSection.length <= 600, `${delegatedWorkerSection.length} characters`);
  for (const part of [/agent/, /person/, /packet/, /report/, /`Result:` and one sentence for the person, in the language the packet names/, /question tool/, /native subagents/, /answer them normally/]) {
    assert.match(delegatedWorkerSection, part);
  }
});

test("every built-in skill is a decision: kept for workers or left out", () => {
  const root = new URL("../../", import.meta.url).pathname;
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : []);
  const owners = readdirSync(root).filter((name) => {
    const src = join(root, name, "src");
    if (name === "contracts" || !statSync(src, { throwIfNoEntry: false })?.isDirectory()) return false;
    // A contributed skill descriptor, not a type or a projector's filter.
    return files(src).some((file) => /kind: "skill"(?: as const)?,\s*(?:owner|\.\.\.placement)/.test(readFileSync(file, "utf8")));
  });
  assert.ok(owners.includes("browser") && owners.includes("commands"), "the scan finds skills");
  const undecided = owners.filter((owner) => !Object.hasOwn(WORKER_SKILL_OWNERS, owner));
  assert.deepEqual(undecided, [], "add the package to WORKER_SKILL_OWNERS");
  assert.equal(workerLeavesOut({ id: "installed.skill", kind: "skill", owner: "someones-package" }), false,
    "a package the person installed keeps its skill");
});

// ---- the marker, through the real session service ----

function service() {
  const store = createStore(":memory:");
  const requests: Array<{ text: string }> = [];
  const acquired: Array<{ id: string; worker: boolean }> = [];
  const runtime = {
    harnessId: "fake",
    capabilities: async () => ({ steering: false, streaming: true, permissions: false, questions: false, compaction: false, subagents: false }) as RuntimeCapabilities,
    commands: async () => [], models: async () => [], agents: async () => [{ name: "build", model: { providerID: "a", modelID: "b" } }],
    ensureSession: async ({ sessionId }: { sessionId: string }) => `native-${sessionId}`,
    sessions: async () => [], history: async () => [],
    async startTurn(request: { text: string }) { requests.push(request); },
    abort: async () => {}, replyPermission: async () => {}, replyQuestion: async () => {},
    onEvent: () => ({ dispose: () => {} }), dispose: async () => {},
  } as unknown as AgentRuntime;
  const sessions = createSessionService({
    store,
    projects: { get: async (id: string) => id === "p" ? { id: "p", name: "p", path: "/tmp", createdAt: 0 } : undefined, list: async () => [] } as unknown as ProjectService,
    runtimes: {
      forProject: async () => runtime,
      // Where the pool provisions the chat: only its id is known there.
      forSession: async ({ id }: SessionProjection) => {
        acquired.push({ id, worker: isDelegatedWorker(await store.projection(id), id) });
        return runtime;
      },
    },
    permissions: { evaluate: () => "allow" } as unknown as PermissionService,
    broadcast: { event() {}, projection() {} },
    queue: store,
    harnesses: { staticFeatures: () => ({ streaming: true, permissions: false, questions: false, compaction: false, subagents: false }) },
  } as never);
  return { store, sessions, requests, acquired };
}

test("the marker is stored with a delegated child and with nothing else", async () => {
  const { store, sessions } = service();
  const parent = await sessions.create({ projectId: "p", title: "Lead" });
  const worker = await sessions.create({ projectId: "p", title: "Worker", parentId: parent.id, delegated: true });
  const nested = await sessions.create({ projectId: "p", title: "Nested", parentId: parent.id });
  const orphan = await sessions.create({ projectId: "p", title: "Standalone", delegated: true });
  assert.equal((await store.projection(worker.id))?.delegated, true);
  assert.equal(isDelegatedWorker(await store.projection(worker.id)), true);
  for (const id of [parent.id, nested.id, orphan.id]) assert.equal((await store.projection(id))?.delegated, undefined);
});

test("a runtime acquired before the worker's row exists already knows it is a worker", async () => {
  const { sessions, acquired } = service();
  const parent = await sessions.create({ projectId: "p", title: "Lead" });
  acquired.length = 0;
  const worker = await sessions.create({ projectId: "p", title: "Worker", parentId: parent.id, delegated: true, agent: "build" }).catch((error: { sessionId?: string }) => error);
  assert.ok(acquired.length > 0, JSON.stringify(worker));
  assert.ok(acquired.every((row) => row.worker));
});
