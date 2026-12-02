// The Space's people room: conversations that belong to no project, and the one
// direct chat two people share. Real project registry, canonical identity,
// store, session and sharing services; a runtime pool that fails the test if a
// conversation ever acquires one (the agent-session cases allow a fake one).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createStore } from "@polyth/session";
import { createHarnessPool, createHarnessRegistry } from "@polyth/harness-runtime";
import type { AgentRuntime, Project, SpaceContext } from "@polyth/contracts";
import { rootProjects, SESSION_PURPOSE_CONVERSATION } from "@polyth/contracts";
import type { PermissionService } from "@polyth/permissions";
import { createCanonicalSecurity } from "../src/canonicalSecurity.ts";
import { bindCanonicalSecurity } from "../src/runtimeSecurity.ts";
import { createProjectService } from "../src/projects.ts";
import { canonicalProjectService } from "../src/projectResourceAuthority.ts";
import { accessControlledSessionService } from "../src/sessionResourceAccess.ts";
import { canonicalSessionService } from "../src/sessionResourceAuthority.ts";
import { createSessionService } from "../src/sessions.ts";
import { createSessionSharingService } from "../src/sessionSharing.ts";
import { createSpaceGuard, createSpaceServices } from "../src/spaceScope.ts";
import { orgRoutes } from "../src/routes/org.ts";
import { createHttpHandler } from "../src/httpCore.ts";
import { createPeopleRoomFiles } from "../src/peopleRoomFiles.ts";
import { projectVisibleToUser, setPeopleRoomLookup, setPrivateRoomParentLookup } from "../src/accountLimits.ts";

const PEOPLE = [
  ["usr_ann", "Ann", "owner", "spc_home"],
  ["usr_bea", "Bea", "member", "spc_home"],
  ["usr_cara", "Cara", "member", "spc_home"],
  ["usr_dan", "Dan", "admin", "spc_home"],
  ["usr_vic", "Vic", "viewer", "spc_home"],
  ["usr_outsider", "Outsider", "owner", "spc_work"],
  ["usr_other", "Other", "member", "spc_work"],
] as const;
type UserId = (typeof PEOPLE)[number][0];

function harness(t: test.TestContext, options: { dataIsRoot?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "polyth-people-room-"));
  const security = createCanonicalSecurity({
    dataDir: root,
    origin: "http://127.0.0.1:4400",
    localOnly: true,
    now: () => 1_000,
  });
  security.control.transaction(() => {
    security.control.run("INSERT INTO organizations(id,name,slug) VALUES('org_home','Home','home')");
    for (const space of ["spc_home", "spc_work"]) {
      security.control.run(
        "INSERT INTO spaces(id,org_id,name,storage_identity,kind,created_at_ms,updated_at_ms) VALUES(?,'org_home',?,?,'shared',1,1)",
        space, space, space,
      );
    }
    for (const [id, name, role, space] of PEOPLE) {
      security.control.run("INSERT INTO principals(id,kind,status) VALUES(?,'user','active')", id);
      security.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES(?,?,1,1)", id, name);
      security.control.run(
        "INSERT INTO organization_memberships(org_id,user_id,role) VALUES('org_home',?,?)",
        id, id === "usr_ann" ? "owner" : "member",
      );
      security.control.run(
        "INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES(?,?,?,1)",
        space, id, role,
      );
    }
  });
  const binding = bindCanonicalSecurity(security);
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  // As in production, where `spaceStorageDir` creates the tree before use.
  for (const space of ["spc_home", "spc_work"]) mkdirSync(join(root, "spaces", space), { recursive: true });
  const registry = createProjectService(options.dataIsRoot ? root : dataDir);
  const store = createStore(join(root, "sessions.db"));
  t.after(async () => {
    await store.close();
    binding.dispose();
    security.close();
    rmSync(root, { recursive: true, force: true });
  });
  /** Refuses every acquisition unless a test allows an agent session. */
  const runtime = { allowed: false, acquisitions: 0, turns: [] as string[] };
  const listeners = new Set<(sessionId: string, event: unknown) => void>();
  const fakeRuntime: AgentRuntime = {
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
      runtime.turns.push(input.text);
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
  const acquire = async (): Promise<AgentRuntime> => {
    runtime.acquisitions += 1;
    if (!runtime.allowed) throw new Error("runtime acquired for a conversation");
    return fakeRuntime;
  };
  /** The files package's attachment contract over plain local folders. */
  const fileStat = (base: string, rel: string) => {
    const found = statSync(join(base, rel));
    return { kind: found.isDirectory() ? "dir" as const : "file" as const, size: found.size };
  };
  const attachments = {
    maxBytes: 1_000_000,
    stat: async (base: string, rel: string) => fileStat(base, rel),
    materialize: async (input: { projectRoot: string; execRoot: string; rel: string; toRel?: string }) => {
      const to = input.toRel ?? input.rel;
      if (input.projectRoot !== input.execRoot || to !== input.rel) {
        mkdirSync(dirname(join(input.execRoot, to)), { recursive: true });
        copyFileSync(join(input.projectRoot, input.rel), join(input.execRoot, to));
      }
      return { kind: "file" as const, size: fileStat(input.execRoot, to).size };
    },
    read: async () => new Uint8Array(),
  };
  const base = createSessionService({
    store,
    projects: registry,
    peopleRoomFolder: (spaceId) => registry.peopleRoomFolder(spaceId),
    permissions: { evaluate: () => "ask", addRule: () => {}, rules: () => [] } as unknown as PermissionService,
    runtimes: { forSession: acquire, forProject: acquire },
    attachments,
    broadcast: { event: () => {}, projection: () => {} },
    queue: store,
    org: store,
    notify: { personMessage: () => {} } as never,
  });
  const sharing = createSessionSharingService({
    projection: (sessionId) => store.projection(sessionId),
    isPrivateRoom: (projectId) => registry.parentOfRoom(projectId) !== undefined,
  });
  const ctx = (userId: UserId): SpaceContext => {
    const [, , role, spaceId] = PEOPLE.find(([id]) => id === userId)!;
    return { spaceId, spaceSlug: spaceId, userId, role, deployment: "local-trusted", storageDir: join(root, "spaces", spaceId) };
  };
  const admission = (userId: UserId) => ({
    author: { userId, name: PEOPLE.find(([id]) => id === userId)![1] },
  });
  /** The ownership/authority layers, composed as `createSpaceServices` does. */
  const as = (userId: UserId) => {
    const projects = canonicalProjectService(ctx(userId), registry);
    const sessions = accessControlledSessionService(
      ctx(userId),
      canonicalSessionService(ctx(userId), base, projects, sharing),
    );
    return {
      projects,
      sessions,
      create: (input: Record<string, unknown>) => sessions.createConversation!(input as never, admission(userId)),
    };
  };
  /** The whole Space facade the gateway hands to routes. */
  const facade = createSpaceServices({
    registry,
    sessions: () => base,
    guard: createSpaceGuard({
      spaceOfSession: (sessionId) => security.resources.resource(sessionId)?.spaceId,
      spaceOfProject: (id) => registry.spaceOfProject(id),
    }),
    sharing: () => sharing,
  });
  const messages = async (sessionId: string) => (await store.events(sessionId))
    .filter((event) => event.type === "person/message")
    .map((event) => event.data as { text: string; author: { userId: string } });
  const room = (spaceId = "spc_home"): Project => registry.peopleProject(spaceId)!;
  /** Where the room's files really are; no `Project` says. */
  const roomFolder = (spaceId = "spc_home"): string => registry.peopleRoomFolder(spaceId)!;
  const sessionRows = () => security.control.all<{ id: string; lifecycle: string }>(
    "SELECT id,lifecycle FROM resources WHERE kind='session' ORDER BY id",
  );
  const projectRows = () => security.control.all<{ id: string; lifecycle: string }>(
    "SELECT id,lifecycle FROM resources WHERE kind='project' ORDER BY id",
  );
  /** A shared project of Ann's, in a fresh folder. */
  const project = async (name: string, userId: UserId = "usr_ann") => {
    const path = join(root, "repos", name);
    mkdirSync(path, { recursive: true });
    return as(userId).projects.add(path, name);
  };
  /** What the people room holds, as resource rows. */
  const rowsUnder = (projectId: string) => security.control.all<{ id: string; lifecycle: string }>(
    "SELECT id,lifecycle FROM resources WHERE kind='session' AND parent_id=? ORDER BY id", projectId,
  );
  const cards = async (sessionId: string) => (await store.events(sessionId))
    .filter((event) => event.type === "conversation/session-started");
  /** A conversation with one message, and a request that starts a session from it. */
  const conversation = async (input: Record<string, unknown> = {}) => {
    const { id } = await as("usr_bea").create({ participants: ["usr_cara"], text: "plan this", ...input });
    const opening = (await store.events(id)).find((event) => event.type === "person/message")!;
    return { id, start: { sourceSeqs: [opening.seq], participants: [] as never[] } };
  };
  return {
    root, security, registry, store, base, sharing, ctx, admission, as, facade, messages, room, roomFolder, sessionRows, projectRows,
    runtime, project, rowsUnder, cards, conversation,
  };
}

