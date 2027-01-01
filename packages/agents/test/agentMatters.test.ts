import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CreateSessionInput, HarnessContext, JsonObject, RouteRequest, SessionEvent, SessionProjection, SessionService, ToolExecutionContext, TurnAdmission, UserTurnInput } from "@polyth/contracts";
import { serverServiceKey, TURN_CONTEXT } from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";
import { createAgentMatters, matterLevel } from "../src/agentMatters.ts";
import { createScheduleService, scheduleTurnAdmission, type ScheduleTask } from "../src/index.ts";
import { createAgentsTool } from "../src/agentTool.ts";

const run = { runId: "r1", sessionId: "run-chat", startedAt: 1, status: "running", input: "Напиши майстерні про горнята" };
const agent = (extra: Partial<ScheduleTask> = {}): ScheduleTask => ({
  id: "agent-a", projectId: "p", spaceId: "home", ownerUserId: "olena", title: "Склад", prompt: "Стеж за залишками.", permissions: "routine",
  model: { providerID: "x", modelID: "first" }, history: [{ ...run }], ...extra,
} as unknown as ScheduleTask);

function rig(tasks: ScheduleTask[] = [agent()], sendFails = false) {
  const dir = mkdtempSync(join(tmpdir(), "agent-matters-"));
  const chats = new Map<string, Partial<SessionProjection>>([["run-chat", {
    purpose: "agent", origin: { source: "agents", wake: "schedule", label: "Склад" }, lastTurnAt: 5, autoAccept: true, autoAcceptSetting: "on",
    model: { providerID: "x", modelID: "backup" }, harness: { mode: "pinned", harnessId: "h2" },
  }]]);
  const created: CreateSessionInput[] = [];
  const sent: Array<{ id: string; input: UserTurnInput }> = [];
  const admitted: Array<TurnAdmission | undefined> = [];
  const levels: unknown[] = [];
  const logs = new Map<string, SessionEvent[]>();
  const write = (id: string, type: string, data: JsonObject = {}, time = 5): void => {
    const log = logs.get(id) ?? [];
    logs.set(id, [...log, { id: `${id}:${log.length + 1}`, sessionId: id, seq: log.length + 1, time, type, data, v: 1 }]);
  };
  const archived: string[] = [];
  const sessions = {
    snapshot: async (id: string) => {
      if (!chats.has(id)) throw Object.assign(new Error("no"), { code: "not-found" });
      return { id, projectId: "p", status: "idle", updatedAt: 6, ...chats.get(id) };
    },
    create: async (input: CreateSessionInput) => { created.push(input); const id = `matter-chat-${created.length}`; chats.set(id, { status: "working", purpose: input.purpose, lastTurnAt: 9 }); return { id }; },
    send: async (id: string, input: UserTurnInput, admission?: TurnAdmission) => { if (sendFails) throw new Error("no runtime"); sent.push({ id, input }); admitted.push(admission); return {}; },
    archive: async (id: string) => { archived.push(id); },
  } as unknown as SessionService;
  const matters = createAgentMatters({
    documentOf: (task) => join(dir, task.spaceId!, "schedule.json"),
    task: (id) => tasks.find((task) => task.id === id),
    tasks: () => tasks,
    ownerOf: (id) => { const task = tasks.find((one) => one.history?.some((record) => record.sessionId === id)); return task && { agentId: task.id }; },
    sessionsOf: async () => ({ sessions, owned: true }),
    assertMayRun: async () => undefined,
    routes: (task) => [{ model: task.model! }],
    onRoute: (_task, routes, attempt) => attempt(routes[0]!),
    applyPermissions: async (_sessions, id, level, owned) => { levels.push([id, level, owned]); },
    admission: () => undefined,
    log: { latestSeq: async (id) => logs.get(id)?.length ?? 0, events: async (id) => logs.get(id) ?? [] },
    now: () => 10,
  });
  const offered = (sessionId?: string, projectId = "p") =>
    // What the capability registry asks a contextual contribution.
    matters.tools.flatMap((tool) => (tool as unknown as { resolveCapabilities(context: HarnessContext): Array<{ id: string }> })
      .resolveCapabilities({ spaceId: "home", projectId, cwd: "/", ...(sessionId ? { sessionId } : {}) } as HarnessContext)).map(({ id }) => id).sort();
  const call = (name: string, sessionId: string, input: JsonObject, ctx: Partial<ToolExecutionContext> = {}) =>
    matters.tools.find(({ descriptor }) => descriptor.id === `agents.matter-${name}`)!.execute!(input, { sessionId, projectId: "p", spaceId: "home", cwd: "/", ...ctx });
  return { dir, tasks, matters, chats, created, sent, levels, archived, offered, call, write, admitted };
}
test("a process kept ready for a run like the last one is offered what that run was, and an ordinary chat's is not", () => {
  const { matters, offered } = rig();
  const like = (likeSessionId: string) => matters.tools.flatMap((tool) =>
    (tool as unknown as { resolveCapabilities(context: HarnessContext): Array<{ id: string }> })
      .resolveCapabilities({ spaceId: "home", projectId: "p", cwd: "/", sessionId: "reserved", likeSessionId } as HarnessContext)).map(({ id }) => id).sort();
  assert.ok(offered("run-chat").length > 0);
  assert.deepEqual(like("run-chat"), offered("run-chat"));
  assert.deepEqual(like("an-ordinary-chat"), []);
  assert.deepEqual(offered("reserved"), [], "without the hint it is an ordinary chat");
});
const task = { title: "Лист майстерні", task: "Напиши лист, не надсилай" };

