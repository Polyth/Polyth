#!/usr/bin/env node
// Runs the Node test runner inside a private temporary directory
// (scripts/run-tmp.mjs), removed afterwards, so fixtures that suites never
// remove do not accumulate in the shared /tmp. Arguments are passed through
// verbatim, so `npm test -- --test-name-pattern=...` and a single
// `node scripts/run-tests.mjs <file>` both work.
//
// It also stops a run that is exhausting the machine. A runaway suite can eat
// all memory before any per-process limit trips: V8's heap cap does not bound
// what the runner serialises between processes, and a failed assertion holding
// a happy-dom node once serialised its whole window (~40 GB on a 16 GB host),
// crashing the desktop app and every agent turn it ran. When free memory falls
// under the floor for two samples in a row, the whole test process tree is
// killed and the run fails. POLYTH_TEST_MIN_FREE_MB sets the floor; 0 disables.
// Before that, on Linux, any single process of the run resident past
// POLYTH_TEST_MAX_PROCESS_MB (3 GB) is killed on its own.
//
// Every test-file process takes one of the host's test slots first
// (scripts/test-slots.mjs), so runs started by several agents at once share
// one bounded set of processes instead of each starting cpus-1 of them.
// POLYTH_TEST_SLOTS sets how many; 0 turns the slots off.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism, freemem, totalmem } from "node:os";
import { relative } from "node:path";
import { createRunTmp } from "./run-tmp.mjs";
import { RUN_ID_ENV, SLOT_DIR_ENV, listHolders, prepareSlotDir, slotCount, slotDir, yieldCpu } from "./test-slots.mjs";

yieldCpu();
const MB = 1024 * 1024;
const args = process.argv.slice(2);
// Resolved before the private TMPDIR replaces this environment's, so the test
// processes agree on the directory with every other run.
const dir = slotDir();
let slots = slotCount();
if (slots > 0 && !prepareSlotDir(dir)) {
  console.error(`[run-tests] cannot use the host test slot directory ${dir}; this run does not share the host's test slots.`);
  slots = 0;
}
const slotEnv = {};
const runnerArgs = ["--experimental-strip-types"];
if (slots > 0) {
  slotEnv[SLOT_DIR_ENV] = dir;
  slotEnv[RUN_ID_ENV] = randomUUID();
  runnerArgs.push(`--import=${new URL("./test-slot-preload.mjs", import.meta.url).href}`);
  // More processes than slots would only wait, each holding its memory.
  if (!args.some((arg) => arg.startsWith("--test-concurrency"))) {
    runnerArgs.push(`--test-concurrency=${Math.max(1, Math.min(slots, availableParallelism() - 1))}`);
  }
}
const runTmp = createRunTmp();
const env = { ...process.env, ...runTmp.env, ...slotEnv };
const windows = process.platform === "win32";
const child = spawn(
  process.execPath,
  [...runnerArgs, "--test", ...args],
  // Its own process group off Windows, so the guard can stop the test workers
  // too, not just the runner that spawned them.
  { stdio: "inherit", env, detached: !windows },
);

const cleanup = runTmp.cleanup;

const signalTree = (signal) => {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  if (windows) {
    if (signal === "SIGKILL") spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
    else child.kill(signal);
    return;
  }
  try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
};

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => signalTree(signal));
}

/** The free-memory floor: 10% of RAM, at least 1 GB (a runaway was measured
 *  taking ~1 GB/s, so the floor must outlast a few samples), but never above
 *  half of what is free at the start, so a busy machine can still run tests. */
const memoryFloor = () => {
  const configured = process.env.POLYTH_TEST_MIN_FREE_MB;
  if (configured !== undefined && configured.trim() !== "") {
    const mb = Number(configured);
    return Number.isFinite(mb) && mb > 0 ? mb * MB : 0;
  }
  return Math.min(Math.max(1024 * MB, totalmem() * 0.1), freemem() / 2);
};

