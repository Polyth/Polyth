// An agent's own layer of the project memory. The memory package is optional
// and is not a dependency: its service is looked up by name and described here
// only as far as it is used.
//
// Every call answers `undefined` when this agent has no memory to use now (an
// agent several people see, no memory package, memory turned off in the
// project, a store that failed). Callers then do what they did without one; no
// run fails because of memory.
//
// Secrets are taken out here, so no caller can forget to.
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { atomicWriteSync } from "@polyth/plugins";
import { redactContinuity } from "@polyth/session";
import { keepsCells } from "./agentLibrarian.ts";
import { clip } from "./agentPrompt.ts";
import type { ScheduleTask } from "./index.ts";

type AgentLayer = { layer: "agent"; agentId: string };
type Lifecycle = "candidate" | "active" | "archived" | "superseded" | "forgotten";

interface StoredListItem { id: string; revision: number; tags: string[]; lifecycle: Lifecycle }
interface StoredRecord extends StoredListItem { title: string; body: string; aliases: string[]; updatedAt: number }

/** The part of the memory package's store that is used (packages/memory/src/store.ts). */
export interface AgentMemoryStore {
  getPolicy(scope: unknown): { mode: "auto" | "read-only" | "off" };
  list(scope: unknown, query: { q?: string; limit?: number }): { items: StoredListItem[] };
  search(scope: unknown, query: {
    q: string; limit?: number; accept?: (record: StoredRecord) => boolean; fill?: { limit: number; take: (record: StoredRecord) => boolean };
  }): { items: StoredListItem[] };
  get(scope: unknown, id: string): StoredRecord | undefined;
  shortId(scope: unknown, id: string): string;
  create(scope: unknown, input: {
    projectId: string; title: string; body: string; category: "observation"; evidence: "inferred";
    tags: string[]; aliases: string[]; sources: { kind: "session"; sessionId: string }[];
    lifecycle: "active" | "candidate"; idempotencyKey: string; requestFingerprint: string;
  }, options: { placement: AgentLayer; authoredBy: { kind: "agent"; agentId: string; sessionId?: string } }): { status: string; message?: string };
  update(scope: unknown, input: {
    id: string; projectId: string; expectedRevision: number;
    patch: { title: string; body: string; tags: string[]; aliases: string[] };
  }, actor: "agent"): { status: string };
}

export interface AgentMemoryService {
  agentAccess(space: unknown, projectId: string, agentId: string): Promise<{ store: AgentMemoryStore; scope: { projectId: string } }>;
  eraseAgent(space: unknown, projectId: string, agentId: string): Promise<number>;
}

export interface AgentRecordInput {
  /** The same key with the same words is written once. */
  key: string;
  title: string;
  body: string;
  tags: string[];
  aliases?: string[];
  /** Only active records are recalled; a candidate waits for the person. */
  lifecycle: "active" | "candidate";
  /** The session it comes from: kept as its source and as a `cell:` tag. */
  sessionId?: string;
}

export interface AgentRecalled {
  id: string;
  revision: number;
  title: string;
  body: string;
  at: number;
  kind: "fact" | "episode" | "thread";
  /** A thread that needs nothing more. */
  closed?: boolean;
  /** The short id it is shown by (`find` and `get`). */
  handle?: string;
}

export interface RecallLimits {
  records: number;
  /** UTF-8 bytes of the records' bodies together. */
  bytes: number;
  /** `recallKey` of each record the session already has. */
  shown?: ReadonlySet<string>;
  /** The session the records go into, when it still holds its own words: what
   *  was kept from it is left out. */
  sessionId?: string;
  /** Sessions whose summary and threads are left out: the prompt or the
   *  session itself tells of them. Their facts are not, as no summary repeats
   *  them all. */
  toldOf?: readonly string[];
  /** All its facts too, whether or not they bear on the words, within this
   *  many characters: those that do, then the newest. They do not count
   *  towards `records` and `bytes`. Agents keep whole lists as facts (dates,
   *  prices to watch), and one that wakes on a schedule has no words to
   *  search by. */
  factChars?: number;
}