const codeOf = async (action: Promise<unknown>): Promise<{ code?: string; message: string } | "resolved"> => {
  try { await action; return "resolved"; }
  catch (error) { return { code: (error as { code?: string }).code, message: (error as Error).message }; }
};

test("a conversation without a project lives in one per-Space people room", async (t) => {
  const h = harness(t);
  const bea = h.as("usr_bea");
  assert.deepEqual(await bea.projects.listForShell!(), [], "no room before first use");
  assert.equal(h.registry.peopleProject("spc_home"), undefined);

  const first = await bea.create({ participants: ["usr_cara"], text: "one" });
  const room = h.room();
  assert.equal(room.people, true);
  assert.equal(room.spaceId, "spc_home");
  assert.equal((await bea.sessions.snapshot(first.id)).projectId, room.id);
  assert.equal(h.security.resources.resource(room.id)?.visibility, "space");
  assert.equal(h.security.resources.resource(room.id)?.lifecycle, "active");
  assert.equal(h.security.resources.resource(first.id)?.visibility, "restricted");

  const second = await h.as("usr_ann").create({ participants: ["usr_bea"], text: "two" });
  assert.equal((await h.as("usr_ann").sessions.snapshot(second.id)).projectId, room.id);
  assert.equal(h.projectRows().length, 1);

  for (const userId of ["usr_ann", "usr_bea", "usr_cara", "usr_dan", "usr_vic"] as const) {
    const projects = h.as(userId).projects;
    assert.equal((await projects.get(room.id))?.people, true, `${userId} opens the room`);
    assert.deepEqual(await projects.list(), [], `${userId}: list() never returns the room`);
    const shell = await projects.listForShell!();
    assert.deepEqual(shell.map((project) => [project.id, project.people]), [[room.id, true]]);
    assert.deepEqual(rootProjects(shell), [], "no picker offers the room");
  }
  assert.deepEqual(await h.registry.list(), []);
  // The chat itself stays with its participants.
  await assert.rejects(h.as("usr_dan").sessions.snapshot(first.id), { code: "not-found" });

  // A foreign Space holding the real ids learns nothing and gets its own room.
  const outsider = h.as("usr_outsider");
  assert.equal(await outsider.projects.get(room.id), undefined);
  assert.deepEqual(await outsider.projects.listForShell!(), []);
  await assert.rejects(outsider.sessions.snapshot(first.id), { code: "not-found" });
  await assert.rejects(outsider.create({ projectId: room.id, participants: ["usr_other"], text: "x" }), { code: "not-found" });
  assert.equal(await codeOf(outsider.projects.remove(room.id)) === "resolved", false);
  assert.equal(h.security.resources.resource(room.id)?.lifecycle, "active");
  const foreign = await outsider.create({ participants: ["usr_other"], text: "over here" });
  assert.notEqual(h.room("spc_work").id, room.id);
  assert.equal((await outsider.sessions.snapshot(foreign.id)).projectId, h.room("spc_work").id);
  assert.deepEqual((await outsider.projects.listForShell!()).map((project) => project.id), [h.room("spc_work").id]);
  await assert.rejects(h.as("usr_ann").sessions.snapshot(foreign.id), { code: "not-found" });
});

test("two simultaneous first conversations create one room and leave no stray rows", async (t) => {
  const h = harness(t);
  const [one, two] = await Promise.all([
    h.as("usr_bea").create({ participants: ["usr_cara"], text: "one" }),
    h.as("usr_ann").create({ participants: ["usr_dan"], text: "two" }),
  ]);
  const room = h.room();
  assert.equal((await h.as("usr_bea").sessions.snapshot(one.id)).projectId, room.id);
  assert.equal((await h.as("usr_ann").sessions.snapshot(two.id)).projectId, room.id);
  assert.deepEqual(
    h.projectRows().filter((row) => row.lifecycle !== "deleted" && row.lifecycle !== "aborted").map((row) => [row.id, row.lifecycle]),
    [[room.id, "active"]],
    JSON.stringify(h.projectRows()),
  );
});

test("nobody can delete, rename or update the people room", async (t) => {
  const h = harness(t);
  // Bea, a plain member, is the owner of record.
  const chat = await h.as("usr_bea").create({ participants: ["usr_cara"], text: "keep me" });
  const room = h.room();
  assert.equal(h.security.resources.resource(room.id)?.ownerPrincipalId, "usr_bea");
  for (const userId of ["usr_bea", "usr_dan", "usr_ann"] as const) {
    const projects = h.as(userId).projects;
    await assert.rejects(projects.remove(room.id), { code: "conflict" }, `${userId} remove`);
    await assert.rejects(projects.update!(room.id, { name: "Mine" }), { code: "conflict" }, `${userId} rename`);
    await assert.rejects(projects.update!(room.id, {}), { code: "conflict" }, `${userId} empty update`);
    assert.equal(h.security.resources.resource(room.id)?.lifecycle, "active", `${userId}: row stays active`);
  }
  const viewer = h.as("usr_vic").projects;
  await assert.rejects(viewer.remove(room.id), { code: "forbidden" });
  await assert.rejects(viewer.update!(room.id, { name: "No" }), { code: "forbidden" });
  // The unscoped registry refuses too.
  await assert.rejects(h.registry.remove(room.id), { code: "conflict" });
  await assert.rejects(h.registry.update!(room.id, { name: "No" }), { code: "conflict" });
  assert.equal(h.room().name, room.name);
  assert.equal(h.security.resources.resource(room.id)?.lifecycle, "active");
  assert.equal((await h.as("usr_cara").sessions.snapshot(chat.id)).projectId, room.id);
});

test("the people room cannot be named by id", async (t) => {
  const h = harness(t);
  await h.as("usr_bea").create({ participants: ["usr_cara"], text: "first" });
  const room = h.room();
  const before = h.sessionRows();
  for (const userId of ["usr_bea", "usr_ann"] as const) {
    await assert.rejects(
      h.as(userId).create({ projectId: room.id, participants: ["usr_dan"], text: "by id" }),
      { code: "not-found" },
    );
  }
  assert.deepEqual(h.sessionRows(), before);
});

test("a direct chat is the pair's one chat, from either side", async (t) => {
  const h = harness(t);
  const bea = h.as("usr_bea");
  const cara = h.as("usr_cara");
  const created = await bea.create({ participants: ["usr_cara"], direct: true, text: "hi Cara" });
  const projection = await bea.sessions.snapshot(created.id);
  assert.deepEqual(projection.directPeople, ["usr_bea", "usr_cara"]);
  assert.equal(projection.purpose, SESSION_PURPOSE_CONVERSATION);
  assert.equal(projection.projectId, h.room().id);
  assert.equal(projection.title, "Bea, Cara");
  assert.deepEqual((await cara.sessions.snapshot(created.id)).directPeople, ["usr_bea", "usr_cara"]);
  assert.deepEqual(
    h.security.sharing.grants(created.id).map((grant) => [grant.principalId, grant.access]),
    [["usr_cara", "collaborate"]],
  );

  const back = await cara.create({ participants: ["usr_bea"], direct: true, text: "hi Bea", title: "Renamed?" });
  assert.equal(back.id, created.id);
  assert.deepEqual(
    (await h.messages(created.id)).map((message) => [message.author.userId, message.text]),
    [["usr_bea", "hi Cara"], ["usr_cara", "hi Bea"]],
  );
  assert.equal((await bea.sessions.snapshot(created.id)).title, "Bea, Cara");
  assert.equal((await bea.create({ participants: ["usr_cara"], direct: true, text: "again" })).id, created.id);
  assert.equal((await h.messages(created.id)).length, 3);
  assert.equal(h.sessionRows().length, 1, "no second chat and no stray resource row");

  // Nobody else opens it, whatever their role; it reads like a missing chat.
  for (const userId of ["usr_dan", "usr_ann", "usr_vic", "usr_outsider"] as const) {
    const sessions = h.as(userId).sessions;
    const real = await codeOf(sessions.snapshot(created.id));
    const absent = await codeOf(sessions.snapshot("00000000-0000-4000-8000-000000000000"));
    assert.notEqual(real, "resolved", `${userId} opened the direct chat`);
    assert.deepEqual(real, absent, `${userId}: indistinguishable from a missing chat`);
    await assert.rejects(sessions.events(created.id), { code: "not-found" });
  }
  // A third person asking for one of them gets a chat of their own.
  const third = await h.as("usr_dan").create({ participants: ["usr_bea"], direct: true, text: "Dan here" });
  assert.notEqual(third.id, created.id);
  assert.deepEqual((await bea.sessions.snapshot(third.id)).directPeople, ["usr_bea", "usr_dan"]);
  assert.equal((await h.messages(created.id)).length, 3);
});

