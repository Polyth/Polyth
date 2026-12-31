// Host-wide test slots: at most N test files run at once on this machine,
// whichever checkout, worktree or agent started them.
//
// `node --test` runs every file in its own process, `availableParallelism() - 1`
// at a time per run, so two agents running a full suite used to start twice
// the processes and twice the memory. scripts/run-tests.mjs (and
// scripts/run-bounded-check.mjs) preload scripts/test-slot-preload.mjs into
// those processes: each takes a slot before its file loads and frees it when it
// exits, so every run on the host shares the same N and a focused run waits
// for one file, not for another agent's whole suite.
//
// A slot is a file in a per-user directory naming its holder. A holder that
// died, whose pid now belongs to another process, or that stopped its
// heartbeat is reclaimed, so a killed run never blocks the next one.
import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { availableParallelism, getPriority, setPriority, tmpdir, totalmem } from "node:os";
import { join } from "node:path";

export const SLOT_DIR_ENV = "POLYTH_TEST_SLOT_DIR";
export const SLOTS_ENV = "POLYTH_TEST_SLOTS";
export const RUN_ID_ENV = "POLYTH_TEST_RUN_ID";
/** Set in a process holding a slot, so the processes it starts (a forked
 *  worker, a nested run-tests) never wait for a second slot and deadlock. */
export const HELD_ENV = "POLYTH_TEST_SLOT_HELD";
export const HEARTBEAT_MS = 15_000;
/** A holder whose heartbeat stopped this long ago is reclaimed. */
export const STALE_MS = 5 * 60_000;
/** A file holding a slot this long is presumed hung and stops counting, so a
 *  suite stuck on a socket cannot take a slot from every run for hours. The
 *  slowest files in this repository finish in a few minutes. */
export const MAX_HOLD_MS = 20 * 60_000;
/** RAM the default count sets aside per slot. One apps/web test file peaks at
 *  200–450 MB; the rest covers the odd heavier suite and the runner. */
export const SLOT_MEMORY = 1024 ** 3;
/** Share of RAM all test files on the host may use together by default. */
export const MEMORY_SHARE = 0.25;

/** Everything a check starts inherits this, so a busy host serves the live
 *  Polyth server and the agents first; on an idle one it costs nothing. */
export const CHECK_NICE = 10;

/** Lowers this process and all it starts later. It never raises a run that is
 *  already lower, and a refusal does not fail the check. */
export function yieldCpu() {
  try {
    if (getPriority() < CHECK_NICE) setPriority(CHECK_NICE);
  } catch {
    // The run goes on at the priority it has.
  }
}

const SLOT_PREFIX = "slot-";
const SCRATCH_PREFIX = ".tmp-";

/** The slot directory. POSIX uses a fixed /tmp, not tmpdir(): the wrappers,
 *  harnesses and sandboxes give runs private TMPDIRs, and every run on the
 *  host must see the same slots. */
export function slotDir(env = process.env) {
  const configured = env[SLOT_DIR_ENV]?.trim();
  if (configured) return configured;
  if (process.platform === "win32") return join(env.LOCALAPPDATA || tmpdir(), "polyth-test-slots");
  return `/tmp/polyth-test-slots-${process.getuid()}`;
}

/** How many test files may run at once: POLYTH_TEST_SLOTS (0 turns the
 *  slots off), else a quarter of RAM at 1 GB a slot, at most one per CPU
 *  after the first, at least one. */
export function slotCount(env = process.env, { cpus = availableParallelism(), memory = totalmem() } = {}) {
  const configured = env[SLOTS_ENV]?.trim();
  if (configured) {
    const count = Number(configured);
    if (Number.isSafeInteger(count) && count >= 0) return count;
  }
  return Math.max(1, Math.min(cpus - 1, Math.floor((memory * MEMORY_SHARE) / SLOT_MEMORY)));
}

/** Creates the directory private to this user. False when it cannot be used
 *  safely (another owner, a symlink, a read-only sandbox): the caller then
 *  runs without slots rather than failing the tests. */
export function prepareSlotDir(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) return false;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

