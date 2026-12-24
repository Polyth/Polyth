// Is a silent tool call hung? Polyth looks at the processes the call started
// instead of guessing: two samples of the descendants of the session's own
// harness process, compared by CPU time and bytes read and written. A sample
// holds numbers only. Command lines, environments and paths are never read.
import { execFile, type ChildProcess } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface ProcessUse {
  /** The process id with its start time, so a reused id is another process. */
  id: string;
  parent?: string;
  cpuMs: number;
  readBytes?: number;
  writtenBytes?: number;
}
export interface ProcessActivitySample {
  at: number;
  /** An ended child's use is folded into its parent's (Linux). */
  childCpu: boolean;
  processes: ProcessUse[];
}
export interface ProcessActivity {
  verdict: "working" | "idle" | "unknown";
  processes: number;
  started: number;
  ended: number;
}

/** 5% of one core, three CPU seconds a minute. Builds, tests and compilers use
 *  a whole core or more; an idle dev server or file watcher stays near 1%, and
 *  a `sleep` loop that polls something every second near 2%. */
export const WORKING_CPU_SHARE = 0.05;
/** Little CPU but steady writing is a download, copy or export. */
export const WORKING_WRITE_BYTES_PER_MINUTE = 1024 * 1024;
/** Higher than writing: a polling loop reads its libraries and certificates
 *  again for every command it starts. */
export const WORKING_READ_BYTES_PER_MINUTE = 64 * 1024 * 1024;

type Metric = "cpuMs" | "readBytes" | "writtenBytes";

/** What the call's processes used between two samples, at least. */
function used(before: ProcessActivitySample, after: ProcessActivitySample, metric: Metric): number {
  const earlier = new Map(before.processes.map((entry) => [entry.id, entry]));
  const alive = new Set(after.processes.map((entry) => entry.id));
  // An ended child's whole use, the part before the first sample included,
  // moves to the parent that outlived it: subtract that earlier part again.
  const inherited = new Map<string, number>();
  if (before.childCpu) {
    for (const entry of before.processes) {
      if (alive.has(entry.id)) continue;
      let heir = entry.parent;
      while (heir && !alive.has(heir)) heir = earlier.get(heir)?.parent;
      if (heir) inherited.set(heir, (inherited.get(heir) ?? 0) + (entry[metric] ?? 0));
    }
  }
  return after.processes.reduce((total, entry) =>
    total + Math.max(0, (entry[metric] ?? 0) - (earlier.get(entry.id)?.[metric] ?? 0) - (inherited.get(entry.id) ?? 0)), 0);
}

/** Compare two samples of one call. Processes that merely come and go do not
 *  count as work by themselves: that is what a waiting `sleep` loop looks like,
 *  and a process that does something shows up in CPU or data. */
export function processActivityVerdict(before: ProcessActivitySample, after: ProcessActivitySample): ProcessActivity {
  const earlier = new Set(before.processes.map((entry) => entry.id));
  const alive = new Set(after.processes.map((entry) => entry.id));
  const facts = {
    processes: after.processes.length,
    started: after.processes.filter((entry) => !earlier.has(entry.id)).length,
    ended: before.processes.filter((entry) => !alive.has(entry.id)).length,
  };
  const elapsedMs = after.at - before.at;
  if (elapsedMs <= 0 || after.processes.length === 0) return { verdict: "unknown", ...facts };
  const minutes = elapsedMs / 60_000;
  const working = used(before, after, "cpuMs") / elapsedMs >= WORKING_CPU_SHARE
    || used(before, after, "writtenBytes") / minutes >= WORKING_WRITE_BYTES_PER_MINUTE
    || used(before, after, "readBytes") / minutes >= WORKING_READ_BYTES_PER_MINUTE;
  return { verdict: working ? "working" : "idle", ...facts };
}

// ---- Which process belongs to which runtime ---------------------------------

const roots = new Map<string, number>();
const rootKey = (authorityId: string, generation: number): string => `${authorityId}\0${generation}`;

/** Remember the process of one runtime incarnation while it runs. */
export function trackRuntimeProcess(authorityId: string, generation: number, child: ChildProcess): void {
  if (!child.pid) return;
  const key = rootKey(authorityId, generation);
  const pid = child.pid;
  roots.set(key, pid);
  child.once("exit", () => { if (roots.get(key) === pid) roots.delete(key); });
}

/** The local process of exactly this runtime incarnation, if this server
 *  started it. A remote or adopted runtime has none. */
export const runtimeProcessRoot = (authorityId: string, generation: number): number | undefined =>
  roots.get(rootKey(authorityId, generation));

// ---- Reading the process table ----------------------------------------------

export interface ProcessRow {
  pid: number;
  ppid: number;
  startedAt: number;
  cpuMs: number;
  readBytes?: number;
  writtenBytes?: number;
  /** The kernel's own start stamp, the same in every sample. */
  stamp?: number;
}

/** Linux reports process times in USER_HZ, 100 on every architecture Node
 *  runs on. */
const CLOCK_TICK_MS = 10;
/** The call's start is recorded a moment after its process may have started. */
const START_SLACK_MS = 1_000;
const TABLE_TIMEOUT_MS = 8_000;

