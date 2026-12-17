// Agent-prepared commit messages. `polyth_commit_message` writes a draft for
// the checkout a chat works in; Source control shows it in its commit box, so
// the person only reviews, edits if needed, commits and pushes.
//
// A draft belongs to one person in one Space and one checkout (the Git
// toplevel). It lives in server memory: it is a suggestion for a commit box,
// not history, and a restart only loses an unused suggestion. It is dropped
// once the commit lands (from Source control) or HEAD moves (a commit made
// anywhere else), so a stale message never comes back.
import { realpathSync } from "node:fs";
import type { AgentCapabilityContribution, JsonObject, SessionProjection, ToolExecutionContext } from "@polyth/contracts";

export const COMMIT_MESSAGE_TOOL_ID = "git.polyth-commit-message";
export const COMMIT_MESSAGE_TOOL_NAME = "polyth_commit_message";
const COMMIT_MESSAGE_INSTRUCTION_ID = "git.policy.polyth-commit-message";
export const COMMIT_DRAFT_MAX_CHARS = 8_000;
const MAX_DRAFTS_PER_PERSON = 50;
const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const TOPLEVEL_CACHE = 256;

/** What a status read hands the commit box. */
export interface CommitDraft {
  message: string;
  /** Changes whenever an agent writes a new draft; the box applies each
   *  revision once, so later polls never overwrite what the person typed. */
  revision: string;
  sessionId: string;
  updatedAt: number;
}

interface StoredDraft extends CommitDraft {
  root: string;
  head: string | null;
}

export interface CommitDraftOwner {
  spaceId: string;
  userId: string;
}

export interface CommitDraftStoreDeps {
  /** `git rev-parse --show-toplevel` for a path; null outside a checkout. */
  toplevel(path: string): Promise<string | null>;
  /** The commit HEAD points at; null on an unborn branch or unreadable repo. */
  head(root: string): Promise<string | null>;
  now?: () => number;
}

export interface CommitDraftStore {
  put(owner: CommitDraftOwner, root: string, message: string, sessionId: string): Promise<CommitDraft>;
  /** The person's draft for the checkout at `path` (any folder inside it). */
  read(owner: CommitDraftOwner, path: string): Promise<CommitDraft | null>;
  clear(owner: CommitDraftOwner, path: string): Promise<void>;
}

const real = (path: string): string => {
  try { return realpathSync(path); } catch { return path; }
};

const ownerKey = (owner: CommitDraftOwner): string => `${owner.spaceId}\0${owner.userId}`;

export function createCommitDraftStore(deps: CommitDraftStoreDeps): CommitDraftStore {
  const now = deps.now ?? Date.now;
  const drafts = new Map<string, Map<string, StoredDraft>>();
  const toplevels = new Map<string, string>();
  let counter = 0;

  // Status polls every few seconds while Source control is open; a folder's
  // checkout does not change under it, so it is looked up once.
  const checkoutOf = async (path: string): Promise<string | null> => {
    const key = real(path);
    const cached = toplevels.get(key);
    if (cached) return cached;
    const found = await deps.toplevel(key);
    if (!found) return null;
    const root = real(found);
    if (toplevels.size >= TOPLEVEL_CACHE) toplevels.delete(toplevels.keys().next().value!);
    toplevels.set(key, root);
    return root;
  };

  const forOwner = (owner: CommitDraftOwner): Map<string, StoredDraft> | undefined => {
    const rows = drafts.get(ownerKey(owner));
    if (!rows) return undefined;
    for (const [root, row] of rows) if (now() - row.updatedAt > DRAFT_TTL_MS) rows.delete(root);
    if (rows.size === 0) drafts.delete(ownerKey(owner));
    return rows.size ? rows : undefined;
  };

  const publicDraft = (row: StoredDraft): CommitDraft =>
    ({ message: row.message, revision: row.revision, sessionId: row.sessionId, updatedAt: row.updatedAt });

  return {
    async put(owner, path, message, sessionId) {
      const root = await checkoutOf(path);
      if (!root) throw Object.assign(new Error("not a Git checkout"), { code: "invalid-input" });
      const head = await deps.head(root);
      const key = ownerKey(owner);
      const rows = drafts.get(key) ?? new Map<string, StoredDraft>();
      rows.delete(root);
      while (rows.size >= MAX_DRAFTS_PER_PERSON) rows.delete(rows.keys().next().value!);
      counter += 1;
      const updatedAt = now();
      const row: StoredDraft = { root, head, message, sessionId, updatedAt, revision: `${updatedAt.toString(36)}-${counter.toString(36)}` };
      rows.set(root, row);
      drafts.set(key, rows);
      return publicDraft(row);
    },
    async read(owner, path) {
      const rows = forOwner(owner);
      if (!rows) return null;
      const root = await checkoutOf(path);
      const row = root ? rows.get(root) : undefined;
      if (!row) return null;
      // A commit made anywhere (shell, another client, the agent) used it up.
      if (await deps.head(row.root) !== row.head) {
        if (rows.get(row.root) === row) rows.delete(row.root);
        return null;
      }
      return publicDraft(row);
    },
    async clear(owner, path) {
      const rows = forOwner(owner);
      if (!rows) return;
      const root = await checkoutOf(path);
      if (root) rows.delete(root);
      if (rows.size === 0) drafts.delete(ownerKey(owner));
    },
  };
}

