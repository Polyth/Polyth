// A Pi process kept ready (docs/architecture/multi-harness.md#a-process-kept-ready):
// what the provider's `standby` promises the runtime pool, against the real
// process authority and a stand-in Pi. No installed CLI and no provider call.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HarnessContext, SpaceContext } from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import { createPiProvider } from "../src/serverEntry.ts";

const linuxOnly = { skip: process.platform !== "linux" ? "release proof after a crash exists on Linux" : false, timeout: 30_000 };

/** A Pi that answers the local RPC questions and reads its "sign-in" from a
 *  file each time a new session is asked for, as Pi 1.12 rebuilds its model
 *  registry on `new_session`. */
function standIn(t: { after(fn: () => void | Promise<void>): void }) {
  const root = mkdtempSync(join(tmpdir(), "polyth-pi-standby-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const command = join(root, "pi.mjs");
  const signIn = join(root, "signed-in");
  writeFileSync(signIn, "yes");
  writeFileSync(command, `#!${process.execPath}
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("9.9.9"); process.exit(0); }
let signedIn = existsSync(${JSON.stringify(signIn)});
let session = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  let data = {};
  if (message.type === "new_session") { signedIn = existsSync(${JSON.stringify(signIn)}); session += 1; data = { cancelled: false }; }
  if (message.type === "get_state") data = { sessionId: "s" + session, sessionFile: "/tmp/s" + session + ".jsonl", isStreaming: false };
  if (message.type === "get_available_models") data = { models: signedIn ? [{ provider: "test", id: "model", name: "Model" }] : [] };
  process.stdout.write(JSON.stringify({ type: "response", id: message.id, command: message.type, success: true, data }) + "\\n");
});
`);
  chmodSync(command, 0o755);
  const previous = process.env.POLYTH_PI_BIN;
  process.env.POLYTH_PI_BIN = command;
  t.after(() => { if (previous === undefined) delete process.env.POLYTH_PI_BIN; else process.env.POLYTH_PI_BIN = previous; });
  const spaceDir = join(root, "space");
  const host = {
    pluginId: "backend-pi",
    deployment: "local-trusted",
    spaceStorage: () => ({
      packageDir: (id: string) => join(spaceDir, "packages", id),
      path: (relative: string) => join(spaceDir, relative),
    }),
  } as unknown as ServerPackageHost;
  const project = join(root, "project");
  mkdirSync(project);
  const context: HarnessContext = {
    space: { spaceId: "space" } as SpaceContext,
    spaceId: "space",
    projectId: "project",
    cwd: project,
    sessionId: "reserved-1",
    remote: false,
  };
  return { root, command, signIn, spaceDir, context, provider: createPiProvider(host) };
}

const stateFiles = (spaceDir: string): string[] => {
  const dir = join(spaceDir, "runtime", "pi");
  return existsSync(dir) ? readdirSync(dir) : [];
};

test("a waiting Pi answers for itself, notices a sign-out, and leaves no record once released", linuxOnly, async (t) => {
  const f = standIn(t);
  const standby = f.provider.standby!;
  assert.ok(standby, "Pi declares that a process may wait");
  const identity = await standby.launchIdentity(f.context);
  const runtime = await f.provider.createRuntime(f.context);
  let exited = false;
  standby.onExit(runtime, () => { exited = true; });
  await standby.warm(runtime);
  // The process is owned and recorded from its start, under the reserved id.
  assert.equal(stateFiles(f.spaceDir).some((name) => name.endsWith(".json")), true);
  assert.equal(await standby.launchIdentity(f.context), identity, "nothing about the launch changed while it waited");
  assert.deepEqual(await standby.verify(runtime, f.context), { state: "ready", authenticated: true });

  // Signed out while it waited: the same answer and words `discover` gives a new process.
  rmSync(f.signIn);
  assert.deepEqual(await standby.verify(runtime, f.context), {
    state: "auth-required",
    authenticated: false,
    message: "Pi is installed but no configured models are available",
  });
  const discovered = await f.provider.discover!({ ...f.context, sessionId: undefined });
  assert.equal(discovered.state, "auth-required");
  assert.equal(discovered.message, "Pi is installed but no configured models are available");

  // Release is proven by the supervisor's receipt before the record goes.
  await runtime.dispose();
  assert.equal(exited, true);
  assert.equal(await standby.reclaim(f.context), true);
  assert.deepEqual(stateFiles(f.spaceDir), [], "no state file and no receipt remain for an id no chat took");
  assert.equal(await standby.reclaim(f.context), true, "nothing left is nothing to prove");
});

test("the launch identity changes with the installed program, the directory, the id and privacy", linuxOnly, async (t) => {
  const f = standIn(t);
  const standby = f.provider.standby!;
  const identity = await standby.launchIdentity(f.context);
  assert.equal(await standby.launchIdentity({ ...f.context }), identity);
  assert.notEqual(await standby.launchIdentity({ ...f.context, sessionId: "reserved-2" }), identity);
  assert.notEqual(await standby.launchIdentity({ ...f.context, privateSession: true }), identity);
  assert.notEqual(await standby.launchIdentity({ ...f.context, launchEnv: { env: { POLYTH_TOOLS_GRANT_FILE: "/grants/x" }, pathPrepend: [] } }), identity);
  const other = join(f.root, "other");
  mkdirSync(other);
  assert.notEqual(await standby.launchIdentity({ ...f.context, cwd: other }), identity);
  // An update replaces the program: same path, another file.
  const later = new Date(Date.now() + 60_000);
  utimesSync(f.command, later, later);
  assert.notEqual(await standby.launchIdentity(f.context), identity);
});

test("a waiting Pi that dies tells the pool", linuxOnly, async (t) => {
  const f = standIn(t);
  const standby = f.provider.standby!;
  const runtime = await f.provider.createRuntime(f.context);
  await standby.warm(runtime);
  const gone = new Promise<void>((resolve) => standby.onExit(runtime, resolve));
  // Its supervisor ends with it; nothing of the tree is left to prove away.
  const pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name)).filter((pid) => {
    try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(f.command); } catch { return false; }
  });
  assert.ok(pids.length > 0);
  for (const pid of pids) process.kill(Number(pid), "SIGKILL");
  await gone;
  await runtime.dispose().catch(() => undefined);
  assert.equal(await standby.reclaim(f.context), true);
  assert.deepEqual(stateFiles(f.spaceDir), []);
});

test("a waiting Pi that a stopped server left alive is ended, and only then written off", linuxOnly, async (t) => {
  const f = standIn(t);
  const standby = f.provider.standby!;
  const runtime = await f.provider.createRuntime(f.context);
  await standby.warm(runtime);
  const gone = new Promise<void>((resolve) => standby.onExit(runtime, resolve));
  // What the next server does with a record no chat owns: no runtime object,
  // only the record. The supervisor ends the tree and writes its receipt.
  assert.equal(await standby.reclaim(f.context), true);
  await gone;
  assert.deepEqual(stateFiles(f.spaceDir), []);
  await runtime.dispose().catch(() => undefined);
});
