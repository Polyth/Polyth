// The filesystem sandbox of a process Polyth starts for a person the owner
// keeps apart (people separation, Spaces §14.7). The server decides one policy
// per person (`PersonSandboxPolicy`); every launcher turns it, plus what its
// own launch needs (the project's folder, its Git directory, the executable),
// into the argument list of the platform's enforcer. Today that is bubblewrap
// on Linux.
//
// It is an allowlist. Inside, the process sees the system directories
// read-only, a private /tmp, and only the paths named here. The person's
// private home is mounted where the host account's home is, so `~`, the
// account database's home and every tool's default dotfile land in the
// person's own files, and the host's `~/.ssh` and other projects do not exist.
//
// A mount follows links, so nothing a separated person can replace is ever a
// mount source: not a folder in their home (it rides on the home mount) and
// not the working directory (the project's registered folder is mounted, and
// the working directory is reached inside it).
//
// Not closed by a filesystem sandbox: the network and loopback services
// (the namespace is shared so the harness reaches its provider and Polyth),
// and whatever the allowlisted paths themselves hold (a shared project, a
// shared harness login).
//
// Dependency-free (Node built-ins only), so every launcher can share it.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/** Decided by the server for one person; never built from request input. */
export interface PersonSandboxPolicy {
  enforcer: "bwrap";
  /** Absolute path of the enforcer's executable. */
  executable: string;
  /** The person's private home. Mounted read-write at `hostHome` and at its own path. */
  home: string;
  /** The home directory of the account the server runs as. */
  hostHome: string;
  /** Directories no launch may expose (the data directory): a launch path that
   *  contains one, equals one or lies inside one is refused, unless it lies in
   *  `home`, in `launchRoots` or in a path this policy lists itself. A launch
   *  path that contains `hostHome` is always refused. */
  protected: readonly string[];
  /** Directories inside a protected one where a launch may still work (the
   *  managed worktrees of the data directory). Not exposed by themselves. */
  launchRoots: readonly string[];
  /** Extra paths every launch for this person may read. */
  readOnly: readonly string[];
  /** Extra paths every launch for this person may write. */
  readWrite: readonly string[];
}

/** What one launch adds to the policy. */
export interface PersonSandboxLaunch {
  command: string;
  args: readonly string[];
  /** The working directory. Outside the person's home it must lie in one of
   *  `projectRoots` or in a Polyth-managed checkout of one; that folder is
   *  mounted writable with its repository's Git directory, never `cwd` itself. */
  cwd: string;
  /** The folders of the project this launch works in (its repositories), as
   *  the server's registry names them: never taken from a request or from
   *  what the folders hold. Empty leaves only the person's home to work in. */
  projectRoots: readonly string[];
  /** The launch environment: its PATH decides which host toolchains are readable. */
  env?: NodeJS.ProcessEnv;
  /** More folders the launch works in (a composite workspace's checkouts),
   *  placed by the same rule as `cwd`. */
  writableRoots?: readonly string[];
  /** Paths Polyth's own code names (a grant folder, a harness's login folder). */
  readOnly?: readonly string[];
  readWrite?: readonly string[];
}

export class PersonSandboxError extends Error {
  readonly code = "sandbox-refused";
}

/** Endings of the folders Polyth creates a checkout's managed worktrees in:
 *  `<checkout><ending>/<id>`, next to the checkout or in the per-user folder
 *  for checkouts whose parent cannot hold them (`PersonSandboxPolicy.launchRoots`).
 *  `@polyth/git` names its folders from here. */
export const MANAGED_CHECKOUT_FOLDERS = { isolate: "-polyth-isolate", integrate: "-polyth-integrate" } as const;

/** Read-only system roots. Missing ones are skipped. */
const SYSTEM_READ_ONLY = [
  "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/opt", "/sys",
  "/snap", "/nix", "/var/lib/snapd/snap", "/run/current-system",
  // `/etc/resolv.conf` is usually a link into here.
  "/run/systemd/resolve", "/run/resolvconf", "/run/NetworkManager/resolv.conf",
];

/** Host toolchains installed under the home, relative to it: readable, never
 *  writable. A curated list instead of "the directory above every PATH entry",
 *  because those parents also hold logins (`~/.cargo/credentials.toml`,
 *  `~/.docker/config.json`). */