test("a group conversation of the same two people is not the direct chat", async (t) => {
  const h = harness(t);
  const bea = h.as("usr_bea");
  const group = await bea.create({ participants: ["usr_cara"], text: "group first" });
  const direct = await bea.create({ participants: ["usr_cara"], direct: true, text: "direct" });
  assert.notEqual(direct.id, group.id);
  assert.equal((await bea.sessions.snapshot(group.id)).directPeople, undefined);
  assert.equal((await h.messages(group.id)).length, 1);
});

test("two people writing first at the same time share one direct chat", async (t) => {
  const h = harness(t);
  await h.as("usr_ann").create({ participants: ["usr_dan"], text: "room exists" });
  const [one, two] = await Promise.all([
    h.as("usr_bea").create({ participants: ["usr_cara"], direct: true, text: "from Bea" }),
    h.as("usr_cara").create({ participants: ["usr_bea"], direct: true, text: "from Cara" }),
  ]);
  assert.equal(one.id, two.id);
  assert.deepEqual((await h.messages(one.id)).map((message) => message.text).sort(), ["from Bea", "from Cara"]);
  assert.equal(h.sessionRows().filter((row) => row.lifecycle === "active").length, 2);
  assert.equal(h.sessionRows().filter((row) => row.lifecycle === "provisioning" || row.lifecycle === "quarantined").length, 0);
  assert.equal((await h.as("usr_bea").sessions.snapshot(one.id)).id, one.id);
  assert.equal((await h.as("usr_cara").sessions.snapshot(one.id)).id, one.id);
});

test("direct needs exactly one other person and no project", async (t) => {
  const h = harness(t);
  const bea = h.as("usr_bea");
  for (const participants of [["usr_cara", "usr_dan"], [], ["usr_bea"]]) {
    await assert.rejects(
      bea.create({ participants, direct: true, text: "hi" }),
      { code: "invalid-input" },
      JSON.stringify(participants),
    );
  }
  await assert.rejects(
    bea.create({ projectId: h.room().id, participants: ["usr_cara"], direct: true, text: "hi" }),
    { code: "invalid-input" },
  );
  await assert.rejects(
    bea.create({ projectId: "prj_missing", participants: ["usr_cara"], direct: true, text: "hi" }),
    { code: "invalid-input" },
  );
  assert.equal(h.sessionRows().filter((row) => row.lifecycle === "active" || row.lifecycle === "provisioning").length, 0);
  // Two names stay refused once the pair chat exists.
  const direct = await bea.create({ participants: ["usr_cara"], direct: true, text: "hi" });
  await assert.rejects(
    bea.create({ participants: ["usr_cara", "usr_dan"], direct: true, text: "both" }),
    { code: "invalid-input" },
  );
  assert.equal((await h.messages(direct.id)).length, 1);
});

test("a direct chat's audience never changes; a group conversation can still be shared", async (t) => {
  const h = harness(t);
  const bea = h.as("usr_bea");
  const direct = await bea.create({ participants: ["usr_cara"], direct: true, text: "between us" });
  const grants = () => h.security.sharing.grants(direct.id).map((grant) => [grant.principalId, grant.access]);
  const before = grants();
  for (const userId of ["usr_bea", "usr_cara"] as const) {
    for (const input of [
      { visibility: "space" as const },
      { visibility: "private" as const },
      { visibility: "restricted" as const },
      { grants: [{ userId: "usr_dan", access: "view" as const }] },
      { grants: [] },
    ]) {
      await assert.rejects(
        h.sharing.update(h.ctx(userId), direct.id, input),
        { code: "conflict", reason: "direct-chat" },
        `${userId} ${JSON.stringify(input)}`,
      );
    }
    // The mention path ("add to this chat") goes through the same rule.
    await assert.rejects(h.sharing.addPeople(h.ctx(userId), direct.id, [{ userId: "usr_dan", access: "view" }]));
  }
  // Someone outside the chat still learns nothing about it.
  for (const userId of ["usr_dan", "usr_ann", "usr_outsider"] as const) {
    await assert.rejects(h.sharing.update(h.ctx(userId), direct.id, { visibility: "space" }), { code: "not-found" }, userId);
  }
  assert.deepEqual(grants(), before);
  assert.equal(h.security.resources.resource(direct.id)?.visibility, "restricted");
  await assert.rejects(h.as("usr_dan").sessions.snapshot(direct.id), { code: "not-found" });

  const group = await bea.create({ participants: ["usr_cara"], text: "group" });
  await h.sharing.update(h.ctx("usr_bea"), group.id, {
    visibility: "restricted",
    grants: [{ userId: "usr_cara", access: "collaborate" }, { userId: "usr_dan", access: "view" }],
  });
  assert.equal((await h.as("usr_dan").sessions.snapshot(group.id)).id, group.id);
});

test("a deleted direct chat is replaced by a new one", async (t) => {
  const h = harness(t);
  const bea = h.as("usr_bea");
  const first = await bea.create({ participants: ["usr_cara"], direct: true, text: "old", clientOperationId: "old-op" });
  await bea.sessions.delete!(first.id);
  const second = await bea.create({ participants: ["usr_cara"], direct: true, text: "new" });
  assert.notEqual(second.id, first.id);
  assert.deepEqual((await h.messages(second.id)).map((message) => message.text), ["new"]);
  assert.equal((await h.as("usr_cara").create({ participants: ["usr_bea"], direct: true, text: "re" })).id, second.id);
});

test("non-members and viewers cannot start project-less conversations", async (t) => {
  const h = harness(t);
  // A viewer refused first never brings the room into being.
  for (const direct of [false, true]) {
    await assert.rejects(
      h.as("usr_vic").create({ participants: ["usr_bea"], direct, text: "hi" }),
      { code: "forbidden" },
    );
  }
  assert.equal(h.registry.peopleProject("spc_home"), undefined);
  assert.equal(h.sessionRows().length, 0);
  for (const direct of [false, true]) {
    for (const participants of [["usr_outsider"], ["usr_ghost"]]) {
      await assert.rejects(
        h.as("usr_bea").create({ participants, direct, text: "hi" }),
        { code: "invalid-input", message: "participants must be members of this Space" },
      );
    }
  }
  assert.equal(h.sessionRows().filter((row) => row.lifecycle === "active" || row.lifecycle === "provisioning").length, 0);
  // Still refused for a viewer once the room and a direct chat exist.
  await h.as("usr_bea").create({ participants: ["usr_vic"], direct: true, text: "hello Vic" });
  await assert.rejects(
    h.as("usr_vic").create({ participants: ["usr_bea"], direct: true, text: "reply" }),
    { code: "forbidden" },
  );
});

test("a person who left the Space gets the generic refusal even when the pair has a chat", async (t) => {
  const h = harness(t);
  const bea = h.as("usr_bea");
  const direct = await bea.create({ participants: ["usr_cara"], direct: true, text: "before" });
  h.security.control.transaction(() => {
    h.security.control.run("DELETE FROM space_memberships WHERE space_id='spc_home' AND principal_id='usr_cara'");
  });
  await assert.rejects(
    bea.create({ participants: ["usr_cara"], direct: true, text: "after" }),
    { code: "invalid-input", message: "participants must be members of this Space" },
  );
  assert.equal((await h.messages(direct.id)).length, 1);
});

test("a retried request never posts its text twice", async (t) => {
  const h = harness(t);
  const bea = h.as("usr_bea");
  const cara = h.as("usr_cara");
  for (const direct of [false, true]) {
    const input = { participants: ["usr_cara"], direct, text: `opening ${direct}`, clientOperationId: `open-${direct}` };
    const first = await bea.create(input);
    assert.equal((await bea.create(input)).id, first.id);
    const concurrent = { ...input, text: `race ${direct}`, participants: ["usr_dan"], clientOperationId: `race-${direct}` };
    const [a, b] = await Promise.all([bea.create(concurrent), bea.create(concurrent)]);
    assert.equal(a.id, b.id);
    assert.deepEqual((await h.messages(a.id)).map((message) => message.text), [`race ${direct}`]);
    assert.deepEqual((await h.messages(first.id)).map((message) => message.text), [`opening ${direct}`]);
  }
  // A text appended to the pair's existing chat is retried too.
  const direct = await bea.create({ participants: ["usr_cara"], direct: true, text: "unused", clientOperationId: "open-true" });
  const reply = { participants: ["usr_bea"], direct: true, text: "reply", clientOperationId: "reply-1" };
  assert.equal((await cara.create(reply)).id, direct.id);
  assert.equal((await cara.create(reply)).id, direct.id);
  const [x, y] = await Promise.all([
    cara.create({ ...reply, text: "twice?", clientOperationId: "reply-2" }),
    cara.create({ ...reply, text: "twice?", clientOperationId: "reply-2" }),
  ]);
  assert.equal(x.id, y.id);
  assert.deepEqual((await h.messages(direct.id)).map((message) => message.text), ["opening true", "reply", "twice?"]);
});

