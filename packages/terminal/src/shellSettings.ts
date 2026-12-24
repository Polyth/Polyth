// Terminal shell preference: "auto" (the user's login shell, see
// resolveLoginShell) or one shell installed on the host. The choice is stored
// per Space and applies only to interactive local terminals; remote (SSH)
// projects keep the remote account's own `$SHELL`.
//
// A stored path is honored only while it is still in the host's list of
// available shells, so a tampered or stale settings file can never turn the
// terminal into an arbitrary executable launcher — it falls back to auto.
import { constants, mkdirSync, readFileSync } from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join, win32 } from "node:path";
import type { SpaceStorage } from "@polyth/contracts";
import { atomicWriteSync } from "@polyth/plugins";
import { resolveLoginShell, type BoundedShellName } from "./index.ts";

export const AUTO_SHELL = "auto";

const BOUNDED_SHELLS: readonly BoundedShellName[] = ["cmd", "powershell", "pwsh", "bash"];

interface TerminalShellOption {
  /** Absolute path that is spawned. */
  path: string;
  /** Short display name (basename without `.exe`). */
  name: string;
}

interface TerminalShellSettings {
  /** `auto` or the absolute path of an available shell. */
  shell: string;
}

export interface TerminalShellRecord extends TerminalShellSettings {
  /** Advances with every accepted save; 0 until the first one. */
  revision: number;
}

interface TerminalShellSnapshot extends TerminalShellRecord {
  /** The shell auto mode resolves to on this host right now. */
  autoShell: string;
  /** What a new local terminal will actually start. */
  effectiveShell: string;
  available: TerminalShellOption[];
}

const SETTINGS_FILE = "shell.json";

/** Account placeholders listed in /etc/shells that are not usable terminals. */
const NOT_INTERACTIVE = new Set(["nologin", "false", "true", "sync", "git-shell", "rbash"]);

const displayName = (path: string): string => {
  const base = path.includes("\\") ? win32.basename(path) : basename(path);
  return base.replace(/\.exe$/i, "");
};