const HOME_TOOLCHAINS = [
  ".nvm/versions", ".nvm/nvm.sh", ".nvm/alias", ".fnm", ".volta", ".bun/bin", ".bun/install/global", ".deno/bin",
  ".npm-global", ".local/share/pnpm", ".local/bin", ".local/share/claude", ".cargo/bin", ".cargo/env",
  ".rustup/toolchains", ".rustup/settings.toml", ".pyenv/versions", ".pyenv/shims", ".pyenv/version",
  ".asdf", ".local/share/mise", ".sdkman/candidates", "go/bin", ".local/share/uv", ".local/pipx",
  // Harness CLIs that install themselves under the home.
  ".codex/packages", ".local/share/cursor-agent", ".opencode/bin",
];

const within = (path: string, root: string): boolean =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

const real = (path: string): string | undefined => {
  try { return realpathSync(path); } catch { return undefined; }
};

/** The path as given and as the kernel resolves it: a process that asks for
 *  its real working directory must find it too. */
const bothSpellings = (path: string): string[] => {
  const resolved = real(path);
  return resolved && resolved !== path ? [path, resolved] : [path];
};

/**
 * The Git directory a `.git` file stands for, honoured only when that
 * directory agrees. A working directory's files are the person's to write, so
 * the pointer alone could name any folder on the host. A linked worktree's
 * entry is `<common>/worktrees/<id>`, in a real Git directory, and its
 * `gitdir` file names this `.git` back; a submodule's directory names its
 * work tree in `core.worktree`. Neither can be written by someone who cannot
 * already write the directory.
 */
function pointedGitDirectory(dir: string, dotGit: string): string | undefined {
  const read = (path: string): string | undefined => {
    try { return readFileSync(path, "utf8"); } catch { return undefined; }
  };
  const same = (a: string, b: string): boolean => a === b || (real(a) ?? a) === (real(b) ?? b);
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(read(dotGit) ?? "")?.[1];
  if (!target) return undefined;
  const gitDir = resolve(dir, target);
  const named = read(join(gitDir, "commondir"))?.trim();
  if (named) {
    const common = resolve(gitDir, named);
    if (gitDir !== join(common, "worktrees", basename(gitDir))) return undefined;
    if (read(join(common, "HEAD")) === undefined || !isDirectory(join(common, "objects"))) return undefined;
    const back = read(join(gitDir, "gitdir"))?.trim();
    return back && same(resolve(gitDir, back), dotGit) ? common : undefined;
  }
  const worktree = /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(read(join(gitDir, "config")) ?? "")?.[1];
  return worktree && same(resolve(gitDir, worktree), dir) ? gitDir : undefined;
}

const isDirectory = (path: string): boolean => {
  try { return statSync(path).isDirectory(); } catch { return false; }
};

/**
 * The Git directory `dir`'s own `.git` entry stands for: the entry itself when
 * it is a directory, what a verified `.git` file points at (a linked
 * worktree's common directory, a submodule's own), else nothing. A `.git` that
 * is a symbolic link is not followed.
 */
export function ownGitDirectory(dir: string): string | undefined {
  const dotGit = join(resolve(dir), ".git");
  let stat;
  try { stat = lstatSync(dotGit); } catch { return undefined; }
  if (stat.isDirectory()) return dotGit;
  return stat.isFile() ? pointedGitDirectory(resolve(dir), dotGit) : undefined;
}

/**
 * The Git directory a working directory writes to when it is not inside it: a
 * linked worktree's or a submodule's `.git` file names it (see
 * `pointedGitDirectory`), and a subdirectory of a repository uses the `.git`
 * of an ancestor. Reads files only; never runs Git.
 */