export interface AgentMemory {
  /** The agent may have a memory: one owner, and the package is there. */
  serves(task: ScheduleTask): boolean;
  /** Which records, by index, were not kept: `refused` were forgotten by the
   *  person and must not be kept elsewhere either, `failed` may be. */
  save(task: ScheduleTask, records: AgentRecordInput[]): Promise<{ refused: number[]; failed: number[] } | undefined>;
  /** Write the one record `key` names, or bring it up to date. True when
   *  nothing is left to do, which includes a record the person forgot, archived
   *  or edited: theirs stands. False when it failed and may be tried again. */
  upsert(task: ScheduleTask, key: string, record: Omit<AgentRecordInput, "key">): Promise<boolean | undefined>;
  /** Active records that bear on `intent`, the best first; empty when none does. */
  recall(task: ScheduleTask, intent: string, limits: RecallLimits): Promise<AgentRecalled[] | undefined>;
  /** Active records of every kind that bear on `q`, the best first, at most 8. */
  find(task: ScheduleTask, q: string, limit: number): Promise<AgentRecalled[] | undefined>;
  /** One active record of the agent's layer, by id or short id. */
  get(task: ScheduleTask, id: string): Promise<(AgentRecalled & { tags: string[] }) | undefined>;
  /** Delete all this agent keeps, whether or not it may use memory now; it
   *  writes no more. Throws when that failed: it stays listed for
   *  `retryErases`. */
  erase(task: ScheduleTask): Promise<void>;
  /** Do the erases that failed in these Spaces. Never throws. */
  retryErases(spaceIds: Iterable<string>): Promise<void>;
}

/** What removing these agents, or their owner's account, takes with it. Every
 *  one is tried; throws when any erase failed. */
export async function eraseAgents(
  tasks: readonly ScheduleTask[], memory: Pick<AgentMemory, "erase">, forgetCells: (task: ScheduleTask) => void,
): Promise<void> {
  const results = await Promise.allSettled(tasks.map(async (task) => {
    const erased = memory.erase(task);
    try { forgetCells(task); } finally { await erased; }
  }));
  const failed = results.filter((result) => result.status === "rejected").length;
  if (failed) throw new Error(`${failed} agent(s) could not be erased yet`);
}

export interface AgentMemoryDeps {
  service(): AgentMemoryService | undefined;
  /** The Space whose document holds the agent; undefined for one outside any Space. */
  spaceOf(task: ScheduleTask): unknown;
  /** Where a Space's pending erases are kept: ids only, in its own storage.
   *  Absent: one that fails is not kept over a restart. */
  erasures?(spaceId: string): string;
}

interface Erasure { agentId: string; projectId: string }

const TITLE_LIMIT = 80;
const ALIASES = 12;
/** Facts looked at for a new session; its characters run out first as a rule. */
const FACTS_LIMIT = 200;
const FIND_LIMIT = 8;
const ALIAS_CHARS = 80;
/** A record cut shorter than this says nothing, so it is left out instead. */
const LEAST_BYTES = 120;

export const recallKey = (record: Pick<AgentRecalled, "id" | "revision">): string => `${record.id}@${record.revision}`;
const cellTag = (sessionId: string): string => `cell:${sessionId}`;
const keyTag = (key: string): string => `key:${key}`;
const tagsOf = (record: Pick<AgentRecordInput, "tags" | "sessionId">, ...more: string[]): string[] =>
  [...record.tags, ...(record.sessionId ? [cellTag(record.sessionId)] : []), ...more];

const cleaned = (text: string): string => redactContinuity(text).trim();
/** As the store keeps them, so the same ones compare equal. */
const aliasesOf = (record: Pick<AgentRecordInput, "aliases">): string[] =>
  [...new Set((record.aliases ?? []).map((alias) => cleaned(alias).slice(0, ALIAS_CHARS).trim()).filter(Boolean))].slice(0, ALIASES);
const hash = (...parts: string[]): string => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);

/** As much of the text as fits, whole characters only. */
const cutBytes = (text: string, max: number): string => {
  if (Buffer.byteLength(text) <= max) return text;
  let out = "";
  let size = Buffer.byteLength("…");
  for (const char of text) {
    size += Buffer.byteLength(char);
    if (size > max) break;
    out += char;
  }
  return `${out.trimEnd()}…`;
};

const kindOf = (tags: readonly string[]): AgentRecalled["kind"] =>
  tags.includes("kind:episode") ? "episode" : tags.includes("kind:thread") ? "thread" : "fact";

