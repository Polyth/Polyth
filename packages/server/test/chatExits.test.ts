// A person's own ways out of a chat someone else shared with them: archive it
// for themselves, leave it, or ask whoever manages it to archive or delete it.
// Real canonical identity, real store, real session service and sharing.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createStore } from "@polyth/session";
import type {
  AgentRuntime,
  Project,
  ProjectService,
  SessionEvent,
  SessionProjection,
  SpaceContext,
} from "@polyth/contracts";
import { SESSION_PURPOSE_CONVERSATION } from "@polyth/contracts";
import type { PermissionService } from "@polyth/permissions";
import { createCanonicalSecurity } from "../src/canonicalSecurity.ts";
import { bindCanonicalSecurity } from "../src/runtimeSecurity.ts";
import { accessControlledSessionService } from "../src/sessionResourceAccess.ts";
import { createSessionService } from "../src/sessions.ts";
import { createSessionPeople } from "../src/sessionPeople.ts";
import { createSessionSharingService, rowsForReader, sessionAccess } from "../src/sessionSharing.ts";

const SESSION_ID = "sess_team";

interface Harness {
  root: string;
  security: ReturnType<typeof createCanonicalSecurity>;
  store: ReturnType<typeof createStore>;
  sessions: ReturnType<typeof createSessionService>;
  project: Project;
  projects: ProjectService;
  startedTurns: number;
  people: ReturnType<typeof createSessionPeople>;
  ctx(userId: string, role: SpaceContext["role"], spaceId?: string): SpaceContext;
  notifications: Array<{
    sessionId: string;
    seq: number;
    author: { userId: string; name?: string };
    text: string;
    mentions: Array<{ userId: string; name?: string }>;
    audience: Array<{ userId: string; name?: string }>;
    chatRequest?: { action: string; approver: { userId: string } };
  }>;
  /** Projections the service published (what the WS fans out per reader). */
  projections: SessionProjection[];
  events(): Promise<SessionEvent[]>;
}

async function harness(t: test.TestContext): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "polyth-person-messages-"));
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
    for (const [id, name, role, space] of [
      ["usr_ann", "Ann", "owner", "spc_home"],
      ["usr_bea", "Bea", "member", "spc_home"],
      ["usr_cara", "Cara", "member", "spc_home"],
      ["usr_outsider", "Outsider", "member", "spc_work"],
    ] as const) {
      security.control.run("INSERT INTO principals(id,kind,status) VALUES(?,'user','active')", id);
      security.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES(?,?,1,1)", id, name);
      security.control.run(
        "INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES(?,?,?,1)",
        space, id, role,
      );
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
  const project: Project = {
    id: "prj_home", path: join(root, "project"), name: "Home", createdAt: 1, spaceId: "spc_home",
  };
  const projects: ProjectService = {
    async list() { return [project]; },
    async add() { return project; },
    async create() { return project; },
    async remove() {},
    async get(id) { return id === project.id ? project : undefined; },
  };
  let startedTurns = 0;
  const runtimes = {
    forProject: async () => ({
      startTurn: async () => { startedTurns += 1; },
    } as unknown as AgentRuntime),
  };
  const notifications: Harness["notifications"] = [];
  const projections: SessionProjection[] = [];
  const sessions = createSessionService({
    store,
    projects,
    permissions: { evaluate: () => "ask", addRule: () => {}, rules: () => [] } as unknown as PermissionService,
    runtimes,
    broadcast: { event: () => {}, projection: (projection) => { projections.push(projection); } },
    queue: store,
    org: store,
    notify: { personMessage: (input) => { notifications.push(input as Harness["notifications"][number]); } },
  });

  await store.upsertProjection({
    id: SESSION_ID,
    projectId: project.id,
    spaceId: "spc_home",
    title: "Team chat",
    status: "idle",
    createdAt: 1,
    updatedAt: 1,
  });
  const projectOperation = randomUUID();
  security.resources.begin({
    operationId: projectOperation,
    resourceId: project.id,
    kind: "project",
    orgId: "org_home",
    spaceId: "spc_home",
    ownerPrincipalId: "usr_ann",
    createdBy: "usr_ann",
    visibility: "space",
  });
  security.resources.recordDomainReady(projectOperation, JSON.stringify({ id: project.id }));
  const projectRow = security.resources.resource(project.id)!;
  security.resources.activate(projectOperation, projectRow.revision);

  const operationId = randomUUID();
  security.resources.begin({
    operationId,
    resourceId: SESSION_ID,
    kind: "session",
    orgId: "org_home",
    spaceId: "spc_home",
    parentId: project.id,
    ownerPrincipalId: "usr_ann",
    createdBy: "usr_ann",
    visibility: "restricted",
  });
  security.resources.recordDomainReady(operationId, JSON.stringify({ id: SESSION_ID }));
  const row = security.resources.resource(SESSION_ID)!;
  security.resources.activate(operationId, row.revision);
  security.sharing.share({
    resourceId: SESSION_ID,
    orgId: "org_home",
    spaceId: "spc_home",
    actor: "usr_ann",
    visibility: "restricted",
    grants: [
      { principalId: "usr_bea", access: "collaborate" },
      { principalId: "usr_cara", access: "view" },
    ],
  });

  const ctx = (userId: string, role: SpaceContext["role"], spaceId = "spc_home"): SpaceContext => ({
    spaceId, spaceSlug: spaceId, userId, role, deployment: "local-trusted", storageDir: join(root, spaceId),
  });
  const people = createSessionPeople(store);
  return {
    root, security, store, sessions, project, projects, startedTurns, people, ctx, notifications, projections,
    events: () => store.events(SESSION_ID),
  };
}

