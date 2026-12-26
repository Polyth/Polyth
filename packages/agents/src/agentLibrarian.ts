// The librarian keeps the record of an agent's sessions in step with its runs:
// a run opens the cell of its session and closes the one it leaves, and a
// closed cell gets the summary the next session starts from. The summary made
// from the run records stands at once; a small model may better it later.
//
// The store answers with an empty value when its file is locked, so nothing
// here takes one for proof that something is not there.
//
// What a cell keeps is copied into the agent's memory, where there is one: its
// summary, threads and facts. That copy never holds up a run, and one that
// failed is made again on a later tick.
//
// Secrets are taken out here, as from a compaction: out of the runs before any
// text is made of them, and out of the model's answer before it is kept.
import { createHash } from "node:crypto";
import { redactContinuity } from "@polyth/session";
import { CAPSULE_LIMIT, capsuleFromRuns, needsModelDigest, newestReport, runsBySession } from "./agentCapsule.ts";
import { DIGEST_SYSTEM_PROMPT, DIGEST_TIMEOUT_MS, digestPrompt, factsOf, parseDigest } from "./agentDigest.ts";
import {
  CONSOLIDATE_SYSTEM_PROMPT, consolidatePrompt, parseConsolidation, pickMonth, sourceName,
} from "./agentConsolidate.ts";
import { clip, zoneOf } from "./agentPrompt.ts";
import { FOLLOW_UP_WINDOW_MS, contextModeOf, exchangeAt } from "./agentThread.ts";
import type { AgentMemory } from "./agentMemory.ts";
import type { CellDigest } from "./agentDigest.ts";
import type { AgentCell, CellStore } from "./cellStore.ts";
import type { ScheduleRunRecord, ScheduleTask } from "./index.ts";

/** Small-model calls the librarian makes for one agent in a (UTC) day. */
export const LIBRARIAN_DAILY_CALLS = 20;
/** After this many failures the summary from the runs stands. */
const DIGEST_ATTEMPTS = 6;
const RETRY_MS = 5 * 60_000;
/** Without a small model, a conversation's digest is tried again after this. */
const NO_MODEL_MS = 60 * 60_000;
/** Runs read, or sessions summarised, before others get their turn on the event loop. */
const BATCH = 200;
/** How many conversations back a handover looks for one with something to say. */
const HANDOVER_CELLS = 3;
/** Of this many newest cells: those no run went on in are not counted. */
const HANDOVER_LOOK = 20;
/** An agent whose archive could not be read is backfilled again on this many-th tick after. */
const BACKFILL_RETRY_TICKS = 10;
/** Sessions of one agent whose memory is written again in one tick. */
const MIRROR_RETRIES = 5;
const MEMORY_THREADS = 5;
/** Threads of earlier digests of one cell that may still have to be closed. */
const FORMER_THREADS = 20;
const EPISODE_LIMIT = 1200;
const THREAD_LIMIT = 160;

/** A conversation is archived this long after it was last moved. */
export const ARCHIVE_AFTER_MS = 24 * 3_600_000;
/** How long one with an unanswered question to the person waits. */
export const OPEN_QUESTION_WAIT_MS = 7 * 86_400_000;
/** Sessions of one agent archived in a (UTC) day, so that months of old ones
 *  do not all leave the lists at once. */
export const ARCHIVE_DAILY_CAP = 30;
/** A session that was busy, or refused, is left alone this long. */
const ARCHIVE_RETRY_MS = 60 * 60_000;
/** Cells looked through for one that can be archived. */
const ARCHIVE_LOOK = 5000;
/** Unfinished forgets of one agent tried again in one tick. */
const FORGET_RETRIES = 3;
/** How often an agent's memory is looked through for a month to fold. */
const CONSOLIDATE_LOOK_MS = 60 * 60_000;

/** `whole` is false when the archive could not be read now. */
export interface KnownRuns { runs: ScheduleRunRecord[]; whole: boolean }

/** What one tick may still do, whoever's turn it is; using it up sets it to false. */
export interface TickShare { ask: boolean; backfill: boolean; archive?: boolean }

/** What the session service says of an agent's own session now. `lastAt`:
 *  when anything last happened in it, a restore from the archive included. */
export type SessionState =
  | { state: "idle"; lastAt: number }
  /** `running`: something works in it now, or is about to. */
  | { state: "busy"; running?: boolean }
  | { state: "archived" | "gone" };

export interface LibrarianSessions {
  /** Undefined when it cannot be told, or the session is not one the agents
   *  package made for this agent: nothing is done with it then. */
  state(task: ScheduleTask, sessionId: string): Promise<SessionState | undefined>;
  /** False, or a throw, when it was refused: tried again later. */
  archive(task: ScheduleTask, sessionId: string): Promise<boolean>;
  /** Delete the session of a light check that left nothing; false when it is
   *  to be kept or cannot be deleted. */
  deleteLight?(task: ScheduleTask, run: ScheduleRunRecord): Promise<boolean>;
  /** Delete the conversation itself; throws when it was not. */
  delete?(task: ScheduleTask, sessionId: string): Promise<void>;
}

export interface LibrarianDeps {
  cells: CellStore;
  /** The agent's runs for a session: document history plus the archive. */
  runsOf(task: ScheduleTask, sessionId: string): KnownRuns;
  /** A page of the agent's archived runs in the order of their ids, after that
   *  id; undefined when the archive could not be read now. */
  archived(task: ScheduleTask, after: string, limit: number): ScheduleRunRecord[] | undefined;
  /** One small-model completion; throws when it fails, undefined when there is no small model. */
  complete(task: ScheduleTask, system: string, prompt: string, timeoutMs: number, job?: "month"): Promise<string | undefined>;
  /** The agent's memory, where summaries, threads and facts are kept for recall. */
  memory?: AgentMemory;
  /** Without it no session is archived. */
  sessions?: LibrarianSessions;
  now(): number;
}

