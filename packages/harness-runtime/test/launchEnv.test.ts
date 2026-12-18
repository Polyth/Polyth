import assert from "node:assert/strict";
import { test } from "node:test";
import { withLaunchEnv } from "../src/launchEnv.ts";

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
