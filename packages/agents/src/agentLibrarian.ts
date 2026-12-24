// The librarian keeps the record of an agent's sessions in step with its runs:
// a run opens the cell of its session and closes the one it leaves, and a
// closed cell gets the summary the next session starts from. The summary made
// from the run records stands at once; a small model may better it later.
//
// The store answers with an empty value when its file is locked, so nothing
// here takes one for proof that something is not there.
import { capsuleFromRuns, needsModelDigest, runsBySession } from "./agentCapsule.ts";
import { DIGEST_SYSTEM_PROMPT, DIGEST_TIMEOUT_MS, digestPrompt, parseDigest } from "./agentDigest.ts";
import { zoneOf } from "./agentPrompt.ts";
import { FOLLOW_UP_WINDOW_MS, contextModeOf, exchangeAt } from "./agentThread.ts";
import type { AgentCell, CellStore } from "./cellStore.ts";
import type { ScheduleRunRecord, ScheduleTask } from "./index.ts";

/** Small-model calls the librarian makes for one agent in a (UTC) day. */
export const LIBRARIAN_DAILY_CALLS = 20;
/** After this many failures the summary from the runs stands. */
const DIGEST_ATTEMPTS = 6;
const RETRY_MS = 5 * 60_000;

export interface LibrarianDeps {
  cells: CellStore;
  /** The agent's runs for a session: document history plus the archive. Without a session, all of them. */
  runsOf(task: ScheduleTask, sessionId?: string): ScheduleRunRecord[];
  /** One small-model completion; throws or returns undefined when unavailable. */
  complete(task: ScheduleTask, system: string, prompt: string, timeoutMs: number): Promise<string | undefined>;
  now(): number;
}

export interface AgentHandover { sessionId: string; capsule: string; threads: string[]; at: number }

export interface Librarian {
  /** One owner, not a loop file, not a chosen session. Nothing is done for any other agent. */
  eligible(task: ScheduleTask): boolean;
  /** A run starts in `sessionId`. `closing` names the session it leaves, with why. Never throws. */
  runStarted(task: ScheduleTask, sessionId: string, at: number, closing?: { sessionId: string; reason: string }): void;
  /** The capsule a new session starts from. `wait`: try the model first (a person is waiting). */
  handover(task: ScheduleTask, exceptSessionId: string, prefer?: string, wait?: boolean): Promise<AgentHandover | undefined>;
  /** Close idle cells, digest one due cell, backfill once per agent. At most
   *  one model call, none with `mayAsk` false; true when one was made. */
  tick(tasks: readonly ScheduleTask[], mayAsk?: boolean): Promise<boolean>;
  agentRemoved(agentId: string): void;
  /** The package stops: an answer still on its way is dropped, so it does not open the file again. */
  stop(): void;
}

const warn = (what: string, error: unknown): void =>
  console.warn(`[schedule] librarian ${what}`, error instanceof Error ? error.message : error);

const lastMoved = (runs: readonly ScheduleRunRecord[]): number => Math.max(...runs.map(exchangeAt));
const isRunning = (run: ScheduleRunRecord): boolean => run.status === "running";