/** Agents whose sessions are recorded and summarised: one owner, not a loop
 *  file, not a chosen session. */
export const keepsCells = (task: Pick<ScheduleTask, "ownerUserId" | "source" | "target" | "sessionId">): boolean =>
  Boolean(task.ownerUserId) && task.source !== "loop-file" && contextModeOf(task) !== "existing-session";

export interface AgentHandover {
  sessionId: string;
  capsule: string;
  threads: string[];
  at: number;
  /** The newest report of the conversation the person's message leaves; the capsule only names it. */
  report?: string;
}

export interface Librarian {
  /** `keepsCells`. Nothing is done for any other agent. */
  eligible(task: ScheduleTask): boolean;
  /** A run starts in `sessionId`. `closing` names the session it leaves, with why. Never throws. */
  runStarted(task: ScheduleTask, sessionId: string, at: number, closing?: { sessionId: string; reason: string }): void;
  /** The session's baseline: what it held when it was first measured after a
   *  settled turn, which is now if it has none yet. Never throws. */
  /** A light check ended for good. A quiet one leaves no conversation: its
   *  session is deleted, or archived when it cannot be. Any other is noted, to
   *  be archived by age or forgotten like the rest, and hands nothing over.
   *  True: the session is gone. */
  lightSettled(task: ScheduleTask, run: ScheduleRunRecord): Promise<boolean>;
  baseline(task: ScheduleTask, sessionId: string, usedTokens: number | undefined): number | undefined;
  /** What the agent's last conversation, or the one `prefer` names, hands to a
   *  new session, still open or not. Only what is stored or can be told from
   *  the runs: it never waits for a model (see `digestSoon`). `personal`: a
   *  person wrote, so a closed one is summarised from its runs as they are now
   *  and the newest report of the conversation `prefer` names is quoted: their
   *  message may answer it. */
  handover(task: ScheduleTask, exceptSessionId: string, prefer?: string, personal?: boolean): Promise<AgentHandover | undefined>;
  /** Have the small model summarise this closed conversation now rather than
   *  on a later tick, for the sessions after the one that just started.
   *  Returns at once and never throws. */
  digestSoon(task: ScheduleTask, sessionId: string): void;
  /** Keep what a compaction of `sessionId` summed up, as one more part of it. Never throws. */
  compacted(task: ScheduleTask, sessionId: string, summary: string, epochMarkerSeq: number): Promise<void>;
  /** Close idle cells, digest one due cell, backfill once per agent: at most
   *  one model call and one agent's backfill, less what `share` has used up. */
  tick(tasks: readonly ScheduleTask[], share?: TickShare): Promise<void>;
  /** The person forgets a conversation: the caller has checked that they may.
   *  "not-found": no such conversation of this agent. "failed": to be asked
   *  again; the conversation is already kept from being written anew. */
  forget(task: ScheduleTask, sessionId: string, options?: { deleteConversation?: boolean }): Promise<{ records: number; running?: true } | "not-found" | "failed">;
  /** `owner`: only its account was removed, so the agent is served again if
   *  it ever acts for another person. */
  agentRemoved(agentId: string, owner?: string): void;
  /** The package stops: an answer still on its way is dropped, so it does not open the file again. */
  stop(): void;
}

const warn = (what: string, error: unknown): void =>
  console.warn(`[schedule] librarian ${what}`, error instanceof Error ? error.message : error);

const lastMoved = (runs: readonly ScheduleRunRecord[]): number => Math.max(...runs.map(exchangeAt));
/** Let the server do other work. */
const breath = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
const isRunning = (run: ScheduleRunRecord): boolean => run.status === "running";

const clean = (text: string): string => redactContinuity(text);
/** A thread is known by its words, not its place in the digest: a place would
 *  hand one thread's record, or its having been forgotten, to another. */
const threadKey = (sessionId: string, text: string): string =>
  `thread:${sessionId}:${createHash("sha256").update(text.trim().replace(/\s+/g, " ").toLowerCase()).digest("hex").slice(0, 12)}`;
/** The run with no secret in the texts a summary, a digest or a quoted report is made of. */
const cleanRun = (run: ScheduleRunRecord): ScheduleRunRecord => ({
  ...run,
  ...(run.input ? { input: clean(run.input) } : {}),
  ...(run.headline ? { headline: clean(run.headline) } : {}),
  ...(run.summary ? { summary: clean(run.summary) } : {}),
  ...(run.needs ? { needs: run.needs.map((need) => ({ ...need, text: clean(need.text) })) } : {}),
});

