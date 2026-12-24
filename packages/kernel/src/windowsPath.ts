// The PATH a process started now would get on Windows. A Windows process keeps
// the environment of its parent for life, so a folder added to the system or
// user PATH after Polyth started is invisible to everything Polyth launches.
// This reads the two registry values in the background and appends what the
// server's own PATH lacks. Nothing that resolves today changes priority, a
// launch never waits for the registry, and a failed read changes nothing.
//
// Dependency-free (Node built-ins only), so every launcher can share it.
import { execFile } from "node:child_process";

const REGISTRY_KEYS = [
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
  "HKCU\\Environment",
] as const;
/** A launch asks for a new read when the last one is older than this. */
const CACHE_MS = 15_000;
/** How often a running server reads on its own, so the first launch after a
 *  quiet hour already has the current value. */
const WATCH_MS = 60_000;
const READ_TIMEOUT_MS = 2_000;
/** Windows refuses an environment variable longer than 32,767 characters. */
const MAX_PATH_CHARS = 32_000;

type Env = NodeJS.ProcessEnv;

const lookup = (env: Env, name: string): string | undefined =>
  env[name] ?? env[Object.keys(env).find((key) => key.toUpperCase() === name.toUpperCase()) ?? name];

const expand = (value: string, env: Env): string =>
  value.replace(/%([^%;]+)%/g, (whole, name: string) => lookup(env, name) ?? whole);

/** Splits on `;`, except inside quotes. */
const split = (value: string): string[] =>
  (value.match(/(?:"[^"]*"|[^;])+/g) ?? []).map((entry) => entry.trim()).filter(Boolean);

const unquoted = (entry: string): string => entry.replaceAll('"', "").trim();
const identity = (entry: string): string => unquoted(entry).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
/** `C:\…` or `\\server\share`. reg.exe answers in the console code page, so a
 *  folder name outside ASCII can arrive damaged: such an entry is left out. */
const usable = (entry: string): boolean =>
  /^(?:[a-z]:[\\/]|\\\\[^\\])/i.test(unquoted(entry)) && !/[\u0000-\u001f\ufffd]/.test(entry);

/** The `Path` data in `reg.exe query <key> /v Path` output; undefined when the
 *  output does not hold it. Only the value's own row is read: the rest of the
 *  output may be localized. */
export function parseRegistryPath(output: string): string | undefined {
  const row = /^[ \t]+Path[ \t]+REG_(?:EXPAND_)?SZ(?:[ \t]+([^\r\n]*))?\r?$/im.exec(output);
  return row ? (row[1] ?? "").trim() : undefined;
}

/** `reg.exe` by its absolute path, never looked up on the PATH being repaired. */
export function registryQuery(key: string, env: Env): { file: string; args: string[] } | undefined {
  const root = lookup(env, "SystemRoot")?.trim().replace(/[\\/]+$/, "");
  if (!root || !/^[a-z]:\\/i.test(root)) return undefined;
  return { file: `${root}\\System32\\reg.exe`, args: ["query", key, "/v", "Path"] };
}

const readRegistry = (key: string, env: Env): Promise<string> => new Promise((resolve, reject) => {
  const query = registryQuery(key, env);
  if (!query) return reject(new Error("SystemRoot is not set"));
  execFile(query.file, query.args, {
    encoding: "utf8", timeout: READ_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 256 * 1024, windowsHide: true,
  }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

export interface WindowsPathOptions {
  platform?: NodeJS.Platform;
  /** The server's own environment: names `reg.exe` and expands `%VAR%`. */
  env?: Env;
  /** Raw `reg.exe query` output for one key. */
  read?: (key: string, env: Env) => Promise<string>;
  now?: () => number;
  timeoutMs?: number;
}

export interface WindowsPath {
  /** `env` with the registry's new PATH entries appended, or `env` itself when
   *  there is nothing to add. Never waits and never mutates its input. */
  apply(env: Env): Env;
  /** Reads the registry unless a recent answer is cached. Never rejects. */
  refresh(): Promise<void>;
  /** Reads now and then once a minute until the returned function is called. */
  watch(): () => void;
}

export function createWindowsPath(options: WindowsPathOptions = {}): WindowsPath {
  const windows = (options.platform ?? process.platform) === "win32";
  const serverEnv = options.env ?? process.env;
  const read = options.read ?? readRegistry;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS + 500;
  /** The last good answer per key, in the order Windows joins them. */
  const known = new Map<string, string[]>();
  let readAt: number | undefined;
  let pending: Promise<void> | undefined;

  const readKey = async (key: string): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const output = await Promise.race([
        read(key, serverEnv),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), timeoutMs); }),
      ]);
      const value = parseRegistryPath(output);
      if (value !== undefined) known.set(key, split(expand(value, serverEnv)).filter(usable));
    } catch { /* the last good answer, or today's PATH, stays */ } finally {
      clearTimeout(timer);
    }
  };

  const refresh = (): Promise<void> => {
    if (!windows) return Promise.resolve();
    if (pending) return pending;
    if (readAt !== undefined && now() - readAt < CACHE_MS) return Promise.resolve();
    pending = Promise.all(REGISTRY_KEYS.map(readKey)).then(() => {
      readAt = now();
      pending = undefined;
    });
    return pending;
  };

  return {
    refresh,
    apply(env) {
      if (!windows) return env;
      void refresh();
      // Given both `PATH` and `Path`, Node passes on the one that sorts first.
      const keys = Object.keys(env).filter((name) => name.toUpperCase() === "PATH").sort();
      const key = keys[0];
      if (key === undefined) return env;
      const current = env[key] ?? "";
      const seen = new Set<string>();
      const fresh = (entry: string): boolean => !seen.has(identity(entry)) && Boolean(seen.add(identity(entry)));
      const entries = split(current).filter(fresh);
      let length = entries.join(";").length;
      const added = REGISTRY_KEYS.flatMap((name) => known.get(name) ?? []).filter((entry) => {
        if (length + entry.length + 1 > MAX_PATH_CHARS || !fresh(entry)) return false;
        length += entry.length + 1;
        return true;
      });
      if (!added.length && keys.length === 1) return env;
      const next = { ...env };
      for (const name of keys) delete next[name];
      next[key] = added.length ? [...entries, ...added].join(";") : current;
      return next;
    },
    watch() {
      if (!windows) return () => {};
      void refresh();
      const timer = setInterval(() => void refresh(), WATCH_MS);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}

let shared = createWindowsPath();

/** `env` for a process Polyth starts on this computer: on Windows with the PATH
 *  entries added since the server started, elsewhere `env` itself. */
export const withFreshPath = (env: Env): Env => shared.apply(env);
/** Asks for a background read, so a launch being prepared finds it done. */
export const refreshWindowsPath = (): void => void shared.refresh();
/** Keeps the shared answer current while a server runs; returns the stop. */
export const watchWindowsPath = (): (() => void) => shared.watch();
/** Replaces the shared reader in a test; returns the restore. */
export const useWindowsPathForTest = (next: WindowsPath): (() => void) => {
  const previous = shared;
  shared = next;
  return () => { shared = previous; };
};
