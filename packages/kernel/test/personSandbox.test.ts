import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  gitDirectoriesFor, ownGitDirectory, PersonSandboxError, personSandboxLaunch, probePersonSandbox, type PersonSandboxPolicy,
} from "../src/personSandbox.ts";

const fixture = (t: { after(fn: () => void): void }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "person-sandbox-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (...parts: string[]) => { const path = join(root, ...parts); mkdirSync(path, { recursive: true }); return path; };
  const hostHome = dir("host-home");
  const dataDir = dir("host-home", ".local", "share", "polyth");
  const home = dir("host-home", ".local", "share", "polyth", "people", "usr_bob", "home");
  const policy: PersonSandboxPolicy = {
    enforcer: "bwrap", executable: "/usr/bin/bwrap", home, hostHome,
    protected: [dataDir], launchRoots: [join(dataDir, "worktrees")], readOnly: [], readWrite: [],
  };
  return { root, dir, hostHome, dataDir, home, policy };
};

/** `[flag, source, destination]` for every bind in an argument list. */
const binds = (args: string[]): Array<[string, string, string]> => {
  const out: Array<[string, string, string]> = [];
  for (let index = 0; index < args.length && args[index] !== "--"; index += 1) {
    if (/^--(ro-)?bind(-try)?$/.test(args[index]!)) out.push([args[index]!, args[index + 1]!, args[index + 2]!]);
  }
  return out;
};

test("the person's home stands where the host home is, and the project is writable", (t) => {
  const { dir, hostHome, home, policy } = fixture(t);
  const cwd = dir("projects", "app");
  const launch = personSandboxLaunch(policy, { command: "/bin/sh", args: ["-c", "true"], cwd, projectRoots: [cwd], env: { PATH: "/usr/bin" } });
  assert.equal(launch.command, "/usr/bin/bwrap");
  const all = binds(launch.args);
  assert.deepEqual(all.find(([, , to]) => to === hostHome), ["--bind", home, hostHome]);
  assert.deepEqual(all.find(([, , to]) => to === cwd), ["--bind", cwd, cwd]);
  assert.deepEqual(all.find(([, , to]) => to === home), ["--bind", home, home]);
  // Nothing of the host account is named: its keys and other folders do not exist inside.
  assert.equal(all.some(([, from]) => from === join(hostHome, ".ssh") || from === hostHome), false);
  assert.ok(launch.args.includes("--unshare-pid"));
  assert.deepEqual(launch.args.slice(launch.args.indexOf("--chdir")), ["--chdir", cwd, "--", "/bin/sh", "-c", "true"]);
});

test("a mount never hides one made before it: parents come first", (t) => {
  const { dir, hostHome, policy } = fixture(t);
  const cwd = dir("host-home", "projects", "app");
  const args = personSandboxLaunch({ ...policy, readOnly: [join(hostHome, "projects")] }, { command: "/bin/sh", args: [], cwd, projectRoots: [cwd] }).args;
  const order = binds(args).map(([, , to]) => to);
  assert.ok(order.indexOf(hostHome) < order.indexOf(join(hostHome, "projects")));
  assert.ok(order.indexOf(join(hostHome, "projects")) < order.indexOf(cwd));
  assert.deepEqual(binds(args).find(([, , to]) => to === cwd)?.[0], "--bind");
});