export function createLibrarian(deps: LibrarianDeps): Librarian {
  const { cells } = deps;
  const backfilled = new Set<string>();
  /** Model calls under way, by cell: a second caller waits for the same answer. */
  const asking = new Map<string, Promise<void>>();
  let stopped = false;

  const eligible = (task: ScheduleTask): boolean =>
    Boolean(task.ownerUserId) && task.source !== "loop-file" && contextModeOf(task) !== "existing-session";
  const serves = (task: ScheduleTask): boolean => !stopped && eligible(task);
  const askingKey = (cell: AgentCell): string => JSON.stringify([cell.agentId, cell.sessionId]);

  /** Cells for the sessions from before there were any, once per process. */
  const backfill = (task: ScheduleTask): void => {
    if (backfilled.has(task.id)) return;
    if (!cells.latestWithCapsule(task.id)) {
      const sessions = [...runsBySession(deps.runsOf(task))];
      if (!sessions.length) return;
      cells.backfill(task.id, sessions.map(([sessionId, runs]) => ({
        sessionId,
        openedAt: Math.min(...runs.map((run) => run.startedAt)),
        movedAt: lastMoved(runs),
        capsule: capsuleFromRuns(runs, zoneOf(task)),
      })));
      // Not there: the file was locked, so it is done another time.
      if (!cells.get(task.id, sessions[0]![0])) return;
      for (const [sessionId, runs] of sessions) if (runs.some(isRunning)) cells.touch(task.id, sessionId, lastMoved(runs));
    }
    backfilled.add(task.id);
  };

  /** Keep what the runs say of a closed cell. `needsModel`: a small model should better it. */
  const summarise = (task: ScheduleTask, sessionId: string): { runs: ScheduleRunRecord[]; needsModel: boolean } => {
    const runs = deps.runsOf(task, sessionId);
    const needsModel = needsModelDigest(runs);
    // No runs may be a locked archive: the cell keeps what it has and stays due.
    if (runs.length) cells.setCapsule(task.id, sessionId, capsuleFromRuns(runs, zoneOf(task)) ?? "", "runs", { done: !needsModel });
    return { runs, needsModel };
  };

  /** A run left this session: close its cell, unless another run still works there. */
  const leave = (task: ScheduleTask, sessionId: string, at: number, reason: string): void => {
    const runs = deps.runsOf(task, sessionId);
    if (runs.some(isRunning)) return;
    if (!cells.get(task.id, sessionId)) cells.touch(task.id, sessionId, runs.length ? lastMoved(runs) : at);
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

  const failed = (cell: AgentCell): void => {
    if (!unmoved(cell)) return;
    if (cell.digestAttempts + 1 < DIGEST_ATTEMPTS) {
      cells.digestFailed(cell.agentId, cell.sessionId, deps.now() + RETRY_MS * 2 ** cell.digestAttempts);
      return;
    }
    const { capsule = "", capsuleSource = "runs" } = cells.get(cell.agentId, cell.sessionId) ?? cell;
    cells.setCapsule(cell.agentId, cell.sessionId, capsule, capsuleSource, { done: true });
  };

  const ask = async (task: ScheduleTask, cell: AgentCell, prompt: string): Promise<void> => {
    const keep = async (): Promise<boolean> => {
      const digest = parseDigest(await deps.complete(task, DIGEST_SYSTEM_PROMPT, prompt, DIGEST_TIMEOUT_MS));
      if (digest && unmoved(cell)) cells.setCapsule(cell.agentId, cell.sessionId, digest.capsule, "model", { digest });
      return !!digest;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), DIGEST_TIMEOUT_MS);
      timer.unref?.();
    });
    let kept = false;
    try {
      // An answer after the timeout is still kept when it comes.
      kept = await Promise.race([keep(), timeout]);
    } catch (error) {
      warn("could not have a conversation summarised", error);
    } finally {
      clearTimeout(timer);
    }
    if (!kept) failed(cell);
  };

  /** Have the small model summarise a closed cell. Undefined when the day's calls are used up. */
  const digest = (task: ScheduleTask, cell: AgentCell, runs: readonly ScheduleRunRecord[]): Promise<void> | undefined => {
    const key = askingKey(cell);
    const under = asking.get(key);
    if (under) return under;
    const prompt = digestPrompt(runs, zoneOf(task));
    const day = new Date(deps.now()).toISOString().slice(0, 10);
    if (!prompt || !cells.spend(task.id, day, LIBRARIAN_DAILY_CALLS)) return undefined;
    const call = ask(task, cell, prompt).finally(() => { asking.delete(key); });
    asking.set(key, call);
    return call;
  };

  /** One agent's share of a tick. True when the model was asked. */
  const tend = async (task: ScheduleTask, mayAsk: boolean): Promise<boolean> => {
    backfill(task);
    const running = new Set((task.history ?? []).flatMap((run) => (isRunning(run) && run.sessionId ? [run.sessionId] : [])));
    for (const sessionId of cells.closeIdle(task.id, deps.now(), FOLLOW_UP_WINDOW_MS, running)) summarise(task, sessionId);
    if (!mayAsk) return false;
    const [cell] = cells.dueForDigest(task.id, deps.now(), 1);
    if (!cell || asking.has(askingKey(cell))) return false;
    const { runs, needsModel } = summarise(task, cell.sessionId);
    if (!runs.length) failed(cell);
    const call = needsModel ? digest(task, cell, runs) : undefined;
    await call;
    return !!call;
  };

  return {
    eligible,

    runStarted(task, sessionId, at, closing) {
      if (!serves(task)) return;
      const steps: [string, () => void][] = [
        ["could not record earlier sessions", () => backfill(task)],
        ["could not record a session", () => { cells.touch(task.id, sessionId, at); }],
        ["could not close a session", () => {
          if (closing && closing.sessionId !== sessionId) leave(task, closing.sessionId, at, closing.reason);
        }],
      ];
      for (const [failure, step] of steps) {
        try { step(); } catch (error) { warn(failure, error); }
      }
    },

    async handover(task, exceptSessionId, prefer, wait = false) {
      if (!serves(task)) return undefined;
      try {
        backfill(task);
        const named = prefer && prefer !== exceptSessionId ? cells.get(task.id, prefer) : undefined;
        let cell = named?.capsule && named.state !== "forgotten" ? named : cells.latestWithCapsule(task.id, exceptSessionId);
        if (!cell) return undefined;
        if (wait && cell.state === "closed") {
          const { runs, needsModel } = summarise(task, cell.sessionId);
          if (needsModel) await digest(task, cell, runs);
          cell = (stopped ? undefined : cells.get(task.id, cell.sessionId)) ?? cell;
        }
        if (!cell.capsule || cell.state === "forgotten") return undefined;
        return {
          sessionId: cell.sessionId,
          capsule: cell.capsule,
          // A summary from the runs may be newer than the digest beside it.
          threads: cell.capsuleSource === "model"
            ? (cell.digest?.threads ?? []).filter((thread) => thread.open).map((thread) => thread.text)
            : [],
          at: cell.movedAt,
        };
      } catch (error) {
        warn("could not prepare a handover", error);
        return undefined;
      }
    },

    async tick(tasks, mayAsk = true) {
      let asked = false;
      for (const task of tasks) {
        if (!serves(task)) continue;
        try {
          if (await tend(task, mayAsk && !asked)) asked = true;
        } catch (error) {
          warn("could not tend an agent's sessions", error);
        }
      }
      return asked;
    },

    agentRemoved: (agentId) => cells.removeAgent(agentId),
    stop() { stopped = true; },
  };
}
