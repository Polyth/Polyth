import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SessionEvent, SpaceContext } from "@polyth/contracts";
import {
  CONTEXT_SOURCES,
  ACCOUNT_CONNECTORS_SOURCE_ID,
  DELEGATED_WORKER_SOURCE_ID,
  createServerServiceRegistry,
  type ContextSourcePolicy,
  type ContextSourceReport,
  type ServerPackageHost,
} from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";
import { firstRequestTokens, reportTotals } from "../src/report.ts";
import { createContextPolicyStore, normalizePolicy } from "../src/store.ts";
import { chatSourceRows, createChatOverridesStore, MAX_CHATS, normalizeChatOverrides } from "../src/chat.ts";
import {
  CONTEXT_CHAT_PATH,
  CONTEXT_POLICY_PATH,
  CONTEXT_REPORT_PATH,
  DEFAULT_POLICY,
  EMPTY_POLICY,
  ON_DEMAND_PROFILE_ID,
  profileFor,
  ruleFor,
  type ChatSourcesView,
  type ContextPolicyDoc,
  type ContextReport,
} from "../src/types.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "polyth-context-"));
const space = (spaceId: string, role: SpaceContext["role"] = "owner"): SpaceContext =>
  ({ spaceId, spaceSlug: spaceId, userId: "usr_test", role, deployment: "local-trusted", storageDir: `/unused/${spaceId}` });

const lean = { id: "lean", name: "Lean", rules: { "kind:tool": "lazy", "owner:todos": "on", "todos.rule": "off" } };
const policyInput = (extra: Partial<ContextPolicyDoc["assignments"]> = {}) => ({
  profiles: [lean, { id: "quiet", name: "Quiet", rules: { "behavior:todos": "off" } }],
  assignments: { space: "full", projects: {}, harnesses: {}, ...extra },
});

test("rules: the most specific key wins, and a scope takes its project's profile before its harness's", () => {
  const policy: ContextPolicyDoc = { revision: 1, ...normalizePolicy(policyInput({ space: "quiet", projects: { p1: "lean" }, harnesses: { pi: "lean", codex: "full" } })) };
  const tool = { id: "example.tool", kind: "tool" as const, owner: "example" };
  assert.equal(ruleFor(profileFor(policy, { projectId: "p1" }), tool), "lazy");
  assert.equal(ruleFor(profileFor(policy, { projectId: "p1" }), { id: "todos.tool", kind: "tool", owner: "todos" }), "on", "owner beats kind");
  assert.equal(ruleFor(profileFor(policy, { projectId: "p1" }), { id: "todos.rule", kind: "instruction", owner: "todos" }), "off", "id beats owner");
  assert.equal(profileFor(policy, { projectId: "p2", harnessId: "pi" })?.id, "lean");
  assert.equal(profileFor(policy, { projectId: "p1", harnessId: "codex" })?.id, "lean", "the project's profile wins over the harness's");
  assert.equal(profileFor(policy, { projectId: "p2", harnessId: "codex" }), undefined, "an explicit full assignment stops the fall-through");
  assert.equal(profileFor(policy, { projectId: "p2" })?.id, "quiet");
  assert.equal(ruleFor(undefined, tool), undefined);
  assert.equal(profileFor(EMPTY_POLICY, { projectId: "p1" }), undefined);
});

test("policy: malformed input is refused, never stored", () => {
  const bad: unknown[] = [
    null,
    { profiles: [{ id: "full", name: "Full", rules: {} }] },
    { profiles: [{ id: "Bad Id", name: "x", rules: {} }] },
    { profiles: [lean, lean] },
    { profiles: [{ id: "a", name: "", rules: {} }] },
    { profiles: [{ id: "a", name: "A", rules: { "kind:tool": "maybe" } }] },
    { profiles: [{ id: "a", name: "A", rules: { "has space": "off" } }] },
    { profiles: [], assignments: { space: "missing" } },
    { profiles: [lean], assignments: { projects: { p1: "missing" } } },
    { profiles: Array.from({ length: 17 }, (_, index) => ({ id: `p${index}`, name: "P", rules: {} })) },
  ];
  for (const input of bad) assert.throws(() => normalizePolicy(input), { code: "invalid-input" }, JSON.stringify(input));
  assert.deepEqual(normalizePolicy({}), { profiles: [], assignments: { space: "full", projects: {}, harnesses: {} } });
});