test("a linked worktree gets its repository's Git directory, and the checkout read-only", (t) => {
  const { dir, policy } = fixture(t);
  const repo = dir("projects", "repo");
  const gitDir = dir("projects", "repo", ".git", "worktrees", "wt1");
  writeFileSync(join(gitDir, "commondir"), "../..\n");
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  dir("projects", "repo", ".git", "objects");
  const worktree = dir("projects", "repo-polyth-isolate", "wt1");
  writeFileSync(join(gitDir, "gitdir"), `${join(worktree, ".git")}\n`);
  writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  assert.deepEqual(gitDirectoriesFor(worktree), [join(repo, ".git")]);
  assert.equal(ownGitDirectory(worktree), join(repo, ".git"));
  assert.equal(ownGitDirectory(repo), join(repo, ".git"));
  assert.deepEqual(gitDirectoriesFor(repo), []);
  assert.deepEqual(gitDirectoriesFor(dir("projects", "repo", "packages", "a")), [join(repo, ".git")]);
  const all = binds(personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd: worktree, projectRoots: [repo] }).args);
  assert.equal(all.find(([, , to]) => to === join(repo, ".git"))?.[0], "--bind-try");
  assert.equal(all.find(([, , to]) => to === repo)?.[0], "--ro-bind-try");
});

test("a .git file the Git directory does not confirm opens nothing", (t) => {
  const { dir, hostHome, policy } = fixture(t);
  const secrets = dir("host-home", ".ssh");
  const boundTo = (cwd: string) => binds(personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd, projectRoots: [cwd] }).args).map(([, , to]) => to);
  // The pointer alone: a folder the person cannot write names nothing back.
  const plain = dir("projects", "plain");
  writeFileSync(join(plain, ".git"), `gitdir: ${secrets}\n`);
  assert.deepEqual(gitDirectoriesFor(plain), []);
  assert.ok(!boundTo(plain).includes(secrets));
  // An entry the person wrote themselves, whose `commondir` names a host folder.
  const forged = dir("projects", "forged");
  const entry = dir("projects", "forged", "fake", "worktrees", "x");
  writeFileSync(join(entry, "gitdir"), `${join(forged, ".git")}\n`);
  writeFileSync(join(entry, "commondir"), `${secrets}\n`);
  writeFileSync(join(forged, ".git"), `gitdir: ${entry}\n`);
  assert.deepEqual(gitDirectoriesFor(forged), []);
  // A project folder that happens to be called `worktrees`: its parent is no Git directory.
  const named = dir("srv", "worktrees", "x");
  writeFileSync(join(named, "gitdir"), `${join(named, ".git")}\n`);
  writeFileSync(join(named, "commondir"), "../..\n");
  writeFileSync(join(named, ".git"), "gitdir: .\n");
  assert.deepEqual(gitDirectoriesFor(named), []);
  // Another repository's entry names its own worktree, not this folder.
  const other = dir("projects", "other", ".git", "worktrees", "theirs");
  writeFileSync(join(other, "commondir"), "../..\n");
  writeFileSync(join(dir("projects", "other", ".git"), "HEAD"), "ref: refs/heads/main\n");
  dir("projects", "other", ".git", "objects");
  writeFileSync(join(other, "gitdir"), `${join(dir("projects", "their-worktree"), ".git")}\n`);
  const thief = dir("projects", "thief");
  writeFileSync(join(thief, ".git"), `gitdir: ${other}\n`);
  assert.deepEqual(gitDirectoriesFor(thief), []);
  // A `.git` that is a link is not followed.
  const linked = dir("projects", "linked");
  symlinkSync(secrets, join(linked, ".git"));
  assert.equal(ownGitDirectory(linked), undefined);
  assert.ok(!boundTo(linked).includes(secrets));
  assert.ok(hostHome);
});

test("a project in the person's own home rides on the home mount, links and all", (t) => {
  const { dir, home, policy } = fixture(t);
  const secrets = dir("host-home", ".ssh");
  const project = join(dir("host-home", ".local", "share", "polyth", "people", "usr_bob", "home", "Polyth"), "app");
  // The person replaced the project folder with a link to a host folder, and
  // planted a `.git` link beside it.
  symlinkSync(secrets, project);
  symlinkSync(secrets, join(home, "Polyth", ".git"));
  const launch = personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd: project, projectRoots: [project], readWrite: [join(home, ".claude")] });
  const all = binds(launch.args);
  assert.ok(!all.some(([, from, to]) => from === secrets || to === secrets));
  assert.deepEqual(all.filter(([, from]) => from.startsWith(home)).map(([, , to]) => to).sort(), [policy.hostHome, home].sort());
  assert.equal(launch.args[launch.args.indexOf("--chdir") + 1], project);
});