test("a retried simultaneous direct opening keeps its mention and is posted once", async (t) => {
  const h = harness(t);
  await h.as("usr_ann").create({ participants: ["usr_dan"], text: "room exists" });
  const input = { participants: ["usr_cara"], direct: true, text: "only once", clientOperationId: "same-op" };
  const [a, b] = await Promise.all([h.as("usr_bea").create(input), h.as("usr_bea").create(input)]);
  assert.equal(a.id, b.id);
  const posted = (await h.store.events(a.id)).filter((event) => event.type === "person/message");
  assert.equal(posted.length, 1);
  assert.deepEqual(
    (posted[0]!.data as { mentions?: Array<{ userId: string }> }).mentions?.map((person) => person.userId),
    ["usr_cara"],
  );
});

test("a retry arriving while the direct chat is being created never replaces its opening", async (t) => {
  const h = harness(t);
  const bea = h.as("usr_bea");
  await h.as("usr_ann").create({ participants: ["usr_dan"], text: "room exists" });
  // Start the retry at different points of the first call's progress.
  for (let ticks = 0; ticks < 40; ticks += 1) {
    const input = { participants: ["usr_cara"], direct: true, text: `opening ${ticks}`, clientOperationId: `op-${ticks}` };
    const first = bea.create(input);
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    const [a, b] = await Promise.all([first, bea.create(input)]);
    assert.equal(a.id, b.id);
    const posted = (await h.store.events(a.id)).filter((event) => event.type === "person/message");
    assert.equal(posted.length, 1, `ticks ${ticks}`);
    assert.deepEqual(
      (posted[0]!.data as { mentions?: Array<{ userId: string }> }).mentions?.map((person) => person.userId),
      ["usr_cara"],
      `ticks ${ticks}`,
    );
    await bea.sessions.delete!(a.id);
  }
});

test("POST /api/conversations accepts a missing projectId and a boolean direct", async (t) => {
  const h = harness(t);
  const calls: Array<{ status: number; body: unknown }> = [];
  const bea = h.as("usr_bea");
  const handler = orgRoutes({
    spaces: () => ({
      ctx: h.ctx("usr_bea"),
      projects: bea.projects,
      sessions: {
        ...bea.sessions,
        createConversation: (input: never) => bea.sessions.createConversation!(input, h.admission("usr_bea")),
      },
      guard: { assertSession: () => {}, assertProject: () => {}, owns: () => true },
    }) as never,
    store: h.store as never,
  });
  const post = async (body: Record<string, unknown>) => {
    await handler({
      path: "/api/conversations", method: "POST", url: new URL("http://x/api/conversations"),
      body: async () => body,
      json: (status: number, payload: unknown) => { calls.push({ status, body: payload }); },
      space: h.ctx("usr_bea"),
    } as never);
    return calls.at(-1)!;
  };
  const group = await post({ participants: ["usr_cara"], text: "hi" });
  assert.equal(group.status, 200);
  const groupId = (group.body as { id: string }).id;
  assert.equal(typeof groupId, "string");
  assert.equal((await bea.sessions.snapshot(groupId)).projectId, h.room().id);

  const direct = await post({ participants: ["usr_cara"], text: "dm", direct: true });
  assert.equal(direct.status, 200);
  assert.deepEqual((await bea.sessions.snapshot((direct.body as { id: string }).id)).directPeople, ["usr_bea", "usr_cara"]);

  const before = h.sessionRows().length;
  for (const body of [
    { participants: ["usr_cara"], text: "hi", direct: "yes" },
    { participants: ["usr_cara"], text: "hi", direct: 1 },
    { participants: ["usr_cara"], text: "hi", direct: null },
    { participants: ["usr_cara"], text: "hi", projectId: 5 },
  ]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(h.sessionRows().length, before);
});

// -- the whole Space facade, which is what routes actually receive ------------

test("Space facade: a project-less conversation can be created", async (t) => {
  const h = harness(t);
  const bea = h.facade(h.ctx("usr_bea"));
  const group = await bea.sessions.createConversation!(
    { participants: ["usr_cara"], text: "hi" },
    h.admission("usr_bea"),
  );
  assert.equal((await bea.sessions.snapshot(group.id)).projectId, h.room().id);
  const direct = await bea.sessions.createConversation!(
    { participants: ["usr_cara"], text: "dm", direct: true },
    h.admission("usr_bea"),
  );
  assert.deepEqual((await bea.sessions.snapshot(direct.id)).directPeople, ["usr_bea", "usr_cara"]);
  const back = await h.facade(h.ctx("usr_cara")).sessions.createConversation!(
    { participants: ["usr_bea"], text: "dm back", direct: true },
    h.admission("usr_cara"),
  );
  assert.equal(back.id, direct.id);
  assert.equal((await h.messages(direct.id)).length, 2);
  assert.equal(h.runtime.acquisitions, 0);
});

test("Space facade: refusing to remove the people room destroys none of its chats", async (t) => {
  const h = harness(t);
  // Created below the facade so this check stands on its own.
  const direct = await h.as("usr_bea").create({ participants: ["usr_cara"], direct: true, text: "private words" });
  const group = await h.as("usr_bea").create({ participants: ["usr_cara"], text: "group words" });
  const room = h.room();
  // Ann (Space owner), Dan (admin) and a plain member are in neither chat or
  // only invited; Bea owns both. The plain member goes first.
  const member = await h.as("usr_ann").create({ participants: ["usr_dan"], text: "not Cara's" });
  assert.ok(member.id);
  for (const userId of ["usr_cara", "usr_dan", "usr_bea", "usr_ann"] as const) {
    await assert.rejects(h.facade(h.ctx(userId)).projects.remove(room.id), { code: "conflict" }, userId);
    for (const id of [direct.id, group.id, member.id]) {
      assert.equal(h.security.resources.resource(id)?.lifecycle, "active", `${userId} removed a chat (${id === member.id ? "not theirs to see" : "shared"})`);
      assert.equal((await h.messages(id)).length, 1, `${userId} destroyed history`);
    }
    assert.equal(h.security.resources.resource(room.id)?.lifecycle, "active");
    // Each chat still opens for the people who take part in it.
    for (const [id, readers] of [
      [direct.id, ["usr_bea", "usr_cara"]],
      [group.id, ["usr_bea", "usr_cara"]],
      [member.id, ["usr_ann", "usr_dan"]],
    ] as const) {
      for (const reader of readers) {
        const sessions = h.facade(h.ctx(reader)).sessions;
        assert.equal((await sessions.snapshot(id)).projectId, room.id, `after ${userId}: ${reader} reads`);
        assert.equal((await sessions.events(id)).filter((event) => event.type === "person/message").length, 1);
      }
    }
  }
});

test("the people room has no private rooms", async (t) => {
  const h = harness(t);
  await h.as("usr_bea").create({ participants: ["usr_cara"], text: "room exists" });
  const room = h.room();
  const before = h.projectRows();
  for (const userId of ["usr_cara", "usr_dan", "usr_bea", "usr_ann"] as const) {
    await assert.rejects(h.as(userId).projects.ensurePrivateRoom!(room.id), { code: "conflict" }, userId);
    await assert.rejects(h.facade(h.ctx(userId)).projects.ensurePrivateRoom!(room.id), { code: "conflict" }, `${userId} facade`);
    assert.equal(h.registry.privateRoom("spc_home", room.id, userId), undefined);
  }
  await assert.rejects(h.facade(h.ctx("usr_vic")).projects.ensurePrivateRoom!(room.id), { code: "forbidden" });
  await assert.rejects(h.facade(h.ctx("usr_outsider")).projects.ensurePrivateRoom!(room.id), { code: "not-found" });
  assert.deepEqual(h.projectRows(), before);
});

test("no agent session is created in the people room, by create or by start", async (t) => {
  const h = harness(t);
  const chat = await h.conversation();
  const room = h.room();
  const rows = h.sessionRows();
  // Allowed, so a path that slipped past the refusal would really launch.
  h.runtime.allowed = true;
  for (const userId of ["usr_bea", "usr_dan", "usr_ann"] as const) {
    const admission = h.admission(userId);
    for (const [label, sessions] of [["authority", h.as(userId).sessions], ["facade", h.facade(h.ctx(userId)).sessions]] as const) {
      const refusal = { code: "invalid-input", reason: "project-required" };
      await assert.rejects(sessions.create({ projectId: room.id }, admission), refusal, `${userId} ${label} create`);
      // Only a participant reaches the chat named as parent at all.
      await assert.rejects(
        sessions.create({ projectId: room.id, parentId: chat.id }, admission),
        userId === "usr_bea" ? refusal : { code: "not-found" }, `${userId} ${label} create under a chat`,
      );
      await assert.rejects(
        sessions.start!({ projectId: room.id, start: { firstTurn: { text: "run" } } }, admission),
        refusal, `${userId} ${label} start`,
      );
    }
  }
  assert.equal(h.runtime.acquisitions, 0);
  assert.deepEqual(h.sessionRows(), rows);
  assert.deepEqual(h.rowsUnder(room.id).map((row) => row.id), [chat.id]);
  assert.deepEqual((await h.store.projections(room.id)).map((row) => row.id), [chat.id]);
});

test("native sessions are neither listed nor imported into the people room", async (t) => {
  const h = harness(t);
  const chat = await h.conversation();
  const room = h.room();
  h.runtime.allowed = true;
  for (const userId of ["usr_bea", "usr_ann"] as const) {
    const sessions = h.facade(h.ctx(userId)).sessions;
    const refusal = { code: "invalid-input", reason: "project-required" };
    await assert.rejects(sessions.backendSessions!(room.id), refusal, `${userId} list`);
    await assert.rejects(sessions.importBackendSessions!(room.id, ["native-1"]), refusal, `${userId} import`);
    await assert.rejects(sessions.sync(room.id), refusal, `${userId} sync`);
  }
  assert.equal(h.runtime.acquisitions, 0);
  assert.deepEqual(h.rowsUnder(room.id).map((row) => row.id), [chat.id]);
});

test("starting a session from a project-less chat needs a project the caller can open", async (t) => {
  const h = harness(t);
  const one = await h.project("one");
  const secret = await h.project("secret");
  h.security.sharing.share({
    resourceId: secret.id, orgId: "org_home", spaceId: "spc_home", actor: "usr_ann", visibility: "private", grants: [],
  });
  const ownRoom = await h.as("usr_bea").projects.ensurePrivateRoom!(one.id);
  const otherRoom = await h.as("usr_ann").projects.ensurePrivateRoom!(one.id);
  const foreign = await h.project("foreign", "usr_outsider");
  const chat = await h.conversation({ direct: true });
  const room = h.room();
  const rows = h.sessionRows();
  h.runtime.allowed = true;
  const bea = h.facade(h.ctx("usr_bea")).sessions;
  const attempt = (projectId?: unknown) => bea.startSessionFromConversation!(
    chat.id,
    { ...chat.start, ...(projectId !== undefined ? { projectId: projectId as string } : {}), clientOperationId: "go" },
    h.admission("usr_bea"),
  );
  for (const missing of [undefined, "", 7]) {
    await assert.rejects(attempt(missing), { code: "invalid-input", reason: "project-required" }, JSON.stringify(missing));
  }
  for (const [label, id] of [
    ["the people room", room.id],
    ["own private room", ownRoom.id],
    ["another's private room", otherRoom.id],
    ["a project closed to the caller", secret.id],
    ["a foreign-Space project", foreign.id],
    ["an unknown id", "prj_missing"],
  ] as const) {
    assert.deepEqual(await codeOf(attempt(id)), { code: "not-found", message: "project not found" }, label);
  }
  assert.equal(h.runtime.acquisitions, 0);
  assert.deepEqual(h.sessionRows(), rows);
  assert.equal((await h.cards(chat.id)).length, 0);

  const started = await attempt(one.id);
  const child = await bea.snapshot(started.sessionId);
  assert.equal(child.projectId, one.id);
  assert.equal(child.directPeople, undefined);
  assert.equal(h.security.resources.resource(started.sessionId)?.parentId, one.id);
  assert.equal(h.security.resources.resource(started.sessionId)?.lifecycle, "active");
  assert.equal(h.security.resources.resource(started.sessionId)?.ownerPrincipalId, "usr_bea");
  assert.equal((await bea.snapshot(chat.id)).projectId, room.id);
  assert.equal(h.security.resources.resource(chat.id)?.parentId, room.id);
  assert.deepEqual(await attempt(one.id), started);
  const cards = await h.cards(chat.id);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.seq, started.cardSeq);
  assert.equal(h.sessionRows().length, rows.length + 1);
});

