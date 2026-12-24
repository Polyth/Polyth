import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCapabilityDescriptor, AgentRuntime, HarnessProvider, HarnessProvisioningPlan, SpaceContext } from "@polyth/contracts";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { ContextSourcePolicy } from "@polyth/plugins";
import { createBehaviorService, privacyBehaviorSection, type BehaviorSection } from "../src/behavior.ts";
import { createMcpConfigService } from "../src/mcp.ts";
import { createCapabilityProvisioningController } from "../src/capabilityProvisioning.ts";
import { AGENT_TOOLS_MCP_PATH, AGENT_TOOLS_PATH, createAgentToolBridge } from "../src/agentTools.ts";
import {
  contextSourceReport,
  createContextSourceStates,
  MORE_TOOLS_ID,
  MORE_TOOLS_NAME,
  READ_SKILL_ID,
  READ_SKILL_NAME,
  readSkillRequest,
  moreToolsDescriptor,
  readMoreToolsRequest,
} from "../src/contextSources.ts";
import { mockHarnessRegistry } from "./harnessRegistryMock.ts";

type Tool = Extract<AgentCapabilityDescriptor, { kind: "tool" }>;
const scope = { spaceId: "space-a", projectId: "p" };
const tool = (id: string, name: string, owner = "example-feature"): Tool => ({
  id,
  kind: "tool",
  owner,
  scope: "space",
  revision: "1",
  name,
  description: `${name} does one thing. And explains it at length.`,
  inputSchema: { type: "object", properties: { value: { type: "string" } } },
  trust: "workspace",
  mutating: true,
});
const section = (id: string, text: string, locked = false): BehaviorSection =>
  ({ id, owner: locked ? "polyth" : id, title: id, text, locked });

test("context sources: without a policy everything is on; a policy answers per source", () => {
  const states = createContextSourceStates(() => {});
  const ping = tool("example-feature.ping", "ping");
  assert.equal(states.active(), false);
  assert.equal(states.capability(ping, scope), "on");

  const asked: string[] = [];
  const policy: ContextSourcePolicy = (source) => {
    asked.push(source.id);
    if (source.id === "example-feature.ping") return "lazy";
    if (source.id === "behavior:todos" || source.id === "example-feature.rule") return "off";
    if (source.id === "example-feature.skill") return "lazy";
    return undefined;
  };
  const installed = states.setPolicy("context", policy);
  assert.equal(states.active(), true);
  assert.equal(states.capability(ping, scope), "lazy");
  assert.equal(states.section(section("todos", "## Todo"), scope), "off");
  assert.equal(states.section(section("alpha", "## Alpha"), scope), "on");
  assert.equal(states.capability({
    id: "example-feature.rule", kind: "instruction", owner: "example-feature", scope: "space", revision: "1", title: "Rule", text: "x",
  }, scope), "off");
  assert.equal(states.capability({
    id: "example-feature.skill", kind: "skill", owner: "example-feature", scope: "space", revision: "1",
    name: "skill", title: "Skill", description: "d", instructions: "i",
  }, scope), "on", "only an agent tool can be lazy");

  assert.throws(() => states.setPolicy("other", () => "off"), { code: "conflict" });
  installed.dispose();
  assert.equal(states.active(), false);
  assert.equal(states.capability(ping, scope), "on");
});

test("context sources: locked sections, MCP servers and the server's own capabilities are never asked", () => {
  const states = createContextSourceStates(() => {});
  const asked: string[] = [];
  states.setPolicy("context", (source) => { asked.push(source.id); return "off"; });
  assert.equal(states.section(section("privacy", privacyBehaviorSection, true), scope), "on");
  assert.equal(states.capability({
    id: "polyth.mcp.one", kind: "mcp-server", owner: "polyth", scope: "space", revision: "1",
    name: "one", enabled: true, transport: { kind: "http", url: "https://a.example" },
  }, scope), "on");
  assert.equal(states.capability(tool("polyth.internal", "internal", "polyth"), scope), "on");
  assert.deepEqual(asked, []);
});

test("context sources: a throwing policy leaves every source on", () => {
  const warnings: string[] = [];
  const states = createContextSourceStates((message) => warnings.push(message));
  states.setPolicy("context", () => { throw new Error("policy fault"); });
  assert.equal(states.capability(tool("example-feature.ping", "ping"), scope), "on");
  assert.equal(states.section(section("todos", "## Todo"), scope), "on");
  assert.equal(warnings.length, 1, "warned once, not per source");
});