test("a project that would expose the host home or Polyth's data is refused", (t) => {
  const { dir, root, hostHome, dataDir, home, policy } = fixture(t);
  const refused = (cwd: string) => assert.throws(
    () => personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd, projectRoots: [cwd] }),
    (error) => error instanceof PersonSandboxError && error.code === "sandbox-refused",
    cwd,
  );
  refused("/");
  refused(root);
  refused(hostHome);
  refused(dataDir);
  refused(dir("host-home", ".local", "share"));
  refused(dir("host-home", ".local", "share", "polyth", "people", "usr_eve", "home"));
  refused(dir("host-home", ".local", "share", "polyth", "spaces", "s1"));
  assert.throws(() => personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd: dir("p"), projectRoots: [dir("p")], writableRoots: [hostHome] }), PersonSandboxError);
  // Their own home and an ordinary project under the host home are fine.
  for (const cwd of [home, dir("host-home", "projects", "app")]) {
    assert.ok(personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd, projectRoots: [cwd] }).args.length > 0);
  }
  // A folder Polyth's own code names inside the data directory is not a project path.
  const grant = dir("host-home", ".local", "share", "polyth", "runtime", "grants", "abc");
  const all = binds(personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd: dir("p2"), projectRoots: [dir("p2")], readOnly: [grant] }).args);
  assert.equal(all.find(([, , to]) => to === grant)?.[0], "--ro-bind-try");
});

test("host toolchains on PATH under the home are readable, their login folders are not", (t) => {
  const { dir, hostHome, policy } = fixture(t);
  const cargoBin = dir("host-home", ".cargo", "bin");
  const nodeBin = dir("host-home", ".nvm", "versions", "node", "v24", "bin");
  const env = { PATH: `${cargoBin}:${nodeBin}:${hostHome}:/usr/bin:relative` };
  const all = binds(personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd: dir("p"), projectRoots: [dir("p")], env }).args);
  const mode = (path: string) => all.find(([, , to]) => to === path)?.[0];
  assert.equal(mode(cargoBin), "--ro-bind-try");
  assert.equal(mode(join(hostHome, ".nvm", "versions")), "--ro-bind-try");
  assert.equal(mode(join(hostHome, ".cargo")), undefined, "the folder with credentials.toml is not shared");
  assert.equal(all.filter(([, , to]) => to === hostHome).length, 1, "the home itself is only ever the person's");
});

test("an executable installed under the home brings its own folder, never the home", (t) => {
  const { dir, hostHome, policy } = fixture(t);
  const release = dir("host-home", ".tool", "releases", "1.2", "bin");
  writeFileSync(join(release, "tool"), "#!/bin/sh\n", { mode: 0o755 });
  const launchers = dir("host-home", "launchers");
  symlinkSync(join(release, "tool"), join(launchers, "tool"));
  writeFileSync(join(hostHome, "loose"), "#!/bin/sh\n", { mode: 0o755 });
  const mode = (command: string, env?: NodeJS.ProcessEnv) => {
    const all = binds(personSandboxLaunch(policy, { command, args: [], cwd: dir("p"), projectRoots: [dir("p")], env }).args);
    return (path: string) => all.find(([, , to]) => to === path)?.[0];
  };
  assert.equal(mode(join(launchers, "tool"))(release), "--ro-bind-try");
  assert.equal(mode("tool", { PATH: launchers })(release), "--ro-bind-try", "found on PATH like the shell would");
  const loose = mode(join(hostHome, "loose"));
  assert.equal(loose(join(hostHome, "loose")), "--ro-bind-try");
  assert.equal(loose(hostHome), "--bind", "the home stays the person's");
});

const bwrap = ["/usr/bin/bwrap", "/bin/bwrap"].find((path) => spawnSync(path, ["--version"]).status === 0);

