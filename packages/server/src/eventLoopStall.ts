/**
 * Event-loop stall reporting.
 *
 * Every store and session read in this server is synchronous, so one slow
 * query, history parse or GC pause blocks all HTTP. Nothing can log while the
 * loop is blocked, but a timer that wakes up late knows how long it was held:
 * this records the stall once the loop runs again, so a stall that recovers on
 * its own (or one the supervisor's liveness watchdog kills) leaves evidence.
 *
 * Every report says whether the thread was computing, waiting or not run at all
 * (stallCost.ts), so a starved server is not taken for slow code.
 *
 * With `record` on, the report also names the code that held the loop
 * (stallRecorder.ts), and shorter stalls and long busy stretches count too.
 */
import { performance } from "node:perf_hooks";
import { createStallMeter, describeStallCost, type StallCost } from "./stallCost.ts";
import { startStallRecorder, type StallRecorder } from "./stallRecorder.ts";

/** Timer cadence; the expected wake-up time is measured against it. */
const STALL_SAMPLE_MS = 500;
/** Lateness worth a warning. Below this, ordinary bursts and GC stay quiet. */
const STALL_WARN_MS = 1_000;
/** The same while recording, when a report can say what held the loop. */
const RECORDED_WARN_MS = 400;
/** The loop kept turning for this long, but never had a moment to spare. */
const BUSY_WARN_MS = 3_000;
const BUSY_SHARE = 0.9;
/** How often `record` is asked, and how much a quiet server keeps recorded. */
const RECORD_POLL_MS = 30_000;

export interface EventLoopStall {
  /** How long the loop was held beyond the scheduled wake-up. */
  blockedMs: number;
  /** When the loop ran again. */
  endedAt: number;
  /** What the thread got from the machine meanwhile. */
  cost?: StallCost;
  /** The call path that held it, while recording. */
  where?: string;
}

interface EventLoopStallWatchOptions {
  report?: (stall: EventLoopStall) => void;
  now?: () => number;
  sampleMs?: number;
  warnMs?: number;
  /** Whether to record what the loop runs. Asked now and then while the watch
   *  runs, so an operator can switch it without a restart. */
  record?: () => boolean;
}

export function defaultStallReport(stall: EventLoopStall): void {
  const memory = process.memoryUsage();
  const mb = (bytes: number): number => Math.round(bytes / 1_048_576);
  console.warn(
    `[polyth] event loop blocked for ${(stall.blockedMs / 1000).toFixed(1)}s`
      + ` (resumed ${new Date(stall.endedAt).toISOString()}, rss=${mb(memory.rss)}MB heapUsed=${mb(memory.heapUsed)}MB)`
      + (stall.cost ? ` ${describeStallCost(stall.blockedMs, stall.cost)}` : "")
      + (stall.where ? `\n[polyth] held by ${stall.where}` : ""),
  );
}

/** Start sampling; returns a disposer. The timer never holds the process open. */
export function watchEventLoopStalls(options: EventLoopStallWatchOptions = {}): () => void {
  const now = options.now ?? Date.now;
  const sampleMs = options.sampleMs ?? STALL_SAMPLE_MS;
  const report = options.report ?? defaultStallReport;
  let recorder: StallRecorder | undefined;
  let askedAt = now();
  const followRecordSwitch = (): void => {
    const wanted = options.record?.() ?? false;
    if (wanted && recorder) recorder.renew();
    else if (wanted) recorder = startStallRecorder();
    else {
      recorder?.stop();
      recorder = undefined;
    }
    askedAt = now();
  };
  followRecordSwitch();

  let load = performance.eventLoopUtilization();
  let busySince: number | undefined;
  /** Many short pieces in a row delay every request like one long stall does. */
  const reportBusyStretch = (current: number, blockedMs: number): void => {
    const latest = performance.eventLoopUtilization();
    const busy = performance.eventLoopUtilization(latest, load).utilization >= BUSY_SHARE;
    load = latest;
    if (busy) {
      busySince ??= current - sampleMs - Math.max(0, blockedMs);
      return;
    }
    const lastedMs = busySince === undefined ? 0 : current - sampleMs - busySince;
    busySince = undefined;
    if (lastedMs < BUSY_WARN_MS) return;
    const where = recorder?.read(lastedMs + sampleMs);
    if (where) console.warn(`[polyth] event loop busy for ${(lastedMs / 1000).toFixed(1)}s, held by ${where}`);
  };

  const meter = createStallMeter();
  let expected = now() + sampleMs;
  const timer = setInterval(() => {
    const current = now();
    const blockedMs = current - expected;
    const cost = meter();
    if (blockedMs >= (options.warnMs ?? (recorder ? RECORDED_WARN_MS : STALL_WARN_MS))) {
      const where = recorder?.read(blockedMs);
      report({ blockedMs, endedAt: current, cost, ...(where ? { where } : {}) });
    }
    if (recorder) reportBusyStretch(current, blockedMs);
    if (current - askedAt >= RECORD_POLL_MS) followRecordSwitch();
    // Taken last: reading a recording must not count as the next stall.
    expected = now() + sampleMs;
  }, sampleMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    recorder?.stop();
    recorder = undefined;
  };
}