test("store: saves need the revision they read, each Space has its own file, a damaged file reads as empty", () => {
  const dir = tmp();
  const store = createContextPolicyStore((spaceId) => join(dir, spaceId));
  assert.deepEqual(store.read("space-a"), DEFAULT_POLICY, "a Space without a file starts on the default");
  assert.equal(store.filtering(), true, "the default keeps OpenCode's tools on demand");
  const saved = store.save("space-a", policyInput({ space: "lean" }), 0);
  assert.equal(saved.revision, 1);
  assert.throws(() => store.save("space-a", policyInput(), 0), { code: "conflict" });
  assert.equal(store.filtering(), true);
  assert.deepEqual(store.read("space-b"), DEFAULT_POLICY, "another Space sees none of it");
  assert.equal(JSON.parse(readFileSync(join(dir, "space-a", "policy.json"), "utf8")).assignments.space, "lean");

  const reopened = createContextPolicyStore((spaceId) => join(dir, spaceId));
  assert.equal(reopened.read("space-a").revision, 1);
  mkdirSync(join(dir, "space-c"), { recursive: true });
  writeFileSync(join(dir, "space-c", "policy.json"), "{not json");
  const error = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(reopened.read("space-c"), EMPTY_POLICY);
  } finally {
    console.error = error;
  }
});

test("report: totals split what is sent, what waits and what the policy keeps out; the first request is measured once", async () => {
  const row = (id: string, state: ContextSourceReport["state"], chars: number, deferredChars = 0): ContextSourceReport =>
    ({ id, kind: "tool", owner: "example", title: id, chars, deferredChars, locked: false, lazy: true, state });
  assert.deepEqual(reportTotals([row("a", "on", 100), row("b", "lazy", 10, 400), row("c", "off", 250, 30)]),
    { chars: 110, deferredChars: 400, savedChars: 250 });

  const event = (seq: number, type: string, data: unknown): SessionEvent => ({ seq, time: seq, type, data }) as unknown as SessionEvent;
  const log = [
    event(1, "message/user", {}),
    event(2, "usage/recorded", { aggregate: true, tokens: { input: 999 } }),
    event(3, "usage/recorded", { tokens: { input: 2, cacheRead: 100, cacheWrite: 70_000 } }),
    event(4, "usage/recorded", { tokens: { input: 5 } }),
  ];
  assert.equal(await firstRequestTokens(async (after, limit) => log.filter((item) => item.seq > after).slice(0, limit)), 70_102);
  assert.equal(await firstRequestTokens(async () => []), undefined);
});

/** The package against a fake host: per-Space storage on disk, a recording
 *  context-source registry, and one chat in space-a / project p1. */
const DEFAULT_ROWS: ContextSourceReport[] = [
  { id: "example.tool", kind: "tool", owner: "example", title: "tool", chars: 400, deferredChars: 0, locked: false, lazy: true, state: "on" },
];