// Say once per other run that this one shares the slots with it, so a slower
// run has a visible reason whatever reporter is in use.
if (slots > 0) {
  const announced = new Set();
  const watch = setInterval(() => {
    for (const holder of listHolders(dir)) {
      const other = holder.run ?? holder.cwd;
      if (holder.run === slotEnv[RUN_ID_ENV] || announced.has(other)) continue;
      announced.add(other);
      console.error(`[run-tests] sharing the host's ${slots} test slots with another run in ${holder.cwd}; test files wait for a free slot (POLYTH_TEST_SLOTS sets the count).`);
    }
  }, 5_000);
  watch.unref();
}

/** Per-process cap, Linux only: any process of the run (a test file, a
 *  browser or bundler it starts) resident past it is killed on its own, so
 *  that file fails and the rest of the run goes on. A failed assert holding a
 *  Playwright handle grew one test process to 12 GB in 90 s under a
 *  two-run load. Every test file in this repository fits in 3 GB with all it
 *  starts. POLYTH_TEST_MAX_PROCESS_MB sets the cap; 0 disables. */
const processCap = () => {
  const configured = process.env.POLYTH_TEST_MAX_PROCESS_MB;
  if (configured !== undefined && configured.trim() !== "") {
    const mb = Number(configured);
    return Number.isFinite(mb) && mb > 0 ? mb : 0;
  }
  return 3072;
};

/** The run's processes, each with the test file its branch belongs to. */
function processTree(root) {
  const tree = [];
  const queue = [[root, undefined]];
  while (queue.length > 0) {
    const [pid, file] = queue.pop();
    tree.push({ pid, file });
    let tasks;
    try {
      tasks = readdirSync(`/proc/${pid}/task`);
    } catch {
      continue;
    }
    for (const task of tasks) {
      let children;
      try {
        children = readFileSync(`/proc/${pid}/task/${task}/children`, "utf8");
      } catch {
        continue;
      }
      for (const entry of children.split(" ")) {
        const childPid = Number(entry);
        if (!Number.isSafeInteger(childPid) || childPid <= 0) continue;
        // The runner starts one process per file, with the file last.
        queue.push([childPid, file ?? (pid === root ? commandFile(childPid) : undefined)]);
      }
    }
  }
  return tree;
}

function commandFile(pid) {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    return argv.at(-1);
  } catch {
    return undefined;
  }
}

function residentMb(pid) {
  try {
    const match = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return match ? Number(match[1]) / 1024 : 0;
  } catch {
    return 0;
  }
}

const cap = processCap();
if (cap > 0 && process.platform === "linux" && existsSync(`/proc/${process.pid}/task/${process.pid}/children`)) {
  const killed = new Set();
  const watch = setInterval(() => {
    if (child.pid === undefined) return;
    for (const { pid, file } of processTree(child.pid)) {
      const resident = residentMb(pid);
      if (resident <= cap || killed.has(pid)) continue;
      killed.add(pid);
      const what = pid === child.pid ? "the test runner" : file ? relative(process.cwd(), file) : `process ${pid}`;
      console.error(`\n[run-tests] killed ${what}: ${Math.round(resident)} MB resident, over the ${cap} MB per-process cap (POLYTH_TEST_MAX_PROCESS_MB). Usually a failed assert was given a DOM node or a Playwright handle and is serialising its whole object graph; assert a boolean or a count instead.`);
      if (pid === child.pid) signalTree("SIGKILL");
      else {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  }, 500);
  watch.unref();
}

let memoryStop;
const floor = memoryFloor();
if (floor > 0) {
  let low = 0;
  const guard = setInterval(() => {
    const free = freemem();
    low = free < floor ? low + 1 : 0;
    if (low < 2) return;
    clearInterval(guard);
    memoryStop = `only ${Math.round(free / MB)} MB of memory left (floor ${Math.round(floor / MB)} MB)`;
    console.error(`\n[run-tests] stopped: ${memoryStop}. A suite is running away with memory; run the files one at a time to find it. POLYTH_TEST_MIN_FREE_MB sets the floor (0 disables).`);
    signalTree("SIGKILL");
  }, 250);
  guard.unref();
}

child.on("exit", (code, signal) => {
  cleanup();
  if (memoryStop) process.exit(1);
  if (signal) {
    // Re-raise without the forwarding handler, which would swallow it and
    // let the wrapper exit 0.
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
child.on("error", (error) => {
  cleanup();
  console.error(`[run-tests] failed to start the test runner: ${String(error)}`);
  process.exit(1);
});