test("a conversation with a project starts sessions only there", async (t) => {
  const h = harness(t);
  const one = await h.project("one");
  const two = await h.project("two");
  const chat = await h.conversation({ projectId: one.id });
  const rows = h.sessionRows();
  h.runtime.allowed = true;
  const bea = h.facade(h.ctx("usr_bea")).sessions;
  const start = (extra: Record<string, unknown>) => bea.startSessionFromConversation!(
    chat.id, { ...chat.start, ...extra }, h.admission("usr_bea"),
  );
  for (const projectId of [two.id, "prj_missing", ""]) {
    await assert.rejects(start({ projectId }), { code: "invalid-input" }, projectId);
  }
  assert.deepEqual(h.sessionRows(), rows);
  assert.equal(h.runtime.acquisitions, 0);
  for (const extra of [{}, { projectId: one.id }]) {
    const started = await start(extra);
    assert.equal((await bea.snapshot(started.sessionId)).projectId, one.id);
    assert.equal(h.security.resources.resource(started.sessionId)?.parentId, one.id);
  }
  assert.equal((await h.cards(chat.id)).length, 2);
});

const upload = (path: string) => ({
  id: `att-${path.replace(/\W/g, "")}`, name: path.split("/").at(-1)!, mime: "text/plain", size: 5, kind: "file" as const, path,
});

test("a file sent in a project-less chat follows the session into the chosen project", async (t) => {
  const h = harness(t);
  const one = await h.project("one");
  const chat = await h.conversation();
  const room = h.room();
  const source = `_inbox/${chat.id}/abc-note.txt`;
  mkdirSync(join(h.roomFolder(), "_inbox", chat.id), { recursive: true });
  writeFileSync(join(h.roomFolder(), source), "notes");
  const bea = h.facade(h.ctx("usr_bea")).sessions;
  const posted = await bea.postPersonMessage!(
    chat.id, { text: "see file", attachments: [upload(source)] }, h.admission("usr_bea"),
  );
  h.runtime.allowed = true;
  const started = await bea.startSessionFromConversation!(
    chat.id,
    { sourceSeqs: [...chat.start.sourceSeqs, posted.seq], participants: [], projectId: one.id },
    h.admission("usr_bea"),
  );
  const prompt = (await h.store.events(started.sessionId)).find((event) => event.type === "user/message")!;
  const sent = (prompt.data as { attachments?: Array<{ path?: string; url?: string }> }).attachments;
  assert.equal(sent?.length, 1);
  // An ordinary flat upload of the chosen project, under a name of its own.
  assert.match(sent![0]!.path!, /^_inbox\/[0-9a-f-]{36}-abc-note\.txt$/);
  assert.equal(readFileSync(join(one.path, sent![0]!.path!), "utf8"), "notes");
  assert.match(sent![0]!.url!, new RegExp(`projectId=${one.id}&path=${encodeURIComponent(sent![0]!.path!).replaceAll(".", "\\.")}`));
  assert.equal((await h.cards(chat.id)).length, 1);
});

test("a project-less chat's file path never picks a file out of the chosen project", async (t) => {
  const h = harness(t);
  const one = await h.project("one");
  writeFileSync(join(one.path, "secrets.env"), "TOKEN");
  const chat = await h.conversation();
  const room = h.room();
  writeFileSync(join(h.roomFolder(), "secrets.env"), "decoy");
  const bea = h.facade(h.ctx("usr_bea")).sessions;
  h.runtime.allowed = true;
  // Cara names a path; the same name inside Bea's chosen project is not theirs
  // to hand to the agent.
  for (const path of ["secrets.env", "_inbox/../secrets.env"]) {
    let seq: number;
    try {
      seq = (await h.facade(h.ctx("usr_cara")).sessions.postPersonMessage!(
        chat.id, { text: path, attachments: [upload(path)] }, h.admission("usr_cara"),
      )).seq;
    } catch (error) {
      assert.equal((error as { code?: string }).code, "invalid-input", path);
      continue;
    }
    const rows = h.sessionRows();
    await assert.rejects(
      bea.startSessionFromConversation!(chat.id, { sourceSeqs: [seq], participants: [], projectId: one.id }, h.admission("usr_bea")),
      { code: "invalid-input" },
      path,
    );
    assert.deepEqual(h.sessionRows().filter((row) => row.lifecycle !== "deleted" && row.lifecycle !== "aborted"), rows, path);
  }
  assert.equal(h.runtime.turns.length, 0);
  assert.equal((await h.cards(chat.id)).length, 0);
});

/** A direct chat of Bea and Cara with a file, and a group chat of Dan and Bea
 *  with a file of its own under the same name. */