export function gitDirectoriesFor(cwd: string): string[] {
  const start = resolve(cwd);
  let dir = start;
  for (let depth = 0; depth < 64; depth += 1) {
    let stat;
    try { stat = lstatSync(join(dir, ".git")); } catch { /* keep walking up */ }
    if (stat?.isDirectory()) return dir === start ? [] : [join(dir, ".git")];
    if (stat?.isFile()) {
      const pointed = pointedGitDirectory(dir, join(dir, ".git"));
      return pointed ? [pointed] : [];
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [];
}

/** The folder whose checkout holds `dir`: the nearest one, from `dir` up, with a `.git` entry. */
const checkoutRootOf = (dir: string): string | undefined => {
  let current = resolve(dir);
  for (let depth = 0; depth < 64; depth += 1) {
    try { lstatSync(join(current, ".git")); return current; } catch { /* keep walking up */ }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
};

/** The Git directory work in `root` writes to: its own, or the one of the checkout it lies in. */
const repositoryOf = (root: string): string | undefined => ownGitDirectory(root) ?? gitDirectoriesFor(root)[0];

/** Where one working folder is mounted from. */
interface WorkPlace {
  /** The folder mounted writable for it; absent when it rides on the home mount. */
  mount?: string;
  /** The Git directory outside `mount` that work there writes to. */
  gitDirs: string[];
}

/**
 * Decides what is mounted for a folder the launch works in. A separated
 * person can replace anything inside a folder they can write with a link, and
 * a mount would follow it, so the mount source is always a folder they cannot
 * replace: the project's registered folder, or a checkout Polyth made for it
 * in a folder only Polyth writes. A worktree made by hand anywhere else is
 * refused: the launch cannot tell whether its parent is theirs to write.
 */
function placeWorkFolder(
  folder: string,
  policy: PersonSandboxPolicy,
  projectRoots: readonly string[],
  homes: readonly string[],
): WorkPlace {
  const path = resolve(folder);
  // Their own home: no mount of its own, and no Git directory outside it. A
  // link there that names a host worktree would otherwise open its repository.
  if (homes.some((home) => within(path, home))) return { gitDirs: [] };
  const refused = (why: string) => new PersonSandboxError(`${path} ${why}`);
  // A project folder in their home is theirs to replace too, so it names
  // nothing outside the home: not a checkout, not a repository.
  const roots = projectRoots.map((root) => resolve(root)).filter((root) => !homes.some((home) => within(root, home)));
  // The outermost one, when a project registers a folder inside another.
  let mount = roots.filter((root) => within(path, root)).sort((a, b) => a.length - b.length)[0];
  let repository = mount ? repositoryOf(mount) : undefined;
  if (!mount) {
    const endings = Object.values(MANAGED_CHECKOUT_FOLDERS);
    const beside = roots.flatMap((root) => [...new Set([root, checkoutRootOf(root) ?? root])])
      .flatMap((checkout) => endings.flatMap((ending) => bothSpellings(`${checkout}${ending}`)));
    const perUser = policy.launchRoots.flatMap((root) => bothSpellings(resolve(root)));
    const idIn = (parent: string): string | undefined =>
      path !== parent && within(path, parent) ? path.slice(parent.length + 1).split(sep)[0] || undefined : undefined;
    for (const parent of beside) {
      const id = idIn(parent);
      if (id) { mount = join(parent, id); break; }
    }
    for (const parent of mount ? [] : perUser) {
      const name = idIn(parent);
      const id = name && endings.some((ending) => name.endsWith(ending)) ? idIn(join(parent, name)) : undefined;
      if (name && id) { mount = join(parent, name, id); break; }
    }
    if (!mount) throw refused("is outside its project's folder and is not a checkout Polyth made for it; it cannot be opened for a person who is kept apart");
    // Its own `.git` must lead to the project's repository: the name alone is not enough.
    repository = ownGitDirectory(mount);
    const same = (a: string, b: string): boolean => (real(a) ?? a) === (real(b) ?? b);
    const projects = roots.flatMap((root) => repositoryOf(root) ?? []);
    if (!repository || !projects.some((known) => same(known, repository!))) throw refused("is not a checkout of its project's repository");
  }
  // Checked for a clear refusal; the mounts below do not depend on it.
  const actual = real(path);
  if (actual && !bothSpellings(mount).some((spelling) => within(actual, spelling))) throw refused("leaves its project through a link");
  return { mount, gitDirs: repository ? [repository] : [] };
}

/** Host toolchain directories this launch may read: the curated ones under the
 *  home, and every PATH entry under the home (with the `lib` next to a `bin`,
 *  where an interpreter keeps its modules). */
function toolchainPaths(policy: PersonSandboxPolicy, env: NodeJS.ProcessEnv | undefined): string[] {
  const out = HOME_TOOLCHAINS.map((entry) => join(policy.hostHome, entry));
  for (const entry of (env?.PATH ?? "").split(":")) {
    if (!isAbsolute(entry) || entry === policy.hostHome || !within(entry, policy.hostHome)) continue;
    out.push(entry);
    if (basename(entry) === "bin" && dirname(entry) !== policy.hostHome && dirname(entry) !== join(policy.hostHome, ".local")) {
      out.push(join(dirname(entry), "lib"));
    }
  }
  return out;
}

/** Where `command` is on disk: itself when it names a path, else the first PATH match. */
const executablePath = (command: string, env: NodeJS.ProcessEnv | undefined): string | undefined => {
  if (command.includes(sep)) return isAbsolute(command) ? command : undefined;
  for (const dir of (env?.PATH ?? "").split(":")) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, command);
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* next */ }
  }
  return undefined;
};