test("context sources: the report sizes each source by how it is delivered", () => {
  const states = createContextSourceStates(() => {});
  states.setPolicy("context", (source) =>
    source.id === "example-feature.lazy" ? "lazy" : source.id === "behavior:todos" ? "off" : undefined);
  const lazy = tool("example-feature.lazy", "lazy_tool");
  const on = tool("example-feature.on", "on_tool");
  const skill: AgentCapabilityDescriptor = {
    id: "example-feature.skill", kind: "skill", owner: "example-feature", scope: "space", revision: "1",
    name: "guide", title: "Guide", description: "When to use it", instructions: "x".repeat(900),
  };
  const descriptors: AgentCapabilityDescriptor[] = [
    lazy, on, skill,
    { ...skill, id: "example-feature.bundled", bundleDir: "/skills/bundled" },
    { id: "example-feature.rule", kind: "instruction", owner: "example-feature", scope: "space", revision: "1", title: "Rule", text: "y".repeat(40) },
    { id: "polyth.mcp.live", kind: "mcp-server", owner: "polyth", scope: "space", revision: "1", name: "live", enabled: true, transport: { kind: "http", url: "https://a.example" } },
    { id: "polyth.mcp.retired.gone", kind: "mcp-server", owner: "polyth", scope: "space", revision: "retired:1", name: "gone", enabled: false, transport: { kind: "http", url: "https://a.example" } },
  ];
  const sections = [section("todos", "## Todo\n\nKeep a list."), section("privacy", "## Privacy", true)];
  const byId = (skills: "listed" | "inline") => new Map(
    contextSourceReport({ sections, descriptors, scope, states, skills }).map((row) => [row.id, row]),
  );

  const listed = byId("listed");
  const full = on.name.length + on.description.length + JSON.stringify(on.inputSchema).length;
  assert.deepEqual(
    { chars: listed.get("example-feature.on")!.chars, deferred: listed.get("example-feature.on")!.deferredChars, state: listed.get("example-feature.on")!.state },
    { chars: full, deferred: 0, state: "on" },
  );
  const lazyRow = listed.get("example-feature.lazy")!;
  assert.equal(lazyRow.state, "lazy");
  assert.equal(lazyRow.lazy, true);
  assert.equal(lazyRow.chars, lazy.name.length + 2, "a lazy tool costs its name in the stand-in");
  assert.equal(lazyRow.chars + lazyRow.deferredChars, lazy.name.length + lazy.description.length + JSON.stringify(lazy.inputSchema).length);
  assert.deepEqual(
    { chars: listed.get("example-feature.skill")!.chars, deferred: listed.get("example-feature.skill")!.deferredChars },
    { chars: "guide".length + "When to use it".length, deferred: 900 },
  );
  assert.equal(listed.get("example-feature.skill")!.description, "When to use it", "a skill reports its first sentence");
  assert.equal(listed.get("example-feature.skill")!.name, "guide", "and its own name beside its display title");
  assert.equal(listed.get("example-feature.rule")!.description, undefined);
  assert.equal(listed.get("behavior:todos")!.state, "off");
  assert.equal(listed.get("behavior:todos")!.chars, "## Todo\n\nKeep a list.".length);
  assert.equal(listed.get("behavior:privacy")!.locked, true);
  assert.equal(listed.get("polyth.mcp.live")!.locked, true);
  assert.equal(listed.has("polyth.mcp.retired.gone"), false, "a retired name is a deletion, not context");

  const inline = byId("inline");
  assert.equal(inline.get("example-feature.skill")!.chars, "guide".length + "When to use it".length + 900);
  assert.equal(inline.get("example-feature.skill")!.deferredChars, 0);
  assert.equal(inline.get("example-feature.bundled")!.deferredChars, 900, "a skill with files is read on demand even in a prompt");
});

