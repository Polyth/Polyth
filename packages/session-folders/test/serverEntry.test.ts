import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  AgentCapabilityContribution,
  JsonObject,
  SessionFolderDto,
  SessionProjection,
  SessionService,
  SpaceContext,
  ToolExecutionContext,
} from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";
import { SESSION_FOLDERS_TOOL_NAME } from "../src/agentTool.ts";

const ctx = (spaceId: string, userId: string) =>
  ({ spaceId, userId, role: "member", spaceSlug: spaceId, storageDir: "" }) as unknown as SpaceContext;

const projection = (id: string, folderId?: string): SessionProjection =>
  ({ id, spaceId: "space", projectId: "p1", title: id, status: "idle", createdAt: 1, updatedAt: 1, ...(folderId ? { folderId } : {}) }) as SessionProjection;

const folder = (id: string, name: string, extra: Partial<SessionFolderDto> = {}): SessionFolderDto =>
  ({ id, projectId: "p1", name, position: 0, revision: 1, ...extra });

function fixture(opts: { withFolders?: boolean } = {}) {
  const withFolders = opts.withFolders !== false;
  const sessions = new Map<string, SessionProjection>([
    ["shared", projection("shared", "a")],
    ["second", projection("second")],
  ]);
  const folders: SessionFolderDto[] = [folder("a", "Alpha", { note: "decisions" })];
  const registered: AgentCapabilityContribution[] = [];
  const disposed: string[] = [];
  const registry = {
    register: (_owner: string, contribution: AgentCapabilityContribution) => {
      registered.push(contribution);
      return { dispose: () => { disposed.push(contribution.descriptor.id); } };
    },
  };
  const store = {
    ...(withFolders ? {
      folderList: async () => folders.map((item) => ({ ...item })),
      folderCreate: async (_projectId: string, name: string, parentId?: string) => {
        const created = folder(`f${folders.length + 1}`, name, parentId ? { parentId } : {});
        folders.push(created);
        return created;
      },
      folderUpdate: async (id: string, patch: { name?: string; note?: string }, expectedRevision: number) => {
        const index = folders.findIndex((item) => item.id === id);
        if (index < 0) throw Object.assign(new Error("folder not found"), { code: "not-found" });
        if (folders[index]!.revision !== expectedRevision) throw Object.assign(new Error("stale"), { code: "conflict" });
        folders[index] = { ...folders[index]!, ...patch, revision: expectedRevision + 1 };
        return folders[index]!;
      },
      searchMessages: async () => [{ sessionId: "second", seq: 2, role: "user" as const, time: 1, snippet: "found it", rank: 1 }],
    } : {}),
  };
  const scopedSessions = {
    list: async () => [...sessions.values()],
    snapshot: async (id: string) => {
      const found = sessions.get(id);
      if (!found) throw Object.assign(new Error("session not found"), { code: "not-found" });
      return { ...found };
    },
    organize: async (id: string, patch: { folderId?: string | null }) => {
      const next = { ...sessions.get(id)! };
      if (patch.folderId === null) delete next.folderId;
      else if (patch.folderId) next.folderId = patch.folderId;
      sessions.set(id, next);
    },
  } as unknown as SessionService;
  const host = {
    store,
    personSpaceContext: (userId: string, spaceId: string) => ctx(spaceId, userId),
    systemSpaceContext: (spaceId: string) => ctx(spaceId, "system"),
    sessionPrivacy: () => undefined,
    forSpace: (space: SpaceContext) => ({
      sessions: {
        ...scopedSessions,
        snapshot: async (id: string) => {
          const found = sessions.get(id);
          if (!found || found.spaceId !== space.spaceId) throw Object.assign(new Error("session not found"), { code: "not-found" });
          return { ...found };
        },
        list: async () => [...sessions.values()].filter((item) => item.spaceId === space.spaceId),
      } as unknown as SessionService,
      projects: { get: async () => undefined },
    }),
    services: { get: () => registry },
  } as unknown as ServerPackageHost;
  const pkg = registerPackage(host);
  const tool = () => registered.find((contribution) => contribution.descriptor.kind === "tool")!;
  const run = (input: JsonObject, sessionId = "shared", actorUserId = "alice") =>
    tool().execute!(input, { spaceId: "space", projectId: "p1", cwd: "/tmp", sessionId, actorUserId } as ToolExecutionContext);
  return { pkg, registered, disposed, run, sessions, folders };
}

test("enabling the package registers one skill and one tool, and disabling disposes both", async () => {
  const { pkg, registered, disposed } = fixture();
  await pkg.onEnable!();
  await pkg.onEnable!();
  assert.deepEqual(registered.map((contribution) => (contribution.descriptor as { name?: string }).name), ["polyth-session-folders", SESSION_FOLDERS_TOOL_NAME]);
  assert.deepEqual(registered.map((contribution) => contribution.descriptor.kind), ["skill", "tool"]);
  assert.match((registered[0]!.descriptor as { instructions?: string }).instructions ?? "", /memory_search/);
  await pkg.onDisable!();
  assert.deepEqual(disposed, ["session-folders.tool", "session-folders.skill"]);
});

test("the wired tool reads the scoped folder store and moves a chat", async () => {
  const { pkg, run, sessions } = fixture();
  await pkg.onEnable!();
  const here = await run({ action: "here" });
  assert.match(here.output, /This chat is in folder “Alpha” — note: decisions\./);
  const moved = await run({ action: "move", folderId: null });
  assert.match(moved.output, /Moved this chat to no folder\./);
  assert.equal(sessions.get("shared")!.folderId, undefined);
  const created = await run({ action: "create", name: "Beta", parentId: "a" });
  assert.match(created.output, /Created folder “Alpha \/ Beta” \(f2\)\./);
  const search = await run({ action: "search", query: "found", scope: "project" });
  assert.match(search.output, /second \/ “second”|second \(second\)/, search.output);
});

test("a host store without folder services reports the exact gap instead of loading broken code", async () => {
  const { pkg, run } = fixture({ withFolders: false });
  await pkg.onEnable!();
  await assert.rejects(run({ action: "list" }), {
    code: "unsupported",
    message: /does not expose folderList, folderCreate, folderUpdate, searchMessages/,
  });
});