export function createLibrarian(deps: LibrarianDeps): Librarian {
  const { cells } = deps;
  /** Runs from before this were erased with their owner's account. */
  const since = (task: ScheduleTask): number => deps.memory?.mark(task)?.at ?? 0;
  /** The session's runs, fit to be told of. */
  const runsOf = (task: ScheduleTask, sessionId: string): KnownRuns => {
    const { runs, whole } = deps.runsOf(task, sessionId);
    const from = since(task);
    return { runs: runs.filter((run) => run.startedAt >= from).map(cleanRun), whole };
  };
  const backfilled = new Set<string>();
  /** Ticks still to pass over an agent whose archive could not be read. */
  const backfillWait = new Map<string, number>();
  const removed = new Map<string, string | undefined>();
  /** Model calls under way, by cell: a second caller waits for the same answer. */
  const asking = new Map<string, Promise<void>>();
  let stopped = false;
  /** Cells not to be looked at for archiving before then. */
  const archiveLater = new Map<string, number>();

  const monthLookedAt = new Map<string, number>();

  const isRemoved = (task: ScheduleTask): boolean =>
    removed.has(task.id) && (removed.get(task.id) === undefined || removed.get(task.id) === task.ownerUserId);
  const serves = (task: ScheduleTask): boolean =>
    !stopped && !isRemoved(task) && keepsCells(task) && !deps.memory?.mark(task)?.erased;
  const askingKey = (cell: Pick<AgentCell, "agentId" | "sessionId">): string => JSON.stringify([cell.agentId, cell.sessionId]);

  /** Sessions, by agent, whose memory could not be written. */
  const unmirrored = new Map<string, Set<string>>();
  /** Writes under way, by cell: one after another, so an older one never lands last. */
  const mirroring = new Map<string, Promise<void>>();
  /** The threads of a digest since replaced, until those it has no more of are closed. */
  const former = new Map<string, CellDigest["threads"]>();

  /** Copy what the cell holds now into the memory. False when that is to be tried again. */
  const mirrorCell = async (task: ScheduleTask, sessionId: string): Promise<boolean> => {
    const memory = deps.memory!;
    const key = askingKey({ agentId: task.id, sessionId });
    /** Undefined when the cell has nothing to keep (any more); null when it cannot be read. */
    const read = (): AgentCell | null | undefined => {
      if (!serves(task)) return undefined;
      const cell = cells.get(task.id, sessionId);
      if (!cell) return null;
      // An open one is summarised again when it closes.
      return cell.state === "forgotten" || cell.state === "open" || !cell.capsule ? undefined : cell;
    };
    const cell = read();
    if (!cell) return cell === undefined;
    const capsule = cell.capsule!;
    const digest = cell.capsuleSource === "model" ? cell.digest : undefined;
    const threads = (digest?.threads ?? []).slice(0, MEMORY_THREADS);
    // Those the newer digest has no more of would stay open for good.
    const replaced = former.get(key);
    const now = new Set(threads.map((thread) => threadKey(sessionId, thread.text)));
    const closed = digest ? (replaced ?? []).filter((thread) => !now.has(threadKey(sessionId, thread.text))) : [];
    const records = [
      {
        key: `episode:${sessionId}`,
        title: threads.find((thread) => thread.open)?.text ?? capsule,
        body: clip(capsule, EPISODE_LIMIT),
        tags: ["kind:episode"],
        aliases: digest?.keywords ?? [],
      },
      ...[...threads, ...closed.map((thread) => ({ text: thread.text, open: false }))].map((thread) => ({
        key: threadKey(sessionId, thread.text),
        title: thread.text,
        body: clip(thread.text, THREAD_LIMIT),
        tags: ["kind:thread", thread.open ? "open" : "closed"],
      })),
    ];
    let kept = true;
    for (const { key: recordKey, ...record } of records) {
      const done = await memory.upsert(task, recordKey, { ...record, lifecycle: "active", sessionId });
      if (done === undefined) return true;
      kept &&= done;
      if (!read()) return false;
    }
    if (kept && digest && former.get(key) === replaced) former.delete(key);
    const facts = factsOf(digest);
    if (!facts.length) return kept;
    const { runs, whole } = runsOf(task, sessionId);
    // `input` is only ever the person's own words.
    const spoken = runs.some((run) => !!run.input?.trim());
    // Not known without the archive, and a fact must not wait for them by mistake.
    if (!spoken && !whole) return false;
    const saved = await memory.save(task, facts.map((fact, index) => ({
      key: `fact:${task.id}:${sessionId}:${index}`,
      title: fact.text,
      body: fact.text,
      tags: [],
      lifecycle: spoken && fact.fromPerson ? "active" as const : "candidate" as const,
      sessionId,
    })));
    return kept && !saved?.failed.length;
  };

  /** Take a forgotten conversation out of the memory, keeping what is needed
   *  to finish that another time. */
  const purge = (task: ScheduleTask, sessionId: string) => deps.memory!.forgetCell(task, sessionId, {
    began: cells.forgetPlan(task.id, sessionId),
    note: (ids) => cells.planForget(task.id, sessionId, ids),
  });

  /** A write that was under way while the person forgot the conversation is taken back. */
  const sweep = async (task: ScheduleTask, sessionId: string): Promise<void> => {
    if (!stopped && deps.memory && cells.get(task.id, sessionId)?.state === "forgotten") await purge(task, sessionId);
  };

  /** Mirror the cell after those already on their way. Nothing waits for it but a tick. */
  const mirror = (task: ScheduleTask, sessionId: string): Promise<void> => {
    if (!serves(task) || !deps.memory?.serves(task)) return Promise.resolve();
    const key = askingKey({ agentId: task.id, sessionId });
    const next: Promise<void> = (mirroring.get(key) ?? Promise.resolve()).then(async () => {
      let done = false;
      try {
        done = await mirrorCell(task, sessionId);
        await sweep(task, sessionId);
      } catch (error) {
        warn("could not keep a conversation in memory", error);
      }
      const waiting = unmirrored.get(task.id) ?? new Set<string>();
      if (done || isRemoved(task)) waiting.delete(sessionId);
      else waiting.add(sessionId);
      unmirrored.set(task.id, waiting);
    }).finally(() => { if (mirroring.get(key) === next) mirroring.delete(key); });
    mirroring.set(key, next);
    return next;
  };

  /** Write again what failed before, a few sessions at a time. */
  const mirrorAgain = async (task: ScheduleTask): Promise<void> => {
    const waiting = unmirrored.get(task.id);
    for (const sessionId of [...waiting ?? []].slice(0, MIRROR_RETRIES)) {
      // To the back of the line if it fails again.
      waiting!.delete(sessionId);
      await mirror(task, sessionId);
      if (!serves(task)) return;
    }
  };

  /** Cells for the sessions that have none, once per process: done when the
   *  cells, the document and the archive were all read and the cells are
   *  there. Only the timer does this, a batch at a time: an archive can hold
   *  years of runs. An archive that cannot be read leaves the tick's backfill
   *  to the next agent. */
  const backfill = async (task: ScheduleTask, share: TickShare): Promise<void> => {
    if (backfilled.has(task.id)) return;
    // Counted per agent: the server may tick them one at a time.
    const wait = backfillWait.get(task.id);
    if (wait) backfillWait.set(task.id, wait - 1);
    if (wait || !share.backfill) return;
    const known = cells.sessionIds(task.id);
    // Summarised without the archive, also before a restart: made again with it.
    const again = cells.partialIds(task.id);
    if (!known || !again) return;
    share.backfill = false;
    const wanted = (run: ScheduleRunRecord): boolean =>
      run.sessionId !== undefined && !run.light && run.startedAt >= since(task) && (!known.has(run.sessionId) || again.has(run.sessionId));
    // The document first: a run archived meanwhile is in one or the other.
    const history = [...task.history ?? []];
    const here = new Set(history.map((run) => run.runId));
    const runs = history.filter(wanted);
    let whole = false;
    for (let after = ""; !whole;) {
      const page = deps.archived(task, after, BATCH);
      if (!page) {
        share.backfill = true;
        backfillWait.set(task.id, BACKFILL_RETRY_TICKS - 1);
        break;
      }
      for (const run of page) if (wanted(run) && !here.has(run.runId)) runs.push(run);
      whole = page.length < BATCH;
      after = page.at(-1)?.runId ?? after;
      await breath();
      if (!serves(task)) return;
    }
    const sessions = [...runsBySession(runs)];
    for (let from = 0; from < sessions.length; from += BATCH) {
      const found = sessions.slice(from, from + BATCH).map(([sessionId, its]) => ({
        sessionId,
        openedAt: Math.min(...its.map((run) => run.startedAt)),
        movedAt: lastMoved(its),
        capsule: capsuleFromRuns(its.map(cleanRun), zoneOf(task)),
        // Marked even with nothing to say: the archive may have something.
        ...(whole ? {} : { capsuleSource: "runs-partial" as const }),
      }));
      cells.backfill(task.id, found);
      for (const { sessionId, capsule } of found) {
        if (!whole || !again.has(sessionId)) continue;
        // A run may have summarised it since it was listed.
        if (cells.get(task.id, sessionId)?.capsuleSource === "runs-partial") {
          cells.setCapsule(task.id, sessionId, capsule ?? "", "runs");
        }
      }
      await breath();
      if (!serves(task)) return;
    }
    if (sessions.length) {
      const now = cells.sessionIds(task.id);
      // One is not there: the file was locked, so it is done another time.
      if (!sessions.every(([sessionId]) => now?.has(sessionId))) return;
      for (const [sessionId, its] of sessions) {
        if (!known.has(sessionId) && its.some(isRunning)) cells.touch(task.id, sessionId, lastMoved(its));
      }
    }
    for (const [sessionId] of deps.memory?.serves(task) ? sessions : []) {
      await mirror(task, sessionId);
      await breath();
      if (!serves(task)) return;
    }
    if (!whole) return;
    backfilled.add(task.id);
  };

  /** Keep what the runs say of a closed cell. Without the archive's answer it
   *  stays due. `needsModel`: a small model should better it. */
  const summarise = (task: ScheduleTask, sessionId: string): KnownRuns & { needsModel: boolean } => {
    const { runs, whole } = runsOf(task, sessionId);
    const needsModel = whole && needsModelDigest(runs);
    if (runs.length) {
      cells.setCapsule(task.id, sessionId, capsuleFromRuns(runs, zoneOf(task)) ?? "", "runs", { done: whole && !needsModel });
      void mirror(task, sessionId);
    }
    return { runs, whole, needsModel };
  };

  /** A run left this session: close its cell, unless another run still works there. */
  const leave = (task: ScheduleTask, sessionId: string, at: number, reason: string): void => {
    const { runs } = runsOf(task, sessionId);
    if (runs.some(isRunning)) return;
    // It may be from before there were cells. Not `touch`: that would open a
    // cell closed and digested already, and lose its digest.
    cells.open(task.id, sessionId, runs.length ? lastMoved(runs) : at);
    cells.close(task.id, sessionId, at, reason);
    const cell = cells.get(task.id, sessionId);
    // One closed before this keeps the summary it has.
    if (cell?.state === "closed" && cell.closedAt === at) summarise(task, sessionId);
  };

  /** No run went on in this cell since it was read, and nobody forgot it. */
  const unmoved = (cell: AgentCell): boolean => {
    if (stopped) return false;
    const now = cells.get(cell.agentId, cell.sessionId);
    return now?.state === "closed" && now.closedAt === cell.closedAt;
  };

  /** Try again later. After the last attempt what the cell has stands, unless
   *  that was made without the archive (`whole` false): then no model was
   *  asked, and no attempt is counted. */
  const failed = (cell: AgentCell, whole = true): void => {
    if (!unmoved(cell)) return;
    const nextAt = deps.now() + RETRY_MS * 2 ** Math.min(cell.digestAttempts, DIGEST_ATTEMPTS - 1);
    if (!whole) {
      cells.digestLater(cell.agentId, cell.sessionId, nextAt);
      return;
    }
    if (cell.digestAttempts + 1 < DIGEST_ATTEMPTS) {
      cells.digestFailed(cell.agentId, cell.sessionId, nextAt);
      return;
    }
    const { capsule = "", capsuleSource = "runs" } = cells.get(cell.agentId, cell.sessionId) ?? cell;
    cells.setCapsule(cell.agentId, cell.sessionId, capsule, capsuleSource, { done: true });
  };

  const ask = async (task: ScheduleTask, cell: AgentCell, prompt: string, day: string): Promise<void> => {
    /** False when the answer is of no use. */
    const keep = async (): Promise<boolean> => {
      const text = await deps.complete(task, DIGEST_SYSTEM_PROMPT, prompt, DIGEST_TIMEOUT_MS);
      if (text === undefined) {
        // There is no small model: nothing was asked, so nothing is counted.
        if (!stopped) cells.refund(task.id, day);
        if (unmoved(cell)) cells.digestLater(cell.agentId, cell.sessionId, deps.now() + NO_MODEL_MS);
        return true;
      }
      const digest = parseDigest(text, clean);
      if (digest && unmoved(cell)) {
        const key = askingKey(cell);
        const threads = cells.get(cell.agentId, cell.sessionId)?.digest?.threads ?? [];
        if (threads.length) former.set(key, [...former.get(key) ?? [], ...threads].slice(-FORMER_THREADS));
        cells.setCapsule(cell.agentId, cell.sessionId, digest.capsule, "model", { digest });
        void mirror(task, cell.sessionId);
      }
      return !!digest;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), DIGEST_TIMEOUT_MS);
      timer.unref?.();
    });
    let settled = false;
    try {
      // An answer after the timeout is still kept when it comes.
      settled = await Promise.race([keep(), timeout]);
    } catch (error) {
      warn("could not have a conversation summarised", error);
    } finally {
      clearTimeout(timer);
    }
    if (!settled) failed(cell);
  };

  /** Have the small model summarise a closed cell. Undefined when the day's calls are used up. */
  const digest = (task: ScheduleTask, cell: AgentCell, runs: readonly ScheduleRunRecord[]): Promise<void> | undefined => {
    const key = askingKey(cell);
    const under = asking.get(key);
    if (under) return under;
    const prompt = digestPrompt(runs, zoneOf(task));
    const day = new Date(deps.now()).toISOString().slice(0, 10);
    if (!prompt || !cells.spend(task.id, day, LIBRARIAN_DAILY_CALLS)) return undefined;
    const call = ask(task, cell, prompt, day).finally(() => { asking.delete(key); });
    asking.set(key, call);
    return call;
  };

  /** What a cell hands over; undefined when it has nothing to say. `quote`: with its newest report. */
  const handoverFrom = async (task: ScheduleTask, cell: AgentCell, personal: boolean, quote: boolean): Promise<AgentHandover | undefined> => {
    const { sessionId } = cell;
    // The newest runs are in the document.
    const exchanges = (task.history ?? []).filter((run) => run.sessionId === sessionId);
    const at = exchanges.length ? lastMoved(exchanges) : cell.movedAt;
    if (cell.state === "open") {
      // It may still go on: told from its runs as they are now, and not stored.
      const { runs } = runsOf(task, sessionId);
      const report = quote ? newestReport(runs) : undefined;
      const capsule = capsuleFromRuns(runs, zoneOf(task), CAPSULE_LIMIT, report?.runId);
      return capsule ? { sessionId, capsule, threads: [], at, ...(report ? { report: report.text } : {}) } : undefined;
    }
    let told = cell;
    if (personal && cell.state === "closed") {
      summarise(task, sessionId);
      told = (stopped ? undefined : cells.get(task.id, sessionId)) ?? cell;
    }
    if (!told.capsule || told.state === "forgotten") return undefined;
    // A summary from the runs may be newer than the digest beside it.
    const threads = told.capsuleSource === "model" ? told.digest?.threads ?? [] : [];
    const handover = { sessionId, capsule: told.capsule, threads: threads.filter((thread) => thread.open).map((thread) => thread.text), at };
    if (!quote) return handover;
    const { runs, whole } = runsOf(task, sessionId);
    const report = newestReport(runs);
    if (!report) return handover;
    // The same words are not paid for twice. A model's summary has its own, and
    // without the archive's answer the stored one may know more.
    const short = told.capsuleSource !== "model" && whole ? capsuleFromRuns(runs, zoneOf(task), CAPSULE_LIMIT, report.runId) : undefined;
    return { ...handover, capsule: short ?? handover.capsule, report: report.text };
  };

  /** The newest cells that hold a run. A start that failed leaves its cell
   *  with none, and must not hide the conversation before it. */
  const lately = (task: ScheduleTask, exceptSessionId: string): AgentCell[] => {
    const here = new Set((task.history ?? []).map((run) => run.sessionId));
    const found: AgentCell[] = [];
    for (const cell of cells.recent(task.id, HANDOVER_LOOK, exceptSessionId)) {
      if (found.length === HANDOVER_CELLS) break;
      if (!cell.capsule && !here.has(cell.sessionId)) {
        const { runs, whole } = runsOf(task, cell.sessionId);
        if (whole && !runs.length) continue;
      }
      found.push(cell);
    }
    return found;
  };

  /** The agent's newest run in this session asks the person something, and
   *  they have not written to the agent since. */
  const unanswered = (task: ScheduleTask, sessionId: string): boolean => {
    const [asked] = deps.runsOf(task, sessionId).runs.slice().sort((a, b) => b.startedAt - a.startedAt);
    return !!asked?.needs?.length
      && !(task.history ?? []).some((run) => run.startedAt > asked.startedAt && !!run.input?.trim());
  };

  /** Still the cell that was looked at, and its session still nobody's business. */
  const restful = (task: ScheduleTask, cell: AgentCell): boolean =>
    serves(task) && task.lastSessionId !== cell.sessionId && task.queuedStart?.thread?.sessionId !== cell.sessionId
    && !(task.history ?? []).some((run) => run.sessionId === cell.sessionId
      && (isRunning(run) || exchangeAt(run) > deps.now() - ARCHIVE_AFTER_MS))
    && cells.get(task.id, cell.sessionId)?.movedAt === cell.movedAt;

  /** Archive one finished conversation of this agent. True when one was tried:
   *  the tick's one archive is then used up. */
  const archiveOne = async (task: ScheduleTask): Promise<boolean> => {
    const sessions = deps.sessions;
    if (!sessions) return false;
    const now = deps.now();
    const day = new Date(now).toISOString().slice(0, 10);
    // The longest untried first, so those that are always held do not starve the rest.
    const due = cells.dueForArchive(task.id, now, now - ARCHIVE_AFTER_MS, ARCHIVE_LOOK)
      .sort((a, b) => (archiveLater.get(askingKey(a)) ?? 0) - (archiveLater.get(askingKey(b)) ?? 0));
    for (const cell of due) {
      const key = askingKey(cell);
      if ((archiveLater.get(key) ?? 0) > now || asking.has(key) || !restful(task, cell)) continue;
      if (now < cell.movedAt + OPEN_QUESTION_WAIT_MS && unanswered(task, cell.sessionId)) continue;
      archiveLater.set(key, now + ARCHIVE_RETRY_MS);
      try {
        // Read last, right before the call: anything may have happened since.
        const session = await sessions.state(task, cell.sessionId);
        if (!session || session.state === "busy" || !restful(task, cell)) return false;
        if (session.state === "idle") {
          if (session.lastAt > now - ARCHIVE_AFTER_MS) return false;
          if (!cells.spend(`archive:${task.id}`, day, ARCHIVE_DAILY_CAP)) return false;
          if (!await sessions.archive(task, cell.sessionId)) {
            cells.refund(`archive:${task.id}`, day);
            return true;
          }
        }
        // Its summary outlives it, and says so.
        if (session.state === "gone" && deps.memory?.serves(task) && !await deps.memory.sourceDeleted(task, cell.sessionId)) return false;
        if (stopped) return true;
        cells.archived(task.id, cell.sessionId, deps.now());
        archiveLater.delete(key);
        return session.state === "idle";
      } catch (error) {
        warn("could not archive a conversation", error);
        return true;
      }
    }
    return false;
  };

  /** Retire what an active monthly record already stands for: a crash or a
   *  failure may have left it. False when one could not be. */
  const retireFolded = async (task: ScheduleTask, memory: AgentMemory): Promise<boolean> => {
    const months = await memory.months(task);
    const episodes = await memory.episodes(task);
    if (!months || !episodes) return false;
    let all = true;
    for (const episode of episodes) {
      const name = sourceName(episode.sessionId);
      const holding = months.filter((month) => month.sources.includes(name));
      if (holding.length > (episode.after ?? 0) && holding.some((month) => month.active)) all = await memory.retire(task, episode.id, episode.revision) && all;
    }
    return all;
  };

  /** The summaries that may be folded now, dated by their conversations. */
  const foldable = async (task: ScheduleTask, memory: AgentMemory) => (await memory.episodes(task) ?? []).flatMap((episode) => {
    const cell = cells.get(task.id, episode.sessionId);
    return cell && cell.state !== "forgotten" && cell.state !== "open" ? [{ ...episode, at: cell.movedAt }] : [];
  });

  /** Have the model sum up `items` as one record of `month`, and retire them
   *  once it is written. `still`: whether they are all to be folded yet. False
   *  when the day's calls are used up, so nothing was asked. */
  const fold = async (
    task: ScheduleTask, memory: AgentMemory, month: string, items: { id: string; revision: number; sessionId: string; at: number; body: string }[],
    months: readonly { month: string }[], still: () => Promise<boolean>,
  ): Promise<boolean> => {
    const day = new Date(deps.now()).toISOString().slice(0, 10);
    if (!cells.spend(task.id, day, LIBRARIAN_DAILY_CALLS)) return false;
    const giveBack = (): void => { if (!stopped) cells.refund(task.id, day); };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let text: string | undefined;
    try {
      text = await Promise.race([
        deps.complete(task, CONSOLIDATE_SYSTEM_PROMPT, consolidatePrompt(month, items), DIGEST_TIMEOUT_MS, "month"),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(reject, DIGEST_TIMEOUT_MS, new Error("timed out"));
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      warn("could not fold old conversations", error);
      return true;
    } finally {
      clearTimeout(timer);
    }
    const answer = parseConsolidation(text, clean);
    if (!answer) {
      giveBack();
      return true;
    }
    if (!serves(task) || !await still() || !serves(task)) return true;
    const written = months.filter((item) => item.month === month).length;
    const key = `month:${month}${written ? `:${written + 1}` : ""}`;
    const sessionIds = items.map((item) => item.sessionId);
    if (!await memory.writeMonth(task, key, { month, body: answer.summary, aliases: answer.keywords, sessionIds })) {
      giveBack();
      return true;
    }
    // One forgotten while it was written takes the month with it.
    for (const sessionId of sessionIds) await sweep(task, sessionId);
    for (const item of items) {
      if (cells.get(task.id, item.sessionId)?.state !== "forgotten") await memory.retire(task, item.id, item.revision);
    }
    return true;
  };

  /** Fold one month of old summaries, at most once a day. */
  const consolidate = async (task: ScheduleTask, share: TickShare): Promise<void> => {
    const memory = deps.memory;
    const now = deps.now();
    if (!memory?.serves(task) || now - (monthLookedAt.get(task.id) ?? 0) < CONSOLIDATE_LOOK_MS) return;
    monthLookedAt.set(task.id, now);
    if (!await retireFolded(task, memory) || !serves(task)) return;
    const picked = pickMonth(await foldable(task, memory), now, zoneOf(task));
    const months = picked && await memory.months(task);
    if (!picked?.items.length || !months || !serves(task)) return;
    const day = new Date(now).toISOString().slice(0, 10);
    if (!cells.spend(`month:${task.id}`, day, 1)) return;
    const asked = await fold(task, memory, picked.month, picked.items, months, async () => {
      // Asked again now: one may have been forgotten, edited or pinned meanwhile.
      const still = new Set((await foldable(task, memory)).map((item) => `${item.id}@${item.revision}`));
      return picked.items.every((item) => still.has(`${item.id}@${item.revision}`));
    });
    if (asked) share.ask = false;
    await retireFolded(task, memory);
  };

  /** Forgets under way, by cell: one after another. */
  const forgetting = new Map<string, Promise<number | undefined>>();

  /** Take out what is left of a forgotten conversation and make its months
   *  again. The records that went, or undefined when it is to be tried again. */
  const finishForget = (task: ScheduleTask, sessionId: string): Promise<number | undefined> => {
    const key = askingKey({ agentId: task.id, sessionId });
    const run = async (): Promise<number | undefined> => {
      await mirroring.get(key);
      const memory = deps.memory;
      let records = 0;
      if (memory) {
        const gone = await purge(task, sessionId);
        if (!gone) return undefined;
        records = gone.records;
        // Without a model the summaries brought back stand on their own.
        for (const { month, items } of gone.rebuild) {
          const months = await memory.months(task);
          const dated = items.flatMap((item) => {
            const source = cells.get(task.id, item.sessionId);
            return source && source.state !== "forgotten" ? [{ ...item, at: source.movedAt }] : [];
          }).sort((a, b) => a.at - b.at);
          if (!months || !dated.length) continue;
          await fold(task, memory, month, dated, months, async () =>
            dated.every((item) => cells.get(task.id, item.sessionId)?.state !== "forgotten"));
        }
      }
      cells.forgetDone(task.id, sessionId);
      return records;
    };
    const next: Promise<number | undefined> = (forgetting.get(key) ?? Promise.resolve(undefined))
      .then(run, run).finally(() => { if (forgetting.get(key) === next) forgetting.delete(key); });
    forgetting.set(key, next);
    return next;
  };

  /** The conversation each agent's last try ended with. */
  const forgetTried = new Map<string, string>();
  /** Finish forgets that did not, a few at a time and each in its turn. */
  const forgetAgain = async (task: ScheduleTask, waiting: readonly string[]): Promise<void> => {
    const last = forgetTried.get(task.id) ?? "";
    const turn = [...waiting.filter((id) => id > last), ...waiting.filter((id) => id <= last)];
    for (const sessionId of turn.slice(0, FORGET_RETRIES)) {
      if (stopped || isRemoved(task)) return;
      forgetTried.set(task.id, sessionId);
      await finishForget(task, sessionId);
    }
  };

  /** One agent's part of a tick. */
  const tend = async (task: ScheduleTask, share: TickShare): Promise<void> => {
    // Not waited for with nothing to do: a model call starts as soon as it can.
    if (unmirrored.get(task.id)?.size) await mirrorAgain(task);
    if (!serves(task)) return;
    await backfill(task, share);
    if (!serves(task)) return;
    const now = deps.now();
    // A cell moves when a run starts in it; one whose run ended lately is not idle either.
    const lively = new Set((task.history ?? []).flatMap((run) =>
      (run.sessionId && (isRunning(run) || exchangeAt(run) >= now - FOLLOW_UP_WINDOW_MS) ? [run.sessionId] : [])));
    for (const sessionId of cells.closeIdle(task.id, now, FOLLOW_UP_WINDOW_MS, lively)) summarise(task, sessionId);
    const archiving = share.archive !== false && await archiveOne(task);
    if (archiving) share.archive = false;
    if (!serves(task) || !share.ask) return;
    const [cell] = cells.dueForDigest(task.id, now, 1);
    if (cell && !asking.has(askingKey(cell))) {
      const { runs, whole, needsModel } = summarise(task, cell.sessionId);
      if (!whole || !runs.length) failed(cell, whole);
      const call = needsModel ? digest(task, cell, runs) : undefined;
      if (call) {
        share.ask = false;
        await call;
      }
      return;
    }
    if (!cell && !archiving) await consolidate(task, share);
  };

  return {
    eligible: keepsCells,

    runStarted(task, sessionId, at, closing) {
      if (!serves(task)) return;
      const steps: [string, () => void][] = [
        ["could not record a session", () => { cells.reopen(task.id, sessionId); cells.touch(task.id, sessionId, at); }],
        ["could not close a session", () => {
          if (closing && closing.sessionId !== sessionId) leave(task, closing.sessionId, at, closing.reason);
        }],
      ];
      for (const [failure, step] of steps) {
        try { step(); } catch (error) { warn(failure, error); }
      }
    },

    async lightSettled(task, run) {
      const { sessionId } = run;
      if (!sessionId) return false;
      // One the person wrote into is theirs to come back to.
      if (run.status === "ok" && run.signal === "quiet" && !run.steered && deps.sessions && !stopped) {
        try {
          if (await deps.sessions.deleteLight?.(task, run)) return true;
        } catch (error) {
          warn("could not delete a light check", error);
        }
        try {
          const session = await deps.sessions.state(task, sessionId);
          if (session?.state === "gone") return true;
          if (session?.state === "archived") return false;
          if (session?.state === "idle" && !stopped && await deps.sessions.archive(task, sessionId)) return false;
        } catch (error) {
          warn("could not archive a light check", error);
        }
      }
      // Still busy, or it could not be put away now: its age will do it.
      if (!serves(task)) return false;
      try { cells.light(task.id, sessionId, run.startedAt); } catch (error) { warn("could not record a light check", error); }
      return false;
    },

    baseline(task, sessionId, usedTokens) {
      if (!serves(task)) return undefined;
      try {
        const cell = cells.get(task.id, sessionId);
        if (!cell || cell.baseTokens !== undefined) return cell?.baseTokens;
        const settled = (task.history ?? []).some((run) =>
          run.sessionId === sessionId && !isRunning(run) && run.status !== "skipped");
        return settled && usedTokens && Number.isFinite(usedTokens)
          ? cells.setBase(task.id, sessionId, usedTokens)
          : undefined;
      } catch (error) {
        warn("could not measure a session", error);
        return undefined;
      }
    },

    async handover(task, exceptSessionId, prefer, personal = false) {
      if (!serves(task)) return undefined;
      try {
        const named = prefer && prefer !== exceptSessionId ? cells.get(task.id, prefer) : undefined;
        const recent = lately(task, exceptSessionId);
        const from = named && named.state !== "forgotten"
          ? [named, ...recent.filter((cell) => cell.sessionId !== named.sessionId)].slice(0, HANDOVER_CELLS)
          : recent;
        for (const cell of from) {
          const handover = await handoverFrom(task, cell, personal, personal && cell.sessionId === prefer);
          if (handover) return handover;
        }
        return undefined;
      } catch (error) {
        warn("could not prepare a handover", error);
        return undefined;
      }
    },

    digestSoon(task, sessionId) {
      if (!serves(task)) return;
      try {
        const cell = cells.get(task.id, sessionId);
        // One that failed lately has its own time to be tried again.
        if (cell?.state !== "closed" || (cell.digestNextAt ?? 0) > deps.now()) return;
        const { runs, whole } = runsOf(task, sessionId);
        if (whole && needsModelDigest(runs)) void digest(task, cell, runs);
      } catch (error) {
        warn("could not have a conversation summarised", error);
      }
    },

    async compacted(task, sessionId, summary, epochMarkerSeq) {
      if (!serves(task) || !deps.memory) return;
      try {
        if (cells.get(task.id, sessionId)?.state === "forgotten") return;
        const body = clip(clean(summary).trim(), EPISODE_LIMIT);
        if (!body) return;
        await deps.memory.upsert(task, `episode:${sessionId}:${epochMarkerSeq}`, {
          title: body, body, tags: ["kind:episode", "part"], lifecycle: "active", sessionId,
        });
        await sweep(task, sessionId);
      } catch (error) {
        warn("could not keep a compaction in memory", error);
      }
    },

    async tick(tasks, share = { ask: true, backfill: true, archive: true }) {
      for (const task of tasks) {
        try {
          // Also for an agent that keeps no cells now: the person asked.
          // Not waited for with nothing to do, as in `tend`.
          const unfinished = stopped || isRemoved(task) ? [] : cells.unfinished(task.id);
          if (unfinished.length) await forgetAgain(task, unfinished);
          if (!serves(task)) continue;
          await tend(task, share);
        } catch (error) {
          warn("could not tend an agent's sessions", error);
        }
        await breath();
      }
    },

    async forget(task, sessionId, options = {}) {
      try {
        const cell = cells.get(task.id, sessionId);
        if (!cell) return "not-found";
        // First, so that nothing under way writes it again.
        if (!cells.forget(task.id, sessionId)) return "failed";
        const records = await finishForget(task, sessionId);
        if (records === undefined) return "failed";
        if (options.deleteConversation) {
          if (!deps.sessions?.delete) return "failed";
          const session = await deps.sessions.state(task, sessionId);
          // Only a session known to be this agent's own is deleted.
          if (!session) return "failed";
          // Deleting would cut its turn off: it is left for the person to ask again.
          if ((session.state === "busy" && session.running)
            || (task.history ?? []).some((run) => run.sessionId === sessionId && isRunning(run))) return { records, running: true };
          if (session.state !== "gone") await deps.sessions.delete(task, sessionId);
        }
        return { records };
      } catch (error) {
        warn("could not forget a conversation", error);
        return "failed";
      }
    },

    agentRemoved(agentId, owner) {
      // A backfill under way must not bring its cells back.
      removed.set(agentId, owner);
      backfilled.delete(agentId);
      unmirrored.delete(agentId);
      cells.removeAgent(agentId);
    },
    stop() { stopped = true; },
  };
}