const assertExposable = (path: string, policy: PersonSandboxPolicy): void => {
  if (!isAbsolute(path) || path.includes("\0")) throw new PersonSandboxError(`sandbox path must be absolute: ${path}`);
  const refused = () => new PersonSandboxError(`${path} holds or lies in a directory that is never shared with a separated person`);
  const open = [policy.home, ...policy.launchRoots, ...policy.readOnly, ...policy.readWrite].flatMap((root) => bothSpellings(resolve(root)));
  for (const spelling of bothSpellings(resolve(path))) {
    if (spelling === sep) throw new PersonSandboxError("the filesystem root cannot be shared with a separated person");
    for (const home of bothSpellings(resolve(policy.hostHome))) if (within(home, spelling)) throw refused();
    for (const guarded of policy.protected.flatMap((entry) => bothSpellings(resolve(entry)))) {
      if (within(guarded, spelling)) throw refused();
      if (within(spelling, guarded) && !open.some((root) => within(spelling, root))) throw refused();
    }
  }
};

interface Bind { path: string; write: boolean; required: boolean }

/**
 * The enforcer command that runs `launch` inside the person's sandbox.
 * Throws `PersonSandboxError` when the launch would expose a protected
 * directory; the caller must fail the launch, never run it unsandboxed.
 */
export function personSandboxLaunch(
  policy: PersonSandboxPolicy,
  launch: PersonSandboxLaunch,
): { command: string; args: string[] } {
  const binds = new Map<string, Bind>();
  // A path inside the person's home rides on the home mount and is never
  // mounted on its own: the person can replace a folder there with a link, and
  // a mount would follow it to whatever host folder it names.
  const homes = bothSpellings(resolve(policy.home));
  const inHome = (path: string): boolean => homes.some((home) => within(resolve(path), home));
  const add = (path: string, write: boolean, required = false): void => {
    if (resolve(path) !== resolve(policy.home) && inHome(path)) return;
    for (const spelling of bothSpellings(resolve(path))) {
      const known = binds.get(spelling);
      // Asked for twice: writable wins, and so does required.
      binds.set(spelling, { path: spelling, write: write || known?.write === true, required: required || known?.required === true });
    }
  };

  // What a project names is checked: one rooted at the home, above the data
  // directory or inside it (another person's home, the stores) cannot be
  // opened for a separated person.
  const [place, ...more] = [launch.cwd, ...(launch.writableRoots ?? [])]
    .map((folder) => placeWorkFolder(folder, policy, launch.projectRoots, homes)) as [WorkPlace, ...WorkPlace[]];
  const gitDirs = [place, ...more].flatMap((entry) => entry.gitDirs);
  const writable = [...[place, ...more].flatMap((entry) => entry.mount ?? []), ...gitDirs];
  // The checkout a linked worktree belongs to: read-only, for what the
  // worktree links into it (inherited dependencies).
  const checkouts = gitDirs.filter((dir) => basename(dir) === ".git").map((dir) => dirname(dir));
  for (const path of [...writable, ...checkouts]) if (!inHome(path)) assertExposable(path, policy);
  for (const path of [...policy.readOnly, ...toolchainPaths(policy, launch.env), ...(launch.readOnly ?? []), ...checkouts]) add(path, false);
  // The executable's own folder, when it is installed under the home and
  // reached through a link (a launcher in ~/.local/bin pointing into a
  // versions folder, with its runtime files beside it). Never the home itself.
  const executable = real(executablePath(launch.command, launch.env) ?? "");
  if (executable && within(executable, policy.hostHome)) {
    const folder = dirname(executable);
    add(bothSpellings(policy.hostHome).includes(folder) ? executable : folder, false);
  }
  for (const path of [...policy.readWrite, ...(launch.readWrite ?? []), ...writable]) add(path, true);
  if (place.mount) add(place.mount, true, true);
  add(policy.home, true, true);

  const args: string[] = ["--die-with-parent", "--unshare-pid", "--unshare-ipc"];
  for (const path of SYSTEM_READ_ONLY) args.push("--ro-bind-try", path, path);
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/var/tmp");
  // A private, empty runtime directory: the user bus, agent sockets and
  // `systemd-run --user` (a way out of the sandbox) are not there.
  const runtimeDir = launch.env?.XDG_RUNTIME_DIR;
  if (runtimeDir && isAbsolute(runtimeDir) && within(runtimeDir, "/run")) args.push("--perms", "0700", "--dir", runtimeDir);
  args.push("--unsetenv", "DBUS_SESSION_BUS_ADDRESS");
  // The person's home where the host account's home is. Mounted first, so
  // everything allowed under the home appears on top of it.
  args.push("--bind", policy.home, policy.hostHome);
  // Parents before children, so a later mount never hides an earlier one.
  const ordered = [...binds.values()].sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
  for (const bind of ordered) {
    const flag = bind.write ? "--bind" : "--ro-bind";
    args.push(bind.required ? flag : `${flag}-try`, bind.path, bind.path);
  }
  args.push("--chdir", launch.cwd, "--", launch.command, ...launch.args);
  return { command: policy.executable, args };
}