/** Linux process start time, so a reused pid is not mistaken for the holder. */
export function processStart(pid) {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readSlot(path) {
  let raw;
  let mtimeMs;
  try {
    raw = readFileSync(path, "utf8");
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
  let holder;
  try {
    holder = JSON.parse(raw);
  } catch {
    holder = undefined;
  }
  return { raw, holder, mtimeMs };
}

/** Whether a slot's holder is gone: dead, its pid reused, its heartbeat
 *  stopped, or holding it past MAX_HOLD_MS. Records are written whole, so an
 *  unreadable one is debris. */
export function holderGone(slot, { now = Date.now(), alive = processAlive, startOf = processStart } = {}) {
  const pid = slot.holder?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (!alive(pid)) return true;
  const since = Date.parse(slot.holder.since);
  if (Number.isFinite(since) && now - since > MAX_HOLD_MS) return true;
  if (slot.holder.start !== undefined) {
    const start = startOf(pid);
    if (start !== undefined && start !== slot.holder.start) return true;
  }
  return now - slot.mtimeMs > STALE_MS;
}

/** The live holders, for a waiting notice. */
export function listHolders(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const holders = [];
  for (const name of names) {
    if (!name.startsWith(SLOT_PREFIX)) continue;
    const slot = readSlot(join(dir, name));
    if (slot && !holderGone(slot)) holders.push({ slot: name, ...slot.holder });
  }
  return holders;
}

const scratchPath = (dir) => join(dir, `${SCRATCH_PREFIX}${process.pid}-${randomBytes(6).toString("hex")}`);

const unlinkQuietly = (path) => {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
};

/** Publishes the record under `path` only if nothing is there. The record is
 *  written to a scratch file and hard-linked, so a reader never sees it half
 *  written and two creators cannot both win. */
function create(dir, path, raw) {
  const scratch = scratchPath(dir);
  writeFileSync(scratch, raw, { flag: "wx", mode: 0o600 });
  try {
    linkSync(scratch, path);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  } finally {
    unlinkQuietly(scratch);
  }
}

/** Moves a dead holder's record aside. If a live process took the slot
 *  between the check and the move, its record is put back. */
function reclaim(dir, path, seen) {
  const aside = scratchPath(dir);
  try {
    renameSync(path, aside);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  let moved;
  try {
    moved = readFileSync(aside, "utf8");
  } catch {
    moved = undefined;
  }
  if (moved !== seen.raw) {
    try {
      linkSync(aside, path);
    } catch {
      // A third process already holds the slot again.
    }
  }
  unlinkQuietly(aside);
}

/** Scratch files a killed process left between write and link. */
function sweepScratch(dir, now = Date.now()) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(SCRATCH_PREFIX)) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs > 60_000) unlinkSync(path);
    } catch {
      // Removed by its owner meanwhile.
    }
  }
}

/** One pass over the slots; the path of the one taken, if any. */
export function tryTakeSlot(dir, slots, raw) {
  for (let index = 0; index < slots; index++) {
    const path = join(dir, `${SLOT_PREFIX}${index}`);
    if (create(dir, path, raw)) return path;
    const slot = readSlot(path);
    if (slot === undefined) {
      if (create(dir, path, raw)) return path;
      continue;
    }
    if (!holderGone(slot)) continue;
    reclaim(dir, path, slot);
    if (create(dir, path, raw)) return path;
  }
  return undefined;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for a free slot and holds it until `release()`. `onWait(waitedMs)`
 *  runs after every unsuccessful pass. Throws only on file-system errors
 *  other than contention. */
export async function acquireSlot({ dir, slots, record = {}, pollMs = 250, onWait } = {}) {
  sweepScratch(dir);
  const raw = JSON.stringify({ ...record, pid: process.pid, start: processStart(process.pid), since: new Date().toISOString() });
  const begin = Date.now();
  for (;;) {
    const path = tryTakeSlot(dir, slots, raw);
    if (path) return holdSlot(path, raw);
    onWait?.(Date.now() - begin);
    await sleep(pollMs + Math.random() * pollMs);
  }
}

function holdSlot(path, raw) {
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch {
      clearInterval(heartbeat);
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();
  let released = false;
  return {
    path,
    release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      try {
        if (readFileSync(path, "utf8") === raw) unlinkSync(path);
      } catch {
        // Reclaimed already.
      }
    },
  };
}
