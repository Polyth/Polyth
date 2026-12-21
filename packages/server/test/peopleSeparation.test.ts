import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { accountLimitSeparated, accountLimitsEmpty, normalizeAccountLimits } from "@polyth/contracts";
import { confirmedWorktrees, createPeopleSeparation } from "../src/peopleSeparation.ts";

const SPACE = "spc_alpha";
type SandboxFacts = NonNullable<Parameters<typeof createPeopleSeparation>[0]["sandbox"]>;
const fixture = (separated: readonly string[], sandbox?: SandboxFacts) => {
  const dataDir = mkdtempSync(join(tmpdir(), "polyth-separation-"));
  const separation = createPeopleSeparation({
    dataDir,
    isInstanceOwner: (userId) => userId === "usr_owner",
    separated: (userId) => separated.includes(userId),
    // Never the real host: a test must not depend on bubblewrap being installed.
    sandbox: sandbox ?? { platform: "darwin", env: {} },
  });
  return { dataDir, separation };
};
/** A Linux host with bubblewrap whose self-test answers `ok`. */
const linuxHost = (ok: boolean, env: NodeJS.ProcessEnv = {}): SandboxFacts & { probes: number } => {
  const facts = {
    platform: "linux" as const, env, hostHome: "/home/host", executable: "/usr/bin/bwrap", probes: 0,
    probe: () => { facts.probes += 1; return ok ? { ok: true as const } : { ok: false as const, reason: "user namespaces are disabled" }; },
  };
  return facts;
};

test("separated and unseparated people live on one server; only the separated get a private home", () => {
  const { dataDir, separation } = fixture(["usr_bob", "usr_owner"]);
  assert.equal(separation.homeFor("usr_carol", SPACE), undefined, "not separated: the host environment");
  assert.equal(separation.homeFor("usr_owner", SPACE), undefined, "an owner is never bound, even by a stale row");
  assert.equal(separation.homeFor(undefined, SPACE), undefined, "system work has no person");
  assert.equal(separation.homeFor("system:scheduler", SPACE), undefined);
  assert.equal(separation.homeFor("../usr_bob", SPACE), undefined, "a path is not a person id");
  assert.equal(existsSync(join(dataDir, "people")), false, "nobody above caused a directory");

  const home = separation.homeFor("usr_bob", SPACE);
  assert.ok(home?.endsWith(join("people", "usr_bob", "home")), home);
  for (const dir of [home!, join(home!, ".ssh"), join(home!, ".gnupg"), join(home!, ".config")]) {
    assert.equal(statSync(dir).isDirectory(), true, dir);
    if (process.platform !== "win32") assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
  }
  assert.equal(separation.homeFor("usr_bob", SPACE), home, "stable across launches");
});

test("separation is an account limit: present only when on, and enough on its own to be stored", () => {
  const open = normalizeAccountLimits({});
  assert.equal("separated" in open, false, "limits without it keep their shape");
  assert.equal(accountLimitsEmpty(open), true);
  assert.equal(accountLimitSeparated(open), false);
  assert.equal(accountLimitSeparated(null), false);
  for (const off of [false, null, undefined]) {
    assert.equal("separated" in normalizeAccountLimits({ separated: off }), false);
  }
  const kept = normalizeAccountLimits({ separated: true });
  assert.equal(kept.separated, true);
  assert.equal(accountLimitsEmpty(kept), false, "a separated account with no other limit is still stored");
  assert.equal(accountLimitSeparated(kept), true);
  assert.throws(() => normalizeAccountLimits({ separated: "yes" }), { code: "invalid-input" });
});

test("where the host can sandbox, a separated person's home comes with a file allowlist", () => {
  const host = linuxHost(true, { POLYTH_PEOPLE_SANDBOX_READ: "/srv/toolchains: relative :/opt/sdk", XDG_DATA_HOME: "/home/host/.local/share" });
  const { dataDir, separation } = fixture(["usr_bob"], host);
  assert.equal(host.probes, 0, "nothing is probed until someone is separated");
  const home = separation.homeFor("usr_bob", SPACE)!;
  const policy = separation.sandboxFor(home)!;
  assert.equal(policy.enforcer, "bwrap");
  assert.equal(policy.executable, "/usr/bin/bwrap");
  assert.equal(policy.home, home);
  assert.equal(policy.hostHome, "/home/host");
  assert.deepEqual(policy.protected, [dataDir], "Polyth's own data is never a project");
  assert.deepEqual(policy.launchRoots, ["/home/host/.local/share/polyth/worktrees"]);
  assert.deepEqual(policy.readOnly, ["/srv/toolchains", "/opt/sdk"]);
  assert.deepEqual(separation.containment(), { level: "files", enforcer: "bwrap" });
  separation.sandboxFor(home);
  assert.equal(host.probes, 1, "the self-test runs once");
  // Only a home this server hands out: nothing else can be turned into a sandbox root.
  for (const other of [dataDir, join(dataDir, "people"), join(dataDir, "people", "usr_bob"), join(home, "nested"), `${dataDir}/people/../people/usr_bob/home`, "/home/host", ""]) {
    assert.equal(separation.sandboxFor(other), undefined, other);
  }
});