test("a matter goes on the route, with the origin and the profile of the run that began it, and is nobody's child", async () => {
  const { call, created, sent, matters, tasks } = rig();
  await call("start", "run-chat", task);
  assert.deepEqual(created, [{
    projectId: "p", title: "Лист майстерні", purpose: "agents.matter", origin: { source: "agents", wake: "schedule", label: "Склад", id: "agent-a" },
    model: { providerID: "x", modelID: "backup" }, harness: { mode: "pinned", harnessId: "h2" },
  }]);
  assert.equal("parentId" in created[0]!, false);
  assert.equal(sent[0]!.input.displayText, "Напиши лист, не надсилай");
  assert.match(sent[0]!.input.text!, /Стеж за залишками[\s\S]*Never without the person's clear consent[\s\S]*agents_matter_say/);
  const [matter] = matters.mattersOf(tasks[0]!).list();
  assert.deepEqual([matter!.asked, matter!.from, matter!.sessionId], ["Напиши майстерні про горнята", "r1:you", "matter-chat-1"]);
});

test("a matter approves by itself no more than its run does now, nor than the agent may", async () => {
  const on = { autoAccept: true, autoAcceptSetting: "on" } as const;
  const all = { autoAccept: true, autoAcceptAll: true, autoAcceptSetting: "all" } as const;
  const off = { autoAccept: false, autoAcceptSetting: "off" } as const;
  assert.deepEqual([
    matterLevel("all", off), matterLevel("all", on), matterLevel("all", all), matterLevel("routine", all), matterLevel("ask", all),
    matterLevel(undefined, off), matterLevel(undefined, {}), matterLevel("routine"), matterLevel(undefined),
  ], ["ask", "routine", "all", "routine", "ask", "ask", undefined, "routine", undefined]);
  const { call, chats, levels } = rig([agent({ permissions: "all" })]);
  chats.set("run-chat", { ...chats.get("run-chat"), autoAccept: false, autoAcceptSetting: "off" });
  await call("start", "run-chat", task);
  assert.deepEqual(levels, [["matter-chat-1", "ask", true]]);
});

test("the tools are offered in the agent's conversation and in its matters, and nowhere else", async () => {
  const { call, offered, matters } = rig();
  assert.deepEqual(offered("run-chat"), ["agents.matter-start", "agents.matter-tell"]);
  assert.deepEqual(offered("ordinary"), []);
  await call("start", "run-chat", task);
  assert.deepEqual(offered("matter-chat-1"), ["agents.matter-result", "agents.matter-say"]);
  assert.deepEqual(offered(undefined), ["agents.matter-result", "agents.matter-say", "agents.matter-start", "agents.matter-tell"]);
  assert.deepEqual(offered(undefined, "other"), []);
  // The first run's chat gets its tools before anyone knows its id.
  await matters.makingRun("p", async () => { assert.deepEqual(offered("just-made"), ["agents.matter-start", "agents.matter-tell"]); });
  assert.deepEqual(offered("just-made"), []);
});

test("an agent's own tools are for its own conversation and for one being made, never for a matter", async () => {
  const { call, matters } = rig();
  const at = (sessionId?: string, projectId = "p") =>
    matters.conversationTasks({ projectId, ...(sessionId ? { sessionId } : {}) }).map((task) => task.id);
  const of = (sessionId: string, spaceId = "home") => matters.conversationTask({ sessionId, projectId: "p", spaceId })?.id;
  const own = of("run-chat")!;
  assert.deepEqual(at("run-chat"), [own]);
  assert.deepEqual([at("ordinary"), at("run-chat", "other"), of("ordinary"), of("run-chat", "away")], [[], [], undefined, undefined]);
  await call("start", "run-chat", task);
  assert.deepEqual([at("matter-chat-1"), of("matter-chat-1")], [[], undefined]);
  await matters.makingRun("p", async () => {
    assert.ok(at("just-made").includes(own));
    assert.deepEqual(at("matter-chat-1"), []);
  });
});

test("refused: from a matter, from another project or Space, for another person, from an ordinary chat", async () => {
  const { call, created } = rig();
  await call("start", "run-chat", task);
  await assert.rejects(call("start", "matter-chat-1", task), /does not begin others/);
  await assert.rejects(call("start", "run-chat", task, { projectId: "q" }), { code: "forbidden" });
  await assert.rejects(call("start", "run-chat", task, { spaceId: "away" }), { code: "forbidden" });
  await assert.rejects(call("start", "run-chat", task, { actorUserId: "bohdan" }), { code: "forbidden" });
  await assert.rejects(call("start", "ordinary", task), { code: "forbidden" });
  await assert.rejects(call("say", "run-chat", { line: "x" }), { code: "forbidden" });
  assert.equal(created.length, 1);
});

test("a matter that could not begin leaves no record and no chat", async () => {
  const { call, matters, tasks, archived, offered } = rig([agent()], true);
  await assert.rejects(call("start", "run-chat", task), /no runtime/);
  assert.deepEqual([matters.mattersOf(tasks[0]!).list().length, archived, offered("matter-chat-1")], [0, ["matter-chat-1"], []]);
});

test("known again after a restart; with the agent its records go", async () => {
  const one = rig();
  await one.call("start", "run-chat", task);
  one.matters.load();
  assert.equal(one.matters.agentOfMatter("matter-chat-1"), "agent-a");
  const file = join(one.dir, "home", "matters", "agent-a.json");
  assert.equal(existsSync(file), true);
  one.matters.removed(one.tasks[0]!);
  assert.deepEqual([existsSync(file), one.matters.agentOfMatter("matter-chat-1")], [false, undefined]);
});

test("the page's route begins one as the agent's person, and another Space finds nothing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-matters-page-"));
  const services = new Map<string, unknown>();
  const created: Array<CreateSessionInput & { as: string }> = [];
  const project = { id: "p", spaceId: "home", path: dir };
  const sessionsFor = (ctx: { userId: string }) => ({
    create: async (input: CreateSessionInput) => { created.push({ ...input, as: ctx.userId }); return { id: `c${created.length}` }; },
    send: async () => ({}),
    snapshot: async (id: string) => ({ id, projectId: "p", status: "working", updatedAt: 1, lastTurnAt: 1 }),
    said: async () => ({ messages: [], before: null }), searchSaid: async () => ({ hits: [], total: 0, before: null }), saidDays: async () => [],
  });
  const host: Record<string, any> = {
    pluginId: "agents", deployment: "local-trusted", storageDir: join(dir, "shared"),
    projects: { list: async () => [project], get: async (id: string) => (id === "p" ? project : undefined) },
    systemSpaceContext: (spaceId: string) => ({ spaceId, userId: "system", storageDir: join(dir, spaceId) }),
    personSpaceContext: (userId: string, spaceId: string) => ({ spaceId, userId, storageDir: join(dir, spaceId) }),
    spaceStorage: (ctx: { spaceId: string }) => ({ root: join(dir, ctx.spaceId), packageDir: (id: string) => join(dir, ctx.spaceId, "packages", id), path: (one: string) => join(dir, ctx.spaceId, one) }),
    forSpace: (ctx: { userId: string; spaceId: string }) => ({ projects: { get: async (id: string) => (ctx.spaceId === "home" && id === "p" ? project : undefined) }, sessions: sessionsFor(ctx) }),
    store: { projection: async () => undefined, events: async () => [] },
    events: { append: async () => ({ seq: 1 }) },
    services: { provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); }, get: (key: { id: string }) => services.get(key.id) },
  };
  const contributors = new Set<unknown>();
  services.set(TURN_CONTEXT.id, { register: (one: unknown) => { contributors.add(one); return { dispose: () => { contributors.delete(one); } }; } });
  const pkg = registerPackage(host as never);
  await pkg.onEnable!();
  t.after(async () => { await pkg.onDisable!(); assert.equal(contributors.size, 0); });
  assert.equal(contributors.size, 3, "the matters' lines, an unfinished run's reminder and what still waits for an answer");
  const schedule = services.get(serverServiceKey("agents").id) as { create(input: unknown): ScheduleTask };
  const { id } = schedule.create({ projectId: "p", spaceId: "home", ownerUserId: "olena", title: "Склад", prompt: "Стеж.", kind: "every", everyMinutes: 60 });
  const ask = async (method: "GET" | "POST", path: string, spaceId: string, userId: string, body: JsonObject = {}) => {
    const answer: { status: number; body: any } = { status: 0, body: null };
    const url = new URL(`http://x/api/agent-standing/${path}?agent=${id}`);
    await pkg.routes!({ method, path: url.pathname, url, space: { spaceId, userId, role: "owner" }, body: async () => body, json: (status: number, value: unknown) => { answer.status = status; answer.body = value; } } as unknown as RouteRequest);
    return answer;
  };
  const begun = await ask("POST", "matters", "home", "olena", { text: "Знайди, де полагодити вітрину" });
  assert.equal(begun.status, 201);
  assert.deepEqual([created[0]!.as, created[0]!.purpose, created[0]!.origin?.wake], ["olena", "agents.matter", "manual"]);
  assert.deepEqual((await ask("GET", "matters", "home", "olena")).body.matters.map((one: any) => one.id), [begun.body.id]);
  assert.equal((await ask("GET", "matters", "away", "olena")).status, 404);
  assert.equal((await ask("GET", "matters", "home", "bohdan")).status, 404);
  assert.equal((await ask("POST", `matters/${begun.body.id}/close`, "home", "bohdan")).status, 404);
});