const twoChatsWithFiles = async (h: ReturnType<typeof harness>) => {
  const ab = await h.conversation({ direct: true });
  const group = await h.conversation({ participants: ["usr_dan", "usr_ann"] });
  const room = h.room();
  const place = (chatId: string, text: string) => {
    const path = `_inbox/${chatId}/note.txt`;
    mkdirSync(join(h.roomFolder(), "_inbox", chatId), { recursive: true });
    writeFileSync(join(h.roomFolder(), path), text);
    return path;
  };
  const secret = place(ab.id, "only us");
  const theirs = place(group.id, "group");
  const post = (userId: UserId, chatId: string, attachment: Record<string, unknown>) =>
    h.facade(h.ctx(userId)).sessions.postPersonMessage!(
      chatId, { text: "file", attachments: [attachment as never] }, h.admission(userId),
    );
  return { ab, group, room, secret, theirs, post };
};

test("a message in the room carries only its own chat's files", async (t) => {
  const h = harness(t);
  const { ab, group, room, secret, theirs, post } = await twoChatsWithFiles(h);
  await post("usr_bea", ab.id, upload(secret));
  await post("usr_cara", ab.id, upload(secret));
  writeFileSync(join(h.roomFolder(), "_inbox", "old-flat.txt"), "flat");
  const events = async () => (await h.store.events(group.id)).length;
  const before = await events();
  // Dan is in the group only; the owner, and Bea who is in both, fare the same.
  for (const userId of ["usr_dan", "usr_ann", "usr_bea"] as const) {
    const absent = await codeOf(post(userId, group.id, upload(`_inbox/${group.id}/none.txt`)));
    assert.deepEqual(absent, { code: "invalid-input", message: "attachment could not be prepared: none.txt" });
    for (const attachment of [
      upload(secret), upload("_inbox/old-flat.txt"), upload(`_inbox/${ab.id}/none.txt`),
      upload(`_inbox/${group.id}/../${ab.id}/note.txt`), upload(`_inbox/${group.id}/..\\${ab.id}\\note.txt`),
      upload(`./${theirs}`), { ...upload(theirs), repositoryId: "repo" },
      { ...upload(secret), kind: "range", range: [1, 1] },
    ]) {
      const refused = await codeOf(post(userId, group.id, attachment));
      assert.equal(refused !== "resolved" && refused.code, "invalid-input", `${userId} ${attachment.path}`);
    }
    // One foreign file refuses the whole message.
    await assert.rejects(h.facade(h.ctx(userId)).sessions.postPersonMessage!(
      group.id, { text: "two", attachments: [upload(theirs), upload(secret)] }, h.admission(userId),
    ), { code: "invalid-input" });
  }
  assert.equal(await events(), before, "nothing was appended");
  await post("usr_dan", group.id, upload(theirs));
  assert.equal(await events(), before + 1);
});

test("the opening message of a conversation carries no attachment", async (t) => {
  const h = harness(t);
  const { secret } = await twoChatsWithFiles(h);
  const opened = await h.as("usr_dan").create({ participants: ["usr_bea"], text: "hi", attachments: [upload(secret)] });
  for (const event of await h.store.events(opened.id)) {
    assert.equal((event.data as { attachments?: unknown }).attachments, undefined, event.type);
  }
});

test("starting from a conversation copies only that conversation's own files", async (t) => {
  const h = harness(t);
  const one = await h.project("one");
  const { ab, room, secret, theirs, post } = await twoChatsWithFiles(h);
  const posted = await post("usr_bea", ab.id, upload(secret));
  const bea = h.facade(h.ctx("usr_bea")).sessions;
  const start = (seq: number) => bea.startSessionFromConversation!(
    ab.id, { sourceSeqs: [seq], participants: [], projectId: one.id }, h.admission("usr_bea"),
  );
  h.runtime.allowed = true;
  writeFileSync(join(h.roomFolder(), "_inbox", "old-flat.txt"), "flat");
  const rows = h.sessionRows();
  // A record that names another place, as no message can be posted today.
  for (const path of [theirs, "_inbox/old-flat.txt"]) {
    const [event] = await h.store.appendBatch!(ab.id, [{
      type: "person/message",
      data: { text: "forged", author: { userId: "usr_bea", name: "Bea" }, attachments: [upload(secret), upload(path)] as never },
    }]);
    await assert.rejects(start(event!.seq), { code: "invalid-input" }, path);
    assert.equal(existsSync(join(one.path, "_inbox")), false, "nothing is copied before every path is proven");
  }
  assert.deepEqual(h.sessionRows().filter((row) => row.lifecycle !== "deleted" && row.lifecycle !== "aborted"), rows);
  // Two starts make two copies; neither replaces the other or the source.
  const sentBy = async () => {
    const started = await start(posted.seq);
    const prompt = (await h.store.events(started.sessionId)).find((event) => event.type === "user/message")!;
    return (prompt.data as { attachments: Array<{ path: string }> }).attachments[0]!.path;
  };
  const first = await sentBy();
  writeFileSync(join(one.path, first), "edited");
  const second = await sentBy();
  assert.notEqual(second, first);
  assert.equal(readFileSync(join(one.path, first), "utf8"), "edited");
  assert.equal(readFileSync(join(one.path, second), "utf8"), "only us");
  assert.equal(readFileSync(join(h.roomFolder(), secret), "utf8"), "only us");
});

test("deleting a chat of the room removes its files and nobody else's", async (t) => {
  const h = harness(t);
  const { ab, room, secret, theirs, post } = await twoChatsWithFiles(h);
  await post("usr_bea", ab.id, upload(secret));
  await h.facade(h.ctx("usr_bea")).sessions.delete!(ab.id);
  assert.equal(existsSync(join(h.roomFolder(), "_inbox", ab.id)), false);
  assert.equal(readFileSync(join(h.roomFolder(), theirs), "utf8"), "group");
});

test("a folder that cannot be removed does not fail the delete", { skip: process.getuid?.() === 0 }, async (t) => {
  const h = harness(t);
  const { ab, room, secret } = await twoChatsWithFiles(h);
  const inbox = join(h.roomFolder(), "_inbox");
  const warnings = t.mock.method(console, "warn", () => {});
  chmodSync(inbox, 0o500);
  try {
    await h.facade(h.ctx("usr_bea")).sessions.delete!(ab.id);
  } finally {
    chmodSync(inbox, 0o700);
  }
  assert.equal(await h.store.projection(ab.id), undefined);
  assert.equal(existsSync(join(h.roomFolder(), secret.slice(0, secret.lastIndexOf("/")))), true);
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes(ab.id)));
});

test("a conversation of an ordinary project keeps the flat inbox", async (t) => {
  const h = harness(t);
  const one = await h.project("one");
  const chat = await h.conversation({ projectId: one.id });
  mkdirSync(join(one.path, "_inbox", "nested"), { recursive: true });
  const ann = h.facade(h.ctx("usr_bea")).sessions;
  for (const path of ["_inbox/flat.txt", "_inbox/nested/deep.txt", "plain.txt"]) {
    writeFileSync(join(one.path, path), "plain");
    const posted = await ann.postPersonMessage!(chat.id, { text: path, attachments: [upload(path)] }, h.admission("usr_bea"));
    const event = (await h.store.events(chat.id)).find((row) => row.seq === posted.seq)!;
    assert.equal((event.data as { attachments: Array<{ path: string }> }).attachments[0]!.path, path);
  }
  await ann.delete!(chat.id);
  assert.equal(existsSync(join(one.path, "_inbox", "flat.txt")), true);
});

test("a direct chat cannot be archived; a group conversation in the room can", async (t) => {
  const h = harness(t);
  const direct = await h.conversation({ direct: true });
  const group = await h.conversation();
  for (const userId of ["usr_bea", "usr_cara"] as const) {
    const sessions = h.facade(h.ctx(userId)).sessions;
    const refused = await codeOf(sessions.archive(direct.id));
    assert.notEqual(refused, "resolved", `${userId} archived the direct chat`);
    assert.equal((await sessions.snapshot(direct.id)).status === "archived", false);
    assert.equal(h.security.resources.resource(direct.id)?.lifecycle, "active");
    await sessions.postPersonMessage!(direct.id, { text: `still here ${userId}` }, h.admission(userId));
  }
  const bea = h.facade(h.ctx("usr_bea")).sessions;
  await assert.rejects(bea.archive(direct.id), { code: "conflict", reason: "direct-chat" });
  await bea.archive(group.id);
  assert.equal((await bea.snapshot(group.id)).status, "archived");
  assert.equal(h.security.resources.resource(group.id)?.lifecycle, "archived");
  await bea.restore(group.id);
  assert.equal(h.security.resources.resource(group.id)?.lifecycle, "active");
  assert.notEqual((await bea.snapshot(group.id)).status, "archived");
});