test("a host that cannot sandbox says so and keeps the identity move", () => {
  const failing = fixture(["usr_bob"], linuxHost(false));
  const home = failing.separation.homeFor("usr_bob", SPACE)!;
  assert.equal(failing.separation.sandboxFor(home), undefined);
  assert.deepEqual(failing.separation.containment(), { level: "identity", reason: "user namespaces are disabled" });

  const bare = fixture(["usr_bob"], { ...linuxHost(true), executable: null });
  assert.equal(bare.separation.sandboxFor(bare.separation.homeFor("usr_bob", SPACE)!), undefined);
  assert.deepEqual(bare.separation.containment(), { level: "identity", reason: "bubblewrap (bwrap) is not installed" });

  const mac = fixture(["usr_bob"]);
  assert.equal(mac.separation.sandboxFor(mac.separation.homeFor("usr_bob", SPACE)!), undefined);
  assert.equal(mac.separation.containment().level, "identity");

  const off = linuxHost(true, { POLYTH_PEOPLE_SANDBOX: "off" });
  const switchedOff = fixture(["usr_bob"], off);
  assert.equal(switchedOff.separation.sandboxFor(switchedOff.separation.homeFor("usr_bob", SPACE)!), undefined);
  assert.equal(off.probes, 0);
  assert.equal(switchedOff.separation.required, false);
});

test("an owner who requires the sandbox gets a refusal, never a launch without it", () => {
  const { separation } = fixture(["usr_bob"], linuxHost(false, { POLYTH_PEOPLE_SANDBOX: "required" }));
  assert.equal(separation.required, true);
  assert.throws(() => separation.sandboxFor(separation.homeFor("usr_bob", SPACE)!), { code: "unavailable" });
  const working = fixture(["usr_bob"], linuxHost(true, { POLYTH_PEOPLE_SANDBOX: "required" }));
  assert.equal(working.separation.sandboxFor(working.separation.homeFor("usr_bob", SPACE)!)?.enforcer, "bwrap");
});

test("a sandboxed person's projects have one folder under their home; nobody else has one", () => {
  const sandboxed = fixture(["usr_bob", "usr_owner"], linuxHost(true));
  const root = sandboxed.separation.projectRootFor("usr_bob", SPACE);
  assert.equal(root, join(sandboxed.dataDir, "people", "usr_bob", "home", "Polyth"));
  assert.equal(statSync(root!).mode & 0o777, 0o700);
  assert.equal(sandboxed.separation.projectRootFor("usr_carol", SPACE), undefined, "not separated");
  assert.equal(sandboxed.separation.projectRootFor("usr_owner", SPACE), undefined, "an owner is never bound");
  assert.equal(sandboxed.separation.projectRootFor("system:scheduler", SPACE), undefined);
  // Without a sandbox the limit would protect nothing, so there is none.
  assert.equal(fixture(["usr_bob"], linuxHost(false)).separation.projectRootFor("usr_bob", SPACE), undefined);
  assert.equal(fixture(["usr_bob"]).separation.projectRootFor("usr_bob", SPACE), undefined);
});

test("a worktree the repository only claims is not a workspace", async () => {
  const base = mkdtempSync(join(tmpdir(), "polyth-worktrees-"));
  const dir = (...parts: string[]) => { const path = join(base, ...parts); mkdirSync(path, { recursive: true }); return path; };
  const repo = dir("repo");
  const git = dir("repo", ".git");
  writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
  dir("repo", ".git", "objects");
  // A real linked worktree: the entry and the folder name each other.
  const entry = dir("repo", ".git", "worktrees", "real");
  const real = dir("wt", "real");
  writeFileSync(join(entry, "commondir"), "../..\n");
  writeFileSync(join(entry, "gitdir"), `${join(real, ".git")}\n`);
  writeFileSync(join(real, ".git"), `gitdir: ${entry}\n`);
  // Entries anyone who can write `.git` could add: a host folder, and another repository.
  const secrets = dir("host-home", ".ssh");
  const other = dir("other");
  dir("other", ".git");
  const gone = join(base, "wt", "gone");
  const rows = [repo, real, secrets, other, gone].map((path) => ({ path, branch: null }));
  const confirmed = await confirmedWorktrees({ list: async () => rows }).list(repo);
  assert.deepEqual(confirmed.map((row) => row.path), [repo, real, gone]);
  // Asked from the linked worktree, the same repository answers the same.
  assert.deepEqual((await confirmedWorktrees({ list: async () => rows }).list(real)).map((row) => row.path), [repo, real, gone]);
});