const olena = { userId: "olena" };
const bySchedule = { userId: "olena", via: "schedule" };
/** A run as the runner writes it, with its record as the service keeps it. */
const began = ({ tasks, write }: ReturnType<typeof rig>, runId: string, record: JsonObject = {}): void => {
  tasks[0]!.history!.unshift({ runId, sessionId: "run-chat", startedAt: 5, status: "running", ...record } as never);
  write("run-chat", "schedule/run-started", { runId });
  write("run-chat", "user/message", { text: "Charter…", displayText: String(record.input ?? ""), author: bySchedule });
};
const WORDS = "Добре, але тільки 30 і без передплати";

test("the person's words through the agent's page reach the matter whole, as theirs, once", async () => {
  const one = rig();
  const { metadata } = await one.call("start", "run-chat", task);
  const matter = metadata!.matter as string;
  began(one, "r2", { trigger: "manual", input: WORDS, messages: [{ id: "page-1", text: WORDS, at: 5 }] });
  await one.call("tell", "run-chat", { matter });
  assert.deepEqual([one.sent.at(-1)!.id, one.sent.at(-1)!.input.text, one.admitted.at(-1)], ["matter-chat-1", WORDS, { author: olena }]);
  const first = one.sent.at(-1)!.input.clientOperationId;
  // The log shows them now; and before it does, the operation id is the same.
  await one.call("tell", "run-chat", { matter });
  assert.equal(one.sent.at(-1)!.input.clientOperationId, first);
  const count = one.sent.length;
  one.write("matter-chat-1", "user/message", { text: WORDS, author: olena }, 6);
  assert.match((await one.call("tell", "run-chat", { matter })).output, /already has these words/);
  assert.equal(one.sent.length, count);
  // The engine's nudge after a cut is still the same turn.
  one.write("run-chat", "schedule/run-resumed", { runId: "r2" });
  one.write("run-chat", "user/message", { text: "Go on", displayText: "", author: bySchedule });
  assert.match((await one.call("tell", "run-chat", { matter })).output, /already has these words/);
});

