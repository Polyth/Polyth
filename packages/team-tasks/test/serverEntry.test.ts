// Team tasks over the real canonical identity, sharing, session store, Space
// facade and governed package host: two Spaces, a conversation between some of
// one Space's people, and the four routes as each of them would call them.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AgentRuntime,
  Project,
  ProjectService,
  RouteRequest,
  SessionEvent,
  SpaceContext,
} from "@polyth/contracts";
import { canonicalizeRemotePath, isRemotePathPattern, SESSION_PURPOSE_CONVERSATION } from "@polyth/contracts";
import type { PermissionService } from "@polyth/permissions";
import { RUNTIME_SYSTEM_PRINCIPAL_ID, type ServerPackageHost } from "@polyth/plugins";
import { createStore } from "@polyth/session";
import { createCanonicalSecurity } from "../../server/src/canonicalSecurity.ts";
import { governPackageHost } from "../../server/src/packageHostAuthority.ts";
import { bindCanonicalSecurity } from "../../server/src/runtimeSecurity.ts";
import { createSessionPeople } from "../../server/src/sessionPeople.ts";
import { createSessionService } from "../../server/src/sessions.ts";
import { createSpaceGuard, createSpaceServices } from "../../server/src/spaceScope.ts";
import registerPackage, { TEAM_TASKS_REMOTE_ACCESS } from "../src/serverEntry.ts";
import { TEAM_TASKS_PATH, type TeamTask } from "../src/model.ts";

interface Reply {
  status: number;
  body: { task?: TeamTask; tasks?: TeamTask[]; me?: string; error?: string; message?: string };
}

