import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  JsonObject,
  ProjectService,
  SessionFolderDto,
  SessionProjection,
  SessionService,
  SpaceContext,
  ToolExecutionContext,
} from "@polyth/contracts";
import { createSessionFoldersTool, SESSION_FOLDERS_TOOL_NAME, type FolderSearchHit } from "../src/agentTool.ts";

const ctx = (spaceId: string, userId: string, role: SpaceContext["role"] = "member") =>
  ({ spaceId, userId, role, spaceSlug: spaceId, storageDir: "" }) as unknown as SpaceContext;

const row = (id: string, spaceId: string, projectId: string, title: string, extra: Partial<SessionProjection> = {}): SessionProjection =>
  ({ id, spaceId, projectId, title, status: "idle", createdAt: 1, updatedAt: 1, ...extra }) as SessionProjection;

const folder = (id: string, projectId: string, name: string, extra: Partial<SessionFolderDto> = {}): SessionFolderDto =>
  ({ id, projectId, name, position: 0, revision: 1, ...extra });

function fixture() {
  const projections = new Map<string, SessionProjection>([
    ["shared", row("shared", "space", "p1", "Fix login", { updatedAt: 5, folderId: "a" })],
    ["second", row("second", "space", "p1", "Write docs", { updatedAt: 4, folderId: "a" })],
    ["nested", row("nested", "space", "p1", "Nested notes", { updatedAt: 3, folderId: "b" })],
    ["alice-private", row("alice-private", "space", "p1", "Alice only", { updatedAt: 2, folderId: "a" })],
    ["loose", row("loose", "space", "p1", "Loose chat", { updatedAt: 6 })],
    ["other-project", row("other-project", "space", "p2", "Another project", { updatedAt: 7, folderId: "d" })],
    ["foreign-space", row("foreign-space", "other", "p-other", "Someone else's", { updatedAt: 8 })],
  ]);
  const foldersByProject = new Map<string, SessionFolderDto[]>([
    ["p1", [
      folder("a", "p1", "Alpha", { note: "Product decisions" }),
      folder("b", "p1", "Beta", { parentId: "a", position: 1, revision: 2, note: "x".repeat(160) }),
      folder("c", "p1", "Gamma", { position: 2 }),
    ]],
    ["p2", [folder("d", "p2", "Delta")]],
  ]);
  const projectSpaces = new Map([["p1", "space"], ["p2", "space"], ["p-other", "other"]]);
  const privacy = new Map<string, { privateTo?: string }>([["alice-private", { privateTo: "alice" }]]);
  const roles = new Map<string, SpaceContext["role"]>([["vera", "viewer"]]);
  const organized: Array<{ sessionId: string; folderId: string | null }> = [];
  const canOpen = (space: SpaceContext, id: string): boolean => {
    const found = projections.get(id);
    if (!found || found.spaceId !== space.spaceId) return false;
    return !(id === "alice-private" && space.userId !== "alice");
  };
  const canSeeProject = (space: SpaceContext, projectId: string): boolean => projectSpaces.get(projectId) === space.spaceId;

  const sessions = {
    async list(projectId: string) {
      if (!canSeeProject(ctx("space", "x"), projectId)) throw Object.assign(new Error("project not found"), { code: "not-found" });
      return [...projections.values()].filter((p) => p.projectId === projectId);
    },
    async snapshot(id: string) {
      const found = projections.get(id);
      if (!found) throw Object.assign(new Error("session not found"), { code: "not-found" });
      return { ...found };
    },
    async organize(sessionId: string, patch: { folderId?: string | null }) {
      const found = projections.get(sessionId)!;
      organized.push({ sessionId, folderId: patch.folderId ?? null });
      const next = { ...found };
      if (patch.folderId === null) delete next.folderId;
      else if (patch.folderId !== undefined) next.folderId = patch.folderId;
      projections.set(sessionId, next);
    },
  } as unknown as SessionService;

  const hits: FolderSearchHit[] = [
    { sessionId: "second", seq: 2, role: "user", time: 1_700_000_000_000, snippet: "auth\n token   rotation", rank: 1 },
    { sessionId: "alice-private", seq: 2, role: "user", time: 1_700_000_000_000, snippet: "auth private note", rank: 2 },
    { sessionId: "nested", seq: 2, role: "user", time: 1_700_000_000_000, snippet: "auth inside beta", rank: 3 },
    { sessionId: "shared", seq: 2, role: "user", time: 1_700_000_000_000, snippet: "auth in the caller", rank: 1 },
    { sessionId: "loose", seq: 2, role: "user", time: 1_700_000_000_000, snippet: "auth without a folder", rank: 4 },
    { sessionId: "other-project", seq: 2, role: "user", time: 1_700_000_000_000, snippet: "auth other project", rank: 5 },
    { sessionId: "foreign-space", seq: 2, role: "user", time: 1_700_000_000_000, snippet: "auth foreign space", rank: 6 },
  ];

  const store = {
    async folderList(projectId: string) {
      return (foldersByProject.get(projectId) ?? []).map((f) => ({ ...f }));
    },
    async folderCreate(projectId: string, name: string, parentId?: string) {
      const list = foldersByProject.get(projectId) ?? [];
      if (parentId && !list.some((f) => f.id === parentId)) throw Object.assign(new Error("folder not found"), { code: "invalid-input" });
      const created = folder(`f${list.length + 1}`, projectId, name, parentId ? { parentId } : {});
      list.push(created);
      foldersByProject.set(projectId, list);
      return { ...created };
    },
    async folderUpdate(id: string, patch: { name?: string; note?: string; parentId?: string | null }, expectedRevision: number) {
      for (const list of foldersByProject.values()) {
        const index = list.findIndex((f) => f.id === id);
        if (index < 0) continue;
        const current = list[index]!;
        if (current.revision !== expectedRevision) throw Object.assign(new Error("stale"), { code: "conflict" });
        const next = { ...current, revision: current.revision + 1 };
        if (patch.name !== undefined) next.name = patch.name;
        if (patch.note !== undefined) {
          if (patch.note) next.note = patch.note;
          else delete (next as { note?: string }).note;
        }
        list[index] = next;
        return { ...next };
      }
      throw Object.assign(new Error("folder not found"), { code: "not-found" });
    },
    async searchMessages(opts: { limit?: number }) {
      return hits.slice(0, opts.limit ?? hits.length);
    },
  };

  const tool = createSessionFoldersTool({
    store,
    personSpace: (userId, spaceId) => userId === "stranger" ? undefined : ctx(spaceId, userId, roles.get(userId) ?? "member"),
    systemSpace: (spaceId) => ctx(spaceId, "system"),
    forSpace: (space) => ({
      sessions: {
        ...sessions,
        async list(projectId: string) {
          if (!canSeeProject(space, projectId)) throw Object.assign(new Error("project not found"), { code: "not-found" });
          return [...projections.values()].filter((p) => p.projectId === projectId && canOpen(space, p.id));
        },
        async snapshot(id: string) {
          if (!canOpen(space, id)) throw Object.assign(new Error("session not found"), { code: "not-found" });
          return { ...projections.get(id)! };
        },
      } as unknown as SessionService,
      projects: { get: async () => undefined } as unknown as ProjectService,
    }),
    sessionPrivacy: (_spaceId, sessionId) => privacy.get(sessionId),
  });

  const run = (input: JsonObject, sessionId = "shared", actorUserId?: string) =>
    tool.execute!(input, { spaceId: "space", projectId: "p1", cwd: "/tmp", sessionId, ...(actorUserId ? { actorUserId } : {}) } as ToolExecutionContext);
  return { tool, run, organized, projections, foldersByProject };
}

