import assert from "node:assert/strict";
import { test } from "node:test";
import { LAUNCH_SANDBOX_ENV, takeLaunchSandbox, withLaunchEnv, withLaunchSandboxPaths } from "../src/launchEnv.ts";

const launchEnv = { env: { POLYTH_TOOLS_GRANT_FILE: "/data/grants/a.json" }, pathPrepend: ["/data/bin"] };

test("a local launch gets the variables and the tools directory first on PATH", () => {
  const env = withLaunchEnv({ PATH: "/usr/bin:/bin", HOME: "/home/x" }, { launchEnv }, ":");
  assert.deepEqual(env, { PATH: "/data/bin:/usr/bin:/bin", HOME: "/home/x", POLYTH_TOOLS_GRANT_FILE: "/data/grants/a.json" });
  // Applying twice does not stack the directory.
  assert.equal(withLaunchEnv(env, { launchEnv }, ":").PATH, "/data/bin:/usr/bin:/bin");
});

test("Windows keeps its Path spelling", () => {
  const env = withLaunchEnv({ Path: "C:\\Windows" }, { launchEnv: { env: {}, pathPrepend: ["C:\\polyth\\bin"] } }, ";");
  assert.deepEqual(env, { Path: "C:\\polyth\\bin;C:\\Windows" });
});

test("a remote launch or a context without additions is left alone", () => {
  const base = { PATH: "/usr/bin" };
  assert.equal(withLaunchEnv(base, { launchEnv, remote: true }), base);
  assert.equal(withLaunchEnv(base, {}), base);
  assert.equal(withLaunchEnv(base, undefined), base);
});

test("a launch for a person who does not own the installation drops the host's Git and SSH identity", () => {
  const host = { PATH: "/usr/bin", HOME: "/home/x", SSH_AUTH_SOCK: "/run/agent", GH_TOKEN: "host", CLAUDE_CONFIG_DIR: "/acc" };
  const env = withLaunchEnv(host, { launchEnv: { env: { POLYTH_TOOLS_GRANT_FILE: "/g.json" }, pathPrepend: [], personHome: "/data/people/u1/home" } }, ":");
  assert.equal("SSH_AUTH_SOCK" in env, false);
  assert.equal("GH_TOKEN" in env, false);
  assert.equal(env.GIT_CONFIG_GLOBAL?.replaceAll("\\", "/"), "/data/people/u1/home/.gitconfig");
  // The home, the harness's own login and what the launch adds are kept.
  assert.equal(env.HOME, "/home/x");
  assert.equal(env.CLAUDE_CONFIG_DIR, "/acc");
  assert.equal(env.POLYTH_TOOLS_GRANT_FILE, "/g.json");
  // A remote launch keeps the host environment: the home is not on that host.
  assert.equal(withLaunchEnv(host, { launchEnv: { env: {}, pathPrepend: [], personHome: "/p" }, remote: true }), host);
});

const sandbox = {
  policy: {
    enforcer: "bwrap" as const, executable: "/usr/bin/bwrap", home: "/data/people/u1/home", hostHome: "/home/host",
    protected: ["/data"], launchRoots: [], readOnly: [], readWrite: [],
  },
  projectRoots: ["/srv/app"],
  readOnly: ["/data/runtime/agent-tools/bin"],
  readWrite: [],
};

test("a person's sandbox rides to the process authority and never reaches the process", () => {
  const launch = { env: {}, pathPrepend: [], personHome: "/data/people/u1/home", sandbox };
  const env = withLaunchEnv({ PATH: "/usr/bin" }, { launchEnv: launch }, ":");
  assert.deepEqual(JSON.parse(env[LAUNCH_SANDBOX_ENV]!), sandbox);
  const taken = takeLaunchSandbox(env);
  assert.deepEqual(taken.sandbox, sandbox);
  assert.equal(LAUNCH_SANDBOX_ENV in taken.env!, false);
  assert.equal(taken.env!.PATH, "/usr/bin");
  // No sandbox, no marker: the launch is untouched.
  assert.equal(LAUNCH_SANDBOX_ENV in withLaunchEnv({ PATH: "/usr/bin" }, { launchEnv: { env: {}, pathPrepend: [] } }, ":"), false);
  const plain = { PATH: "/usr/bin" };
  assert.equal(takeLaunchSandbox(plain).env, plain);
  assert.equal(takeLaunchSandbox(undefined).sandbox, undefined);
  // A remote launch has neither the person's home nor a sandbox on the other host.
  assert.equal(LAUNCH_SANDBOX_ENV in withLaunchEnv({ PATH: "/usr/bin" }, { launchEnv: launch, remote: true }), false);
});

test("a backend names its own folders, and only inside a sandbox", () => {
  const env = withLaunchEnv({}, { launchEnv: { env: {}, pathPrepend: [], personHome: "/data/people/u1/home", sandbox } }, ":");
  const named = withLaunchSandboxPaths(env, { readWrite: ["/home/host/.codex", undefined], readOnly: ["/data/generated"] });
  assert.deepEqual(takeLaunchSandbox(named).sandbox, {
    ...sandbox, readOnly: [...sandbox.readOnly, "/data/generated"], readWrite: ["/home/host/.codex"],
  });
  assert.equal(JSON.parse(env[LAUNCH_SANDBOX_ENV]!).readWrite.length, 0, "the input is not changed");
  const host = { PATH: "/usr/bin" };
  assert.equal(withLaunchSandboxPaths(host, { readWrite: ["/home/host/.codex"] }), host);
});

test("a sandbox that cannot be read fails the launch instead of running on the host", () => {
  const unrooted = { policy: sandbox.policy, readOnly: [], readWrite: [] };
  for (const carried of ["", "{", "null", JSON.stringify({ policy: { enforcer: "none" } }), JSON.stringify(unrooted)]) {
    assert.throws(() => takeLaunchSandbox({ [LAUNCH_SANDBOX_ENV]: carried }), { code: "unavailable" }, carried);
  }
});