async function harness(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "polyth-team-tasks-"));
  const security = createCanonicalSecurity({ dataDir: root, origin: "http://127.0.0.1:4400", localOnly: true, now: () => 1_000 });
  security.control.transaction(() => {
    security.control.run("INSERT INTO organizations(id,name,slug) VALUES('org_home','Home','home')");
    for (const space of ["spc_home", "spc_work"]) {
      security.control.run(
        "INSERT INTO spaces(id,org_id,name,storage_identity,kind,created_at_ms,updated_at_ms) VALUES(?,'org_home',?,?,'shared',1,1)",
        space, space, space,
      );
    }
    for (const [id, name, role, space] of [
      ["usr_ann", "Ann", "owner", "spc_home"],
      ["usr_bea", "Bea", "member", "spc_home"],
      ["usr_cara", "Cara", "member", "spc_home"],
      ["usr_dan", "Dan", "member", "spc_home"],
      ["usr_zed", "Zed", "owner", "spc_work"],
    ] as const) {
      security.control.run("INSERT INTO principals(id,kind,status) VALUES(?,'user','active')", id);
      security.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES(?,?,1,1)", id, name);
      security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES(?,?,?,1)", space, id, role);
    }
  });
  const binding = bindCanonicalSecurity(security);
  const store = createStore(join(root, "sessions.db"));
  t.after(() => {
    void store.close();
    binding.dispose();
    security.close();
    rmSync(root, { recursive: true, force: true });
  });

  const projects: Project[] = [
    { id: "prj_home", path: join(root, "home"), name: "Home", createdAt: 1, spaceId: "spc_home" },
    { id: "prj_people", path: join(root, "people"), name: "Team", createdAt: 1, spaceId: "spc_home", people: true },
    { id: "prj_room", path: join(root, "room"), name: "Only me", createdAt: 1, spaceId: "spc_home", parentProjectId: "prj_home" },
    { id: "prj_work", path: join(root, "work"), name: "Work", createdAt: 1, spaceId: "spc_work" },
  ];
  for (const project of projects) {
    const operationId = randomUUID();
    security.resources.begin({
      operationId, resourceId: project.id, kind: "project", orgId: "org_home", spaceId: project.spaceId!,
      ownerPrincipalId: project.spaceId === "spc_home" ? "usr_ann" : "usr_zed",
      createdBy: project.spaceId === "spc_home" ? "usr_ann" : "usr_zed",
      visibility: "space",
    });
    security.resources.recordDomainReady(operationId, JSON.stringify({ id: project.id }));
    security.resources.activate(operationId, security.resources.resource(project.id)!.revision);
  }
  const serviceOf = (rows: () => Project[]): ProjectService => ({
    async list() { return rows(); },
    async add() { throw new Error("unused"); },
    async create() { throw new Error("unused"); },
    async remove() {},
    async get(id) { return rows().find((row) => row.id === id); },
  });
  const registry = {
    ...serviceOf(() => projects),
    forSpace: (ctx: { spaceId: string }) => serviceOf(() => projects.filter((row) => row.spaceId === ctx.spaceId)),
    spaceOfProject: (id: string) => projects.find((row) => row.id === id)?.spaceId,
    projectById: (id: string) => projects.find((row) => row.id === id),
    personalProject: () => undefined,
  };

  const listeners = new Set<(sessionId: string, event: unknown) => void>();
  const runtime: AgentRuntime = {
    harnessId: "opencode",
    capabilities: async () => ({
      streaming: true, permissions: true, questions: true,
      compaction: false, subagents: false, steering: false, title: "unsupported",
      attachments: { modalities: { file: "native", image: "native", url: "native" } },
    }),
    models: async () => [],
    agents: async () => [],
    ensureSession: async (input) => `backend_${input.sessionId}`,
    sessions: async () => [],
    history: async () => [],
    startTurn: async (input) => {
      for (const listener of listeners) {
        listener(input.sessionId, { type: "turn/started", turnId: `turn_${input.sessionId}` });
        listener(input.sessionId, { type: "turn/stopped", reason: "completed" });
      }
    },
    abort: async () => {},
    replyPermission: async () => {},
    replyQuestion: async () => {},
    onEvent(callback) {
      listeners.add(callback as (sessionId: string, event: unknown) => void);
      return { dispose: () => { listeners.delete(callback as (sessionId: string, event: unknown) => void); } };
    },
    dispose: async () => {},
  };
  const notified: Array<{ sessionId: string; author: string; text: string; mentions: string[] }> = [];
  const base = createSessionService({
    store,
    projects: registry,
    permissions: { evaluate: () => "ask", addRule: () => {}, rules: () => [] } as unknown as PermissionService,
    runtimes: { forSession: async () => runtime, forProject: async () => runtime },
    broadcast: { event: () => {}, projection: () => {} },
    queue: store,
    org: store,
    notify: {
      turnStopped: () => {},
      attention: () => {},
      personMessage: (input) => {
        notified.push({
          sessionId: input.sessionId,
          author: input.author.userId,
          text: input.text,
          mentions: input.mentions.map((person) => person.userId),
        });
      },
    },
  });
  const spaces = createSpaceServices({
    registry: registry as never,
    sessions: () => base,
    guard: createSpaceGuard({
      spaceOfSession: (id) => security.resources.resource(id)?.spaceId,
      spaceOfProject: (id) => registry.spaceOfProject(id),
    }),
    people: createSessionPeople(store),
  });
  const ctx = (userId: string, spaceId = "spc_home"): SpaceContext => ({
    spaceId, spaceSlug: spaceId, userId,
    role: userId === "usr_ann" || userId === "usr_zed" ? "owner" : "member",
    deployment: "local-trusted", storageDir: join(root, spaceId),
  });
  const rawHost = {
    deployment: "local-trusted",
    projects: registry,
    sessions: base,
    store,
    systemSpaceContext: (spaceId: string) => ({ ...ctx(RUNTIME_SYSTEM_PRINCIPAL_ID, spaceId), role: "owner" }),
    forSpace: (space: SpaceContext) => spaces(space),
    events: { append: (sessionId: string, type: string, data: never, opts: never) => store.append(sessionId, type, data, opts) },
    spaceStorage: (space: SpaceContext) => ({
      root: join(root, space.spaceId),
      packageDir: (id: string) => {
        const dir = join(root, space.spaceId, "packages", id);
        mkdirSync(dir, { recursive: true });
        return dir;
      },
      path: (relative: string) => join(root, space.spaceId, relative),
    }),
  } as unknown as ServerPackageHost;
  const boot = () => registerPackage(governPackageHost(rawHost));
  let pkg = boot();

  const request = async (space: SpaceContext, method: string, path: string, body: Record<string, unknown> = {}): Promise<Reply> => {
    let status = 0;
    let payload: unknown;
    const url = new URL(`http://localhost${path}`);
    const handled = await pkg.routes!({
      method, path: url.pathname, url, space,
      body: async () => body,
      json: (code: number, value: unknown) => { status = code; payload = value; },
    } as unknown as RouteRequest);
    assert.equal(handled, true, `${method} ${path} is handled`);
    return { status, body: payload as Reply["body"] };
  };
  const as = (userId: string) => spaces(ctx(userId)).sessions;
  const system = () => spaces({ ...ctx(RUNTIME_SYSTEM_PRINCIPAL_ID), role: "owner" }).sessions;
  const conversation = async (creator = "usr_ann", participants = ["usr_bea", "usr_cara"], spaceId = "spc_home", projectId = "prj_home") => {
    const created = await spaces(ctx(creator, spaceId)).sessions.createConversation!({
      projectId, participants, text: "We should fix the login page",
    });
    const events = await store.events(created.id);
    const seq = events.find((event) => event.type === "person/message")!.seq;
    return { id: created.id, seq };
  };
  /** An ordinary agent chat the person owns, started from the conversation. */
  const agentChat = async (userId: string, from: { id: string; seq: number }) => (
    await as(userId).startSessionFromConversation!(from.id, { sourceSeqs: [from.seq], participants: [] })
  ).sessionId;
  const create = (userId: string, from: { id: string; seq: number }, extra: Record<string, unknown> = {}) =>
    request(ctx(userId), "POST", TEAM_TASKS_PATH, {
      conversationId: from.id,
      sourceSeqs: [from.seq],
      title: "Fix login",
      brief: "The button does nothing.",
      builder: "usr_bea",
      reviewer: "usr_ann",
      ...extra,
    });
  const start = (userId: string, taskId: string, sessionId: string) =>
    request(ctx(userId), "POST", `${TEAM_TASKS_PATH}/${taskId}/start`, { sessionId });
  const move = (userId: string, taskId: string, stage: string) =>
    request(ctx(userId), "POST", `${TEAM_TASKS_PATH}/${taskId}/stage`, { stage });
  const get = (userId: string, query: string, spaceId = "spc_home") =>
    request(ctx(userId, spaceId), "GET", `${TEAM_TASKS_PATH}?${query}`);
  const taskEvents = async (sessionId: string): Promise<SessionEvent[]> =>
    (await store.events(sessionId)).filter((event) => event.type.startsWith("team-task/"));
  const file = (spaceId = "spc_home") => join(root, spaceId, "packages/team-tasks/tasks.json");
  return {
    root, store, security, notified, ctx, request, as, system, conversation, agentChat, create, start, move, get,
    taskEvents, file, restart: () => { pkg = boot(); },
  };
}