const alice = "alice";
const bob = "bob";

test("here names this chat's folder, its note, subfolders and other visible chats", async () => {
  const { run } = fixture();
  const mine = await run({ action: "here" }, "shared", alice);
  assert.match(mine.output, /^This chat is in folder “Alpha” — note: Product decisions\./);
  assert.match(mine.output, /Subfolders: Beta \(b\)\./);
  assert.match(mine.output, /2 other visible chats in this folder \(newest first, at most 20\):/);
  assert.match(mine.output, /Write docs \(second\) · 1970-01-01 · idle/);
  const bobView = await run({ action: "here" }, "shared", bob);
  assert.doesNotMatch(bobView.output, /Alice only/, "a chat private to someone else is not listed");
  const loose = await run({ action: "here" }, "loose", alice);
  assert.match(loose.output, /not in a folder/);
  assert.match(loose.output, /Alpha \(3\)/, "top-level folders carry visible chat counts");
});

test("list draws the project tree with ids, counts and cut notes", async () => {
  const { run } = fixture();
  const listed = await run({ action: "list" }, "shared", alice);
  assert.match(listed.output, /^Folders in this project \(3\):/);
  assert.match(listed.output, /^- Alpha \(a\) · 3 chats — Product decisions$/m);
  assert.match(listed.output, /^ {2}- Beta \(b\) · 1 chat — x+…$/m);
  assert.match(listed.output, /^- Gamma \(c\) · 0 chats$/m);
  assert.match(listed.output, /- \(no folder\) · 1 chat/);
  assert.doesNotMatch(listed.output, /x{160}/, "a note is cut to 120 characters");
});