test("nobody speaks as the person: a schedule, an event, another agent, a watch, the agent itself, another person", async () => {
  const refused = async (what: string, turn: (one: ReturnType<typeof rig>) => void) => {
    const one = rig();
    const { metadata } = await one.call("start", "run-chat", task);
    // What the person said earlier in this chat is not said in this turn.
    began(one, "earlier", { trigger: "manual", input: WORDS, messages: [{ id: "page-1", text: WORDS, at: 5 }] });
    turn(one);
    const count = one.sent.length;
    await assert.rejects(one.call("tell", "run-chat", { matter: metadata!.matter! }), { code: "forbidden", message: /No person said anything/ }, what);
    assert.equal(one.sent.length, count, what);
  };
  await refused("a schedule", (one) => began(one, "r2", { trigger: "schedule" }));
  await refused("an event with a script's note", (one) => began(one, "r2", { trigger: "event", note: WORDS }));
  await refused("an agent that woke it with a message", (one) => began(one, "r2", { trigger: "manual", input: WORDS }));
  await refused("the same, kept with the time it waited", (one) => began(one, "r2", { trigger: "manual", input: WORDS, messages: [{ text: WORDS, at: 4 }] }));
  await refused("a watch or a wait", ({ write }) => write("run-chat", "user/message", { text: WORDS, hiddenUserMessage: true, author: bySchedule }));
  await refused("a visible message under the schedule's name", ({ write }) => write("run-chat", "user/message", { text: WORDS, author: bySchedule }));
  await refused("another agent's chat", ({ write }) => {
    write("run-chat", "queue/enqueued", { queueId: "q", text: WORDS, clientRequestFingerprint: "f" });
    write("run-chat", "user/message", { text: WORDS, author: olena, sentBySessionId: "other", queueId: "q" });
  });
  await refused("a message it queued to its own chat", ({ write }) => {
    write("run-chat", "queue/enqueued", { queueId: "q", text: WORDS, author: olena });
    write("run-chat", "user/message", { text: WORDS, author: olena, queueId: "q" });
  });
  await refused("a workflow", ({ write }) => write("run-chat", "user/message", { text: WORDS, author: { userId: "olena", via: "delegation" } }));
  await refused("another person in the same chat", ({ write }) => {
    write("run-chat", "user/message", { text: WORDS, author: { userId: "bohdan" } });
    write("run-chat", "mutation/prepared", { clientRequestFingerprint: "f" });
  });
});

