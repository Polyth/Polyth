// Server side of "a process kept ready" (docs/architecture/multi-harness.md):
// the durable note of which reserved session ids own a waiting process, and
// the host-memory rule that decides whether one may wait at all.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { availableParallelism, freemem, loadavg, totalmem } from "node:os";
import { dirname } from "node:path";
import type { StandbyLedgerEntry } from "@polyth/harness-runtime";

const isEntry = (value: unknown): value is StandbyLedgerEntry => {
  const entry = value as Partial<StandbyLedgerEntry> | null;
  return typeof entry === "object" && entry !== null
    && [entry.sessionId, entry.spaceId, entry.projectId, entry.cwd, entry.harnessId].every((field) => typeof field === "string" && field.length > 0);
};

/**
 * One small file in the server's data directory. An entry is written before
 * the process it names is started and removed only when a chat owns that
 * process or its release is proven, so after any stop the file names every
 * process that may have been left without a chat. It holds ids and a path,
 * never a person or a credential.
 */
export function createStandbyLedger(file: string) {
  const read = (): StandbyLedgerEntry[] => {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
    } catch {
      return [];
    }
  };
  const write = (entries: StandbyLedgerEntry[]): void => {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(entries), { mode: 0o600 });
    renameSync(temp, file);
  };
  return {
    list: read,
    record(entry: StandbyLedgerEntry): void {
      write([...read().filter((item) => item.sessionId !== entry.sessionId), entry]);
    },
    remove(sessionId: string): void {
      const entries = read();
      const next = entries.filter((item) => item.sessionId !== sessionId);
      if (next.length !== entries.length) write(next);
    },
  };
}

const MIB = 1024 * 1024;
/** A waiting process may exist only while this much memory stays available. */
const SPARE_FLOOR_BYTES = 1024 * MIB;
const SPARE_FLOOR_SHARE = 0.1;

/** Memory the kernel says new work can still take, without swapping. */
export function availableMemoryBytes(meminfo?: string): number {
  try {
    const text = meminfo ?? readFileSync("/proc/meminfo", "utf8");
    const match = /^MemAvailable:\s+(\d+)\s*kB/m.exec(text);
    if (match) return Number(match[1]) * 1024;
  } catch { /* not Linux */ }
  return freemem();
}

/** Whether the host can afford a process that only waits. */
export function hostHasMemoryToSpare(available = availableMemoryBytes(), total = totalmem()): boolean {
  return available >= Math.max(SPARE_FLOOR_BYTES, total * SPARE_FLOOR_SHARE);
}

/** Whether a process can start in the background without taking processor
 *  time from a chat: at least one processor has been idle over the last minute. */
export function hostHasProcessorToSpare(load = loadavg()[0] ?? 0, processors = availableParallelism()): boolean {
  return load <= processors - 1;
}
