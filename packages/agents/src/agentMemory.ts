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
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteSync } from "@polyth/plugins";
import { redactContinuity } from "@polyth/session";
import type { AgentMemoryItemDto, AgentMemoryUnavailableDto } from "@polyth/session/web-api";
import { keepsCells } from "./agentLibrarian.ts";
import { sourceName } from "./agentConsolidate.ts";
import { clip } from "./agentPrompt.ts";
import type { ScheduleTask } from "./index.ts";

type AgentLayer = { layer: "agent"; agentId: string };
type Lifecycle = "candidate" | "active" | "archived" | "superseded" | "forgotten";

interface StoredListItem { id: string; revision: number; tags: string[]; lifecycle: Lifecycle }
interface StoredRecord extends StoredListItem { title: string; body: string; aliases: string[]; updatedAt: number; pinned?: boolean; userLocked?: boolean; approvedBy?: { userId: string } }

/** The part of the memory package's store that is used. Without that package
 *  an agent keeps its notebook alone. */
export interface AgentMemoryStore {
  getPolicy(scope: unknown): { mode: "auto" | "read-only" | "off" };
  list(scope: unknown, query: { q?: string; lifecycle?: Lifecycle; limit?: number; offset?: number }): { items: StoredListItem[] };
  search(scope: unknown, query: {
    q: string; limit?: number; accept?: (record: StoredRecord) => boolean; fill?: { limit: number; take: (record: StoredRecord) => boolean };
  }): { items: StoredListItem[] };
  get(scope: unknown, id: string): StoredRecord | undefined;
  shortId(scope: unknown, id: string): string;
  create(scope: unknown, input: {
    projectId: string; title: string; body: string; category: "observation"; evidence: "inferred" | "user-stated";
    tags: string[]; aliases: string[]; sources: { kind: "session"; sessionId: string }[];
    lifecycle: "active" | "candidate"; userLocked?: boolean; idempotencyKey: string; requestFingerprint: string;
  }, options: {
    placement: AgentLayer; approver?: { userId: string };
    authoredBy: { kind: "agent"; agentId: string; sessionId?: string } | { kind: "person"; userId: string };
  }): { status: string; message?: string; memoryId?: string };
  update(scope: unknown, input: {
    id: string; projectId: string; expectedRevision: number;
    patch: { title?: string; body?: string; tags?: string[]; aliases?: string[]; pinned?: boolean };
  }, actor: "agent" | "user"): { status: string };
  /** The person's: a record made active takes them as its approver. */
  review(scope: unknown, id: string, expectedRevision: number, lifecycle: "active", approver: { userId: string }): { status: string };
  /** Folds one of the agent's records away or brings it back, without locking it. */
  standing(scope: unknown, id: string, expectedRevision: number, lifecycle: "active" | "superseded"): { status: string };
  /** The person's own: no agent path leads here. */
  forget(scope: unknown, input: { id: string; projectId: string; expectedRevision: number }): { status: string };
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
  /** From `find` and `get`: the conversation it was kept from, or, for a
   *  monthly summary, its month and `sourceName` of each conversation in it. */
  sessionId?: string;
  month?: string;
  sources?: string[];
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
  /** Conversations the person forgot: nothing of them is given, also when
   *  forgetting them did not finish. */
  forgotten?: ReadonlySet<string>;
}

/** Whether a record is of a forgotten conversation, or a month that holds one. */
export function ofForgotten(forgotten: ReadonlySet<string>): (record: Pick<AgentRecalled, "sessionId" | "sources">) => boolean {
  const names = new Set([...forgotten].map(sourceName));
  return ({ sessionId, sources }) =>
    (sessionId !== undefined && forgotten.has(sessionId)) || !!sources?.some((name) => names.has(name));
}

/** What an unfinished forget keeps of itself: the monthly records that were
 *  active when it began, which it makes again. */
export interface ForgetPlan {
  began: readonly string[];
  /** False when it could not be kept; the forget then stops. */
  note(monthIds: string[]): boolean;
}