function rig(rows: ContextSourceReport[] = DEFAULT_ROWS) {
  const dir = tmp();
  const services = createServerServiceRegistry();
  const seen = { policies: [] as ContextSourcePolicy[], changed: 0, reports: [] as unknown[], disposed: 0, perChat: [] as string[] };
  services.provide(CONTEXT_SOURCES, {
    setPolicy: (_owner, policy) => { seen.policies.push(policy); return { dispose: () => { seen.disposed += 1; } }; },
    changed: async () => { seen.changed += 1; },
    perChat: async (scope) => { seen.perChat.push(scope.harnessId); return scope.harnessId !== "opencode"; },
    report: async (scope) => {
      seen.reports.push({ spaceId: scope.space.spaceId, projectId: scope.projectId, harnessId: scope.harnessId, sessionId: scope.sessionId });
      return rows;
    },
  });
  const host = {
    services,
    systemSpaceContext: (spaceId: string) => space(spaceId),
    spaceStorage: (ctx: SpaceContext) => ({ packageDir: (id: string) => join(dir, ctx.spaceId, "packages", id) }),
    forSpace: (ctx: SpaceContext) => ({
      sessions: {
        snapshot: async (sessionId: string) => {
          if (ctx.spaceId !== "space-a" || sessionId !== "s1") throw Object.assign(new Error("session not found"), { code: "not-found" });
          return { id: "s1", projectId: "p1", resolvedHarnessId: "pi" };
        },
        events: async () => [{ seq: 1, time: 1, type: "usage/recorded", data: { tokens: { input: 10, cacheWrite: 60_000 } } }],
      },
    }),
  } as unknown as ServerPackageHost;
  const pkg = registerPackage(host);
  const call = async (ctx: SpaceContext, method: string, target: string, payload?: unknown) => {
    let out: { code: number; body: Record<string, unknown> } | undefined;
    const url = new URL(`http://localhost${target}`);
    const handled = await pkg.routes!({
      path: url.pathname, method, url, space: ctx,
      body: async () => payload as Record<string, unknown>,
      json: (code: number, body: Record<string, unknown>) => { out = { code, body }; },
    } as never);
    return { handled, ...out! };
  };
  return { pkg, call, seen, dir };
}

test("package: members read the policy, only Space admins change it, and a change re-projects live chats", async () => {
  const { pkg, call, seen } = rig();
  await pkg.onEnable?.();
  await pkg.onEnable?.();
  assert.equal(seen.policies.length, 1, "the policy is installed once");

  const member = await call(space("space-a", "member"), "GET", CONTEXT_POLICY_PATH);
  assert.deepEqual(member.body, { policy: DEFAULT_POLICY, canManage: false });
  const refused = await call(space("space-a", "member"), "PUT", CONTEXT_POLICY_PATH, { policy: policyInput({ space: "lean" }), expectedRevision: 0 });
  assert.equal(refused.code, 403);
  assert.equal(seen.changed, 0);

  const saved = await call(space("space-a", "admin"), "PUT", CONTEXT_POLICY_PATH, { policy: policyInput({ space: "lean" }), expectedRevision: 0 });
  assert.equal(saved.code, 200);
  assert.equal((saved.body.policy as ContextPolicyDoc).revision, 1);
  assert.equal(saved.body.canManage, true);
  assert.equal(seen.changed, 1);
  assert.equal((await call(space("space-a", "admin"), "PUT", CONTEXT_POLICY_PATH, { policy: policyInput(), expectedRevision: 0 })).code, 409);
  assert.equal((await call(space("space-a", "admin"), "PUT", CONTEXT_POLICY_PATH, { policy: { profiles: [{ id: "full" }] }, expectedRevision: 1 })).code, 400);

  // The installed policy answers from the saved document, per Space.
  const policy = seen.policies[0]!;
  const tool = { id: "example.tool", kind: "tool" as const, owner: "example" };
  assert.equal(policy(tool, { spaceId: "space-a", projectId: "p1" }), "lazy");
  assert.equal(policy(tool, { spaceId: "space-b", projectId: "p1" }), undefined, "another Space's chats are untouched");
  assert.deepEqual((await call(space("space-b", "owner"), "GET", CONTEXT_POLICY_PATH)).body.policy, DEFAULT_POLICY,
    "another Space reads its own, default policy");

  await pkg.onDisable?.();
  assert.equal(seen.disposed, 1);
  assert.equal(seen.changed, 2, "chats that were told less get the full set back");
  assert.equal((await call(space("space-a"), "GET", "/api/other")).handled, false);
});