test("an account limited to a project list keeps project-less chats and nothing more", async (t) => {
  const h = harness(t);
  setPeopleRoomLookup((projectId) => h.registry.isPeopleRoom(projectId));
  setPrivateRoomParentLookup((projectId) => h.registry.parentOfRoom(projectId));
  t.after(() => {
    setPeopleRoomLookup(() => false);
    setPrivateRoomParentLookup(() => undefined);
  });
  const one = await h.project("one");
  const two = await h.project("two");
  // Written before the account's first request: the authority caches by user.
  for (const [userId, projects] of [["usr_bea", [one.id]], ["usr_cara", []]] as const) {
    h.security.control.transaction(() => h.security.control.run(
      "INSERT INTO account_limits(user_id,limits_json,revision,updated_by,updated_at_ms) VALUES(?,?,1,'usr_ann',1)",
      userId, JSON.stringify({ projects, harnesses: null, messagesPerDay: null, chatsPerDay: null }),
    ));
  }
  for (const [userId, other] of [["usr_bea", "usr_cara"], ["usr_cara", "usr_dan"]] as const) {
    const space = h.facade(h.ctx(userId));
    const group = await space.sessions.createConversation!({ participants: [other], text: "group" }, h.admission(userId));
    const direct = await space.sessions.createConversation!({ participants: [other], direct: true, text: "dm" }, h.admission(userId));
    const room = h.room();
    for (const id of [group.id, direct.id]) {
      assert.equal((await space.sessions.snapshot(id)).projectId, room.id);
      assert.equal((await space.sessions.events(id)).some((event) => event.type === "person/message"), true);
    }
    assert.equal((await space.projects.get(room.id))?.people, true);
    assert.equal(projectVisibleToUser(userId, room.id), true);
    assert.equal(projectVisibleToUser(userId, two.id), false);
    assert.deepEqual(
      (await space.projects.listForShell!()).map((project) => project.id).sort(),
      (userId === "usr_bea" ? [one.id, room.id] : [room.id]).sort(),
    );
    await assert.rejects(space.projects.get(two.id), { code: "not-found" });
    await assert.rejects(space.sessions.create({ projectId: two.id }), { code: "not-found" });
    await assert.rejects(
      space.sessions.createConversation!({ projectId: two.id, participants: [other], text: "no" }, h.admission(userId)),
      { code: "not-found" },
    );
    await assert.rejects(space.projects.ensurePrivateRoom!(two.id), { code: "not-found" });
    await assert.rejects(space.projects.add(two.path, "again"), { code: "forbidden" });
    const events = await space.sessions.events(group.id);
    await assert.rejects(
      space.sessions.startSessionFromConversation!(
        group.id,
        { sourceSeqs: [events.find((event) => event.type === "person/message")!.seq], participants: [], projectId: two.id },
        h.admission(userId),
      ),
      { code: "not-found" },
    );
  }
  assert.equal(h.runtime.acquisitions, 0);
});

test("a mention in a direct chat offers nothing", async (t) => {
  const h = harness(t);
  const direct = await h.conversation({ direct: true });
  const group = await h.conversation();
  for (const userId of ["usr_bea", "usr_cara"] as const) {
    const answer = await h.sharing.mentionAccess(h.ctx(userId), direct.id);
    assert.equal(answer.action, "none", userId);
    assert.deepEqual(answer.levels, []);
  }
  assert.equal((await h.sharing.mentionAccess(h.ctx("usr_bea"), group.id)).action, "share");
  await assert.rejects(h.sharing.mentionAccess(h.ctx("usr_dan"), direct.id), { code: "not-found" });
});

test("no chat moves out of or into the people room", async (t) => {
  const h = harness(t);
  const one = await h.project("one");
  const chat = await h.conversation();
  const direct = await h.conversation({ direct: true });
  const room = h.room();
  h.runtime.allowed = true;
  const ann = h.facade(h.ctx("usr_ann")).sessions;
  const agent = await ann.create({ projectId: one.id }, h.admission("usr_ann"));
  const owned = await ann.createConversation!({ participants: ["usr_bea"], text: "mine" }, h.admission("usr_ann"));
  const bea = h.facade(h.ctx("usr_bea")).sessions;
  for (const [sessions, id, from, to] of [
    [bea, chat.id, room.id, one.id],
    [bea, direct.id, room.id, one.id],
    [ann, owned.id, room.id, one.id],
    [ann, agent.id, one.id, room.id],
  ] as const) {
    const preview = await sessions.previewMoveToProject!(id, { projectId: to });
    assert.equal(preview.blocked?.reason, "private", `${from} -> ${to}`);
    await assert.rejects(sessions.moveToProject!(id, { projectId: to }), { code: "conflict" }, `${from} -> ${to}`);
    assert.equal((await sessions.snapshot(id)).projectId, from);
    assert.equal(h.security.resources.resource(id)?.parentId, from);
  }
});

test("the start route passes the chosen project through", async (t) => {
  const h = harness(t);
  const seen: unknown[] = [];
  const handler = orgRoutes({
    spaces: () => ({
      ctx: h.ctx("usr_bea"),
      projects: h.as("usr_bea").projects,
      sessions: {
        startSessionFromConversation: async (_id: string, input: unknown) => {
          seen.push(input);
          return { sessionId: "sess_agent", cardSeq: 1 };
        },
      },
      guard: { assertSession: () => {}, assertProject: () => {}, owns: () => true },
    }) as never,
    store: h.store as never,
  });
  for (const projectId of ["prj_chosen", 7]) {
    const path = "/api/sessions/sess_chat/conversation/start";
    await handler({
      path, method: "POST", url: new URL(`http://x${path}`),
      body: async () => ({ sourceSeqs: [1], participants: [], projectId }),
      json: () => {},
      space: h.ctx("usr_bea"),
    } as never);
  }
  assert.deepEqual(seen, [
    { sourceSeqs: [1], participants: [], projectId: "prj_chosen" },
    { sourceSeqs: [1], participants: [] },
  ]);
});

test("the host's harness registry refuses the Space's real people room", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "polyth-people-runtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = createProjectService(join(root, "data"));
  const room = await projects.provision({ id: "prj_people", spaceId: "spc_home", path: join(root, "people"), name: "People", people: true });
  mkdirSync(join(root, "work"));
  const work = await projects.provision({ id: "prj_work", spaceId: "spc_home", path: join(root, "work"), name: "Work" });
  const launched: string[] = [];
  const registry = createHarnessRegistry({ refusesProject: (projectId) => projects.isPeopleRoom(projectId) });
  registry.register({
    descriptor: { id: "claude", name: "Claude", priority: 0, integration: "test" },
    probe: async () => ({ harnessId: "claude", installed: true, authenticated: true, healthy: true }),
    createRuntime: async (context) => { launched.push(context.projectId); return { dispose: async () => {} } as AgentRuntime; },
  });
  const pool = createHarnessPool({
    registry,
    legacyHarnessId: "claude",
    context: async (projectId, cwd) => ({ spaceId: "spc_home", projectId, cwd: cwd ?? root }),
  });
  await assert.rejects(pool.forProject(room.id), { code: "not-found" });
  await pool.forProject(work.id);
  assert.deepEqual(launched, [work.id]);
  await pool.dispose();
  // The composition root hands the registry that same lookup.
  assert.match(readFileSync(new URL("../src/indexCore.ts", import.meta.url), "utf8"),
    /createHarnessRegistry\(\{ refusesProject: \(projectId\) => projects\.isPeopleRoom\(projectId\) \}\)/);
});

// --- The choke point: no `Project` of the room carries its folder. ---

/** The file beside the room's folder that stands for "no workspace". */
const noWorkspace = (folder: string): string => join(dirname(folder), ".people-room", "no-workspace");

/** No string under `value` names the room's folder; the answer counts those
 *  that name the file standing for it. */
function assertMasked(value: unknown, folder: string, label: string): number {
  let seen = 0;
  const walk = (at: unknown): void => {
    if (typeof at === "string") {
      assert.ok(!at.includes(folder), `${label} carries the room's folder`);
      if (at === noWorkspace(folder)) seen += 1;
    } else if (at && typeof at === "object") Object.values(at).forEach(walk);
  };
  walk(value);
  return seen;
}