test("a task is stored, announced once in its conversation and told to its people by one message", async (t) => {
  const h = await harness(t);
  const chat = await h.conversation();
  h.notified.length = 0;
  const reply = await h.create("usr_ann", chat, { clientOperationId: "op-1", projectId: "prj_home" });
  assert.equal(reply.status, 200, reply.body.message);
  const task = reply.body.task!;
  assert.equal(task.stage, "brief");
  assert.equal(task.createdBy, "usr_ann");
  assert.equal(task.builder, "usr_bea");
  assert.equal(task.reviewer, "usr_ann");
  assert.equal(task.projectId, "prj_home");
  assert.deepEqual(task.sourceSeqs, [chat.seq]);
  assert.deepEqual(task.history.map((entry) => [entry.stage, entry.by]), [["brief", "usr_ann"]]);

  const events = await h.taskEvents(chat.id);
  assert.deepEqual(events.map((event) => event.type), ["team-task/created"]);
  assert.equal(events[0]!.ignorable, true);
  assert.equal(events[0]!.producerPlugin, "team-tasks");
  assert.deepEqual((events[0]!.data as unknown as { task: TeamTask }).task, task);

  const messages = (await h.store.events(chat.id)).filter((event) => event.type === "person/message");
  assert.equal(messages.length, 2);
  const message = messages[1]!.data as { text: string; author: { userId: string }; mentions: Array<{ userId: string }> };
  assert.equal(message.text, "Fix login");
  assert.equal(message.author.userId, "usr_ann");
  // The caller is the reviewer, so only the builder is mentioned.
  assert.deepEqual(message.mentions.map((person) => person.userId), ["usr_bea"]);
  assert.deepEqual(h.notified, [{ sessionId: chat.id, author: "usr_ann", text: "Fix login", mentions: ["usr_bea"] }]);
  // The message goes first so the task can name it: its block stands for it.
  assert.ok(messages[1]!.seq < events[0]!.seq, "the message comes before its card");
  assert.equal(task.noticeSeq, messages[1]!.seq);

  // A retry of the same request, and two at once, make nothing new.
  const retries = await Promise.all([
    h.create("usr_ann", chat, { clientOperationId: "op-1", projectId: "prj_home" }),
    h.create("usr_ann", chat, { clientOperationId: "op-1", projectId: "prj_home" }),
  ]);
  assert.deepEqual(retries.map((retry) => retry.body.task!.id), [task.id, task.id]);
  assert.equal((await h.taskEvents(chat.id)).length, 1);
  assert.equal((await h.store.events(chat.id)).filter((event) => event.type === "person/message").length, 2);
  assert.equal(h.notified.length, 1);

  // The id is the caller's own: another person's equal id is another task.
  const other = await h.create("usr_cara", chat, { clientOperationId: "op-1" });
  assert.notEqual(other.body.task!.id, task.id);
});