test("package: the report names the scope's profile and measures only the caller's own chat", async () => {
  const { pkg, call, seen } = rig();
  await pkg.onEnable?.();
  await call(space("space-a", "admin"), "PUT", CONTEXT_POLICY_PATH, { policy: policyInput({ harnesses: { pi: "lean" } }), expectedRevision: 0 });

  const own = await call(space("space-a", "member"), "GET", `${CONTEXT_REPORT_PATH}?projectId=p1&harnessId=pi&sessionId=s1`);
  const report = own.body as unknown as ContextReport;
  assert.equal(report.profileId, "lean");
  assert.deepEqual(report.totals, { chars: 400, deferredChars: 0, savedChars: 0 });
  assert.deepEqual(report.measured, { firstRequestTokens: 60_010 });
  assert.deepEqual(seen.reports.at(-1), { spaceId: "space-a", projectId: "p1", harnessId: "pi", sessionId: "s1" });

  const otherProject = await call(space("space-a", "member"), "GET", `${CONTEXT_REPORT_PATH}?projectId=p2&sessionId=s1`);
  assert.equal((otherProject.body as unknown as ContextReport).measured, undefined, "a chat of another project is not measured");
  const foreign = await call(space("space-b", "owner"), "GET", `${CONTEXT_REPORT_PATH}?projectId=p1&sessionId=s1`);
  assert.equal(foreign.code, 200);
  assert.equal((foreign.body as unknown as ContextReport).measured, undefined, "a known-valid chat of another Space reads as absent");
  assert.equal((foreign.body as unknown as ContextReport).profileId, "full");

  const plain = await call(space("space-a", "member"), "GET", `${CONTEXT_REPORT_PATH}?projectId=${encodeURIComponent("bad id")}`);
  assert.equal((seen.reports.at(-1) as { projectId?: string }).projectId, undefined, "a malformed id is dropped, not passed on");
  assert.equal(plain.code, 200);
});

test("default policy: OpenCode and Pi load Polyth's tools on demand and keep everyday ones", () => {
  const profile = profileFor(DEFAULT_POLICY, { harnessId: "opencode", projectId: "p1" });
  assert.equal(profile?.id, ON_DEMAND_PROFILE_ID);
  assert.equal(profileFor(DEFAULT_POLICY, { harnessId: "pi" })?.id, ON_DEMAND_PROFILE_ID, "Pi sends every tool schema too");
  const tool = (owner: string) => ({ id: `${owner}.tool`, kind: "tool" as const, owner });
  assert.equal(ruleFor(profile, tool("google")), "lazy");
  assert.equal(ruleFor(profile, tool("creative-studio")), "lazy");
  for (const owner of ["memory", "wait", "web-search", "files", "todos", "harness-runtime", "session-folders", "secure-safe"]) {
    assert.equal(ruleFor(profile, tool(owner)), "on", owner);
  }
  assert.equal(ruleFor(profile, { id: "harness-runtime.peer-observations", kind: "tool", owner: "harness-runtime" }), "lazy",
    "a rarely needed tool of an everyday owner waits");
  assert.equal(ruleFor(profile, { id: "memory.memory_feedback", kind: "tool", owner: "memory" }), "lazy");
  assert.equal(ruleFor(profile, { id: "secure-safe.credential-vault-request", kind: "tool", owner: "secure-safe" }), "on",
    "the credential boundary names the request tool");
  assert.equal(ruleFor(profile, { id: "commands.skills-manage", kind: "tool", owner: "commands" }), "lazy");
  assert.equal(ruleFor(profile, { id: "behavior:creative-studio", kind: "behavior", owner: "creative-studio" }), undefined, "instructions stay");
  assert.equal(profileFor(DEFAULT_POLICY, { harnessId: "claude" }), undefined, "Claude Code defers tools itself");
  assert.equal(profileFor(DEFAULT_POLICY, { harnessId: "codex" }), undefined, "Codex defers tools through tool_search");
  for (const id of ["pi-work", "pi-2", "antigravity-iryna", "cursor", "hermes-a-b"]) {
    assert.equal(profileFor(DEFAULT_POLICY, { harnessId: id })?.id, ON_DEMAND_PROFILE_ID, id);
  }
  for (const id of ["claude-iryna", "claude-2", "codex-2", "piano"]) assert.equal(profileFor(DEFAULT_POLICY, { harnessId: id }), undefined, id);
  const edited = { ...DEFAULT_POLICY, assignments: { ...DEFAULT_POLICY.assignments, harnesses: { ...DEFAULT_POLICY.assignments.harnesses, "pi-work": "full" } } };
  assert.equal(profileFor(edited, { harnessId: "pi-work" }), undefined, "an account's own assignment wins over its base");
  assert.equal(profileFor(edited, { harnessId: "pi-other" })?.id, ON_DEMAND_PROFILE_ID);
  assert.deepEqual(normalizePolicy(DEFAULT_POLICY), { profiles: DEFAULT_POLICY.profiles, assignments: DEFAULT_POLICY.assignments },
    "the default saves as an ordinary policy");
});

