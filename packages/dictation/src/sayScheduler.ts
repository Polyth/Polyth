// Pending spoken reminders: one small document per Space and one in-memory
// timer per reminder. The document is the truth; timers are rebuilt from it at
// every start.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteSync } from "@polyth/plugins";

/** A reminder later than this is dropped instead of spoken out of the blue. */
export const SAY_LATE_LIMIT_MS = 6 * 60 * 60_000;
/** Timers sleep in short steps: Node caps one at 24.8 days, and a long one
 *  would also drift past the wall clock after the host sleeps. */
const MAX_SLEEP_MS = 60_000;
const RETRY_MS = 30_000;

export interface SayJob {
  id: string;
  spaceId: string;
  userId: string;
  sessionId: string;
  projectId: string;
  text: string;
  title: string;
  deliverAt: number;
  sound?: string;
  createdAt: number;
}

export interface SayClock {
  now(): number;
  /** Returns a function that cancels the timer. */
  after(ms: number, run: () => void): () => void;
}

export const systemClock: SayClock = {
  now: Date.now,
  after(ms, run) {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

export interface SayScheduler {
  /** Arms every stored reminder; safe to call again after `stop`. */
  start(): Promise<void>;
  stop(): void;
  add(job: SayJob): void;
  /** One person's reminders in one Space, soonest first. */
  list(spaceId: string, userId: string): SayJob[];
  /** Undefined when this person has no such reminder, or it is going out now. */
  cancel(spaceId: string, userId: string, id: string): SayJob | undefined;
}

const isJob = (value: unknown): value is SayJob => {
  const job = value as Partial<SayJob> | null;
  return !!job && typeof job.id === "string" && typeof job.userId === "string" && typeof job.sessionId === "string"
    && typeof job.projectId === "string" && typeof job.text === "string" && typeof job.title === "string"
    && Number.isFinite(job.deliverAt) && Number.isFinite(job.createdAt)
    && (job.sound === undefined || typeof job.sound === "string");
};

export function createSayScheduler(options: {
  /** The Space's reminder document. */
  file(spaceId: string): string;
  /** Every Space that may hold reminders. */
  spaceIds(): Promise<string[]>;
  deliver(job: SayJob): Promise<void>;
  clock?: SayClock;
  log?: (line: string) => void;
}): SayScheduler {
  const clock = options.clock ?? systemClock;
  const log = options.log ?? ((line: string) => console.warn(line));
  const timers = new Map<string, () => void>();
  const sending = new Set<string>();
  const warned = new Set<string>();
  let running = false;
  // A restart makes the timers and listings of an earlier run stale.
  let generation = 0;
  let cancelListRetry: (() => void) | null = null;

  const key = (spaceId: string, id: string) => `${spaceId}\0${id}`;

  /** Throws on an unreadable document so that it is never overwritten. */
  const read = (spaceId: string): SayJob[] => {
    const file = options.file(spaceId);
    if (!existsSync(file)) return [];
    const doc = JSON.parse(readFileSync(file, "utf8")) as { jobs?: unknown };
    if (!Array.isArray(doc.jobs)) throw new Error("spoken reminders document is malformed");
    // The folder decides the Space, never the stored field.
    return doc.jobs.filter(isJob).map((job) => ({ ...job, spaceId }));
  };
  const write = (spaceId: string, jobs: SayJob[]): void => {
    const file = options.file(spaceId);
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteSync(file, JSON.stringify({ v: 1, jobs }, null, 2), 0o600);
  };
  const remove = (spaceId: string, id: string): void => {
    write(spaceId, read(spaceId).filter((job) => job.id !== id));
  };

  const disarm = (spaceId: string, id: string): void => {
    timers.get(key(spaceId, id))?.();
    timers.delete(key(spaceId, id));
  };

  const arm = (spaceId: string, id: string, ms: number): void => {
    disarm(spaceId, id);
    if (!running) return;
    timers.set(key(spaceId, id), clock.after(Math.min(MAX_SLEEP_MS, Math.max(0, ms)), () => {
      timers.delete(key(spaceId, id));
      void fire(spaceId, id).catch((error: unknown) => {
        // One line per reminder, not one per retry.
        if (!warned.has(key(spaceId, id))) {
          warned.add(key(spaceId, id));
          log(`[dictation] spoken reminder ${id} could not be delivered yet: ${error instanceof Error ? error.message : String(error)}`);
        }
        arm(spaceId, id, RETRY_MS);
      });
    }));
  };

  const fire = async (spaceId: string, id: string): Promise<void> => {
    if (!running || sending.has(key(spaceId, id))) return;
    const job = read(spaceId).find((item) => item.id === id);
    if (!job) return;
    const late = clock.now() - job.deliverAt;
    if (late < 0) return arm(spaceId, id, -late);
    if (late > SAY_LATE_LIMIT_MS) {
      remove(spaceId, id);
      log(`[dictation] dropped spoken reminder ${id}: more than 6 hours late`);
      return;
    }
    sending.add(key(spaceId, id));
    try {
      // A repeat after a crash replaces the same notice: the host keys it by id.
      await options.deliver(job);
      remove(spaceId, id);
    } finally {
      sending.delete(key(spaceId, id));
    }
  };

  const load = async (run: number): Promise<void> => {
    let spaces: string[];
    try {
      spaces = await options.spaceIds();
    } catch {
      if (running && run === generation) cancelListRetry = clock.after(RETRY_MS, () => void load(run));
      return;
    }
    if (!running || run !== generation) return;
    for (const spaceId of spaces) {
      try {
        for (const job of read(spaceId)) {
          if (!timers.has(key(spaceId, job.id))) arm(spaceId, job.id, job.deliverAt - clock.now());
        }
      } catch (error) {
        log(`[dictation] spoken reminders of one Space could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  return {
    start() {
      if (running) return Promise.resolve();
      running = true;
      return load(++generation);
    },
    stop() {
      running = false;
      generation += 1;
      cancelListRetry?.();
      cancelListRetry = null;
      for (const cancel of timers.values()) cancel();
      timers.clear();
    },
    add(job) {
      write(job.spaceId, [...read(job.spaceId), job]);
      arm(job.spaceId, job.id, job.deliverAt - clock.now());
    },
    list: (spaceId, userId) => read(spaceId)
      .filter((job) => job.userId === userId)
      .sort((a, b) => a.deliverAt - b.deliverAt || a.createdAt - b.createdAt),
    cancel(spaceId, userId, id) {
      const job = read(spaceId).find((item) => item.id === id && item.userId === userId);
      if (!job || sending.has(key(spaceId, id))) return undefined;
      remove(spaceId, id);
      disarm(spaceId, id);
      return job;
    },
  };
}