test("context sources: the stand-in lists lazy tools and reads list, describe and call", () => {
  const lazy = [tool("example-feature.b", "beta"), tool("example-feature.a", "alpha")];
  const standIn = moreToolsDescriptor(lazy);
  assert.equal(standIn.id, MORE_TOOLS_ID);
  assert.equal(standIn.name, MORE_TOOLS_NAME);
  assert.match(standIn.description, /alpha, beta/);

  assert.deepEqual(readMoreToolsRequest(lazy, { action: "list" }), {
    kind: "text",
    text: "beta: beta does one thing.\nalpha: alpha does one thing.",
  });
  const described = readMoreToolsRequest(lazy, { action: "describe", tool: "alpha" });
  assert.equal(described.kind, "text");
  assert.match(described.kind === "text" ? described.text : "", /Input schema:\n\{/);
  assert.deepEqual(readMoreToolsRequest(lazy, { action: "call", tool: "alpha", arguments: { value: "v" } }),
    { kind: "call", tool: lazy[1], input: { value: "v" } });
  assert.deepEqual(readMoreToolsRequest(lazy, { action: "call", tool: "alpha" }), { kind: "call", tool: lazy[1], input: {} });
  assert.equal(readMoreToolsRequest(lazy, { action: "call", tool: "alpha", arguments: [] }).kind, "error");
  assert.equal(readMoreToolsRequest(lazy, { action: "call", tool: "gamma" }).kind, "error");
  assert.equal(readMoreToolsRequest(lazy, { action: "run", tool: "alpha" }).kind, "error");
});

const tmp = () => mkdtempSync(join(tmpdir(), "polyth-ctx-"));
const spaceOf = (dir: string): SpaceContext => ({
  spaceId: "space-a", spaceSlug: "test", userId: "usr_test", role: "owner", deployment: "local-trusted", storageDir: dir,
});

/** A controller with one harness whose plans and tool grants are captured. */
async function rig(policy: ContextSourcePolicy, skillMode?: "prompt" | "native") {
  const dir = tmp();
  const space = spaceOf(dir);
  const context = { spaceId: space.spaceId, projectId: "p", cwd: "/tmp/p", space };
  const registry = createCapabilityContributionRegistry();
  const calls: Array<{ id: string; input: unknown }> = [];
  const authorized: string[] = [];
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    authorize: (subject) => { authorized.push(subject.id); return "allow"; },
  });
  const grants: Array<ReturnType<typeof bridge.mint>> = [];
  const tools = { ...bridge, mint: (input: Parameters<typeof bridge.mint>[0]) => { const grant = bridge.mint(input); grants.push(grant); return grant; } };
  for (const name of ["ping", "pong"]) {
    registry.register("example-feature", {
      descriptor: { ...tool(`example-feature.${name}`, name), revision: "1" },
      execute: async (input) => { calls.push({ id: name, input }); return { output: `${name} ran` }; },
    });
  }
  registry.register("example-feature", {
    descriptor: { id: "example-feature.rule", kind: "instruction", owner: "example-feature", scope: "space", revision: "1", title: "Rule", text: "## Example rule" },
  });
  if (skillMode) {
    registry.register("example-feature", {
      descriptor: { id: "example-feature.skill", kind: "skill", owner: "example-feature", scope: "space", revision: "1", name: "pdf", title: "PDF tools", description: "Work with PDFs.", instructions: "FULL PDF TEXT" },
    });
  }
  const plans: HarnessProvisioningPlan[] = [];
  const harness: HarnessProvider = {
    descriptor: { id: "claude", name: "claude", priority: 0, integration: "test" },
    probe: async () => ({ harnessId: "claude", installed: true, authenticated: true, healthy: true }),
    createRuntime: async () => ({ dispose: async () => {} }) as AgentRuntime,
    provisioner: {
      support: () => ({
        harnessId: "claude",
        kinds: {
          instruction: { modes: ["native"], mutability: "session-create" },
          tool: { modes: ["mcp"], mutability: "session-create" },
          "mcp-server": { modes: ["native"], mutability: "session-create" },
          ...(skillMode ? { skill: { modes: [skillMode === "prompt" ? "prompt" : "native"], mutability: "session-create" } } : {}),
        },
      }),
      apply: async (_ctx, plan) => {
        plans.push(plan);
        return {
          harnessId: "claude",
          desiredRevision: plan.desiredRevision,
          records: plan.items.map((item) => ({
            capabilityId: item.capability.id,
            kind: item.capability.kind,
            owner: item.capability.owner,
            desiredRevision: item.capability.revision,
            mode: item.mode,
            status: item.mode === "unsupported" ? "unsupported" as const : "applied" as const,
            evidence: { stage: "connected" as const, source: "test:simulated-native-connection" },
            mutability: item.mutability,
          })),
        };
      },
    },
  };
  const states = createContextSourceStates(() => {});
  const installed = states.setPolicy("context", policy);
  const behavior = createBehaviorService({
    file: join(dir, "behavior.md"),
    sections: () => [section("todos", "## Todo discipline\n\nKeep a list.")],
  });
  const controller = createCapabilityProvisioningController({
    contributions: registry,
    harnesses: mockHarnessRegistry(harness),
    behavior,
    mcp: createMcpConfigService({ dataDir: dir, deployment: "local-trusted", defaultSpaceId: "space-a" }),
    file: join(dir, "status.json"),
    tools,
    toolsEndpoint: () => "http://127.0.0.1:9/internal/agent-tools",
    contextSources: states,
  });
  const route = async (path: string, token: string, body: unknown): Promise<{ code: number; body: Record<string, unknown> }> => {
    let captured: { code: number; body: Record<string, unknown> } | undefined;
    await bridge.route({
      path,
      method: "POST",
      ingress: { kind: "public-http" as const, listenerId: "public", loopback: true, secure: false },
      req: { headers: { authorization: `Bearer ${token}` } },
      body: async () => body,
      json: (code: number, payload: Record<string, unknown>) => { captured = { code, body: payload }; },
    } as never);
    return captured!;
  };
  return { context, controller, harness, plans, grants, calls, authorized, behavior, installed, route };
}