test("words typed into the chat itself count; of messages that ran together only the person's do", async () => {
  const one = rig();
  const { metadata } = await one.call("start", "run-chat", task);
  one.write("run-chat", "user/message", { text: "Зачекай з листом", author: olena });
  one.write("run-chat", "mutation/prepared", { clientRequestFingerprint: "f" });
  await one.call("tell", "run-chat", { matter: metadata!.matter! });
  assert.equal(one.sent.at(-1)!.input.text, "Зачекай з листом");
  began(one, "r2", { trigger: "manual", input: `Плати\n\n${WORDS}`, messages: [{ text: "Плати", at: 5 }, { id: "page-2", text: WORDS, at: 5 }] });
  await one.call("tell", "run-chat", { matter: metadata!.matter! });
  assert.equal(one.sent.at(-1)!.input.text, WORDS);
});

test("the service gives a message an id only when the page sent it: the agents' tool cannot", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-words-"));
  const service = createScheduleService({ file: join(dir, "schedule.json"), runner: { run: async () => ({ sessionId: "s" }) } as never });
  t.after(() => service.stop());
  service.start();
  const { id } = service.create({ projectId: "p", spaceId: "home", ownerUserId: "olena", title: "Склад", prompt: "Стеж.", kind: "every", everyMinutes: 60, overlapPolicy: "parallel" } as never);
  const tool = createAgentsTool({
    service, access: () => "own", project: async () => ({ id: "p" }), sources: () => [],
    personSpace: () => ({ spaceId: "home", userId: "olena", role: "owner" }),
  } as never);
  await tool.execute!({ action: "run", agentId: id, message: "Так, плати" }, { sessionId: "x", projectId: "p", spaceId: "home", actorUserId: "olena", cwd: "/" });
  const record = service.get(id)!.history![0]!;
  assert.equal(record.input, "Так, плати");
  assert.equal((record.messages ?? []).some((message) => message.id), false);
  assert.deepEqual(scheduleTurnAdmission({ ownerUserId: "olena" }), { author: bySchedule });
});

