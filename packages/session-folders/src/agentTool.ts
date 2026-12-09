// `polyth_folders` agent tool and its skill. A folder groups related chats;
// the agent looks in its own chat's folder first for context that project
// memory did not return. Server-only: every read goes through the turn's
// scoped session listing, never raw store projections.
import type {
  AgentCapabilityContribution,
  JsonObject,
  ProjectService,
  SessionFolderDto,
  SessionProjection,
  SessionService,
  SpaceContext,
  ToolExecutionContext,
} from "@polyth/contracts";
import { SESSION_FOLDER_NOTE_MAX } from "@polyth/contracts";

export const SESSION_FOLDERS_PACKAGE_ID = "session-folders";
const SESSION_FOLDERS_TOOL_ID = "session-folders.tool";
const SESSION_FOLDERS_SKILL_ID = "session-folders.skill";
export const SESSION_FOLDERS_TOOL_NAME = "polyth_folders";

/** One ranked full-text hit from the core session store's `searchMessages`.
 *  Declared structurally so the package depends on the seam, not on the
 *  Node-only session package's types. */
export interface FolderSearchHit {
  sessionId: string;
  seq: number;
  role: "user" | "assistant";
  time: number;
  snippet: string;
  rank: number;
}

/** The core folder services this tool uses, reached through the host store. */
export interface FolderStore {
  folderList(projectId: string): Promise<SessionFolderDto[]>;
  folderCreate(projectId: string, name: string, parentId?: string): Promise<SessionFolderDto>;
  folderUpdate(
    id: string,
    patch: { name?: string; parentId?: string | null; note?: string; position?: number },
    expectedRevision: number,
  ): Promise<SessionFolderDto>;
  searchMessages(opts: {
    q: string;
    limit?: number;
    spaceId?: string;
    projectId?: string;
    role?: "user" | "assistant";
    broaden?: { sessions: number; scanMessages: number };
  }): Promise<FolderSearchHit[]>;
}

export interface SessionFoldersToolDeps {
  store: FolderStore;
  /** The person's context in the Space, or undefined (no such member). */
  personSpace(userId: string, spaceId: string): SpaceContext | undefined;
  /** Context for a turn with no acting person, whose changes stay on its own chat. */
  systemSpace(spaceId: string): SpaceContext;
  /** Gateway-scoped services for the resolved Space. */
  forSpace(space: SpaceContext): { sessions: SessionService; projects: ProjectService };
  /** Who a chat is private to, if anyone; undefined when nothing is known. */
  sessionPrivacy?(spaceId: string, sessionId: string): { privateTo?: string } | undefined;
}

const ACTIONS = ["here", "list", "search", "create", "rename", "note", "move"] as const;
type Action = typeof ACTIONS[number];
const SEARCH_SCOPES = ["folder", "project"] as const;
const MAX_SNIPPET = 200;
const MAX_NOTE_IN_TREE = 120;

const inputSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [...ACTIONS],
      description: "here: this chat's folder, its note, subfolders and the other chats in it. list: the project's folder tree. search: full-text search of chats in this folder (or the whole project). create/rename/note: organize folders. move: file this chat (or a visible chat of the same project) into a folder, or out of one with folderId null.",
    },
    query: { type: "string", description: "search: words to find in chat messages." },
    scope: {
      type: "string",
      enum: [...SEARCH_SCOPES],
      description: "search: folder (default; the given folder, else this chat's folder, plus its subfolders) or project.",
    },
    folderId: {
      type: ["string", "null"],
      description: "search: folder to search instead of this chat's. rename/note: the folder. move: destination folder, or null to take the chat out of its folder.",
    },
    limit: { type: "number", description: "search: chats to return, 1 to 20 (default 10)." },
    name: { type: "string", description: "create/rename: the folder name." },
    parentId: { type: "string", description: "create: parent folder id; omit for a top-level folder." },
    sessionId: { type: "string", description: "move: the chat to move. Defaults to this chat." },
    text: { type: "string", description: `note: the folder note (up to ${SESSION_FOLDER_NOTE_MAX} characters); an empty text clears it.` },
  },
};

export const sessionFoldersSkill: AgentCapabilityContribution = {
  descriptor: {
    id: SESSION_FOLDERS_SKILL_ID,
    kind: "skill",
    owner: SESSION_FOLDERS_PACKAGE_ID,
    scope: "deployment",
    revision: "1",
    name: "polyth-session-folders",
    title: "Polyth chat folders",
    description: "Use a project's chat folders as context: look in this chat's folder before assuming memory has nothing.",
    instructions: `A folder groups related Polyth chats (sessions). Its name is the main cue to what those chats share; its note is extra.
When you need context that memory_search did not return, call ${SESSION_FOLDERS_TOOL_NAME} with action "here" first, then "search" in this chat's folder, and only then repeat the search with scope "project". Read the chats you find with the Polyth control tool (session.messages) by session id, and cite the chat you used. Do not guess from folder names alone.
Folders are organizing metadata, not permissions: never assume a folder's chats are yours to change. File chats into folders when the person asks, using action "move" and a folder id from "list" or "here".`,
  },
};

