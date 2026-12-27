/**
 * What the event-loop thread got from the machine during a stall.
 *
 * A late timer looks the same whether our code was slow or the process was
 * not run at all. On 2026-12-26 a 63 s stall was taken for a slow database
 * read while the thread had been runnable and got almost no processor time.
 * These counters separate the two; each reading costs tens of microseconds.
 */
import { readFileSync } from "node:fs";

export interface StallCost {
  /** Processor time this thread used. */
  cpuMs: number;
  /** Time it was ready to run but queued behind others (Linux). */
  queuedMs?: number;
  /** Time a virtual machine's host kept from it, summed over all its
   *  processors (Linux). */
  stolenMs?: number;
}

/** /proc counts processor time in ticks of 1/100 s on every Linux Node runs on. */
const TICK_MS = 10;
/** A stall is explained by whatever filled at least this share of it. */
const MAIN_SHARE = 0.5;

/** `schedstat`: ns run, ns queued, slices. */
export function parseRunQueueWait(text: string): number | undefined {
  const queued = Number(text.split(" ")[1] ?? NaN);
  return Number.isFinite(queued) ? queued / 1e6 : undefined;
}

/** The `cpu` line of /proc/stat: user nice system idle iowait irq softirq steal. */
export function parseMachineSteal(text: string): number | undefined {
  const steal = Number(/^cpu +(?:\d+ +){7}(\d+)/.exec(text)?.[1] ?? NaN);
  return Number.isFinite(steal) ? steal * TICK_MS : undefined;
}

function readCounter(path: string, parse: (text: string) => number | undefined): number | undefined {
  if (process.platform !== "linux") return undefined;
  try { return parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

function threadCpuMs(): number {
  // Older supported Node versions count only the whole process.
  const { user, system } = process.threadCpuUsage?.() ?? process.cpuUsage();
  return (user + system) / 1_000;
}

/** Each call returns the cost since the call before it. */
export function createStallMeter(): () => StallCost {
  const read = () => ({
    cpu: threadCpuMs(),
    queued: readCounter("/proc/thread-self/schedstat", parseRunQueueWait),
    stolen: readCounter("/proc/stat", parseMachineSteal),
  });
  let last = read();
  return () => {
    const before = last;
    last = read();
    return {
      cpuMs: last.cpu - before.cpu,
      ...(last.queued !== undefined && before.queued !== undefined ? { queuedMs: last.queued - before.queued } : {}),
      ...(last.stolen !== undefined && before.stolen !== undefined ? { stolenMs: last.stolen - before.stolen } : {}),
    };
  };
}

export function describeStallCost(blockedMs: number, cost: StallCost): string {
  const seconds = (ms: number): string => `${(ms / 1_000).toFixed(1)}s`;
  const parts = [`ran ${seconds(cost.cpuMs)}`];
  if (cost.queuedMs !== undefined) parts.push(`queued ${seconds(cost.queuedMs)} for a processor`);
  if (cost.stolenMs !== undefined) parts.push(`${seconds(cost.stolenMs)} taken by the VM host`);
  const main = blockedMs * MAIN_SHARE;
  const verdict = cost.cpuMs >= main ? "slow code"
    : (cost.queuedMs ?? 0) + (cost.stolenMs ?? 0) >= main ? "the machine did not run it"
    : cost.queuedMs === undefined ? "not slow code"
    : "it waited (disk, swap, a synchronous call or a paused process)";
  return `${parts.join(", ")}: ${verdict}`;
}