test("tell is refused outside the agent's own conversation, and for a matter of another one", async () => {
  const other = agent({ id: "agent-b", history: [{ runId: "b1", sessionId: "b-chat", startedAt: 1, status: "running" }] as never });
  const one = rig([agent(), other]);
  one.chats.set("b-chat", { purpose: "agent", lastTurnAt: 5 });
  const mine = (await one.call("start", "run-chat", task)).metadata!.matter!;
  const theirs = (await one.call("start", "b-chat", task)).metadata!.matter!;
  began(one, "r2", { trigger: "manual", input: WORDS, messages: [{ id: "page-1", text: WORDS, at: 5 }] });
  const count = one.sent.length;
  await assert.rejects(one.call("tell", "run-chat", { matter: theirs }), { code: "invalid-input" });
  await assert.rejects(one.call("tell", "matter-chat-1", { matter: mine }), { code: "forbidden" });
  await assert.rejects(one.call("tell", "ordinary", { matter: mine }), { code: "forbidden" });
  await assert.rejects(one.call("tell", "run-chat", { matter: mine }, { spaceId: "away" }), { code: "forbidden" });
  await assert.rejects(one.call("tell", "run-chat", { matter: mine }, { projectId: "q" }), { code: "forbidden" });
  await assert.rejects(one.call("tell", "run-chat", { matter: mine }, { actorUserId: "bohdan" }), { code: "forbidden" });
  assert.equal(one.sent.length, count);
});

test("the open matters stand before a turn of its own person only", async () => {
  const one = rig();
  const at = (extra: JsonObject = {}) => one.matters.context({ space: { spaceId: "home" }, sessionId: "run-chat", projectId: "p", userId: "olena", worktreePath: undefined, ...extra } as never);
  assert.equal(await at(), "");
  const { metadata } = await one.call("start", "run-chat", task);
  assert.match(await at(), new RegExp(`${metadata!.matter} "Лист майстерні": works`));
  assert.deepEqual(await Promise.all([at({ userId: "bohdan" }), at({ userId: undefined as never }), at({ sessionId: "ordinary" }), at({ sessionId: "matter-chat-1" }), at({ space: { spaceId: "away" } }), at({ projectId: "q" })]), ["", "", "", "", "", ""]);
});