test("two simultaneous first requests with one operation id make one task", async (t) => {
  const h = await harness(t);
  const chat = await h.conversation();
  h.notified.length = 0;
  const replies = await Promise.all([1, 2, 3].map(() => h.create("usr_ann", chat, { clientOperationId: "race" })));
  assert.equal(new Set(replies.map((reply) => reply.body.task!.id)).size, 1);
  assert.equal((await h.taskEvents(chat.id)).length, 1);
  assert.equal(h.notified.length, 1);
});

test("creation refuses bad input, other chats, strangers, the reviewer as builder and rooms as projects", async (t) => {
  const h = await harness(t);
  const chat = await h.conversation();
  const other = await h.conversation("usr_ann", ["usr_bea"]);
  const agent = await h.agentChat("usr_ann", chat);
  const refused = async (extra: Record<string, unknown>, status: number, userId = "usr_ann") => {
    const reply = await h.create(userId, chat, extra);
    assert.equal(reply.status, status, `${JSON.stringify(extra)} -> ${reply.status} ${reply.body.message}`);
  };
  await refused({ title: "   " }, 400);
  await refused({ title: "x".repeat(201) }, 400);
  await refused({ brief: "x".repeat(8001) }, 400);
  await refused({ brief: 5 }, 400);
  await refused({ sourceSeqs: [] }, 400);
  await refused({ sourceSeqs: Array.from({ length: 51 }, (_, index) => index + 1) }, 400);
  await refused({ sourceSeqs: [chat.seq, chat.seq] }, 400);
  await refused({ sourceSeqs: [1] }, 400); // session/created is no message
  await refused({ sourceSeqs: [999] }, 400);
  await refused({ builder: "usr_dan" }, 400); // not in this conversation
  await refused({ builder: "usr_zed" }, 400);
  await refused({ reviewer: "usr_dan" }, 400);
  await refused({ reviewer: "usr_bea" }, 400); // the builder
  await refused({ projectId: "prj_people" }, 400);
  await refused({ projectId: "prj_room" }, 400);
  await refused({ projectId: "prj_work" }, 404);
  await refused({ projectId: "prj_nothing" }, 404);
  await refused({ conversationId: agent }, 400); // an agent chat
  await refused({ conversationId: "ses_nothing" }, 404);
  // A message of another conversation is not one of this one's.
  await refused({ conversationId: other.id, sourceSeqs: [900] }, 400);
  assert.equal((await h.taskEvents(chat.id)).length, 0);

  // A viewer of the conversation reads but makes no task.
  h.security.sharing.share({
    resourceId: chat.id, orgId: "org_home", spaceId: "spc_home", actor: "usr_ann",
    visibility: "restricted",
    grants: [
      { principalId: "usr_bea", access: "collaborate" },
      { principalId: "usr_cara", access: "collaborate" },
      { principalId: "usr_dan", access: "view" },
    ],
  });
  assert.equal((await h.get("usr_dan", `conversationId=${chat.id}`)).status, 200);
  await refused({}, 403, "usr_dan");
  assert.equal((await h.taskEvents(chat.id)).length, 0);
  const archived = await h.conversation("usr_ann", ["usr_bea"]);
  await h.as("usr_ann").archive(archived.id);
  assert.equal((await h.create("usr_ann", archived, { reviewer: undefined })).status, 409);
});

