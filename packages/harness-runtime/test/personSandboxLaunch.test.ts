import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PersonLaunchSandbox } from "@polyth/contracts";
import { probePersonSandbox } from "@polyth/kernel/person-sandbox";
import { createProcessAuthority } from "../src/authority.ts";
import { LAUNCH_SANDBOX_ENV, withLaunchEnv } from "../src/launchEnv.ts";

const bwrap = ["/usr/bin/bwrap", "/bin/bwrap"].find((path) => spawnSync(path, ["--version"]).status === 0);

const fixture = (t: { after(fn: () => void): void }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "authority-sandbox-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (...parts: string[]) => { const path = join(root, ...parts); mkdirSync(path, { recursive: true }); return path; };
  const hostHome = dir("host-home");
  const home = dir("data", "people", "usr_bob", "home");
  writeFileSync(join(hostHome, "host-secret"), "host\n");
  const sandbox: PersonLaunchSandbox = {
    policy: {
      enforcer: "bwrap", executable: bwrap ?? "/usr/bin/bwrap", home, hostHome,
      protected: [dir("data")], launchRoots: [], readOnly: [], readWrite: [],
    },
    projectRoots: [dir("project"), hostHome], readOnly: [], readWrite: [],
  };
  const env = (base: NodeJS.ProcessEnv) => withLaunchEnv(base, { launchEnv: { env: {}, pathPrepend: [], personHome: home, sandbox } }, ":");
  return { dir, hostHome, home, sandbox, env };
};

test("the process authority starts a separated person's process inside their sandbox", { skip: process.platform !== "linux" || !bwrap }, async (t) => {
  const { dir, hostHome, env } = fixture(t);
  const probe = probePersonSandbox(bwrap!, dir("scratch"), hostHome);
  if (!probe.ok) { t.skip(`this host cannot run bubblewrap: ${probe.reason}`); return; }
  const cwd = dir("project");
  const script = `test -e "$HOME/host-secret" && echo LEAK; printenv ${LAUNCH_SANDBOX_ENV} && echo MARKER; echo made > out; echo "pid1=$(cat /proc/1/comm)"`;
  const authority = await createProcessAuthority();
  // The launcher's own environment stays: the supervisor's scope needs the user bus.
  const child = authority.spawn("/bin/sh", ["-c", script], { cwd, env: env({ ...process.env, HOME: hostHome }) });
  let output = "";
  let errors = "";
  child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  child.stderr!.on("data", (chunk: Buffer) => { errors += chunk.toString("utf8"); });
  await once(child, "close");
  await authority.close();
  assert.equal(output, "pid1=bwrap\n", `host home hidden, marker removed, own process namespace ${errors.slice(0, 300)}`);
  assert.equal(spawnSync("/bin/cat", [join(cwd, "out")], { encoding: "utf8" }).stdout, "made\n", "the project is the real one");
});

test("a launch the sandbox refuses is not started on the host", { skip: process.platform !== "linux" }, async (t) => {
  const { hostHome, env } = fixture(t);
  const authority = await createProcessAuthority();
  // The host home as a project would hand the person everything in it.
  assert.throws(
    () => authority.spawn("/bin/sh", ["-c", "echo ran"], { cwd: hostHome, env: env({ ...process.env }) }),
    { code: "sandbox-refused" },
  );
  assert.throws(
    () => authority.spawn("/bin/sh", ["-c", "echo ran"], { cwd: hostHome, env: { [LAUNCH_SANDBOX_ENV]: "{" } }),
    { code: "unavailable" },
  );
  await authority.close();
});