test("a real sandbox hides host files and keeps the project writable", { skip: process.platform !== "linux" || !bwrap }, (t) => {
  const { dir, hostHome, home, policy } = fixture(t);
  const probe = probePersonSandbox(bwrap!, dir("scratch"), hostHome);
  if (!probe.ok) { t.skip(`this host cannot run bubblewrap: ${probe.reason}`); return; }
  mkdirSync(join(hostHome, ".ssh"));
  writeFileSync(join(hostHome, ".ssh", "id_ed25519"), "host key\n");
  writeFileSync(join(home, "note"), "mine\n");
  const cwd = dir("projects", "app");
  const secret = dir("projects", "other");
  writeFileSync(join(secret, "env"), "secret\n");
  const script = [
    `test ! -e "$HOME/.ssh/id_ed25519" || exit 21`,
    `test "$(cat "$HOME/note")" = mine || exit 22`,
    `test ! -e "${secret}/env" || exit 23`,
    `echo made > ./out || exit 24`,
    `! touch /usr/polyth-probe 2>/dev/null || exit 25`,
    `test "$$" != 1 && test "$(cat /proc/1/comm)" = bwrap || exit 26`,
  ].join("; ");
  const launch = personSandboxLaunch({ ...policy, executable: bwrap! }, { command: "/bin/sh", args: ["-c", script], cwd, projectRoots: [cwd], env: { PATH: "/usr/bin:/bin" } });
  const result = spawnSync(launch.command, launch.args, { env: { PATH: "/usr/bin:/bin", HOME: hostHome }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(spawnSync("/bin/cat", [join(cwd, "out")], { encoding: "utf8" }).stdout, "made\n");
});

test("a real sandbox runs a project in the person's home, and a link there leads to nothing of the host's", { skip: process.platform !== "linux" || !bwrap }, (t) => {
  const { dir, hostHome, home, policy } = fixture(t);
  const probe = probePersonSandbox(bwrap!, dir("scratch"), hostHome);
  if (!probe.ok) { t.skip(`this host cannot run bubblewrap: ${probe.reason}`); return; }
  mkdirSync(join(hostHome, ".ssh"));
  writeFileSync(join(hostHome, ".ssh", "id_ed25519"), "host key\n");
  const real = policy.executable = bwrap!;
  const run = (cwd: string, script: string) => {
    const launch = personSandboxLaunch({ ...policy, executable: real }, { command: "/bin/sh", args: ["-c", script], cwd, projectRoots: [cwd], env: { PATH: "/usr/bin:/bin" } });
    return spawnSync(launch.command, launch.args, { env: { PATH: "/usr/bin:/bin", HOME: hostHome }, encoding: "utf8" });
  };
  const app = join(home, "Polyth", "app");
  mkdirSync(app, { recursive: true });
  const worked = run(app, `test "$(pwd -P)" = "${app}" || exit 31; echo made > ./out || exit 32; test -e "$HOME/Polyth/app/out" || exit 33`);
  assert.equal(worked.status, 0, worked.stderr);
  assert.equal(spawnSync("/bin/cat", [join(app, "out")], { encoding: "utf8" }).stdout, "made\n");
  // On the host this link names the host's keys; inside, the person's own (absent) folder.
  const swapped = join(home, "Polyth", "swapped");
  symlinkSync(join(hostHome, ".ssh"), swapped);
  const escaped = run(swapped, "cat id_ed25519");
  assert.notEqual(escaped.status, 0);
  assert.ok(!escaped.stdout.includes("host key"));
});

/** A repository with one linked worktree at `worktree`, as Git lays them out. */
const linkWorktree = (repo: string, worktree: string, id: string): void => {
  const entry = join(repo, ".git", "worktrees", id);
  mkdirSync(join(repo, ".git", "objects"), { recursive: true });
  mkdirSync(entry, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(entry, "commondir"), "../..\n");
  writeFileSync(join(entry, "gitdir"), `${join(worktree, ".git")}\n`);
  writeFileSync(join(worktree, ".git"), `gitdir: ${entry}\n`);
};

test("a working directory inside the project mounts the project's folder, not itself", (t) => {
  const { dir, policy } = fixture(t);
  const project = dir("srv", "app");
  const nested = join(project, ".claude", "worktrees", "x");
  linkWorktree(project, nested, "x");
  const launch = personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd: nested, projectRoots: [project] });
  const all = binds(launch.args);
  assert.deepEqual(all.find(([, , to]) => to === project), ["--bind", project, project]);
  assert.equal(all.some(([, , to]) => to === nested), false, "what the person can replace is never a mount source");
  assert.equal(launch.args[launch.args.indexOf("--chdir") + 1], nested);
  // Replaced with a link after its chat exists: nothing the link names is opened.
  const other = dir("srv", "other");
  rmSync(nested, { recursive: true });
  symlinkSync(other, nested);
  assert.throws(
    () => personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd: nested, projectRoots: [project] }),
    (error) => error instanceof PersonSandboxError && /link/.test(error.message),
  );
  // Linked to another repository's worktree: that repository stays closed too.
  const foreign = dir("srv", "foreign");
  const foreignWorktree = join(dir("srv", "elsewhere"), "wt");
  linkWorktree(foreign, foreignWorktree, "wt");
  rmSync(nested);
  symlinkSync(foreignWorktree, nested);
  assert.throws(() => personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd: nested, projectRoots: [project] }), PersonSandboxError);
});