const source = (id: string, kind: ContextSourceReport["kind"], owner: string, title: string, extra: Partial<ContextSourceReport> = {}): ContextSourceReport =>
  ({ id, kind, owner, title, chars: 10, deferredChars: 0, locked: false, lazy: kind === "tool", state: "on", ...extra });

const CHAT_ROWS: ContextSourceReport[] = [
  source("browser.open", "tool", "browser", "browser_open", { description: "Open a page." }),
  source("browser.click", "tool", "browser", "browser_click"),
  source("memory.get", "tool", "memory", "memory_get"),
  source("todos.tool", "tool", "todos", "polyth_todo"),
  source("polyth.agents", "tool", "polyth", "polyth", { locked: true, lazy: false }),
  source("mcp.github", "mcp-server", "polyth", "github", { locked: true, lazy: false }),
  source("commands.skill.a", "skill", "commands", "brainstorming", { description: "Explore first.", name: "brainstorming" }),
  source("commands.skill.b", "skill", "commands", "debugging"),
  source("images.skill", "skill", "images", "Images", { name: "polyth-images" }),
  source("behavior:todos", "behavior", "todos", "Todos"),
];

test("chat switches: a chat can only take tools and skills away, by package and by skill", () => {
  const profile = { id: "lean", name: "Lean", rules: { "owner:todos": "off" as const, "kind:tool": "lazy" as const } };
  const rows = chatSourceRows(CHAT_ROWS, profile, { tools: ["memory"], skills: ["commands.skill.b"] });
  assert.deepEqual(rows.tools.map((group) => [group.owner, group.on, group.heldBySpace]), [
    ["browser", true, false],
    ["memory", false, false],
    ["todos", false, true],
  ], "locked tools and MCP servers have no switch; a lazy tool counts as on");
  assert.deepEqual(rows.tools[0]!.tools, ["browser_click", "browser_open"]);
  assert.deepEqual(rows.skills.map((skill) => [skill.title, skill.name, skill.slash, skill.on]), [
    ["brainstorming", "brainstorming", true, true],
    ["debugging", "debugging", true, false],
    ["Images", "polyth-images", false, true],
  ], "a package skill keeps its own name for the agent, its title for people");
  assert.equal(rows.skills[0]!.description, "Explore first.");

  assert.deepEqual(normalizeChatOverrides({ tools: ["b", "a", "a"] }), { tools: ["a", "b"], skills: [] });
  for (const bad of [{ tools: "a" }, { tools: ["has space"] }, { skills: [1] }, { tools: Array.from({ length: 257 }, (_, i) => `t${i}`) }]) {
    assert.throws(() => normalizeChatOverrides(bad), { code: "invalid-input" }, JSON.stringify(bad));
  }
});

