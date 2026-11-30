/**
 * Ownership record and stale-directory sweep for `scripts/agent-beta.ts`.
 *
 * Each beta lives in `<tmpdir>/polyth-agent-beta-XXXXXX/` and the launcher
 * removes it on a normal exit or SIGINT/SIGTERM/SIGHUP. Nothing can run when
 * the launcher is killed outright (SIGKILL, OOM, a runtime teardown), so the
 * directory records who owns it (`owner.json`) and every launch sweeps the
 * directories whose owners are provably gone.
 */
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const AGENT_BETA_DIR_PREFIX = "polyth-agent-beta-";
export const AGENT_BETA_OWNER_FILE = "owner.json";
/** A directory without an ownership record (written by a launcher older than
 *  the record) is only reaped once it is this old and its data is unlocked. */
export const AGENT_BETA_UNRECORDED_MIN_AGE_MS = 60 * 60 * 1000;

const DATA_DIRECTORY_LEASE_FILE = ".polyth-writer.lock";
const SQLITE_BUSY = 5;

export type ProcessIdentity = {
  pid: number;
  /** Linux `/proc/<pid>/stat` start time, so a reused pid is not mistaken
   *  for the owner. `null` where the platform does not expose it. */
  start: string | null;
};

export type AgentBetaOwner = {
  version: 1;
  bootId: string | null;
  launcher: ProcessIdentity;
  server: ProcessIdentity | null;
  createdAt: string;
};

const readBootId = (): string | null => {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
};

const readStat = (pid: number): { state: string; start: string } | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Fields after the parenthesised command start at field 3 (state); start time is field 22.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] && fields[19] ? { state: fields[0], start: fields[19] } : null;
  } catch {
    return null;
  }
};

export const processIdentity = (pid: number): ProcessIdentity => ({ pid, start: readStat(pid)?.start ?? null });

/** Whether the recorded process is still the same running process. */
export const processAlive = (identity: ProcessIdentity, recordedBootId: string | null): boolean => {
  if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0) return false;
  const bootId = readBootId();
  if (recordedBootId && bootId && recordedBootId !== bootId) return false;
  try {
    process.kill(identity.pid, 0);
  } catch {
    // ESRCH: gone. EPERM: the pid now belongs to another user, so not ours.
    return false;
  }
  const stat = readStat(identity.pid);
  // No /proc to compare against: a live pid has to count as the owner.
  if (!stat) return true;
  // A killed process its parent has not reaped yet is gone too.
  if (stat.state === "Z" || stat.state === "X") return false;
  return !identity.start || stat.start === identity.start;
};

export const writeAgentBetaOwner = async (tempRoot: string, owner: AgentBetaOwner): Promise<void> => {
  const file = join(tempRoot, AGENT_BETA_OWNER_FILE);
  const pending = `${file}.${process.pid}.tmp`;
  await writeFile(pending, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  await rename(pending, file);
};

export const newAgentBetaOwner = (): AgentBetaOwner => ({
  version: 1,
  bootId: readBootId(),
  launcher: processIdentity(process.pid),
  server: null,
  createdAt: new Date().toISOString(),
});

const isIdentity = (value: unknown): value is ProcessIdentity =>
  typeof value === "object" && value !== null
  && Number.isSafeInteger((value as ProcessIdentity).pid)
  && ((value as ProcessIdentity).start === null || typeof (value as ProcessIdentity).start === "string");

const readOwner = (tempRoot: string): AgentBetaOwner | null => {
  const file = join(tempRoot, AGENT_BETA_OWNER_FILE);
  try {
    if (!lstatSync(file).isFile()) return null;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<AgentBetaOwner>;
    if (parsed.version !== 1 || !isIdentity(parsed.launcher)) return null;
    if (parsed.server !== null && !isIdentity(parsed.server)) return null;
    return {
      version: 1,
      bootId: typeof parsed.bootId === "string" ? parsed.bootId : null,
      launcher: parsed.launcher,
      server: parsed.server ?? null,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
    };
  } catch {
    return null;
  }
};

/** The beta server holds an exclusive SQLite lock on its data directory's
 *  lease file for as long as it runs (`packages/server/src/indexCore.ts`). */
const leaseState = (dataDir: string): "free" | "held" | "unknown" => {
  const file = join(dataDir, DATA_DIRECTORY_LEASE_FILE);
  try {
    if (!lstatSync(file).isFile()) return "unknown";
  } catch {
    return "free";
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK;");
    return "free";
  } catch (error) {
    const sqliteError = error as Error & { errcode?: number };
    return sqliteError.errcode === SQLITE_BUSY || /database is locked/i.test(sqliteError.message)
      ? "held"
      : "unknown";
  } finally {
    try { db?.close(); } catch { /* the probe result stands */ }
  }
};

export type AgentBetaSweep = {
  removed: string[];
  kept: { path: string; reason: string }[];
};

/**
 * Removes `polyth-agent-beta-*` directories under `root` (default: the OS
 * temp directory) whose launcher and server are gone and whose data
 * directory is not locked by a running server. Never follows a symlink and
 * never touches another user's directory.
 */
export const sweepStaleAgentBetaDirs = async (options: {
  root?: string;
  now?: number;
  unrecordedMinAgeMs?: number;
} = {}): Promise<AgentBetaSweep> => {
  const root = options.root ?? tmpdir();
  const now = options.now ?? Date.now();
  const unrecordedMinAgeMs = options.unrecordedMinAgeMs ?? AGENT_BETA_UNRECORDED_MIN_AGE_MS;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const result: AgentBetaSweep = { removed: [], kept: [] };
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return result;
  }
  for (const name of names) {
    if (!name.startsWith(AGENT_BETA_DIR_PREFIX)) continue;
    const path = join(root, name);
    const keep = (reason: string): void => { result.kept.push({ path, reason }); };
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) { keep("not a directory"); continue; }
    if (uid !== null && stat.uid !== uid) { keep("owned by another user"); continue; }
    const owner = readOwner(path);
    if (owner) {
      if (processAlive(owner.launcher, owner.bootId)) { keep(`launcher ${owner.launcher.pid} is running`); continue; }
      if (owner.server && processAlive(owner.server, owner.bootId)) {
        keep(`server ${owner.server.pid} is still running`);
        continue;
      }
    } else if (now - stat.mtimeMs < unrecordedMinAgeMs) {
      keep("no owner record and too recent to judge");
      continue;
    }
    const lease = leaseState(join(path, "data"));
    if (lease === "held") { keep("its data directory is locked by a running server"); continue; }
    if (lease === "unknown") { keep("its data directory lease could not be checked"); continue; }
    try {
      await rm(path, { recursive: true, force: true });
      result.removed.push(path);
    } catch (error) {
      keep(`remove failed: ${(error as Error).message}`);
    }
  }
  return result;
};