test("people outside the conversation and other Spaces get not-found everywhere", async (t) => {
  const h = await harness(t);
  const chat = await h.conversation();
  const task = (await h.create("usr_ann", chat)).body.task!;
  const mine = await h.agentChat("usr_bea", chat);

  // Dan is in the Space but not in the conversation.
  assert.equal((await h.create("usr_dan", chat)).status, 404);
  assert.equal((await h.get("usr_dan", `conversationId=${chat.id}`)).status, 404);
  const missing = await h.move("usr_dan", randomUUID(), "plan");
  const hidden = await h.move("usr_dan", task.id, "plan");
  assert.equal(hidden.status, 404);
  assert.deepEqual(hidden.body, missing.body);
  assert.deepEqual((await h.start("usr_dan", task.id, mine)).body, missing.body);
  assert.deepEqual((await h.get("usr_dan", "mine=1")).body.tasks, []);

  // Another Space, with ids that are valid where they come from.
  const zed = h.ctx("usr_zed", "spc_work");
  const foreignMove = await h.request(zed, "POST", `${TEAM_TASKS_PATH}/${task.id}/stage`, { stage: "plan" });
  assert.equal(foreignMove.status, 404);
  assert.deepEqual(foreignMove.body, missing.body);
  assert.equal((await h.request(zed, "POST", `${TEAM_TASKS_PATH}/${task.id}/start`, { sessionId: mine })).status, 404);
  assert.equal((await h.get("usr_zed", `conversationId=${chat.id}`, "spc_work")).status, 404);
  assert.equal((await h.get("usr_zed", `sessionId=${mine}`, "spc_work")).status, 404);
  assert.deepEqual((await h.get("usr_zed", "mine=1", "spc_work")).body.tasks, []);
  assert.equal((await h.request(zed, "POST", TEAM_TASKS_PATH, {
    conversationId: chat.id, sourceSeqs: [chat.seq], title: "x", builder: "usr_zed",
  })).status, 404);
  assert.equal((await h.taskEvents(chat.id)).length, 1);
});

test("only the builder starts, in their own agent chat, once", async (t) => {
  const h = await harness(t);
  const chat = await h.conversation();
  const task = (await h.create("usr_ann", chat)).body.task!;
  const second = (await h.create("usr_ann", chat, { title: "Another" })).body.task!;
  const anns = await h.agentChat("usr_ann", chat);
  const beas = await h.agentChat("usr_bea", chat);
  const spare = await h.agentChat("usr_bea", chat);

  assert.equal((await h.start("usr_ann", task.id, anns)).status, 403); // reviewer and creator
  assert.equal((await h.start("usr_cara", task.id, beas)).status, 403); // in the chat, not on the task
  // Someone else's chat: invisible, or shared with the builder but not theirs.
  assert.equal((await h.start("usr_bea", task.id, anns)).status, 404);
  const shared = (await h.as("usr_ann").startSessionFromConversation!(chat.id, {
    sourceSeqs: [chat.seq], participants: [{ userId: "usr_bea", access: "manage" }],
  })).sessionId;
  assert.equal((await h.start("usr_bea", task.id, shared)).status, 403);
  assert.equal((await h.start("usr_bea", task.id, chat.id)).status, 400); // a conversation
  const own = await h.conversation("usr_bea", ["usr_ann"]);
  assert.equal((await h.start("usr_bea", task.id, own.id)).status, 400);
  assert.equal((await h.start("usr_bea", task.id, "ses_nothing")).status, 404);

  const started = await h.start("usr_bea", task.id, beas);
  assert.equal(started.status, 200, started.body.message);
  assert.equal(started.body.task!.sessionId, beas);
  assert.equal(started.body.task!.projectId, "prj_home");
  assert.equal(started.body.task!.stage, "build");
  assert.deepEqual(started.body.task!.history.map((entry) => entry.stage), ["brief", "build"]);
  const again = await h.start("usr_bea", task.id, beas);
  assert.deepEqual(again.body.task, started.body.task);
  assert.equal((await h.start("usr_bea", task.id, spare)).status, 409);
  assert.equal((await h.start("usr_bea", second.id, beas)).status, 409);

  for (const sessionId of [chat.id, beas]) {
    const updates = (await h.taskEvents(sessionId)).filter((event) => event.type === "team-task/updated");
    assert.equal(updates.length, 1, "one update per chat, also after a retry");
    const data = updates[0]!.data as { taskId: string; stage: string; sessionId: string; projectId: string; by: string };
    assert.deepEqual(
      [data.taskId, data.stage, data.sessionId, data.projectId, data.by],
      [task.id, "build", beas, "prj_home", "usr_bea"],
    );
  }
  // The other task's history never lands in this chat.
  assert.equal((await h.taskEvents(beas)).length, 1);
});