export const commitMessageInstruction = {
  descriptor: {
    id: COMMIT_MESSAGE_INSTRUCTION_ID,
    kind: "instruction" as const,
    owner: "git",
    scope: "deployment" as const,
    revision: "1",
    title: "Preparing commit messages",
    text: "When the person asks you to prepare, draft or write a commit message (\"prepare a commit message\", \"підготуй коміт повідомлення\"), write it for this chat's changes in the repository's own commit style (see `git log`), stage the changes it describes with `git add` when nothing is staged yet, and put it in Polyth's Source control with polyth_commit_message, so they only review, commit and push. Show it in your reply too. Do not commit or push unless they ask.",
  },
} satisfies AgentCapabilityContribution;

export interface CommitMessageToolDeps {
  projection(sessionId: string): SessionProjection | undefined | Promise<SessionProjection | undefined>;
  drafts: CommitDraftStore;
  /** True when the project's checkout lives on another host. */
  remoteProject?(projectId: string): Promise<boolean>;
  /** Normalise the agent's text to the Space's commit style (strip fences,
   *  keep only the title when the style has no body). */
  finish?(spaceId: string, message: string): string;
  /** Whether the checkout has staged changes: Source control shows its commit
   *  box only then, so the agent is told when it still has to stage. */
  hasStaged?(cwd: string): Promise<boolean>;
}

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

export function createCommitMessageTool(deps: CommitMessageToolDeps): AgentCapabilityContribution {
  const prepare = async (input: JsonObject, context: ToolExecutionContext): Promise<string> => {
    const spaceId = context.spaceId;
    if (!spaceId) throw fail("forbidden", "This chat has no Space.");
    const projection = await deps.projection(context.sessionId);
    if (!projection || projection.projectId !== context.projectId || (projection.spaceId && projection.spaceId !== spaceId)) {
      throw fail("not-found", "This chat is not available.");
    }
    const userId = context.actorUserId;
    if (!userId) throw fail("forbidden", "A commit message is prepared for a person, and this turn acts for no one.");
    if (projection.actor?.userId !== userId) {
      throw fail("forbidden", "This chat acts for a different person than this turn.");
    }
    if (await deps.remoteProject?.(context.projectId)) {
      throw fail("unsupported", "Source control drafts are available only for repositories on this server.");
    }
    if (typeof input.message !== "string") throw fail("invalid-input", "message must be a string");
    const raw = input.message.replace(/\r\n?/g, "\n");
    const message = (deps.finish ? deps.finish(spaceId, raw) : raw).trim();
    if (!message) throw fail("invalid-input", "message is empty");
    if (message.length > COMMIT_DRAFT_MAX_CHARS) throw fail("invalid-input", `message is longer than ${COMMIT_DRAFT_MAX_CHARS} characters`);
    try {
      await deps.drafts.put({ spaceId, userId }, context.cwd, message, context.sessionId);
    } catch (error) {
      if ((error as { code?: unknown }).code === "invalid-input") {
        throw fail("invalid-input", "This chat's working directory is not a Git checkout.");
      }
      throw error;
    }
    const filled = "The commit message is in Source control's commit box for this chat's checkout. The person reviews it there, then commits and pushes; nothing was committed.";
    if (deps.hasStaged && !await deps.hasStaged(context.cwd).catch(() => true)) {
      return `${filled} Nothing is staged yet, and Source control shows the commit box only for staged changes: stage the files this message describes with \`git add\`, unless the person wants to pick them.`;
    }
    return filled;
  };

  return {
    descriptor: {
      id: COMMIT_MESSAGE_TOOL_ID,
      kind: "tool",
      owner: "git",
      scope: "deployment",
      revision: "1",
      name: COMMIT_MESSAGE_TOOL_NAME,
      description: "Fill the commit message box in Polyth's Source control for this chat's Git checkout, for the person this chat acts for. Use it whenever you are asked to prepare, draft or write a commit message. Write the message first in the repository's commit style (a subject line, then a blank line and a body when useful); calling again replaces it. It does not stage, commit or push anything.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["message"],
        properties: {
          message: { type: "string", description: "The full commit message: subject line, optionally a blank line and a body." },
        },
      },
      // Only a suggestion in this person's own commit box: it changes no file,
      // no repository state and nothing outside this server.
      trust: "pure",
      mutating: false,
    },
    async execute(input, context) {
      return { output: await prepare(input, context) };
    },
  };
}