/** Why the sandbox cannot be used here, or `undefined` when it works. */
export type PersonSandboxProbe = { ok: true } | { ok: false; reason: string };

/**
 * Starts a real sandbox and checks, from inside it, what the promise rests
 * on: a file outside the allowlist cannot be read, the working
 * directory and the home can be written, and the home is the person's. Run
 * once, before the first sandboxed launch (it blocks for one short process);
 * separation only claims file containment when it passed. `scratch` is a directory the server owns (under its data directory).
 */
export function probePersonSandbox(
  executable: string,
  scratch: string,
  hostHome: string,
  platform: NodeJS.Platform = process.platform,
): PersonSandboxProbe {
  if (platform !== "linux") return { ok: false, reason: "no file sandbox on this platform yet" };
  let root: string | undefined;
  try {
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    root = mkdtempSync(join(scratch, "probe-"));
    const home = join(root, "home");
    const work = join(root, "work");
    const outside = join(root, "outside");
    for (const dir of [home, work, outside]) mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(outside, "canary"), "host-only\n", { mode: 0o600 });
    writeFileSync(join(home, "mine"), "person\n", { mode: 0o600 });
    const policy: PersonSandboxPolicy = {
      enforcer: "bwrap", executable, home, hostHome, protected: [outside], launchRoots: [], readOnly: [], readWrite: [],
    };
    const script = [
      `test ! -e "$1/canary" || exit 11`,
      `test -r "$HOME/mine" || exit 12`,
      `: > "$HOME/.probe" || exit 13`,
      `: > ./written || exit 14`,
      `test ! -e "$2/outside" || exit 15`,
    ].join("; ");
    const launch = personSandboxLaunch(policy, {
      command: "/bin/sh", args: ["-c", script, "probe", outside, root], cwd: work, projectRoots: [work], env: { HOME: hostHome },
    });
    const result = spawnSync(launch.command, ["--setenv", "HOME", hostHome, ...launch.args], {
      stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL",
    });
    if (result.status === 0) return { ok: true };
    const said = (result.stderr ?? "").trim().slice(0, 300);
    if (result.status === null) return { ok: false, reason: `sandbox did not start: ${said || result.error?.message || "timed out"}` };
    if (result.status >= 11 && result.status <= 15) return { ok: false, reason: `sandbox self-test failed (check ${result.status})` };
    return { ok: false, reason: said || `sandbox exited with ${result.status}` };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}