test("context policy: an off source never reaches the harness and the behavior text loses the section", async () => {
  const { context, controller, harness, plans, behavior } = await rig((source) =>
    source.id === "example-feature.rule" || source.id === "behavior:todos" ? "off" : undefined);
  await controller.reconcile(harness, context);
  const ids = plans.at(-1)!.items.map((item) => item.capability.id);
  assert.equal(ids.includes("example-feature.rule"), false);
  assert.equal(ids.includes("example-feature.ping"), true);
  const text = plans.at(-1)!.items.find((item) => item.capability.id === "polyth.behavior")!.capability;
  assert.equal(text.kind, "instruction");
  assert.doesNotMatch(text.kind === "instruction" ? text.text : "", /Todo discipline/);
  assert.match(text.kind === "instruction" ? text.text : "", /Privacy by default/, "a locked section stays");
  assert.match(await behavior.effectiveText(), /Todo discipline/, "the global text is untouched");

  const state = await controller.instructionState(context, "claude");
  const record = controller.status(context, "claude")[0]?.records.find((row) => row.capabilityId === "polyth.behavior");
  assert.ok(state.effective && record?.desiredRevision.startsWith(state.effective.revision),
    "the instruction state is compared against the shortened text this target was given");
  assert.ok(state.effective, "a shortened text carries its own identity");
  assert.notEqual(state.effective!.digest, (await behavior.current())!.digest);

  const report = await controller.contextReport(context, "claude");
  assert.equal(report.find((row) => row.id === "example-feature.rule")?.state, "off");
  assert.equal(report.find((row) => row.id === "behavior:todos")?.state, "off");
  assert.equal(report.find((row) => row.id === "behavior:privacy")?.locked, true);
  assert.equal(report.some((row) => row.id === "polyth.behavior" || row.id === MORE_TOOLS_ID), false);
});