test("outside the project only a Polyth-managed checkout of its repository is a working directory", (t) => {
  const { dir, dataDir, policy } = fixture(t);
  const project = dir("srv", "app");
  const at = (cwd: string, projectRoots = [project]) => binds(personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd, projectRoots }).args);
  const refused = (cwd: string, projectRoots = [project]) => assert.throws(() => at(cwd, projectRoots), PersonSandboxError, cwd);
  // Next to the checkout, and in the per-user folder for checkouts that cannot lie there.
  const isolate = join(dir("srv"), "app-polyth-isolate", "0123456789ab");
  const integrate = join(dir("srv"), "app-polyth-integrate", "0123456789ab");
  const fallback = join(dataDir, "worktrees", "app-0a1b2c3d4e5f-polyth-isolate", "0123456789ab");
  linkWorktree(project, isolate, "iso");
  linkWorktree(project, integrate, "int");
  linkWorktree(project, fallback, "fb");
  for (const checkout of [isolate, integrate, fallback]) {
    const all = at(checkout);
    assert.deepEqual(all.find(([, , to]) => to === checkout), ["--bind", checkout, checkout], checkout);
    assert.equal(all.find(([, , to]) => to === join(project, ".git"))?.[0], "--bind-try");
    assert.equal(all.find(([, , to]) => to === project)?.[0], "--ro-bind-try", "the checkout it links into is readable");
  }
  // A subfolder of one mounts the checkout.
  const sub = join(isolate, "packages", "a");
  mkdirSync(sub, { recursive: true });
  assert.deepEqual(at(sub).find(([, , to]) => to === isolate), ["--bind", isolate, isolate]);
  assert.equal(at(sub).some(([, , to]) => to === sub), false);
  // A project registered at a subfolder of a checkout: its managed checkouts lie next to the checkout.
  assert.ok(at(sub, [join(project, "packages", "a")]).some(([, , to]) => to === isolate));
  // A worktree someone made by hand somewhere else, even a real one of this repository.
  const manual = join(dir("srv", "elsewhere"), "wt");
  linkWorktree(project, manual, "manual");
  refused(manual);
  // A managed folder's own name is not a checkout, and neither is another repository's checkout.
  refused(join(dir("srv"), "app-polyth-isolate"));
  const other = dir("srv", "other");
  const theirs = join(dir("srv"), "other-polyth-isolate", "0123456789ab");
  linkWorktree(other, theirs, "iso");
  refused(theirs);
  const theirFallback = join(dataDir, "worktrees", "other-0a1b2c3d4e5f-polyth-isolate", "0123456789ab");
  linkWorktree(other, theirFallback, "fb");
  refused(theirFallback);
  // A folder that only carries the name.
  refused(dir("srv", "app-polyth-isolate", "plain"));
  // No project folder at all: nothing outside the home is a working directory.
  refused(project, []);
});