test("search stays in scope, excludes the caller and invisible chats, then suggests the project", async () => {
  const { run } = fixture();
  const aliceView = await run({ action: "search", query: "auth" }, "shared", alice);
  assert.match(aliceView.output, /^3 chats in folder “Alpha” and its subfolders mention “auth”:/);
  assert.match(aliceView.output, /Write docs \(second\) · 2023-11-14 — auth token rotation/);
  assert.match(aliceView.output, /Alice only \(alice-private\)/);
  assert.match(aliceView.output, /Nested notes \(nested\)/);
  assert.doesNotMatch(aliceView.output, /Fix login/, "the calling chat is never included");
  assert.match(aliceView.output, /session\.messages/);

  const bobView = await run({ action: "search", query: "auth" }, "shared", bob);
  assert.doesNotMatch(bobView.output, /Alice only/, "a chat private to someone else is not a hit");
  assert.match(bobView.output, /2 chats/);

  const project = await run({ action: "search", query: "auth", scope: "project" }, "shared", bob);
  assert.match(project.output, /Loose chat \(loose\)/);
  assert.doesNotMatch(project.output, /Another project/, "a foreign project's chat is not a hit");
  assert.doesNotMatch(project.output, /Someone else's/, "a foreign Space's chat is not a hit");
  assert.doesNotMatch(project.output, /Fix login/);

  const empty = await run({ action: "search", query: "auth", folderId: "c" }, "shared", bob);
  assert.match(empty.output, /No chat in folder “Gamma” and its subfolders mentions “auth”\. Repeat with scope "project"/);
  const noFolder = await run({ action: "search", query: "auth" }, "loose", bob);
  assert.match(noFolder.output, /not in a folder.*scope "project"/);
  const limited = await run({ action: "search", query: "auth", scope: "project", limit: 1 }, "shared", bob);
  assert.match(limited.output, /^1 chat in this project/);
});

test("foreign Space and foreign project ids are refused exactly like absent ones", async () => {
  const { run, organized } = fixture();
  for (const folderId of ["d", "nope"]) {
    await assert.rejects(run({ action: "rename", folderId, name: "x" }, "shared", alice), { code: "not-found" }, folderId);
    await assert.rejects(run({ action: "note", folderId, text: "x" }, "shared", alice), { code: "not-found" }, folderId);
    await assert.rejects(run({ action: "search", query: "auth", folderId }, "shared", alice), { code: "not-found" }, folderId);
    await assert.rejects(run({ action: "move", folderId, sessionId: "second" }, "shared", alice), { code: "not-found" }, folderId);
  }
  await assert.rejects(run({ action: "move", folderId: "a", sessionId: "foreign-space" }, "shared", alice), { code: "not-found" });
  await assert.rejects(run({ action: "move", folderId: "a", sessionId: "other-project" }, "shared", alice), { code: "not-found" }, "same Space, other project");
  assert.deepEqual(organized, [], "nothing was moved");
});

test("a turn with no acting person may move only its own chat", async () => {
  const { run, organized } = fixture();
  const own = await run({ action: "move", folderId: "c" });
  assert.match(own.output, /Moved this chat to “Gamma”\./);
  assert.deepEqual(organized, [{ sessionId: "shared", folderId: "c" }]);
  await assert.rejects(run({ action: "move", folderId: "c", sessionId: "second" }), { code: "forbidden" });
  await assert.rejects(run({ action: "move", folderId: null }, "shared", "stranger"), { code: "forbidden" });
});

test("note sets and clears, defaulting to this chat's folder; create and rename work", async () => {
  const { run, foldersByProject } = fixture();
  const set = await run({ action: "note", text: "Release checklist" }, "second", alice);
  assert.match(set.output, /Saved the note on “Alpha”\./);
  assert.equal(foldersByProject.get("p1")!.find((f) => f.id === "a")!.note, "Release checklist");
  const cleared = await run({ action: "note", text: "" }, "second", alice);
  assert.match(cleared.output, /Cleared the note on “Alpha”\./);
  assert.equal(foldersByProject.get("p1")!.find((f) => f.id === "a")!.note, undefined);
  await assert.rejects(run({ action: "note", text: "x".repeat(501) }, "second", alice), { code: "invalid-input" });
  await assert.rejects(run({ action: "note", text: "x" }, "loose", alice), { code: "invalid-input" }, "a chat outside a folder needs folderId");

  const created = await run({ action: "create", name: "Roadmap", parentId: "a" }, "shared", alice);
  assert.match(created.output, /Created folder “Alpha \/ Roadmap” \(f4\)\./);
  const renamed = await run({ action: "rename", folderId: "f4", name: "Plan" }, "shared", alice);
  assert.match(renamed.output, /Renamed folder to “Alpha \/ Plan”\./);
  await assert.rejects(run({ action: "create", name: "Nope" }, "shared", "vera"), { code: "forbidden" });
  await assert.rejects(run({ action: "move", folderId: null }, "shared", "vera"), { code: "forbidden" });
});

test("input is validated and the tool is one mutating workspace capability", async () => {
  const { tool, run } = fixture();
  assert.equal((tool.descriptor as { name?: string }).name, SESSION_FOLDERS_TOOL_NAME);
  assert.equal(tool.descriptor.kind, "tool");
  assert.equal(tool.descriptor.owner, "session-folders");
  assert.equal(tool.descriptor.trust, "workspace");
  assert.equal(tool.descriptor.mutating, true);
  assert.equal(tool.autoApprove!(undefined as never), true);
  await assert.rejects(run({ action: "explode" }), { code: "invalid-input" });
  await assert.rejects(run({ action: "search" }), { code: "invalid-input" });
  await assert.rejects(run({ action: "search", query: "auth", scope: "space" }), { code: "invalid-input" });
  await assert.rejects(run({ action: "search", query: "auth", limit: 1.5 }), { code: "invalid-input" });
});