test("context policy: a lazy tool is unlisted, reachable through the stand-in and authorized as itself", async () => {
  const { context, controller, harness, plans, grants, calls, authorized, route } = await rig((source, scope) =>
    source.id === "example-feature.pong" && scope.harnessId === "claude" ? "lazy" : undefined);
  await controller.reconcile(harness, context);
  const ids = plans.at(-1)!.items.map((item) => item.capability.id);
  assert.equal(ids.includes("example-feature.pong"), false);
  assert.equal(ids.includes(MORE_TOOLS_ID), true);
  assert.equal((await controller.desired(context)).some((item) => item.id === MORE_TOOLS_ID), false,
    "the policy is asked with the harness: without one this tool stays listed");

  assert.equal(await controller.toolReachable(context, "claude", "example-feature.ping"), true, "listed");
  assert.equal(await controller.toolReachable(context, "claude", "example-feature.pong"), true, "through the stand-in");
  assert.equal(await controller.toolReachable(context, "claude", "example-feature.none"), false);
  assert.equal(await controller.toolReachable({ ...context, sessionId: "another" }, "claude", "example-feature.ping"), false);

  const grant = grants.at(-1)!;
  assert.deepEqual(grant.tools.map((item) => item.name).toSorted(), ["ping", MORE_TOOLS_NAME].toSorted());
  assert.deepEqual(grant.lazyTools?.map((item) => item.name), ["pong"]);

  const listed = await route(AGENT_TOOLS_MCP_PATH, grant.token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = ((listed.body.result as { tools: Array<{ name: string }> }).tools).map((item) => item.name);
  assert.deepEqual(names.toSorted(), ["ping", MORE_TOOLS_NAME].toSorted());

  const describe = await route(AGENT_TOOLS_MCP_PATH, grant.token, {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: MORE_TOOLS_NAME, arguments: { action: "describe", tool: "pong" } },
  });
  assert.match(JSON.stringify(describe.body.result), /Input schema/);
  assert.deepEqual(calls, [], "describing a tool runs nothing");

  const call = await route(AGENT_TOOLS_MCP_PATH, grant.token, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: MORE_TOOLS_NAME, arguments: { action: "call", tool: "pong", arguments: { value: "v" } } },
  });
  assert.match(JSON.stringify(call.body.result), /pong ran/);
  assert.deepEqual(calls, [{ id: "pong", input: { value: "v" } }]);
  assert.deepEqual(authorized, ["example-feature.pong"], "authorization names the real tool, not the stand-in");

  const direct = await route(AGENT_TOOLS_PATH, grant.token, { id: MORE_TOOLS_ID, arguments: { action: "call", tool: "ping" } });
  assert.equal(direct.code, 400, "the stand-in only reaches lazy tools");
  const unknown = await route(AGENT_TOOLS_PATH, grant.token, { id: "example-feature.other", arguments: {} });
  assert.equal(unknown.code, 404);
});

test("a prompt-mode harness gets polyth_read_skill and a grant holding the skill texts", async () => {
  // Even a policy that turns every tool lazy cannot hide the server-owned reader.
  const { context, controller, harness, plans, grants, route } = await rig((source) => source.kind === "tool" ? "lazy" : undefined, "prompt");
  await controller.reconcile(harness, context);
  const ids = plans.at(-1)!.items.map((item) => item.capability.id);
  assert.equal(ids.includes(READ_SKILL_ID), true);
  const grant = grants.at(-1)!;
  assert.equal(grant.tools.some((item) => item.name === READ_SKILL_NAME), true);
  assert.deepEqual(grant.skills, [{ name: "pdf", title: "PDF tools", instructions: "FULL PDF TEXT" }]);

  const known = await route(AGENT_TOOLS_PATH, grant.token, { id: READ_SKILL_ID, arguments: { name: "pdf" } });
  assert.equal(known.code, 200);
  assert.equal(known.body.output, "Skill: PDF tools\n\nFULL PDF TEXT");
  const unknown = await route(AGENT_TOOLS_PATH, grant.token, { id: READ_SKILL_ID, arguments: { name: "nope" } });
  assert.equal(unknown.code, 404);
  assert.match(JSON.stringify(unknown.body), /available: pdf/);
  // A skill this grant does not carry is never served, whatever the registry holds.
  assert.equal(readSkillRequest(grant.skills ?? [], { name: "other-space-skill" }).ok, false);
  assert.equal(readSkillRequest([], { name: "pdf" }).ok, false);
});

test("a native-skill harness never gets polyth_read_skill", async () => {
  const { context, controller, harness, plans, grants } = await rig(() => undefined, "native");
  await controller.reconcile(harness, context);
  assert.equal(plans.at(-1)!.items.some((item) => item.capability.id === READ_SKILL_ID), false);
  assert.equal(grants.at(-1)!.skills, undefined);
  assert.equal(grants.at(-1)!.tools.some((item) => item.name === READ_SKILL_NAME), false);
});

test("context policy: removing the policy restores the full set and rotates the tool grant", async () => {
  const { context, controller, harness, plans, grants, installed } = await rig((source) =>
    source.id === "example-feature.pong" ? "lazy" : undefined);
  await controller.reconcile(harness, context);
  const before = grants.at(-1)!.token;
  installed.dispose();
  await controller.reconcile(harness, context);
  const ids = plans.at(-1)!.items.map((item) => item.capability.id);
  assert.equal(ids.includes("example-feature.pong"), true);
  assert.equal(ids.includes(MORE_TOOLS_ID), false);
  assert.notEqual(grants.at(-1)!.token, before);
  assert.equal(grants.at(-1)!.lazyTools, undefined);
});