test("a chat nobody or somebody else owns is refused for everyone, a Space admin included", async (t) => {
  const h = await harness(t);
  const chat = await h.conversation();
  // Ann owns the Space and builds the task.
  const task = (await h.create("usr_ann", chat, { builder: "usr_ann", reviewer: "usr_bea" })).body.task!;
  const refused = async (sessionId: string, why: string) => {
    const reply = await h.start("usr_ann", task.id, sessionId);
    assert.equal(reply.status, 403, `${why}: ${reply.status} ${reply.body.message}`);
  };

  // Server work: nobody owns it, and the admin reads it with no owner named.
  const ownerless = (await h.system().create({ projectId: "prj_home", title: "Nightly" })).id;
  h.security.sharing.share({
    resourceId: ownerless, orgId: "org_home", spaceId: "spc_home", actor: "usr_ann", visibility: "space",
  });
  assert.equal(h.security.resources.resource(ownerless)?.ownerPrincipalId, RUNTIME_SYSTEM_PRINCIPAL_ID);
  const view = (await h.as("usr_ann").snapshot(ownerless)).sharing!;
  assert.deepEqual([view.access, view.owner], ["manage", undefined]);
  await refused(ownerless, "ownerless");

  // Another person's chat, even with the strongest grant.
  const beas = (await h.as("usr_bea").startSessionFromConversation!(chat.id, {
    sourceSeqs: [chat.seq], participants: [{ userId: "usr_ann", access: "manage" }],
  })).sessionId;
  await refused(beas, "someone else's");

  // A repeat of one start operation answers the same chat, which links; another
  // person cannot link the chat that operation made for the builder.
  const input = { sourceSeqs: [chat.seq], participants: [], clientOperationId: `team-task-start:${task.id}` };
  const first = await h.as("usr_ann").startSessionFromConversation!(chat.id, input);
  const second = await h.as("usr_ann").startSessionFromConversation!(chat.id, input);
  assert.equal(second.sessionId, first.sessionId);
  await assert.rejects(() => h.as("usr_bea").snapshot(first.sessionId), { code: "not-found" });
  const linked = await h.start("usr_ann", task.id, second.sessionId);
  assert.equal(linked.status, 200, linked.body.message);
  assert.equal(linked.body.task!.sessionId, first.sessionId);
});

test("stages are moved by the task's people, appended to both chats, and never back to brief", async (t) => {
  const h = await harness(t);
  const chat = await h.conversation();
  const task = (await h.create("usr_ann", chat, { reviewer: undefined })).body.task!;
  assert.equal((await h.move("usr_cara", task.id, "plan")).status, 403); // reads it, is not on it
  assert.equal((await h.move("usr_bea", task.id, "nonsense")).status, 400);
  assert.equal((await h.move("usr_bea", task.id, "plan")).body.task!.stage, "plan");
  assert.equal((await h.move("usr_ann", task.id, "brief")).body.task!.stage, "brief");
  const beas = await h.agentChat("usr_bea", chat);
  assert.equal((await h.start("usr_bea", task.id, beas)).body.task!.stage, "build");
  assert.equal((await h.move("usr_ann", task.id, "brief")).status, 409);
  const before = (await h.taskEvents(chat.id)).length;
  const same = await h.move("usr_ann", task.id, "build");
  assert.equal(same.status, 200);
  assert.equal((await h.taskEvents(chat.id)).length, before, "an unchanged stage appends nothing");
  assert.equal((await h.move("usr_ann", task.id, "done")).body.task!.stage, "done");
  assert.equal((await h.taskEvents(chat.id)).length, before + 1);
  assert.deepEqual((await h.taskEvents(beas)).map((event) => (event.data as { stage: string }).stage), ["build", "done"]);
  // Starting a task already past build keeps its stage.
  const late = (await h.create("usr_ann", chat)).body.task!;
  await h.move("usr_ann", late.id, "review");
  assert.equal((await h.start("usr_bea", late.id, await h.agentChat("usr_bea", chat))).body.task!.stage, "review");
});