/** An agent's memory, open: what it holds is told at once. */
export interface AgentMemoryReader {
  /** As `AgentMemory.recall`. Undefined also when the memory was turned off or
   *  erased since it was opened. */
  recall(intent: string, limits: RecallLimits): AgentRecalled[] | undefined;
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
  /** Summaries of whole conversations that may be folded into a monthly one:
   *  active, neither pinned nor edited by the person. */
  episodes(task: ScheduleTask): Promise<AgentEpisode[] | undefined>;
  /** The monthly records, in any standing. */
  months(task: ScheduleTask): Promise<AgentMonth[] | undefined>;
  /** Write the monthly record `key` names. True only once it can be read back
   *  and names every one of `sessionIds`. */
  writeMonth(task: ScheduleTask, key: string, record: {
    month: string; body: string; aliases: string[]; sessionIds: string[];
  }): Promise<boolean>;
  /** For the person: forget every record kept from a conversation and every
   *  monthly record that holds it, and bring back the other summaries those
   *  stood for. Also with memory turned off. Undefined when it failed. */
  forgetCell(task: ScheduleTask, sessionId: string, plan?: ForgetPlan): Promise<{
    records: number; rebuild: { month: string; items: AgentEpisode[] }[];
  } | undefined>;
  /** Mark the summary of a conversation whose text is deleted. False when
   *  that is to be tried again. */
  sourceDeleted(task: ScheduleTask, sessionId: string): Promise<boolean>;
  /** Take a record that another now stands for out of recall. */
  retire(task: ScheduleTask, id: string, revision: number): Promise<boolean>;
  /** Open the agent's memory for a run. A run begins this when it starts and
   *  recalls with it right before it sends, without waiting for one that is
   *  still being opened. Undefined when it may not be read; never rejects. */
  reader(task: ScheduleTask): Promise<AgentMemoryReader | undefined>;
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
  /** The mark left when this agent's memory was erased because its owner's
   *  account was removed; `erased` while it still acts for that person. */
  mark(task: ScheduleTask): { erased: boolean; at: number } | undefined;
  /** Keep that mark over restarts. Throws when it was not written. */
  markOwnerRemoved(task: ScheduleTask): void;
  /** The agent is gone, and its id with it. */
  dropMark(task: ScheduleTask): void;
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

/** As `eraseAgents`, for the agents of a removed account: they also stay
 *  without memory after a restart, for as long as they act for that person. */
export async function eraseForAccount(
  tasks: readonly ScheduleTask[], memory: Pick<AgentMemory, "erase" | "markOwnerRemoved">, forgetCells: (task: ScheduleTask) => void,
): Promise<void> {
  let unmarked = 0;
  // Marked first, so a stop in the middle leaves nothing to write them again.
  for (const task of tasks) {
    try { memory.markOwnerRemoved(task); } catch { unmarked += 1; }
  }
  await eraseAgents(tasks, memory, forgetCells);
  if (unmarked) throw new Error(`${unmarked} agent(s) could not be marked as erased`);
}

export interface AgentEpisode {
  id: string; revision: number; sessionId: string; body: string;
  /** Monthly records of its conversation written before it: those do not stand for it. */
  after?: number;
}
export interface AgentMonth {
  key: string;
  id: string;
  revision: number;
  month: string;
  active: boolean;
  /** `sourceName` of each conversation it holds. */
  sources: string[];
}

export interface AgentItemQuery {
  kind?: AgentMemoryItemDto["kind"];
  /** Those waiting for the owner, instead of the active ones. */
  review: boolean;
  q: string;
  offset: number;
  limit: number;
  /** Conversations the person forgot: their records are not shown. */
  forgotten?: ReadonlySet<string>;
}

export const AGENT_MEMORY_ACTIONS = ["pin", "unpin", "edit", "forget", "accept", "reject", "close-thread"] as const;
export interface AgentItemAction {
  action: typeof AGENT_MEMORY_ACTIONS[number];
  expectedRevision: number;
  title?: string;
  body?: string;
}
/** Why an owner's write did nothing. `forgotten`: the store refuses those words. */
export type AgentWriteRefusal = AgentMemoryUnavailableDto | "not-found" | "conflict" | "invalid" | "forgotten" | "failed";

/** What a conversation left, as its owner may still be shown it. */
export type SegmentTexts = (cell: {
  sessionId: string; capsule?: string; digest?: { threads: readonly { text: string }[] };
}) => { summary?: string; threads: string[]; sourceDeleted?: true };

/** What the owner's routes use. The caller has checked who asks; `undefined`
 *  means it failed or there is no memory to read now. */
export interface AgentMemoryOwner {
  state(task: ScheduleTask): Promise<"ready" | AgentMemoryUnavailableDto | undefined>;
  counts(task: ScheduleTask, forgotten?: ReadonlySet<string>): Promise<{ facts: number; review: number; threads: number } | undefined>;
  page(task: ScheduleTask, query: AgentItemQuery): Promise<{ items: AgentMemoryItemDto[]; total: number } | undefined>;
  segmentTexts(task: ScheduleTask): Promise<SegmentTexts | undefined>;
  /** `userId` is the person asking, as the gateway knows them. Only forget
   *  works with memory off. */
  act(task: ScheduleTask, id: string, input: AgentItemAction, userId: string, forgotten?: ReadonlySet<string>): Promise<{ item?: AgentMemoryItemDto } | AgentWriteRefusal>;
  /** A fact the person states themselves. */
  add(task: ScheduleTask, input: { title?: string; body: string }, userId: string): Promise<{ item: AgentMemoryItemDto } | AgentWriteRefusal>;
}

export interface AgentMemoryDeps {
  service(): AgentMemoryService | undefined;
  /** The Space whose document holds the agent; undefined for one outside any Space. */
  spaceOf(task: ScheduleTask): unknown;
  /** Where a Space's pending erases are kept: ids only, in its own storage.
   *  Absent: one that fails is not kept over a restart. */
  erasures?(spaceId: string): string;
  now?(): number;
}

/** The tag of a summary that outlived its conversation. */
export const SOURCE_DELETED = "source-deleted";
interface Erasure { agentId: string; projectId: string }
interface Mark { agentId: string; owner: string; at: number }

const TITLE_LIMIT = 80;
const ALIASES = 12;
/** Facts looked at for a new session; its characters run out first as a rule. */
const FACTS_LIMIT = 200;
const FIND_LIMIT = 8;
/** A fact the person writes or corrects. */
const FACT_CHARS = 300;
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
  tags.includes("kind:episode") || tags.includes("kind:summary") ? "episode" : tags.includes("kind:thread") ? "thread" : "fact";

const itemKind = (tags: readonly string[]): AgentMemoryItemDto["kind"] => {
  const kind = kindOf(tags);
  return kind === "episode" ? "summary" : kind;
};
/** As the store compares forgotten words. */
const sameWords = (text: string): string => text.trim().replace(/\s+/g, " ").toLowerCase();

export function createAgentMemory(deps: AgentMemoryDeps): AgentMemory & AgentMemoryOwner {
  let warned = false;
  /** Says that memory failed, once, and never what was being written. */
  const warn = (error: unknown): void => {
    if (warned) return;
    warned = true;
    const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
    console.warn("[schedule] agent memory is not available:", String(code ?? name ?? "unknown error"));
  };

  /** Beside the list of pending erases, in the Space's own storage. */
  const marksFile = (spaceId: string | undefined): string | undefined => {
    const file = spaceId ? deps.erasures?.(spaceId) : undefined;
    return file && join(dirname(file), "agent-memory-erased.json");
  };
  const marks = (file: string): Mark[] => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Mark[] : []);
  const writeMark = (task: ScheduleTask, mark: Mark | undefined): void => {
    const file = marksFile(task.spaceId);
    if (!file) return;
    const all = marks(file);
    const next = all.filter((item) => item.agentId !== task.id);
    if (mark) next.push(mark);
    else if (next.length === all.length) return;
    if (next.length) atomicWriteSync(file, JSON.stringify(next));
    else rmSync(file, { force: true });
  };
  const markOf: AgentMemory["mark"] = (task) => {
    const file = marksFile(task.spaceId);
    if (!file) return undefined;
    try {
      const mark = marks(file).find((item) => item.agentId === task.id);
      return mark && { erased: mark.owner === task.ownerUserId, at: mark.at };
    } catch (error) {
      // What was erased cannot be told, so nothing is kept or read.
      warn(error);
      return { erased: true, at: 0 };
    }
  };