test("a link in the person's home to a host worktree opens nothing of that repository", (t) => {
  const { dir, dataDir, home, policy } = fixture(t);
  const repo = dir("srv", "repo");
  const worktree = join(dir("srv"), "repo-wt");
  linkWorktree(repo, worktree, "wt");
  mkdirSync(join(repo, "packages", "a"), { recursive: true });
  const app = join(home, "Polyth", "app");
  mkdirSync(join(home, "Polyth"), { recursive: true });
  for (const target of [worktree, join(repo, "packages", "a")]) {
    rmSync(app, { force: true });
    symlinkSync(target, app);
    const all = binds(personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd: app, projectRoots: [app] }).args);
    assert.equal(all.some(([, from]) => from.startsWith(repo) || from.startsWith(worktree)), false, target);
  }
  // Nor does it make that repository's managed checkouts theirs to work in.
  const checkout = join(dataDir, "worktrees", "repo-0a1b2c3d4e5f-polyth-isolate", "0123456789ab");
  linkWorktree(repo, checkout, "managed");
  rmSync(app, { force: true });
  symlinkSync(repo, app);
  assert.throws(() => personSandboxLaunch(policy, { command: "/bin/sh", args: [], cwd: checkout, projectRoots: [app] }), PersonSandboxError);
});

test("a real sandbox does not follow a working directory swapped for a link while it starts", { skip: process.platform !== "linux" || !bwrap }, (t) => {
  const { dir, hostHome, policy } = fixture(t);
  const probe = probePersonSandbox(bwrap!, dir("scratch"), hostHome);
  if (!probe.ok) { t.skip(`this host cannot run bubblewrap: ${probe.reason}`); return; }
  const project = dir("srv", "app");
  const nested = join(project, ".claude", "worktrees", "x");
  linkWorktree(project, nested, "x");
  const secret = dir("srv", "other");
  writeFileSync(join(secret, "env"), "secret\n");
  const launch = personSandboxLaunch({ ...policy, executable: bwrap! }, {
    command: "/bin/sh", args: ["-c", "cat env; echo made > out"], cwd: nested, projectRoots: [project], env: { PATH: "/usr/bin:/bin" },
  });
  const run = () => spawnSync(launch.command, launch.args, { env: { PATH: "/usr/bin:/bin", HOME: hostHome }, encoding: "utf8" });
  assert.equal(run().status, 0);
  assert.equal(spawnSync("/bin/cat", [join(nested, "out")], { encoding: "utf8" }).stdout, "made\n");
  // The swap lands after the launch was decided: the sandbox was built from the project's folder.
  rmSync(nested, { recursive: true });
  symlinkSync(secret, nested);
  const swapped = run();
  assert.notEqual(swapped.status, 0);
  assert.ok(!swapped.stdout.includes("secret"));
  assert.equal(spawnSync("/bin/cat", [join(secret, "out")], { encoding: "utf8" }).status, 1, "nothing was written through the link");
});

test("the self-test reports a host that cannot sandbox instead of passing", (t) => {
  const { dir, hostHome } = fixture(t);
  assert.deepEqual(probePersonSandbox("/usr/bin/bwrap", dir("scratch"), hostHome, "darwin"), { ok: false, reason: "no file sandbox on this platform yet" });
  const missing = probePersonSandbox(join(hostHome, "no-such-bwrap"), dir("scratch"), hostHome, "linux");
  assert.equal(missing.ok, false);
  const refusing = probePersonSandbox("/bin/false", dir("scratch"), hostHome, "linux");
  assert.equal(refusing.ok, false);
});