const invalidInput = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });
const notFound = (message: string): Error => Object.assign(new Error(message), { code: "not-found" });
const forbidden = (message: string): Error => Object.assign(new Error(message), { code: "forbidden" });

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const date = (at: number): string => at > 0 ? new Date(at).toISOString().slice(0, 10) : "unknown date";

const cut = (value: string, max: number): string => value.length > max ? `${value.slice(0, max - 1)}…` : value;

const collapse = (value: string): string => value.replace(/\s+/g, " ").trim();

const titles = (row: SessionProjection): string => row.title || "Untitled";

export function createSessionFoldersTool(deps: SessionFoldersToolDeps): AgentCapabilityContribution {
  const scope = (ctx: ToolExecutionContext): { space: SpaceContext; only?: string } => {
    if (!ctx.spaceId || !ctx.sessionId) throw new Error(`${SESSION_FOLDERS_TOOL_NAME} needs a Polyth chat`);
    if (ctx.actorUserId) {
      const space = deps.personSpace(ctx.actorUserId, ctx.spaceId);
      if (!space) throw forbidden("The person of this chat is not a member of its Space");
      return { space };
    }
    // System work borrows nobody's view: it may move only its own chat.
    return { space: deps.systemSpace(ctx.spaceId), only: ctx.sessionId };
  };

  const run = async (input: JsonObject, ctx: ToolExecutionContext): Promise<{ output: string }> => {
    const action = input.action as Action;
    if (!ACTIONS.includes(action)) throw invalidInput(`action must be one of ${ACTIONS.join(", ")}`);
    const { space, only } = scope(ctx);
    const self = ctx.sessionId;
    const spaceId = ctx.spaceId!;
    const services = deps.forSpace(space);

    // In a chat others read, the agent can't reach what's private to one of
    // them, not even for the person speaking.
    const callerPrivacy = deps.sessionPrivacy?.(spaceId, self);
    const isHidden = (sessionId: string): boolean =>
      callerPrivacy !== undefined && !callerPrivacy.privateTo && !!deps.sessionPrivacy?.(spaceId, sessionId)?.privateTo;

    const snapshot = async (sessionId: string): Promise<SessionProjection> => {
      try {
        const row = await services.sessions.snapshot(sessionId);
        if (isHidden(sessionId)) throw notFound("session not found");
        return row;
      } catch (cause) {
        if ((cause as { code?: unknown })?.code === "not-found") throw cause;
        throw notFound("session not found");
      }
    };

    // The scoped listing is the only source of chats this turn may see; a
    // foreign Space or project fails here exactly like an absent one.
    const visibleChats = async (projectId: string): Promise<SessionProjection[]> => {
      try {
        const rows = await services.sessions.list(projectId);
        return rows.filter((row) => !isHidden(row.id));
      } catch (cause) {
        if ((cause as { code?: unknown })?.code === "not-found") throw cause;
        throw notFound("project not found");
      }
    };

    const folders = async (projectId: string): Promise<SessionFolderDto[]> =>
      deps.store.folderList(projectId);

    const folderOf = (all: readonly SessionFolderDto[], id: string): SessionFolderDto => {
      const folder = all.find((candidate) => candidate.id === id);
      if (!folder) throw notFound("folder not found");
      return folder;
    };

    const pathOf = (all: readonly SessionFolderDto[], id: string): string => {
      const byId = new Map(all.map((folder) => [folder.id, folder] as const));
      const names: string[] = [];
      let current = byId.get(id);
      let guard = 0;
      while (current && guard++ < 32) {
        names.unshift(current.name);
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
      return names.join(" / ") || id;
    };

    const descendants = (all: readonly SessionFolderDto[], start: string): Set<string> => {
      const ids = new Set([start]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const folder of all) {
          if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
            ids.add(folder.id);
            changed = true;
          }
        }
      }
      return ids;
    };

    const requireWriter = (): void => {
      if (space.role === "viewer") throw forbidden("Viewers can't change chat folders");
    };

    const caller = await snapshot(self);
    const projectId = caller.projectId;

    if (action === "here") {
      const all = await folders(projectId);
      const chats = await visibleChats(projectId);
      if (!caller.folderId || !all.some((folder) => folder.id === caller.folderId)) {
        const top = all.filter((folder) => !folder.parentId)
          .map((folder) => `${folder.name} (${chats.filter((row) => row.folderId === folder.id).length})`);
        return {
          output: `This chat is not in a folder. Top-level folders in this project: ${top.length ? top.join(", ") : "none yet"}.`,
        };
      }
      const folderId = caller.folderId;
      const folder = folderOf(all, folderId);
      const path = pathOf(all, folderId);
      const subfolders = all.filter((candidate) => candidate.parentId === folderId)
        .map((candidate) => `${candidate.name} (${candidate.id})`);
      const others = chats.filter((row) => row.folderId === folderId && row.id !== self)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const lines = [
        `This chat is in folder “${path}”${folder.note ? ` — note: ${folder.note}` : ""}.`,
        subfolders.length ? `Subfolders: ${subfolders.join(", ")}.` : "No subfolders.",
      ];
      if (others.length === 0) {
        lines.push("No other visible chats in this folder.");
      } else {
        lines.push(`${others.length} other visible chat${others.length === 1 ? "" : "s"} in this folder (newest first, at most 20):`);
        for (const row of others.slice(0, 20)) {
          lines.push(`- ${titles(row)} (${row.id}) · ${date(row.updatedAt)} · ${row.status}`);
        }
      }
      return { output: lines.join("\n") };
    }

    if (action === "list") {
      const all = await folders(projectId);
      const chats = await visibleChats(projectId);
      const count = (folderId: string): number => chats.filter((row) => row.folderId === folderId).length;
      const lines = [`Folders in this project (${all.length}):`];
      const seen = new Set<string>();
      const walk = (parentId: string | undefined, depth: number): void => {
        const level = all.filter((folder) => folder.parentId === parentId)
          .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
        for (const folder of level) {
          if (seen.has(folder.id)) continue;
          seen.add(folder.id);
          const note = folder.note ? ` — ${cut(folder.note, MAX_NOTE_IN_TREE)}` : "";
          lines.push(`${"  ".repeat(depth)}- ${folder.name} (${folder.id}) · ${count(folder.id)} chat${count(folder.id) === 1 ? "" : "s"}${note}`);
          walk(folder.id, depth + 1);
        }
      };
      walk(undefined, 0);
      const looped = all.filter((folder) => !seen.has(folder.id));
      for (const folder of looped) {
        lines.push(`- ${folder.name} (${folder.id}) · ${count(folder.id)} chat${count(folder.id) === 1 ? "" : "s"} (parent missing)`);
      }
      lines.push(`- (no folder) · ${chats.filter((row) => !row.folderId).length} chat${chats.filter((row) => !row.folderId).length === 1 ? "" : "s"}`);
      return { output: lines.join("\n") };
    }

    if (action === "search") {
      const query = text(input.query);
      if (!query) throw invalidInput("search needs a query");
      const requestedScope = input.scope === undefined ? "folder" : input.scope;
      if (requestedScope !== "folder" && requestedScope !== "project") {
        throw invalidInput(`scope must be one of ${SEARCH_SCOPES.join(", ")}`);
      }
      const rawLimit = input.limit;
      if (rawLimit !== undefined && (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit))) {
        throw invalidInput("limit must be a whole number from 1 to 20");
      }
      const limit = Math.max(1, Math.min(20, rawLimit ?? 10));
      const all = await folders(projectId);
      let inScope: Set<string> | undefined;
      let scopeText = "this project";
      if (requestedScope === "folder") {
        const start = text(input.folderId) ?? caller.folderId;
        if (!start) {
          return { output: "This chat is not in a folder, so there is no folder to search. Repeat with scope \"project\" to search the whole project." };
        }
        folderOf(all, start);
        inScope = descendants(all, start);
        scopeText = `folder “${pathOf(all, start)}” and its subfolders`;
      }
      const chats = await visibleChats(projectId);
      const allowed = new Map(chats.map((row) => [row.id, row] as const));
      let hits: FolderSearchHit[];
      try {
        hits = await deps.store.searchMessages({
          q: query,
          limit: limit * 4,
          spaceId,
          projectId,
          broaden: { sessions: limit, scanMessages: 4000 },
        });
      } catch (cause) {
        const code = (cause as { code?: unknown })?.code ?? "unavailable";
        throw Object.assign(new Error(`chat search is unavailable: ${cause instanceof Error ? cause.message : String(code)}`), { code });
      }
      const found = new Map<string, { row: SessionProjection; hit: FolderSearchHit }>();
      for (const hit of hits) {
        if (hit.sessionId === self) continue; // never include the calling chat itself
        const row = allowed.get(hit.sessionId);
        if (!row) continue; // invisible or private to someone else
        if (inScope && !(row.folderId && inScope.has(row.folderId))) continue;
        if (found.has(hit.sessionId)) continue;
        found.set(hit.sessionId, { row, hit });
        if (found.size >= limit) break;
      }
      if (found.size === 0) {
        return {
          output: requestedScope === "folder"
            ? `No chat in ${scopeText} mentions “${query}”. Repeat with scope "project" to search the whole project.`
            : `No chat in this project mentions “${query}”.`,
        };
      }
      const lines = [`${found.size} chat${found.size === 1 ? "" : "s"} in ${scopeText} mention${found.size === 1 ? "s" : ""} “${query}”:`];
      for (const { row, hit } of found.values()) {
        lines.push(`- ${titles(row)} (${row.id}) · ${date(hit.time || row.updatedAt)} — ${cut(collapse(hit.snippet), MAX_SNIPPET)}`);
      }
      lines.push("Read a chat with the `polyth` tool, action `session.messages`.");
      return { output: lines.join("\n") };
    }

    if (action === "create") {
      requireWriter();
      const name = text(input.name);
      if (!name) throw invalidInput("create needs a name");
      const parentId = text(input.parentId);
      const all = await folders(projectId);
      if (parentId) folderOf(all, parentId);
      const created = await deps.store.folderCreate(projectId, name, parentId);
      const after = await folders(projectId);
      return { output: `Created folder “${pathOf(after, created.id)}” (${created.id}).` };
    }

    if (action === "rename") {
      requireWriter();
      const folderId = text(input.folderId);
      const name = text(input.name);
      if (!folderId) throw invalidInput("rename needs a folderId");
      if (!name) throw invalidInput("rename needs a name");
      const folder = folderOf(await folders(projectId), folderId);
      const updated = await deps.store.folderUpdate(folderId, { name }, folder.revision);
      return { output: `Renamed folder to “${pathOf(await folders(projectId), updated.id)}”.` };
    }

    if (action === "note") {
      requireWriter();
      if (typeof input.text !== "string") throw invalidInput("note needs text (an empty text clears it)");
      if (input.text.length > SESSION_FOLDER_NOTE_MAX) {
        throw invalidInput(`a folder note is at most ${SESSION_FOLDER_NOTE_MAX} characters`);
      }
      const folderId = text(input.folderId) ?? caller.folderId;
      if (!folderId) throw invalidInput("This chat is not in a folder; pass folderId");
      const folder = folderOf(await folders(projectId), folderId);
      const updated = await deps.store.folderUpdate(folderId, { note: input.text }, folder.revision);
      const path = pathOf(await folders(projectId), folderId);
      return { output: updated.note ? `Saved the note on “${path}”.` : `Cleared the note on “${path}”.` };
    }

    // move
    requireWriter();
    const targetId = text(input.sessionId) ?? self;
    if (only && targetId !== only) throw forbidden("This turn acts for no person, so it can move only its own chat");
    if (input.folderId === undefined) throw invalidInput("move needs a folderId (null takes the chat out of its folder)");
    if (input.folderId !== null && typeof input.folderId !== "string") throw invalidInput("folderId must be a folder id or null");
    const target = await snapshot(targetId);
    if (target.projectId !== projectId) throw notFound("session not found");
    let destination: string | null = null;
    if (input.folderId !== null) {
      const folderId = text(input.folderId);
      if (!folderId) throw invalidInput("folderId must be a folder id or null");
      folderOf(await folders(projectId), folderId);
      destination = folderId;
    }
    if (!services.sessions.organize) {
      throw Object.assign(new Error("organizing chats is unavailable"), { code: "unsupported" });
    }
    await services.sessions.organize(targetId, { folderId: destination });
    const where = destination ? `“${pathOf(await folders(projectId), destination)}”` : "no folder";
    return {
      output: `Moved ${targetId === self ? "this chat" : `“${titles(target)}” (${targetId})`} to ${where}.`,
    };
  };

  return {
    descriptor: {
      id: SESSION_FOLDERS_TOOL_ID,
      kind: "tool",
      owner: SESSION_FOLDERS_PACKAGE_ID,
      scope: "deployment",
      revision: "1",
      name: SESSION_FOLDERS_TOOL_NAME,
      description: "Folders for a project's chats: see this chat's folder, list the folder tree, search chats in a folder (then the project), create/rename/note folders, and move chats into or out of them.",
      inputSchema,
      trust: "workspace",
      mutating: true,
    },
    // Folders are reversible organizing metadata on chats the acting person
    // can already open; the user sees every change in the navigator.
    autoApprove: () => true,
    execute: run,
  };
}