test("chat store: per Space, an emptied chat is forgotten, the longest untouched chat goes first", () => {
  const dir = tmp();
  let clock = 0;
  const store = createChatOverridesStore((spaceId) => join(dir, spaceId), () => ++clock, 5);
  assert.equal(store.read("space-a", "s1"), undefined);
  assert.equal(store.filtering(), false);
  store.save("space-a", "s1", { tools: ["memory"], skills: [] });
  assert.deepEqual(store.read("space-a", "s1"), { tools: ["memory"], skills: [] });
  assert.equal(store.read("space-b", "s1"), undefined, "another Space's chat with the same id is untouched");
  assert.equal(store.filtering(), true);
  const reopened = createChatOverridesStore((spaceId) => join(dir, spaceId));
  assert.deepEqual(reopened.read("space-a", "s1"), { tools: ["memory"], skills: [] }, "switches survive a restart");
  store.save("space-a", "s1", { tools: [], skills: [] });
  assert.equal(store.read("space-a", "s1"), undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "space-a", "chats.json"), "utf8")), { chats: {} });

  assert.ok(MAX_CHATS >= 1000, "a Space remembers plenty of chats");
  for (let index = 0; index <= 5; index += 1) store.save("space-a", `c${index}`, { tools: ["memory"], skills: [] });
  assert.equal(store.read("space-a", "c0"), undefined, "the oldest chat is dropped past the limit");
  assert.deepEqual(store.read("space-a", "c5"), { tools: ["memory"], skills: [] });

  mkdirSync(join(dir, "space-c"), { recursive: true });
  writeFileSync(join(dir, "space-c", "chats.json"), "{not json");
  const error = console.error;
  console.error = () => {};
  try {
    assert.equal(createChatOverridesStore((spaceId) => join(dir, spaceId)).read("space-c", "s1"), undefined);
  } finally {
    console.error = error;
  }
});

test("package: a member switches a chat's tools and skills; the policy answers for that chat only", async () => {
  const { pkg, call, seen } = rig(CHAT_ROWS);
  await pkg.onEnable?.();
  const view = await call(space("space-a", "member"), "GET", `${CONTEXT_CHAT_PATH}?sessionId=s1`);
  assert.equal(view.code, 200);
  const body = view.body as unknown as ChatSourcesView;
  assert.equal(body.canEdit, true);
  assert.equal(body.perChat, true, "pi provisions each chat apart");
  assert.deepEqual(seen.perChat, ["pi"]);
  assert.deepEqual(body.tools.map((group) => group.owner), ["browser", "memory", "todos"]);
  assert.deepEqual(seen.reports.at(-1), { spaceId: "space-a", projectId: "p1", harnessId: "pi", sessionId: "s1" },
    "the chat's own project and harness answer, never the caller's");

  const saved = await call(space("space-a", "member"), "PUT", CONTEXT_CHAT_PATH, { sessionId: "s1", tools: ["memory"], skills: ["commands.skill.a"] });
  assert.equal(saved.code, 200);
  assert.equal(seen.changed, 1, "live chats re-project");
  const after = saved.body as unknown as ChatSourcesView;
  assert.equal(after.tools.find((group) => group.owner === "memory")?.on, false);
  assert.equal(after.skills.find((skill) => skill.id === "commands.skill.a")?.on, false);

  const policy = seen.policies[0]!;
  const memory = { id: "memory.get", kind: "tool" as const, owner: "memory" };
  assert.equal(policy(memory, { spaceId: "space-a", projectId: "p1", sessionId: "s1" }), "off");
  assert.equal(policy({ id: "commands.skill.a", kind: "skill", owner: "commands" }, { spaceId: "space-a", projectId: "p1", sessionId: "s1" }), "off");
  assert.equal(policy(memory, { spaceId: "space-a", projectId: "p1", sessionId: "s2" }), undefined, "another chat keeps its tools");
  assert.equal(policy(memory, { spaceId: "space-b", projectId: "p1", sessionId: "s1" }), undefined, "another Space is untouched");
  assert.equal(policy({ id: "memory.rule", kind: "instruction", owner: "memory" }, { spaceId: "space-a", projectId: "p1", sessionId: "s1" }),
    undefined, "a tools switch does not reach the package's other sources");

  const viewer = await call(space("space-a", "viewer"), "PUT", CONTEXT_CHAT_PATH, { sessionId: "s1", tools: [], skills: [] });
  assert.equal(viewer.code, 403);
  assert.equal((await call(space("space-a", "viewer"), "GET", `${CONTEXT_CHAT_PATH}?sessionId=s1`)).body.canEdit, false);
  const foreign = await call(space("space-b", "owner"), "PUT", CONTEXT_CHAT_PATH, { sessionId: "s1", tools: ["memory"], skills: [] });
  assert.equal(foreign.code, 404, "a known-valid chat of another Space reads as absent");
  assert.equal(policy(memory, { spaceId: "space-b", projectId: "p1", sessionId: "s1" }), undefined, "and nothing is stored for it");
  assert.equal((await call(space("space-b", "owner"), "GET", `${CONTEXT_CHAT_PATH}?sessionId=s1`)).code, 404);
  assert.equal((await call(space("space-a", "member"), "PUT", CONTEXT_CHAT_PATH, { sessionId: "s1", tools: "memory" })).code, 400);
  assert.equal((await call(space("space-a", "member"), "GET", CONTEXT_CHAT_PATH)).code, 400);
  assert.equal(seen.changed, 1, "refused changes re-project nothing");

  await pkg.onDisable?.();
  assert.equal(seen.changed, 2, "a chat that was told less gets the full set back");
});