const author = (userId: string, name: string) => ({ userId, name });
const view = (h: Harness, row: SessionProjection, userId: string) => h.people.personalize([row], userId)[0]!;
const sharingFor = (h: Harness) => createSessionSharingService({ projection: (id) => h.store.projection(id) });

test("archiving for oneself changes only that person's view, and restoring brings the chat back", async (t) => {
  const h = await harness(t);
  await h.sessions.setPersonArchived!(SESSION_ID, true, { userId: "usr_bea" });
  const row = (await h.store.projection(SESSION_ID))!;
  assert.equal(row.status, "idle", "the chat itself is not archived");
  assert.equal(view(h, row, "usr_bea").status, "archived");
  assert.equal(view(h, row, "usr_bea").archivedForMe, true);
  assert.equal(view(h, row, "usr_ann").status, "idle");
  assert.equal(view(h, row, "usr_ann").archivedForMe, undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(h.projections.some((published) => published.id === SESSION_ID), "readers are told: each reader's socket personalizes the row");

  // Once the chat itself is archived the person's own choice adds nothing.
  assert.equal(view(h, { ...row, status: "archived" }, "usr_bea").archivedForMe, undefined);

  await h.sessions.setPersonArchived!(SESSION_ID, false, { userId: "usr_bea" });
  assert.equal(view(h, row, "usr_bea").status, "idle");
  await assert.rejects(h.sessions.setPersonArchived!(SESSION_ID, true), { code: "invalid-input" });
});

test("a delegated subagent is archived with its parent, never for itself", async (t) => {
  const h = await harness(t);
  await h.store.upsertProjection({
    id: "sess_child", projectId: h.project.id, spaceId: "spc_home", parentId: SESSION_ID,
    title: "child", status: "idle", createdAt: 1, updatedAt: 1,
  });
  await assert.rejects(h.sessions.setPersonArchived!("sess_child", true, { userId: "usr_bea" }), { code: "invalid-input" });
});

test("a mention, and a conversation message, bring a chat back to whoever had archived it", async (t) => {
  const h = await harness(t);
  for (const userId of ["usr_bea", "usr_cara"]) await h.sessions.setPersonArchived!(SESSION_ID, true, { userId });
  await h.sessions.postPersonMessage!(SESSION_ID, { text: "@Bea look", mentions: ["usr_bea"] }, { author: author("usr_ann", "Ann") });
  assert.equal(h.store.personStates([SESSION_ID], "usr_bea")[SESSION_ID]?.archivedAt, undefined, "mentioned");
  assert.notEqual(h.store.personStates([SESSION_ID], "usr_cara")[SESSION_ID]?.archivedAt, undefined, "an agent chat's other readers stay put");

  // In a conversation every unmuted participant hears the message, so it comes back for them.
  await h.store.upsertProjection({ ...(await h.store.projection(SESSION_ID))!, purpose: SESSION_PURPOSE_CONVERSATION });
  await h.sessions.setPersonArchived!(SESSION_ID, true, { userId: "usr_bea" });
  await h.sessions.setPersonMute!(SESSION_ID, true, { userId: "usr_cara" });
  await h.sessions.postPersonMessage!(SESSION_ID, { text: "hello" }, { author: author("usr_ann", "Ann") });
  assert.equal(h.store.personStates([SESSION_ID], "usr_bea")[SESSION_ID]?.archivedAt, undefined);
  assert.notEqual(h.store.personStates([SESSION_ID], "usr_cara")[SESSION_ID]?.archivedAt, undefined, "a muted conversation stays put");

  // Writing in it yourself brings it back too.
  await h.sessions.postPersonMessage!(SESSION_ID, { text: "back" }, { author: author("usr_cara", "Cara") });
  assert.equal(h.store.personStates([SESSION_ID], "usr_cara")[SESSION_ID]?.archivedAt, undefined);
});

test("someone who does not manage a chat asks its owner to archive it; one open request each", async (t) => {
  const h = await harness(t);
  const asked = await h.sessions.postPersonMessage!(SESSION_ID, { text: "", chatRequest: "archive" }, { author: author("usr_bea", "Bea") });
  const event = (await h.events()).find((row) => row.seq === asked.seq)!;
  assert.deepEqual((event.data as { chatRequest?: unknown }).chatRequest, { action: "archive", approver: { userId: "usr_ann", name: "Ann" } });
  assert.equal((event.data as { text: string }).text, "");
  // The owner hears it once, as the request, and the chat wears a mention mark.
  const note = h.notifications.at(-1)!;
  assert.equal(note.chatRequest?.approver.userId, "usr_ann");
  assert.equal(note.chatRequest?.action, "archive");
  assert.equal(h.store.personStates([SESSION_ID], "usr_ann")[SESSION_ID]?.lastMentionSeq, asked.seq);

  await assert.rejects(
    h.sessions.postPersonMessage!(SESSION_ID, { text: "again", chatRequest: "delete" }, { author: author("usr_bea", "Bea") }),
    { code: "conflict", reason: "already-asked" },
  );
  // Cara has her own request; whoever manages it may not ask at all.
  await h.sessions.postPersonMessage!(SESSION_ID, { text: "please", chatRequest: "delete" }, { author: author("usr_cara", "Cara") });
  await assert.rejects(
    h.sessions.postPersonMessage!(SESSION_ID, { text: "", chatRequest: "archive" }, { author: author("usr_ann", "Ann") }),
    { code: "invalid-input", reason: "manager" },
  );
  await assert.rejects(
    h.sessions.postPersonMessage!(SESSION_ID, { text: "", chatRequest: "burn" as never }, { author: author("usr_bea", "Bea") }),
    { code: "invalid-input" },
  );

  // A decline answers it, so Bea may ask again.
  const declined = await h.sessions.decideChatRequest!(SESSION_ID, asked.seq, { decision: "decline" }, { author: author("usr_ann", "Ann") });
  assert.deepEqual(declined, { outcome: "declined" });
  const repeat = await h.sessions.decideChatRequest!(SESSION_ID, asked.seq, { decision: "archive" }, { author: author("usr_ann", "Ann") });
  assert.deepEqual(repeat, { outcome: "declined" }, "the first answer stands");
  const resolved = (await h.events()).filter((row) => row.type === "person/chat-request-resolved");
  assert.equal(resolved.length, 1);
  assert.deepEqual(resolved[0]!.data, { messageSeq: asked.seq, outcome: "declined", by: { userId: "usr_ann", name: "Ann" } });
  await h.sessions.postPersonMessage!(SESSION_ID, { text: "", chatRequest: "archive" }, { author: author("usr_bea", "Bea") });
});

test("answering archive archives the chat as the person answering, then records it", async (t) => {
  const h = await harness(t);
  const asked = await h.sessions.postPersonMessage!(SESSION_ID, { text: "done here", chatRequest: "archive" }, { author: author("usr_bea", "Bea") });
  let archived = 0;
  const outcome = await h.sessions.decideChatRequest!(SESSION_ID, asked.seq, { decision: "archive" }, {
    author: author("usr_ann", "Ann"),
    archiveChat: async () => { archived += 1; await h.sessions.archive(SESSION_ID); },
  });
  assert.deepEqual(outcome, { outcome: "archived" });
  assert.equal(archived, 1);
  assert.equal((await h.store.projection(SESSION_ID))?.status, "archived");
  assert.equal((await h.events()).filter((row) => row.type === "person/chat-request-resolved").length, 1);
});

test("answering delete needs the facade's delete and leaves no record; a plain message has nothing to answer", async (t) => {
  const h2 = await harness(t);
  const again = await h2.sessions.postPersonMessage!(SESSION_ID, { text: "", chatRequest: "delete" }, { author: author("usr_cara", "Cara") });
  await assert.rejects(h2.sessions.decideChatRequest!(SESSION_ID, again.seq, { decision: "delete" }, { author: author("usr_ann", "Ann") }), { code: "unsupported" });
  let deleted = 0;
  assert.deepEqual(await h2.sessions.decideChatRequest!(SESSION_ID, again.seq, { decision: "delete" }, {
    author: author("usr_ann", "Ann"),
    deleteChat: async () => { deleted += 1; },
  }), { outcome: "deleted" });
  assert.equal(deleted, 1);
  // A message that asks nothing has nothing to answer.
  const plain = await h2.sessions.postPersonMessage!(SESSION_ID, { text: "hi" }, { author: author("usr_ann", "Ann") });
  await assert.rejects(h2.sessions.decideChatRequest!(SESSION_ID, plain.seq, { decision: "decline" }, { author: author("usr_ann", "Ann") }), { code: "not-found" });
});

test("a person shared by name leaves: their access goes, the others read who left", async (t) => {
  const h = await harness(t);
  const sharing = sharingFor(h);
  const leaveAs = (userId: string, name: string) => h.sessions.leave!(SESSION_ID, {
    author: author(userId, name),
    leaveChat: () => sharing.leave(h.ctx(userId, "member"), SESSION_ID),
  });
  // Only someone added by name sees the way out.
  const row = (await h.store.projection(SESSION_ID))!;
  assert.equal(rowsForReader([row], "usr_bea", "spc_home")[0]?.sharing?.canLeave, true);
  assert.equal(rowsForReader([row], "usr_ann", "spc_home")[0]?.sharing?.canLeave, undefined);
  assert.deepEqual(sharing.state(h.ctx("usr_bea", "member"), SESSION_ID).requestsGoTo, { userId: "usr_ann", name: "Ann" });
  assert.equal(sharing.state(h.ctx("usr_ann", "owner"), SESSION_ID).requestsGoTo, undefined);

  await h.sessions.setPersonArchived!(SESSION_ID, true, { userId: "usr_bea" });
  await leaveAs("usr_bea", "Bea");
  assert.equal(sessionAccess("usr_bea", "spc_home", SESSION_ID), undefined);
  assert.equal(sessionAccess("usr_cara", "spc_home", SESSION_ID)?.level, "view");
  const left = (await h.events()).filter((event) => event.type === "person/left");
  assert.deepEqual(left.map((event) => event.data), [{ person: { userId: "usr_bea", name: "Bea" } }]);
  assert.equal(h.store.personStates([SESSION_ID], "usr_bea")[SESSION_ID]?.archivedAt, undefined, "added again, they find it in their list");

  // Gone is gone: a second leave cannot even open the chat.
  await assert.rejects(leaveAs("usr_bea", "Bea"), { code: "not-found" });
  await assert.rejects(leaveAs("usr_ann", "Ann"), { code: "conflict", reason: "owner" });
});

test("a Space-wide chat and a direct chat offer no leaving", async (t) => {
  const h = await harness(t);
  const sharing = sharingFor(h);
  h.security.sharing.share({ resourceId: SESSION_ID, orgId: "org_home", spaceId: "spc_home", actor: "usr_ann", visibility: "space" });
  const row = (await h.store.projection(SESSION_ID))!;
  assert.equal(rowsForReader([row], "usr_bea", "spc_home")[0]?.sharing?.canLeave, undefined);
  await assert.rejects(sharing.leave(h.ctx("usr_bea", "member"), SESSION_ID), { code: "conflict", reason: "space-wide" });

  h.security.sharing.share({ resourceId: SESSION_ID, orgId: "org_home", spaceId: "spc_home", actor: "usr_ann", visibility: "restricted" });
  await h.store.upsertProjection({ ...row, purpose: SESSION_PURPOSE_CONVERSATION, directPeople: ["usr_ann", "usr_bea"] });
  const direct = (await h.store.projection(SESSION_ID))!;
  assert.equal(rowsForReader([direct], "usr_bea", "spc_home")[0]?.sharing?.canLeave, undefined);
  await assert.rejects(sharing.leave(h.ctx("usr_bea", "member"), SESSION_ID), { code: "conflict", reason: "direct-chat" });
  await assert.rejects(
    h.sessions.postPersonMessage!(SESSION_ID, { text: "", chatRequest: "archive" }, { author: author("usr_bea", "Bea") }),
    { code: "conflict", reason: "direct-chat" },
  );
});

test("access levels: a viewer archives for themselves and leaves; only a manager answers requests", async (t) => {
  const h = await harness(t);
  const cara = accessControlledSessionService(h.ctx("usr_cara", "member"), h.sessions);
  await cara.setPersonArchived!(SESSION_ID, true, { userId: "usr_cara" });
  await assert.rejects(cara.decideChatRequest!(SESSION_ID, 1, { decision: "decline" }, { author: author("usr_cara", "Cara") }), { code: "forbidden" });
  const outsider = accessControlledSessionService(h.ctx("usr_outsider", "member", "spc_work"), h.sessions);
  await assert.rejects(outsider.setPersonArchived!(SESSION_ID, true, { userId: "usr_outsider" }), { code: "not-found" });
  await assert.rejects(outsider.leave!(SESSION_ID, { author: author("usr_outsider", "Outsider") }), { code: "not-found" });
});