test("history keeps the newest fifty changes", async (t) => {
  const h = await harness(t);
  const chat = await h.conversation();
  const task = (await h.create("usr_ann", chat)).body.task!;
  let last: TeamTask = task;
  for (let index = 0; index < 55; index += 1) {
    last = (await h.move("usr_ann", task.id, index % 2 ? "review" : "plan")).body.task!;
  }
  assert.equal(last.history.length, 50);
  assert.equal(last.history.at(-1)!.stage, last.stage);
});

test("reads: by conversation, by chat and mine, with a participant's own tasks only", async (t) => {
  const h = await harness(t);
  const chat = await h.conversation();
  const other = await h.conversation("usr_cara", ["usr_dan"]);
  const first = (await h.create("usr_ann", chat)).body.task!;
  const second = (await h.create("usr_cara", other, { builder: "usr_dan", reviewer: "usr_cara" })).body.task!;
  const beas = await h.agentChat("usr_bea", chat);
  await h.start("usr_bea", first.id, beas);

  const ids = (reply: Reply) => reply.body.tasks!.map((task) => task.id);
  const listed = await h.get("usr_cara", `conversationId=${chat.id}`);
  assert.equal(listed.body.me, "usr_cara");
  assert.deepEqual(ids(listed), [first.id]);
  assert.deepEqual(ids(await h.get("usr_ann", "mine=1")), [first.id]);
  assert.deepEqual(ids(await h.get("usr_bea", "mine=1")), [first.id]);
  assert.deepEqual(ids(await h.get("usr_cara", "mine=1")), [second.id]);
  assert.deepEqual(ids(await h.get("usr_dan", "mine=1")), [second.id]);
  assert.deepEqual(ids(await h.get("usr_bea", `sessionId=${beas}`)), [first.id]);
  // The builder's chat stays theirs: others cannot ask by it.
  assert.equal((await h.get("usr_cara", `sessionId=${beas}`)).status, 404);
  assert.equal((await h.get("usr_ann", "mine=1&conversationId=x")).status, 400);
  assert.equal((await h.get("usr_ann", "")).status, 400);

  // Shared with someone outside the conversation: they see the chat, not the
  // task, because they can open neither the conversation nor are on the task.
  const open = (await h.as("usr_bea").startSessionFromConversation!(chat.id, {
    sourceSeqs: [chat.seq], participants: [{ userId: "usr_dan", access: "view" }],
  })).sessionId;
  const third = (await h.create("usr_ann", chat, { title: "Third" })).body.task!;
  await h.start("usr_bea", third.id, open);
  assert.deepEqual(ids(await h.get("usr_dan", `sessionId=${open}`)), []);
  assert.deepEqual(ids(await h.get("usr_cara", `conversationId=${chat.id}`)), [first.id, third.id]);
});

test("the store survives a restart and each Space has its own file", async (t) => {
  const h = await harness(t);
  const chat = await h.conversation();
  const task = (await h.create("usr_ann", chat, { clientOperationId: "keep" })).body.task!;
  await h.move("usr_bea", task.id, "plan");
  h.restart();
  const listed = await h.get("usr_ann", "mine=1");
  assert.equal(listed.body.tasks![0]!.stage, "plan");
  assert.equal((await h.create("usr_ann", chat, { clientOperationId: "keep" })).body.task!.id, task.id);
  const stored = JSON.parse(readFileSync(h.file(), "utf8")) as { tasks: TeamTask[] };
  assert.deepEqual(stored.tasks.map((item) => item.id), [task.id]);
  assert.deepEqual((await h.get("usr_zed", "mine=1", "spc_work")).body.tasks, []);
});

test("paired devices reach exactly the four routes", () => {
  assert.deepEqual(
    TEAM_TASKS_REMOTE_ACCESS.http.map((rule) => `${rule.methods.join()} ${rule.path} ${rule.mutation}`),
    [
      "GET /api/team-tasks false",
      "POST /api/team-tasks true",
      "POST /api/team-tasks/:id/start true",
      "POST /api/team-tasks/:id/stage true",
    ],
  );
  assert.ok(TEAM_TASKS_REMOTE_ACCESS.http.every((rule) => isRemotePathPattern(rule.path)));
  assert.ok(canonicalizeRemotePath(`${TEAM_TASKS_PATH}/${randomUUID()}/start`));
  assert.equal(SESSION_PURPOSE_CONVERSATION, "conversation");
});