test("subagents: their shorter start is on by default, one switch turns it off, and explicit rules win", async () => {
  const { pkg, call, seen } = rig();
  await pkg.onEnable?.();
  const policy = seen.policies[0]!;
  const worker = { spaceId: "space-a", projectId: "p1", harnessId: "pi", worker: true as const };
  const memoryPolicy = { id: "memory.long-term-memory-policy", kind: "instruction" as const, owner: "memory" };
  const blocks = { id: "behavior:chat-blocks", kind: "behavior" as const, owner: "chat-blocks" };
  const connectors = { id: ACCOUNT_CONNECTORS_SOURCE_ID, kind: "context" as const, owner: "polyth" };
  assert.equal(policy(connectors, worker), undefined, "the server starts it without the account's connectors");
  const section = { id: DELEGATED_WORKER_SOURCE_ID, kind: "behavior" as const, owner: "polyth" };

  assert.equal(policy(blocks, worker), undefined, "no opinion: the server's worker set decides");
  assert.equal(policy(memoryPolicy, worker), undefined, "the shipped profile's owner rules are about tools, not a choice for workers");
  assert.equal(policy(memoryPolicy, { ...worker, worker: undefined }), "on");
  assert.equal(policy({ id: "google.send", kind: "tool", owner: "google" }, worker), "lazy", "tools follow the profile");

  const save = (extra: object, expectedRevision: number, role: SpaceContext["role"] = "admin") =>
    call(space("space-a", role), "PUT", CONTEXT_POLICY_PATH, { policy: { ...policyInput(), ...extra }, expectedRevision });
  assert.equal((await save({ subagentStart: "full" }, 0, "member")).code, 403);
  assert.equal((await save({ subagentStart: "sometimes" }, 0)).code, 400);
  const off = await save({ subagentStart: "full", assignments: { space: "quiet", projects: {}, harnesses: {} } }, 0);
  assert.equal((off.body.policy as ContextPolicyDoc).subagentStart, "full");
  assert.equal(policy(blocks, worker), "on", "off: a subagent starts like any chat");
  assert.equal(policy(connectors, worker), "on", "with the account's connectors");
  assert.equal(policy(section, worker), "off", "without the section that only suits the short start");
  assert.equal(policy({ id: "behavior:todos", kind: "behavior", owner: "todos" }, worker), "off", "what the Space keeps out stays out");

  const chosen = { id: "chosen", name: "Chosen", rules: { "behavior:chat-blocks": "on", "owner:memory": "on", "kind:context": "on" } };
  const on = await save({ subagentStart: "short", profiles: [chosen], assignments: { space: "full", projects: { p1: "chosen" }, harnesses: {} } }, 1);
  assert.equal("subagentStart" in (on.body.policy as object), false, "the default is not stored");
  assert.equal(policy(blocks, worker), "on", "a rule the person wrote for this project wins");
  assert.equal(policy(memoryPolicy, worker), "on");
  assert.equal(policy(connectors, worker), undefined, "only the switch decides about connectors, not a profile");
  assert.equal(policy(blocks, { ...worker, projectId: "p2" }), undefined);
});