const isExecutable = async (path: string, platform: NodeJS.Platform): Promise<boolean> => {
  try {
    await access(path, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export interface ShellDiscoveryDeps {
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  /** Contents of /etc/shells; injection seam for tests. */
  readShellsFile?: () => Promise<string>;
  isExecutable?: (path: string) => Promise<boolean>;
  realpath?: (path: string) => Promise<string>;
  /** Login shell auto mode resolves to; defaults to resolveLoginShell(). */
  autoShell?: string;
}

/** Git Bash: the path Claude Code is told to use, then the installer's
 *  standard locations. `bin\\bash.exe` sets up Git's own PATH. */
const gitBashPaths = (env: Readonly<Record<string, string | undefined>>): string[] => {
  const roots = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"], env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs")];
  return [
    env.CLAUDE_CODE_GIT_BASH_PATH?.trim(),
    ...roots.map((root) => root?.trim() && win32.join(root.trim(), "Git", "bin", "bash.exe")),
  ].filter((path): path is string => !!path && win32.isAbsolute(path) && win32.basename(path).toLowerCase() === "bash.exe");
};

/** Shells installed on this host, deduplicated by their real file (usrmerge
 *  lists /bin/bash and /usr/bin/bash for one binary). The auto shell is always
 *  included when it exists, even if /etc/shells omits it. */
export async function listAvailableShells(deps: ShellDiscoveryDeps = {}): Promise<TerminalShellOption[]> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const executable = deps.isExecutable ?? ((path: string) => isExecutable(path, platform));
  const real = deps.realpath ?? ((path: string) => realpath(path));
  const autoShell = deps.autoShell ?? resolveLoginShell(platform, env);

  const candidates: string[] = [];
  if (platform === "win32") {
    const comspec = env.COMSPEC?.trim();
    if (comspec) candidates.push(comspec);
    const dirs = (env.PATH ?? env.Path ?? "").split(";").map((dir) => dir.trim()).filter(Boolean);
    for (const exe of ["pwsh.exe", "powershell.exe", "cmd.exe", "bash.exe"]) {
      for (const dir of dirs) candidates.push(win32.join(dir, exe));
    }
    candidates.push(...gitBashPaths(env));
  } else {
    let listed = "";
    try {
      listed = await (deps.readShellsFile ?? (() => readFile("/etc/shells", "utf8")))();
    } catch {
      // No /etc/shells (minimal container, some macOS setups): auto + PATH only.
    }
    for (const line of listed.split("\n")) {
      const entry = line.replace(/#.*/, "").trim();
      if (entry && isAbsolute(entry)) candidates.push(entry);
    }
    const dirs = (env.PATH ?? "").split(delimiter).filter((dir) => isAbsolute(dir));
    for (const name of ["bash", "zsh", "fish", "nu", "sh"]) {
      for (const dir of dirs) candidates.push(join(dir, name));
    }
  }
  if (isAbsolute(autoShell) || win32.isAbsolute(autoShell)) candidates.unshift(autoShell);

  const seen = new Set<string>();
  const shells: TerminalShellOption[] = [];
  for (const path of candidates) {
    const name = displayName(path);
    if (NOT_INTERACTIVE.has(name.toLowerCase())) continue;
    if (seen.has(path.toLowerCase())) continue;
    seen.add(path.toLowerCase());
    if (!(await executable(path))) continue;
    let identity = path;
    try { identity = await real(path); } catch { /* keep the listed path */ }
    const key = platform === "win32" ? identity.toLowerCase() : identity;
    if (seen.has(`real:${key}`)) continue;
    seen.add(`real:${key}`);
    shells.push({ path, name });
  }
  return shells;
}

/** Windows' own bash.exe (System32, or the Store alias) starts WSL, which does
 *  not receive the environment of the process that starts it. */
const isWslBash = (path: string): boolean =>
  /\\(system32|syswow64|sysnative|windowsapps)\\([^\\]+\\)*bash\.exe$/i.test(win32.normalize(path));

/** The installed executable for a bounded run's named Windows shell, or
 *  undefined for `cmd`, the default. Only a name is accepted; when that shell
 *  is not installed the error lists the ones that are. */
export async function resolveBoundedShell(
  name: BoundedShellName,
  deps: ShellDiscoveryDeps = {},
): Promise<string | undefined> {
  if ((deps.platform ?? process.platform) !== "win32") {
    throw Object.assign(new Error("a shell can be chosen only on Windows"), { code: "invalid-input" });
  }
  if (!BOUNDED_SHELLS.includes(name)) {
    throw Object.assign(new Error(`shell must be one of ${BOUNDED_SHELLS.join(", ")}`), { code: "invalid-input" });
  }
  if (name === "cmd") return undefined;
  const real = deps.realpath ?? ((path: string) => realpath(path));
  const usable: TerminalShellOption[] = [];
  for (const option of await listAvailableShells(deps)) {
    // A relative PATH entry would resolve inside whatever folder this is.
    if (!win32.isAbsolute(option.path)) continue;
    if (isWslBash(option.path) || isWslBash(await real(option.path).catch(() => option.path))) continue;
    usable.push({ ...option, name: option.name.toLowerCase() });
  }
  const matches = usable.filter((option) => option.name === name);
  const preferred = name === "bash"
    ? gitBashPaths(deps.env ?? process.env)
      .map((path) => matches.find((option) => option.path.toLowerCase() === path.toLowerCase()))
      .find((option) => option !== undefined)
    : undefined;
  const found = preferred ?? matches[0];
  if (found) return found.path;
  const installed = BOUNDED_SHELLS.filter((shell) => usable.some((option) => option.name === shell));
  throw Object.assign(new Error(`${name} is not installed on this server; installed: ${installed.join(", ") || "none"}`), { code: "unsupported" });
}

const settingsPath = (storage: SpaceStorage): string =>
  join(storage.packageDir("terminal"), SETTINGS_FILE);

/** Missing or corrupt settings mean auto. */
function readTerminalShellRecord(storage: SpaceStorage): TerminalShellRecord {
  try {
    const parsed = JSON.parse(readFileSync(settingsPath(storage), "utf8")) as Partial<TerminalShellRecord>;
    return {
      shell: typeof parsed.shell === "string" && parsed.shell.trim() ? parsed.shell.trim() : AUTO_SHELL,
      revision: Number.isSafeInteger(parsed.revision) && Number(parsed.revision) > 0 ? Number(parsed.revision) : 0,
    };
  } catch {
    return { shell: AUTO_SHELL, revision: 0 };
  }
}

export async function readTerminalShellSetting(storage: SpaceStorage): Promise<string> {
  return readTerminalShellRecord(storage).shell;
}

/** Store the choice. With `expectedRevision`, only while the stored revision
 *  still matches (else a `conflict` error and nothing written). Synchronous on
 *  purpose: check and write are one step, so two saves cannot both pass the
 *  same revision. */
export function writeTerminalShellSetting(
  storage: SpaceStorage,
  shell: string,
  expectedRevision?: number,
): TerminalShellRecord {
  const current = readTerminalShellRecord(storage);
  if (expectedRevision !== undefined && expectedRevision !== current.revision) {
    throw Object.assign(new Error("the terminal shell was changed elsewhere; refresh and retry"), { code: "conflict" });
  }
  const record: TerminalShellRecord = { shell, revision: current.revision + 1 };
  mkdirSync(storage.packageDir("terminal"), { recursive: true });
  atomicWriteSync(settingsPath(storage), `${JSON.stringify(record, null, 2)}\n`, 0o600);
  return record;
}

/** The explicit shell to spawn for `setting`, or undefined for auto (also when
 *  the stored shell is no longer installed). */
export const effectiveShellOverride = (
  setting: string,
  available: readonly TerminalShellOption[],
): string | undefined =>
  setting !== AUTO_SHELL && available.some((option) => option.path === setting) ? setting : undefined;

/** `record` is the one a save just stored, so its answer never shows a later
 *  writer's choice under this caller's request. */
export async function terminalShellSnapshot(
  storage: SpaceStorage,
  deps: ShellDiscoveryDeps = {},
  record: TerminalShellRecord = readTerminalShellRecord(storage),
): Promise<TerminalShellSnapshot> {
  const autoShell = deps.autoShell ?? resolveLoginShell(deps.platform ?? process.platform, deps.env ?? process.env);
  const available = await listAvailableShells({ ...deps, autoShell });
  const { shell, revision } = record;
  return {
    shell,
    revision,
    autoShell,
    effectiveShell: effectiveShellOverride(shell, available) ?? autoShell,
    available,
  };
}
