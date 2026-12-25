// The librarian keeps the record of an agent's sessions in step with its runs:
// a run opens the cell of its session and closes the one it leaves, and a
// closed cell gets the summary the next session starts from. The summary made
// from the run records stands at once; a small model may better it later.
//
// The store answers with an empty value when its file is locked, so nothing
// here takes one for proof that something is not there.
//
// Secrets are taken out here, as from a compaction: out of the runs before any
// text is made of them, and out of the model's answer before it is kept.
import { redactContinuity } from "@polyth/session";
import { CAPSULE_LIMIT, capsuleFromRuns, needsModelDigest, newestReport, runsBySession } from "./agentCapsule.ts";
import { DIGEST_SYSTEM_PROMPT, DIGEST_TIMEOUT_MS, digestPrompt, parseDigest } from "./agentDigest.ts";
import { zoneOf } from "./agentPrompt.ts";
import { FOLLOW_UP_WINDOW_MS, contextModeOf, exchangeAt } from "./agentThread.ts";
import type { AgentMemory } from "./agentMemory.ts";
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

/** `whole` is false when the archive could not be read now. */
export interface KnownRuns { runs: ScheduleRunRecord[]; whole: boolean }

/** What one tick may still do, whoever's turn it is; using it up sets it to false. */
export interface TickShare { ask: boolean; backfill: boolean }

export interface LibrarianDeps {
  cells: CellStore;
  /** The agent's runs for a session: document history plus the archive. */
  runsOf(task: ScheduleTask, sessionId: string): KnownRuns;
  /** A page of the agent's archived runs in the order of their ids, after that
   *  id; undefined when the archive could not be read now. */
  archived(task: ScheduleTask, after: string, limit: number): ScheduleRunRecord[] | undefined;
  /** One small-model completion; throws when it fails, undefined when there is no small model. */
  complete(task: ScheduleTask, system: string, prompt: string, timeoutMs: number): Promise<string | undefined>;
  /** The agent's memory, where summaries, threads and facts are kept for recall. */
  memory?: AgentMemory;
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
  baseline(task: ScheduleTask, sessionId: string, usedTokens: number | undefined): number | undefined;
  /** What the agent's last conversation, or the one `prefer` names, hands to a
   *  new session, still open or not. `wait`: a person wrote and is waiting, so
   *  try the model first for a closed one, and quote the newest report of the
   *  conversation `prefer` names: their message may answer it. */
  handover(task: ScheduleTask, exceptSessionId: string, prefer?: string, wait?: boolean): Promise<AgentHandover | undefined>;
  /** Close idle cells, digest one due cell, backfill once per agent: at most
   *  one model call and one agent's backfill, less what `share` has used up. */
  tick(tasks: readonly ScheduleTask[], share?: TickShare): Promise<void>;
  agentRemoved(agentId: string): void;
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
  /** The session's runs, fit to be told of. */
  const runsOf = (task: ScheduleTask, sessionId: string): KnownRuns => {
    const { runs, whole } = deps.runsOf(task, sessionId);
    return { runs: runs.map(cleanRun), whole };
  };
  const backfilled = new Set<string>();
  /** Ticks still to pass over an agent whose archive could not be read. */
  const backfillWait = new Map<string, number>();
  const removed = new Set<string>();
  /** Model calls under way, by cell: a second caller waits for the same answer. */
  const asking = new Map<string, Promise<void>>();
  let stopped = false;

  const serves = (task: ScheduleTask): boolean => !stopped && !removed.has(task.id) && keepsCells(task);
  const askingKey = (cell: AgentCell): string => JSON.stringify([cell.agentId, cell.sessionId]);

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
      run.sessionId !== undefined && (!known.has(run.sessionId) || again.has(run.sessionId));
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
    }
    return { runs, whole, needsModel };
  };

  /** A run left this session: close its cell, unless another run still works there. */
  const leave = (task: ScheduleTask, sessionId: string, at: number, reason: string): void => {
    const { runs } = deps.runsOf(task, sessionId);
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
      if (digest && unmoved(cell)) cells.setCapsule(cell.agentId, cell.sessionId, digest.capsule, "model", { digest });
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
  const handoverFrom = async (task: ScheduleTask, cell: AgentCell, wait: boolean, quote: boolean): Promise<AgentHandover | undefined> => {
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
    if (wait && cell.state === "closed") {
      const { runs, needsModel } = summarise(task, sessionId);
      // One that failed lately is not worth the person's wait.
      if (needsModel && (cell.digestNextAt ?? 0) <= deps.now()) await digest(task, cell, runs);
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
        const { runs, whole } = deps.runsOf(task, cell.sessionId);
        if (whole && !runs.length) continue;
      }
      found.push(cell);
    }
    return found;
  };

  /** One agent's part of a tick. */
  const tend = async (task: ScheduleTask, share: TickShare): Promise<void> => {
    await backfill(task, share);
    if (!serves(task)) return;
    const now = deps.now();
    // A cell moves when a run starts in it; one whose run ended lately is not idle either.
    const lively = new Set((task.history ?? []).flatMap((run) =>
      (run.sessionId && (isRunning(run) || exchangeAt(run) >= now - FOLLOW_UP_WINDOW_MS) ? [run.sessionId] : [])));
    for (const sessionId of cells.closeIdle(task.id, now, FOLLOW_UP_WINDOW_MS, lively)) summarise(task, sessionId);
    if (!share.ask) return;
    const [cell] = cells.dueForDigest(task.id, now, 1);
    if (!cell || asking.has(askingKey(cell))) return;
    const { runs, whole, needsModel } = summarise(task, cell.sessionId);
    if (!whole || !runs.length) failed(cell, whole);
    const call = needsModel ? digest(task, cell, runs) : undefined;
    if (!call) return;
    share.ask = false;
    await call;
  };

  return {
    eligible: keepsCells,

    runStarted(task, sessionId, at, closing) {
      if (!serves(task)) return;
      const steps: [string, () => void][] = [
        ["could not record a session", () => { cells.touch(task.id, sessionId, at); }],
        ["could not close a session", () => {
          if (closing && closing.sessionId !== sessionId) leave(task, closing.sessionId, at, closing.reason);
        }],
      ];
      for (const [failure, step] of steps) {
        try { step(); } catch (error) { warn(failure, error); }
      }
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

    async handover(task, exceptSessionId, prefer, wait = false) {
      if (!serves(task)) return undefined;
      try {
        const named = prefer && prefer !== exceptSessionId ? cells.get(task.id, prefer) : undefined;
        const recent = lately(task, exceptSessionId);
        const from = named && named.state !== "forgotten"
          ? [named, ...recent.filter((cell) => cell.sessionId !== named.sessionId)].slice(0, HANDOVER_CELLS)
          : recent;
        for (const cell of from) {
          const handover = await handoverFrom(task, cell, wait, wait && cell.sessionId === prefer);
          if (handover) return handover;
        }
        return undefined;
      } catch (error) {
        warn("could not prepare a handover", error);
        return undefined;
      }
    },

    async tick(tasks, share = { ask: true, backfill: true }) {
      for (const task of tasks) {
        if (!serves(task)) continue;
        try {
          await tend(task, share);
        } catch (error) {
          warn("could not tend an agent's sessions", error);
        }
        await breath();
      }
    },

    agentRemoved(agentId) {
      // A backfill under way must not bring its cells back.
      removed.add(agentId);
      cells.removeAgent(agentId);
    },
    stop() { stopped = true; },
  };
}