test("no reader of a project or a chat is told where the people room is", async (t) => {
  const h = harness(t);
  const shared = await h.project("shared");
  const first = await h.as("usr_bea").create({ participants: ["usr_cara"], text: "one" });
  const direct = await h.as("usr_ann").create({ participants: ["usr_bea"], text: "two", direct: true });
  const room = h.room();
  const folder = h.roomFolder();
  assert.equal(room.path, noWorkspace(folder));
  assert.equal(room.people, true);

  const scoped = h.registry.forSpace("spc_home");
  const readers: Array<[string, unknown]> = [
    ["registry.get", await h.registry.get(room.id)],
    ["registry.list", await h.registry.list()],
    ["registry.listForShell", await h.registry.listForShell?.()],
    ["registry.projectById", h.registry.projectById(room.id)],
    ["registry.peopleProject", h.registry.peopleProject("spc_home")],
    ["registry.privateProjectsOwnedBy", h.registry.privateProjectsOwnedBy("usr_bea")],
    ["registry.provision again", await h.registry.provision({ id: "prj_second", spaceId: "spc_home", path: folder, name: "People", people: true })],
    ["registry.forSpace.get", await scoped.get(room.id)],
    ["registry.forSpace.list", await scoped.list()],
    ["registry.forSpace.listForShell", await scoped.listForShell?.()],
  ];
  for (const userId of ["usr_ann", "usr_bea", "usr_cara", "usr_dan", "usr_vic"] as const) {
    for (const [layer, services] of [["authority", h.as(userId)], ["facade", h.facade(h.ctx(userId))]] as const) {
      readers.push(
        [`${userId} ${layer}.get`, await services.projects.get(room.id)],
        [`${userId} ${layer}.list`, await services.projects.list()],
        [`${userId} ${layer}.listForShell`, await services.projects.listForShell?.()],
      );
    }
  }
  readers.push(["ensurePeople", await h.as("usr_bea").projects.ensurePeople?.()]);

  // The real HTTP handler, as a signed-in member of the Space asks.
  const handler = createHttpHandler({
    spaces: { resolve: () => h.ctx("usr_bea"), services: () => h.facade(h.ctx("usr_bea")) },
    runtimes: {}, capabilities: () => [], webDist: h.root, version: "test",
  } as never);
  const server = createServer((req, res) => void handler(req, res, {
    kind: "public-http", listenerId: "public", loopback: true, proxied: false, secure: false,
  } as never));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${address.port}/api/projects`);
  assert.equal(response.status, 200);
  const listed = await response.json() as Project[];
  assert.ok(listed.some((project) => project.id === room.id && project.people === true));
  readers.push(["GET /api/projects", listed]);

  for (const chat of [first.id, direct.id]) {
    const projection = (await h.store.projection(chat))!;
    assert.ok(assertMasked(projection.workspace, folder, "workspace") > 0, "the snapshot names the marker file");
    readers.push(
      ["projection", projection],
      ["snapshot", await h.facade(h.ctx("usr_bea")).sessions.snapshot(chat)],
      ["events", await h.store.events(chat)],
    );
  }
  for (const [label, value] of readers) assertMasked(value, folder, label);
  assert.equal((await h.registry.get(shared.id))?.path, shared.path, "other projects keep their folder");
});

test("the room's path is a file nothing can list, write under or run in", async (t) => {
  const h = harness(t);
  const { ab, group } = await twoChatsWithFiles(h);
  const { path } = h.room();
  const folder = h.roomFolder();
  /** Everything in the room's folder: only what chats put there. */
  const stored = (): string[] => readdirSync(folder, { recursive: true, encoding: "utf8" }).sort();
  const before = stored();
  assert.deepEqual(readdirSync(folder), ["_inbox"]);
  assert.deepEqual(readdirSync(join(folder, "_inbox")).sort(), [ab.id, group.id].sort());
  const stat = lstatSync(path);
  assert.ok(stat.isFile());
  assert.equal(stat.size, 0);

  // Its parent holds that file alone, and no single step up is the room's folder.
  const beside = dirname(path);
  assert.notEqual(beside, folder);
  assert.deepEqual(readdirSync(beside), ["no-workspace"]);
  assert.ok(!path.startsWith(folder));
  for (let up = path; up !== h.ctx("usr_bea").storageDir; up = dirname(up)) {
    assert.notEqual(join(up, ".."), folder, up);
    assert.notEqual(up, dirname(up), "the walk ends at Space storage");
  }

  assert.throws(() => readdirSync(path), { code: "ENOTDIR" });
  assert.throws(() => mkdirSync(join(path, "x"), { recursive: true }));
  assert.throws(() => writeFileSync(join(path, "x"), "x"), { code: "ENOTDIR" });
  if (process.getuid?.() !== 0) assert.throws(() => writeFileSync(path, "x"), { code: "EACCES" });
  assert.ok(spawnSync(process.execPath, ["--version"], { cwd: path }).error, "no process starts there");
  assert.deepEqual(stored(), before);

  // A file that went missing is put back before anything can make a folder of it.
  rmSync(beside, { recursive: true });
  assert.equal(createProjectService(join(h.root, "data")).peopleProject("spc_home")?.path, path);
  assert.ok(lstatSync(path).isFile());

  // Beside the file something can be made; none of it lands in the room.
  const sibling = join(beside, "x");
  assert.ok(spawnSync(process.execPath, ["--version"], { cwd: sibling }).error);
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(sibling, "note"), "x");
  assert.equal(spawnSync(process.execPath, ["-e", "require('fs').writeFileSync('spawned','x')"], { cwd: sibling }).status, 0);
  assert.deepEqual(stored(), before);
});

test("neither the room's folder nor its marker can be registered as a project", async (t) => {
  // Space storage inside the data folder, as on a server.
  const h = harness(t, { dataIsRoot: true });
  await h.as("usr_bea").create({ participants: ["usr_cara"], text: "one" });
  const { path } = h.room();
  const folder = h.roomFolder();
  mkdirSync(join(folder, "_inbox"), { recursive: true });
  const before = h.projectRows();
  for (const candidate of [folder, join(folder, "_inbox"), dirname(path), path]) {
    assert.equal(h.registry.holdsServerData(candidate), true, candidate);
    for (const userId of ["usr_bea", "usr_ann"] as const) {
      await assert.rejects(h.as(userId).projects.add(candidate, "Squat"), {
        code: "invalid-path", message: "this folder holds Polyth's own data",
      }, `${userId} ${candidate}`);
    }
  }
  assert.deepEqual(h.projectRows(), before);
});

test("only the registry names the room's folder, and only for its own Space", async (t) => {
  const h = harness(t);
  assert.equal(h.registry.peopleRoomFolder("spc_home"), undefined, "no room yet");
  await h.as("usr_bea").create({ participants: ["usr_cara"], text: "one" });
  assert.equal(h.registry.peopleRoomFolder("spc_home"), join(h.root, "spaces", "spc_home", "people"));
  assert.equal(h.registry.peopleRoomFolder("spc_work"), undefined);
  await h.as("usr_outsider").create({ participants: ["usr_other"], text: "elsewhere" });
  assert.equal(h.registry.peopleRoomFolder("spc_work"), join(h.root, "spaces", "spc_work", "people"));
  assert.equal(h.registry.peopleRoomFolder("spc_home"), join(h.root, "spaces", "spc_home", "people"));
});

test("the files service names a chat's folder only to that chat's people", async (t) => {
  const h = harness(t);
  const service = createPeopleRoomFiles({ registry: h.registry, forSpace: (space) => h.facade(space) });
  const folderFor = (userId: UserId, sessionId: string) => service.chatFolder(h.ctx(userId), sessionId);
  assert.equal(await folderFor("usr_bea", "missing"), undefined, "no room yet");
  const { id } = await h.as("usr_bea").create({ participants: ["usr_cara"], text: "one" });
  const own = join(h.roomFolder(), "_inbox", id);
  for (const person of ["usr_bea", "usr_cara"] as const) assert.equal(await folderFor(person, id), own);
  // Ann owns the Space, Dan administers it, Vic is another member of it.
  for (const person of ["usr_ann", "usr_dan", "usr_vic", "usr_outsider"] as const) {
    assert.equal(await folderFor(person, id), undefined, person);
  }
  await h.as("usr_outsider").create({ participants: ["usr_other"], text: "elsewhere" });
  assert.equal(await folderFor("usr_outsider", id), undefined, "a foreign Space with a room of its own");
  const shared = await h.project("shared");
  const ordinary = await h.as("usr_bea").create({ projectId: shared.id, participants: ["usr_cara"], text: "in a project" });
  assert.equal(await folderFor("usr_bea", ordinary.id), undefined, "a chat of an ordinary project");
  for (const bad of ["", ".", "..", `../${id}`, `${id}/..`]) assert.equal(await folderFor("usr_bea", bad), undefined, bad);
  await h.facade(h.ctx("usr_bea")).sessions.delete!(id);
  for (const person of ["usr_bea", "usr_cara"] as const) assert.equal(await folderFor(person, id), undefined, "deleted");
});

test("without the room's folder the core attaches nothing", async (t) => {
  const h = harness(t);
  const { ab, room, secret } = await twoChatsWithFiles(h);
  const blind = createSessionService({
    store: h.store,
    projects: h.registry,
    permissions: { evaluate: () => "ask", addRule: () => {}, rules: () => [] } as unknown as PermissionService,
    runtimes: {} as never,
    attachments: { maxBytes: 1, stat: async () => assert.fail("no folder to look in"), materialize: async () => assert.fail("nothing to copy"), read: async () => new Uint8Array() },
    broadcast: { event: () => {}, projection: () => {} },
    queue: h.store,
    org: h.store,
    notify: { personMessage: () => {} } as never,
  });
  await assert.rejects(blind.postPersonMessage!(ab.id, {
    text: "see", attachments: [{ id: "a", name: "a.txt", mime: "text/plain", size: 1, kind: "file", path: secret, url: "" }],
  } as never, h.admission("usr_bea")), { code: "invalid-input" });
  assert.ok(room.people);
});