async function linuxTable(): Promise<ProcessRow[]> {
  const uptimeMs = Number((await readFile("/proc/uptime", "utf8")).split(" ")[0]) * 1_000;
  const bootedAt = Date.now() - uptimeMs;
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  const rows: ProcessRow[] = [];
  // A small pool: this runs beside the work it looks at.
  for (let start = 0; start < pids.length; start += 64) {
    const stats = await Promise.all(pids.slice(start, start + 64).map((pid) => readFile(`/proc/${pid}/stat`, "utf8").catch(() => "")));
    for (const stat of stats) {
      // The name is skipped: it may hold spaces and parentheses.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const row = {
        pid: Number.parseInt(stat, 10),
        ppid: Number(fields[1]),
        startedAt: bootedAt + Number(fields[19]) * CLOCK_TICK_MS,
        stamp: Number(fields[19]),
        cpuMs: (Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14])) * CLOCK_TICK_MS,
      };
      if (Object.values(row).every(Number.isFinite)) rows.push(row);
    }
  }
  return rows;
}

/** Bytes read and written; absent where the kernel does not let us look. */
async function linuxBytes(pid: number): Promise<Pick<ProcessRow, "readBytes" | "writtenBytes">> {
  const text = await readFile(`/proc/${pid}/io`, "utf8").catch(() => "");
  const read = /^rchar: (\d+)$/m.exec(text);
  const written = /^wchar: (\d+)$/m.exec(text);
  return read && written ? { readBytes: Number(read[1]), writtenBytes: Number(written[1]) } : {};
}

const run = (command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> => new Promise((resolve, reject) => {
  execFile(command, args, { env, timeout: TABLE_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    (error, stdout) => { if (error) reject(error); else resolve(stdout); });
});

/** `[[dd-]hh:]mm:ss[.cc]` as milliseconds. */
const clockMs = (text: string): number => {
  const dash = text.indexOf("-");
  const seconds = text.slice(dash + 1).split(":").reduce((total, part) => total * 60 + Number(part), 0);
  return Math.round(seconds * 1_000) + (dash > 0 ? Number(text.slice(0, dash)) * 86_400_000 : 0);
};

/** `ps -axo pid=,ppid=,lstart=,time=`: no command, no user, no path. */
export function parsePsTable(output: string): ProcessRow[] {
  return output.split("\n").flatMap((line): ProcessRow[] => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+([\d:.-]+)\s*$/.exec(line);
    if (!match) return [];
    const row = { pid: Number(match[1]), ppid: Number(match[2]), startedAt: Date.parse(match[3]!), cpuMs: clockMs(match[4]!) };
    return Object.values(row).every(Number.isFinite) ? [row] : [];
  });
}

const WINDOWS_TABLE = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,KernelModeTime,UserModeTime,ReadTransferCount,WriteTransferCount"
  + " | Where-Object { $_.CreationDate } | ForEach-Object { '{0},{1},{2},{3},{4},{5}' -f $_.ProcessId, $_.ParentProcessId,"
  + " ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), [int64](($_.KernelModeTime + $_.UserModeTime) / 10000),"
  + " $_.ReadTransferCount, $_.WriteTransferCount }";

export function parseWindowsTable(output: string): ProcessRow[] {
  return output.split(/\r?\n/).flatMap((line): ProcessRow[] => {
    const match = /^(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)$/.exec(line.trim());
    if (!match) return [];
    const [pid, ppid, startedAt, cpuMs, readBytes, writtenBytes] = match.slice(1).map(Number) as [number, number, number, number, number, number];
    return [{ pid, ppid, startedAt, cpuMs, readBytes, writtenBytes }];
  });
}

async function processTable(): Promise<ProcessRow[]> {
  if (process.platform === "linux") return linuxTable();
  if (process.platform === "win32") {
    const root = process.env.SystemRoot ?? "C:\\Windows";
    return parseWindowsTable(await run(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TABLE], process.env));
  }
  return parsePsTable(await run("/bin/ps", ["-axo", "pid=,ppid=,lstart=,time="], { LC_ALL: "C", ...(process.env.TZ ? { TZ: process.env.TZ } : {}) }));
}

/** The descendants of `root` that started since `since`. Undefined when the
 *  table cannot be read or no longer shows the root. */
export async function sampleProcessTree(root: number, since: number): Promise<ProcessActivitySample | undefined> {
  let table: ProcessRow[];
  try {
    table = await processTable();
  } catch {
    return undefined;
  }
  const at = Date.now();
  const rootRow = table.find((row) => row.pid === root);
  if (!rootRow) return undefined;
  const children = new Map<number, ProcessRow[]>();
  for (const row of table) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const idOf = (row: ProcessRow): string => `${row.pid}:${row.stamp ?? row.startedAt}`;
  const found: Array<{ row: ProcessRow; parent: string }> = [];
  const seen = new Set([root]);
  const queue = [rootRow];
  for (let parent = queue.shift(); parent; parent = queue.shift()) {
    for (const row of children.get(parent.pid) ?? []) {
      // Windows keeps the id of a parent that is gone, which may since name
      // an unrelated, younger process.
      if (seen.has(row.pid) || row.startedAt < parent.startedAt - START_SLACK_MS) continue;
      seen.add(row.pid);
      queue.push(row);
      if (row.startedAt >= since - START_SLACK_MS) found.push({ row, parent: idOf(parent) });
    }
  }
  const linux = process.platform === "linux";
  const processes = await Promise.all(found.map(async ({ row, parent }): Promise<ProcessUse> => {
    const bytes = linux ? await linuxBytes(row.pid) : row;
    return {
      id: idOf(row), parent, cpuMs: row.cpuMs,
      ...(bytes.readBytes === undefined ? {} : { readBytes: bytes.readBytes }),
      ...(bytes.writtenBytes === undefined ? {} : { writtenBytes: bytes.writtenBytes }),
    };
  }));
  return { at, childCpu: linux, processes };
}