  const serves = (task: ScheduleTask): boolean =>
    keepsCells(task) && Boolean(task.projectId) && deps.service() !== undefined && !markOf(task)?.erased;

  /** Agents erased since the start, with whom they acted for: a late report
   *  must not bring them back. */
  const gone = new Map<string, string | undefined>();
  const erasedNow = (task: ScheduleTask): boolean =>
    gone.has(task.id) && (gone.get(task.id) === undefined || gone.get(task.id) === task.ownerUserId);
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
    if (!gone.has(item.agentId)) {
      const file = marksFile(spaceId);
      let owner: string | undefined;
      try { owner = file ? marks(file).find((mark) => mark.agentId === item.agentId)?.owner : undefined; }
      catch (error) { warn(error); }
      gone.set(item.agentId, owner);
    }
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
    if (!serves(task) || erasedNow(task)) return undefined;
    const space = deps.spaceOf(task);
    if (!space) return undefined;
    const access = await deps.service()!.agentAccess(space, task.projectId, task.id);
    const { mode } = access.store.getPolicy(access.scope);
    // Erased while the layer was being opened.
    if (erasedNow(task)) return undefined;
    return (writing ? mode === "auto" : mode !== "off") ? access : undefined;
  };
  type Access = NonNullable<Awaited<ReturnType<typeof open>>>;

  const recallFrom = (access: Access, task: ScheduleTask, intent: string, limits: RecallLimits): AgentRecalled[] | undefined => {
    try {
      const { store, scope } = access;
      if (!serves(task) || erasedNow(task) || store.getPolicy(scope).mode === "off") return undefined;
      const q = intent.trim();
      const own = limits.sessionId ? cellTag(limits.sessionId) : undefined;
      const told = new Set((limits.toldOf ?? []).map(cellTag));
      const forgot = ofForgotten(limits.forgotten ?? new Set());
      const accept = (record: StoredListItem): boolean =>
        !forgot({ sessionId: valueOf(record.tags, "cell"), sources: sourcesOf(record.tags) }) && !limits.shown?.has(recallKey(record)) && !(own && record.tags.includes(own))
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
  };
  const reader: AgentMemory["reader"] = async (task) => {
    try {
      const access = await open(task, false);
      return access && { recall: (intent, limits) => recallFrom(access, task, intent, limits) };
    } catch (error) {
      warn(error);
      return undefined;
    }
  };

  const create = ({ store, scope }: Access, task: ScheduleTask, record: AgentRecordInput): "kept" | "refused" => {
    const body = cleaned(record.body);
    // Erased while this write was on its way.
    if (!body || erasedNow(task)) return "kept";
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
    const sessionId = valueOf(record.tags, "cell");
    const month = record.tags.includes("kind:summary") ? valueOf(record.tags, "month") : undefined;
    return {
      id: record.id, revision: record.revision, title: record.title, body: cleaned(record.body), at: record.updatedAt, kind,
      ...(sessionId ? { sessionId } : {}), ...(month ? { month, sources: sourcesOf(record.tags) } : {}),
      handle: store.shortId(scope, record.id), tags: record.tags,
      ...(kind === "thread" && record.tags.includes("closed") ? { closed: true } : {}),
    };
  };

  /** Every record that carries `tag`. */
  const tagged = ({ store, scope }: Access, tag: string): StoredListItem[] => {
    const found: StoredListItem[] = [];
    for (let offset = 0; offset < 5_000; offset += 200) {
      const { items } = store.list(scope, { q: tag, limit: 200, offset });
      found.push(...items);
      if (items.length < 200) break;
    }
    return found;
  };
  const valueOf = (tags: readonly string[], name: string): string | undefined =>
    tags.find((tag) => tag.startsWith(`${name}:`))?.slice(name.length + 1);
  const sourcesOf = (tags: readonly string[]): string[] =>
    tags.filter((tag) => tag.startsWith("from:")).flatMap((tag) => tag.slice(5).split(","));
  const monthsOf = (access: Access): AgentMonth[] => tagged(access, "kind:summary")
    .filter((item) => item.tags.includes("kind:summary"))
    .map((item) => ({
      key: valueOf(item.tags, "key") ?? "",
      id: item.id,
      revision: item.revision,
      month: valueOf(item.tags, "month") ?? "",
      active: item.lifecycle === "active",
      sources: sourcesOf(item.tags),
    }));

  const upsert: AgentMemory["upsert"] = async (task, key, record) => {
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
      // Folded into a month, and the conversation went on: its new words are a
      // record of their own, and the month goes on standing for the old ones.
      if (!current && record.tags.includes("kind:episode") && record.sessionId && known.every((item) => item.lifecycle === "superseded")) {
        const folded = known.map((item) => store.get(scope, item.id) as (StoredRecord & { userLocked?: boolean }) | undefined);
        const body = cleaned(record.body);
        if (folded.some((item) => !item || item.userLocked || item.body === body)) return true;
        const name = sourceName(record.sessionId);
        const after = monthsOf(access).filter((month) => month.sources.includes(name)).length;
        create(access, task, { ...record, tags: [...record.tags, tag, `after:${after}`], key });
        return true;
      }
      const stored = current && store.get(scope, current.id) as (StoredRecord & { userLocked?: boolean }) | undefined;
      if (!stored || stored.userLocked) return true;
      const body = cleaned(record.body);
      const title = clip(cleaned(record.title).replace(/\s+/g, " ") || body.replace(/\s+/g, " "), TITLE_LIMIT);
      const tags = tagsOf({ ...record, tags: [...record.tags, tag, ...stored.tags.filter((item) => item.startsWith("after:"))] });
      const aliases = aliasesOf(record);
      // A new revision is shown to the agent again, so the same words make none.
      if (!body || erasedNow(task) || JSON.stringify([stored.title, stored.body, stored.tags, stored.aliases]) === JSON.stringify([title, body, tags, aliases])) return true;
      store.update(scope, { id: stored.id, projectId: scope.projectId, expectedRevision: stored.revision, patch: { title, body, tags, aliases } }, "agent");
      return true;
    } catch (error) {
      warn(error);
      return false;
    }
  };

  /** For the owner: their memory in any mode but off, where nothing is read. */
  const owned = (task: ScheduleTask) => open(task, false);
  const itemOf = (access: Access, id: string): AgentMemoryItemDto | undefined => {
    const record = access.store.get(access.scope, id);
    if (!record || (record.lifecycle !== "active" && record.lifecycle !== "candidate")) return undefined;
    const kind = itemKind(record.tags);
    const sessionId = valueOf(record.tags, "cell");
    return {
      id: record.id, revision: record.revision, kind, title: cleaned(record.title), body: cleaned(record.body),
      at: record.updatedAt, pinned: record.pinned === true, lifecycle: record.lifecycle,
      ...(kind === "thread" ? { open: !record.tags.includes("closed") } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(record.tags.includes(SOURCE_DELETED) ? { sourceDeleted: true } : {}),
    };
  };

  /** The layer whatever the memory's mode, which forgetting does not ask. */
  const anyMode = async (task: ScheduleTask) => {
    const space = serves(task) && !erasedNow(task) ? deps.spaceOf(task) : undefined;
    if (!space) return undefined;
    const access = await deps.service()!.agentAccess(space, task.projectId, task.id);
    return erasedNow(task) ? undefined : access;
  };
  const committed = (receipt: { status: string }): void => {
    if (receipt.status !== "committed") throw Object.assign(new Error("not written"), { code: receipt.status });
  };
  const refusal = (error: unknown): AgentWriteRefusal => {
    const { code } = (error ?? {}) as { code?: unknown };
    if (code === "conflict") return "conflict";
    warn(error);
    return "failed";
  };
  /** A title and body as they are kept; undefined when nothing is left of them. */
  const worded = (kind: AgentMemoryItemDto["kind"], input: { title?: string; body?: string }) => {
    const text = input.body === undefined ? undefined : cleaned(input.body);
    const body = text === undefined || kind !== "fact" ? text : clip(text, FACT_CHARS);
    const given = input.title === undefined ? "" : cleaned(input.title).replace(/\s+/g, " ");
    const title = given || body?.replace(/\s+/g, " ");
    if (body === "" || title === "") return undefined;
    return { ...(title ? { title: clip(title, TITLE_LIMIT) } : {}), ...(body ? { body } : {}) };
  };

  /** Whether a record is of none of these forgotten conversations. */
  const keptOutside = (forgotten: ReadonlySet<string> = new Set()) => {
    const forgot = ofForgotten(forgotten);
    return ({ tags }: Pick<StoredListItem, "tags">): boolean => !forgot({ sessionId: valueOf(tags, "cell"), sources: sourcesOf(tags) });
  };

  const ownerMemory: AgentMemoryOwner = {
    async act(task, id, { action, expectedRevision, title, body }, userId, forgotten) {
      try {
        const state = await ownerMemory.state(task);
        if (!state) return "failed";
        // Forgetting needs no memory turned on, but an erased one takes nothing.
        if (state === "no-owner" || (state !== "ready" && (action !== "forget" || markOf(task)?.erased))) return state;
        const access = await anyMode(task);
        if (!access) return "failed";
        const { store, scope } = access;
        // Only this agent's layer is in the scope, so any other id is unknown.
        const record = store.get(scope, id);
        if (!record || (record.lifecycle !== "active" && record.lifecycle !== "candidate") || !keptOutside(forgotten)(record)) return "not-found";
        if (record.revision !== expectedRevision) return "conflict";
        const kind = itemKind(record.tags);
        const target = { id: record.id, projectId: scope.projectId, expectedRevision };
        const update = (patch: Parameters<AgentMemoryStore["update"]>[1]["patch"]): void =>
          committed(store.update(scope, { ...target, patch }, "user"));
        const approve = (revision: number): void => committed(store.review(scope, record.id, revision, "active", { userId }));
        if ((action === "accept" || action === "reject") && record.lifecycle !== "candidate") return "conflict";
        switch (action) {
          case "pin": case "unpin": update({ pinned: action === "pin" }); break;
          case "accept": approve(expectedRevision); break;
          case "reject": case "forget": committed(store.forget(scope, target)); return {};
          case "close-thread":
            if (kind !== "thread") return "invalid";
            update({ tags: [...record.tags.filter((tag) => tag !== "open" && tag !== "closed"), "closed"] });
            break;
          case "edit": {
            const patch = worded(kind, { title, body });
            if (!patch) return "invalid";
            update(patch);
            // Records who stands behind the new words.
            if (record.lifecycle === "active") approve(expectedRevision + 1);
            break;
          }
        }
        const item = itemOf(access, record.id);
        return item ? { item } : {};
      } catch (error) {
        return refusal(error);
      }
    },

    async add(task, input, userId) {
      try {
        const state = await ownerMemory.state(task);
        if (!state) return "failed";
        if (state !== "ready") return state;
        const access = await anyMode(task);
        if (!access) return "failed";
        const { store, scope } = access;
        // Told, not cut: its source may be a notebook line that is then removed.
        if (cleaned(input.body).length > FACT_CHARS) return "invalid";
        const words = worded("fact", input);
        if (!words?.body || !words.title) return "invalid";
        const receipt = store.create(scope, {
          projectId: scope.projectId, title: words.title, body: words.body, category: "observation", evidence: "user-stated",
          tags: [], aliases: [], sources: [], lifecycle: "active", userLocked: true,
          idempotencyKey: `person:${task.id}:${randomUUID()}`, requestFingerprint: hash(words.title, words.body),
        }, { placement: { layer: "agent", agentId: task.id }, authoredBy: { kind: "person", userId }, approver: { userId } });
        if (receipt.status === "denied" && receipt.message === "forgotten") return "forgotten";
        if (!receipt.memoryId || (receipt.status !== "committed" && receipt.status !== "duplicate")) throw Object.assign(new Error("not kept"), { code: receipt.status });
        const kept = store.get(scope, receipt.memoryId);
        // The same words were there already: they are the person's now.
        if (kept && (kept.lifecycle !== "active" || !kept.approvedBy)) committed(store.review(scope, kept.id, kept.revision, "active", { userId }));
        const item = itemOf(access, receipt.memoryId);
        return item ? { item } : "failed";
      } catch (error) {
        return refusal(error);
      }
    },

    async state(task) {
      try {
        if (!keepsCells(task)) return "no-owner";
        if (!serves(task) || !deps.spaceOf(task)) return "memory-off";
        return await owned(task) ? "ready" : "memory-off";
      } catch (error) {
        warn(error);
        return undefined;
      }
    },

    async counts(task, forgotten) {
      try {
        const access = await owned(task);
        if (!access) return undefined;
        const all = tagged(access, "").filter(keptOutside(forgotten));
        const active = all.filter((item) => item.lifecycle === "active");
        return {
          facts: active.filter((item) => itemKind(item.tags) === "fact").length,
          review: all.filter((item) => item.lifecycle === "candidate").length,
          threads: active.filter((item) => itemKind(item.tags) === "thread" && !item.tags.includes("closed")).length,
        };
      } catch (error) {
        warn(error);
        return undefined;
      }
    },

    async page(task, { kind, review, q, offset, limit, forgotten }) {
      try {
        const access = await owned(task);
        if (!access) return undefined;
        const lifecycle = review ? "candidate" : "active";
        // The store's search also reads tags; the person searches what they see.
        const sought = q.toLowerCase().split(/\s+/).filter(Boolean);
        const says = (id: string): boolean => {
          if (!sought.length) return true;
          const record = access.store.get(access.scope, id);
          const words = record ? `${cleaned(record.title)}\n${cleaned(record.body)}`.toLowerCase() : "";
          return sought.every((word) => words.includes(word));
        };
        const found = tagged(access, q).filter(keptOutside(forgotten))
          .filter((item) => item.lifecycle === lifecycle && (!kind || itemKind(item.tags) === kind) && says(item.id));
        return { items: found.slice(offset, offset + limit).flatMap((item) => itemOf(access, item.id) ?? []), total: found.length };
      } catch (error) {
        warn(error);
        return undefined;
      }
    },

    async segmentTexts(task) {
      try {
        const access = await owned(task);
        if (!access) return undefined;
        const forgotten = new Set<string>();
        /** The episode and thread records of each conversation, forgotten ones too. */
        const bySession = new Map<string, StoredListItem[]>();
        for (const item of tagged(access, "")) {
          if (item.lifecycle === "forgotten") {
            const record = access.store.get(access.scope, item.id);
            if (record) forgotten.add(sameWords(record.body));
          }
          const sessionId = valueOf(item.tags, "cell");
          if (sessionId && itemKind(item.tags) !== "fact") bySession.set(sessionId, [...bySession.get(sessionId) ?? [], item]);
        }
        const bodies = (items: StoredListItem[]): string[] => items.filter((item) => item.lifecycle !== "forgotten")
          .flatMap((item) => {
            const record = access.store.get(access.scope, item.id);
            return record ? [cleaned(record.body)] : [];
          });
        const told = (text: string): boolean => !forgotten.has(sameWords(text));
        return ({ sessionId, capsule, digest }) => {
          const records = bySession.get(sessionId) ?? [];
          // Its records say it as it stands now; the cell only until they are written.
          const episodes = records.filter((item) => item.tags.includes("kind:episode") && !item.tags.includes("part"));
          const threads = records.filter((item) => item.tags.includes("kind:thread"));
          const summary = episodes.length ? bodies(episodes)[0] : capsule && told(capsule) ? cleaned(capsule) : undefined;
          return {
            ...(episodes.some((item) => item.lifecycle !== "forgotten" && item.tags.includes(SOURCE_DELETED)) ? { sourceDeleted: true as const } : {}),
            ...(summary ? { summary } : {}),
            threads: threads.length
              ? bodies(threads).reverse()
              : (digest?.threads ?? []).map((thread) => cleaned(thread.text)).filter(told),
          };
        };
      } catch (error) {
        warn(error);
        return undefined;
      }
    },
  };

  return {
    ...ownerMemory,
    serves,

    mark: markOf,

    markOwnerRemoved(task) {
      if (task.ownerUserId) writeMark(task, { agentId: task.id, owner: task.ownerUserId, at: deps.now?.() ?? Date.now() });
    },

    dropMark(task) {
      try { writeMark(task, undefined); }
      catch (error) { warn(error); }
    },

    async erase(task) {
      gone.set(task.id, task.ownerUserId);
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

    upsert,

    async episodes(task) {
      try {
        const access = await open(task, false);
        if (!access) return undefined;
        const found: AgentEpisode[] = [];
        for (const item of tagged(access, "kind:episode")) {
          const sessionId = valueOf(item.tags, "cell");
          if (item.lifecycle !== "active" || !sessionId || item.tags.includes("part")) continue;
          const record = access.store.get(access.scope, item.id) as (StoredRecord & { userLocked?: boolean; pinned?: boolean }) | undefined;
          if (!record || record.userLocked || record.pinned) continue;
          const after = Number(valueOf(item.tags, "after"));
          found.push({ id: record.id, revision: record.revision, sessionId, body: cleaned(record.body), ...(after ? { after } : {}) });
        }
        return found;
      } catch (error) {
        warn(error);
        return undefined;
      }
    },

    async months(task) {
      try {
        const access = await open(task, false);
        return access && monthsOf(access);
      } catch (error) {
        warn(error);
        return undefined;
      }
    },

    async writeMonth(task, key, { month, body, aliases, sessionIds }) {
      const names = sessionIds.map(sourceName);
      const tags = ["kind:summary", `month:${month}`];
      // As many names as a tag holds.
      for (let from = 0; from < names.length; from += 8) tags.push(`from:${names.slice(from, from + 8).join(",")}`);
      await upsert(task, key, { title: `Summary of ${month}`, body, tags, aliases, lifecycle: "active" });
      try {
        const access = await open(task, true);
        const written = access && monthsOf(access).find((item) => item.key === key && item.active);
        return !!written && names.every((name) => written.sources.includes(name));
      } catch (error) {
        warn(error);
        return false;
      }
    },

    async forgetCell(task, sessionId, plan) {
      try {
        const space = task.projectId && deps.spaceOf(task);
        const service = deps.service();
        if (!space || !service) return undefined;
        const access = await service.agentAccess(space, task.projectId, task.id);
        // Erased meanwhile: there is nothing left to forget or bring back.
        if (erasedNow(task)) return { records: 0, rebuild: [] };
        const { store, scope } = access;
        let records = 0;
        const forget = (item: { id: string; revision: number }): void => {
          const { status } = store.forget(scope, { id: item.id, projectId: scope.projectId, expectedRevision: item.revision });
          if (status !== "committed") throw Object.assign(new Error("not forgotten"), { code: status });
          records += 1;
        };
        const name = sourceName(sessionId);
        // Forgotten ones too: an earlier try may have stopped before the others were back.
        const holding = monthsOf(access).filter((month) => month.sources.includes(name));
        // Those the person forgot themselves are not made again.
        const active = holding.filter((month) => month.active).map((month) => month.id);
        const began = new Set([...plan?.began ?? [], ...active]);
        if (plan && active.length && !plan.note([...began])) throw Object.assign(new Error("not kept"), { code: "unavailable" });
        for (const month of holding) if (month.active) forget(month);
        const tag = cellTag(sessionId);
        for (const item of tagged(access, tag)) if (item.lifecycle !== "forgotten" && item.tags.includes(tag)) forget(item);

        const held = new Set(monthsOf(access).flatMap((month) => (month.active ? month.sources : [])));
        const again = holding.filter((month) => began.has(month.id));
        const episodes = again.length ? tagged(access, "kind:episode") : [];
        const rebuild = again.map(({ month, sources }) => {
          const wanted = new Set(sources.filter((source) => source !== name && !held.has(source)));
          const items: AgentEpisode[] = [];
          for (const item of episodes) {
            const from = valueOf(item.tags, "cell");
            if (!from || item.tags.includes("part") || !wanted.has(sourceName(from))) continue;
            if (item.lifecycle === "superseded") {
              // One the person put away is locked, and stays put away.
              try { store.standing(scope, item.id, item.revision, "active"); }
              catch (error) { if ((error as { code?: unknown }).code !== "forbidden") throw error; }
            }
            const record = store.get(scope, item.id);
            if (record?.lifecycle === "active") items.push({ id: record.id, revision: record.revision, sessionId: from, body: cleaned(record.body) });
          }
          return { month, items };
        }).filter((group) => group.items.length);
        return { records, rebuild };
      } catch (error) {
        warn(error);
        return undefined;
      }
    },

    async sourceDeleted(task, sessionId) {
      try {
        const access = await open(task, true);
        if (!access) return true;
        const { store, scope } = access;
        const tag = cellTag(sessionId);
        for (const item of tagged(access, tag)) {
          if (item.lifecycle !== "active" || !item.tags.includes(tag) || !item.tags.includes("kind:episode")
            || item.tags.includes("part") || item.tags.includes(SOURCE_DELETED)) continue;
          const record = store.get(scope, item.id);
          // One that is the person's stays as it is.
          if (!record || (record as { userLocked?: boolean }).userLocked) continue;
          const { title, body, aliases } = record;
          store.update(scope, { id: item.id, projectId: scope.projectId, expectedRevision: record.revision, patch: { title, body, aliases, tags: [...record.tags, SOURCE_DELETED] } }, "agent");
        }
        return true;
      } catch (error) {
        warn(error);
        return false;
      }
    },

    async retire(task, id, revision) {
      try {
        const access = await open(task, true);
        return access?.store.standing(access.scope, id, revision, "superseded").status === "committed";
      } catch (error) {
        warn(error);
        return false;
      }
    },

    reader,
    recall: async (task, intent, limits) => (await reader(task))?.recall(intent, limits),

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