export function createAgentMemory(deps: AgentMemoryDeps): AgentMemory {
  let warned = false;
  /** Says that memory failed, once, and never what was being written. */
  const warn = (error: unknown): void => {
    if (warned) return;
    warned = true;
    const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
    console.warn("[schedule] agent memory is not available:", String(code ?? name ?? "unknown error"));
  };

  const serves = (task: ScheduleTask): boolean =>
    keepsCells(task) && Boolean(task.projectId) && deps.service() !== undefined;

  /** Agents erased since the start: a late report must not bring them back. */
  const gone = new Set<string>();
  /** Those whose erase failed. */
  const unerased = new Set<string>();

  const pending = (spaceId: string): Erasure[] => {
    const file = deps.erasures?.(spaceId);
    if (!file) return [];
    try { return JSON.parse(readFileSync(file, "utf8")) as Erasure[]; }
    catch (error) {
      // An unreadable list is left where it is, not written over.
      if ((error as { code?: unknown }).code === "ENOENT") return [];
      throw error;
    }
  };
  /** Lists or unlists one erase. */
  const listErasure = (spaceId: string, item: Erasure, waiting: boolean): void => {
    const file = deps.erasures?.(spaceId);
    if (!file) return;
    try {
      const next = pending(spaceId).filter((other) => other.agentId !== item.agentId);
      if (waiting) next.push(item);
      if (next.length) atomicWriteSync(file, JSON.stringify(next));
      else rmSync(file, { force: true });
    } catch (error) {
      console.warn("[schedule] the list of memories to erase could not be written:", String((error as { code?: unknown }).code ?? "unknown error"));
    }
  };
  const eraseNow = async (spaceId: string, item: Erasure): Promise<void> => {
    gone.add(item.agentId);
    try {
      const space = deps.spaceOf({ spaceId } as ScheduleTask);
      const service = deps.service();
      if (!space || !service) throw Object.assign(new Error("memory is not available"), { code: "unavailable" });
      await service.eraseAgent(space, item.projectId, item.agentId);
    } catch (error) {
      const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
      // Tried every minute until it works, and told of once.
      if (!unerased.has(item.agentId)) console.warn("[schedule] an agent's memory is not erased yet:", String(code ?? name ?? "unknown error"));
      unerased.add(item.agentId);
      throw error;
    }
    listErasure(spaceId, item, false);
  };

  /** The agent's own layer, looked up anew each time: never another agent's,
   *  and never one from before memory was turned off. */
  const open = async (task: ScheduleTask, writing: boolean) => {
    if (!serves(task) || gone.has(task.id)) return undefined;
    const space = deps.spaceOf(task);
    if (!space) return undefined;
    const access = await deps.service()!.agentAccess(space, task.projectId, task.id);
    const { mode } = access.store.getPolicy(access.scope);
    return (writing ? mode === "auto" : mode !== "off") ? access : undefined;
  };
  type Access = NonNullable<Awaited<ReturnType<typeof open>>>;

  const create = ({ store, scope }: Access, task: ScheduleTask, record: AgentRecordInput): "kept" | "refused" => {
    const body = cleaned(record.body);
    // Erased while this write was on its way.
    if (!body || gone.has(task.id)) return "kept";
    const title = clip(cleaned(record.title).replace(/\s+/g, " ") || body.replace(/\s+/g, " "), TITLE_LIMIT);
    const words = hash(title, body, record.lifecycle);
    const receipt = store.create(scope, {
      projectId: scope.projectId, title, body, category: "observation", evidence: "inferred",
      tags: tagsOf(record), aliases: aliasesOf(record),
      sources: record.sessionId ? [{ kind: "session", sessionId: record.sessionId }] : [],
      lifecycle: record.lifecycle,
      // The words are part of the key: a report read again may say it otherwise.
      idempotencyKey: `${record.key}:${words}`, requestFingerprint: words,
    }, {
      placement: { layer: "agent", agentId: task.id },
      authoredBy: { kind: "agent", agentId: task.id, ...(record.sessionId ? { sessionId: record.sessionId } : {}) },
    });
    if (receipt.status === "denied" && receipt.message === "forgotten") return "refused";
    if (receipt.status !== "committed" && receipt.status !== "duplicate") throw Object.assign(new Error("not kept"), { code: receipt.status });
    return "kept";
  };

  /** A whole record as `find` and `get` answer with it. */
  const whole = ({ store, scope }: Access, id: string): (AgentRecalled & { tags: string[] }) | undefined => {
    const record = store.get(scope, id);
    if (!record || record.lifecycle !== "active") return undefined;
    const kind = kindOf(record.tags);
    return {
      id: record.id, revision: record.revision, title: record.title, body: cleaned(record.body), at: record.updatedAt, kind,
      handle: store.shortId(scope, record.id), tags: record.tags,
      ...(kind === "thread" && record.tags.includes("closed") ? { closed: true } : {}),
    };
  };

  return {
    serves,

    async erase(task) {
      gone.add(task.id);
      // Outside a Space, or with no project, nothing was ever kept.
      if (!task.spaceId || !task.projectId) return;
      const item = { agentId: task.id, projectId: task.projectId };
      // Listed first, so a stop in the middle loses nothing.
      listErasure(task.spaceId, item, true);
      await eraseNow(task.spaceId, item);
    },

    async retryErases(spaceIds) {
      for (const spaceId of spaceIds) {
        try {
          for (const item of pending(spaceId)) await eraseNow(spaceId, item).catch(() => undefined);
        } catch (error) {
          console.warn("[schedule] the list of memories to erase could not be read:", String((error as { code?: unknown }).code ?? "unknown error"));
        }
      }
    },

    async save(task, records) {
      try {
        const access = await open(task, true);
        if (!access) return undefined;
        const refused: number[] = [];
        const failed: number[] = [];
        for (const [index, record] of records.entries()) {
          try {
            if (create(access, task, record) === "refused") refused.push(index);
          } catch (error) {
            warn(error);
            failed.push(index);
          }
        }
        return { refused, failed };
      } catch (error) {
        warn(error);
        return undefined;
      }
    },

    async upsert(task, key, record) {
      try {
        const access = await open(task, true);
        if (!access) return undefined;
        const { store, scope } = access;
        const tag = keyTag(key);
        // Forgotten records are listed too, so one the person forgot is found
        // here and not written anew in other words.
        const known = store.list(scope, { q: tag, limit: 200 }).items.filter((item) => item.tags.includes(tag));
        if (!known.length) {
          create(access, task, { ...record, tags: [...record.tags, tag], key });
          return true;
        }
        const current = known.find((item) => item.lifecycle === "active" || item.lifecycle === "candidate");
        const stored = current && store.get(scope, current.id) as (StoredRecord & { userLocked?: boolean }) | undefined;
        if (!stored || stored.userLocked) return true;
        const body = cleaned(record.body);
        const title = clip(cleaned(record.title).replace(/\s+/g, " ") || body.replace(/\s+/g, " "), TITLE_LIMIT);
        const tags = tagsOf({ ...record, tags: [...record.tags, tag] });
        const aliases = aliasesOf(record);
        // A new revision is shown to the agent again, so the same words make none.
        if (!body || gone.has(task.id) || JSON.stringify([stored.title, stored.body, stored.tags, stored.aliases]) === JSON.stringify([title, body, tags, aliases])) return true;
        store.update(scope, { id: stored.id, projectId: scope.projectId, expectedRevision: stored.revision, patch: { title, body, tags, aliases } }, "agent");
        return true;
      } catch (error) {
        warn(error);
        return false;
      }
    },

    async recall(task, intent, limits) {
      try {
        const q = intent.trim();
        const access = await open(task, false);
        if (!access) return undefined;
        const { store, scope } = access;
        const own = limits.sessionId ? cellTag(limits.sessionId) : undefined;
        const told = new Set((limits.toldOf ?? []).map(cellTag));
        const accept = (record: StoredListItem): boolean =>
          !limits.shown?.has(recallKey(record)) && !(own && record.tags.includes(own))
          && !(kindOf(record.tags) !== "fact" && record.tags.some((tag) => told.has(tag)));
        const isFact = (record: StoredListItem): boolean => kindOf(record.tags) === "fact";
        // Apart, so a long list of facts leaves the summaries their places.
        const found = limits.factChars ? [
          ...store.search(scope, { q, accept: (record) => isFact(record) && accept(record), fill: { limit: FACTS_LIMIT, take: isFact } }).items,
          ...store.search(scope, { q, limit: limits.records, accept: (record) => !isFact(record) && accept(record) }).items,
        ] : store.search(scope, { q, limit: limits.records, accept }).items;
        const recalled: AgentRecalled[] = [];
        let left = limits.bytes;
        let factsLeft = limits.factChars ?? 0;
        for (const { id } of found) {
          const record = store.get(scope, id);
          if (!record || record.lifecycle !== "active") continue;
          const kind = kindOf(record.tags);
          let body = cleaned(record.body);
          if (limits.factChars && kind === "fact") {
            // Half an item of a list misleads: a fact comes whole or not at all.
            if (body.length > factsLeft) continue;
            factsLeft -= body.length;
          } else {
            if (left < LEAST_BYTES) continue;
            body = cutBytes(body, left);
            left -= Buffer.byteLength(body);
          }
          recalled.push({
            id: record.id, revision: record.revision, title: record.title, body, at: record.updatedAt, kind,
            ...(kind === "thread" && record.tags.includes("closed") ? { closed: true } : {}),
          });
        }
        return recalled;
      } catch (error) {
        warn(error);
        return undefined;
      }
    },

    async find(task, q, limit) {
      try {
        const access = await open(task, false);
        if (!access) return undefined;
        if (!q.trim()) return [];
        const { store, scope } = access;
        const most = Math.max(1, Math.min(limit, FIND_LIMIT));
        return store.search(scope, { q: q.trim(), limit: most, accept: (record) => record.lifecycle === "active" }).items
          .flatMap(({ id }) => {
            const found = whole(access, id);
            if (!found) return [];
            const { tags: _tags, ...record } = found;
            return [record];
          }).slice(0, most);
      } catch (error) {
        warn(error);
        return undefined;
      }
    },

    async get(task, id) {
      try {
        const access = await open(task, false);
        return access && whole(access, id);
      } catch (error) {
        warn(error);
        return undefined;
      }
    },
  };
}
