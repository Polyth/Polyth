import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AGENT_BETA_DIR_PREFIX,
  AGENT_BETA_OWNER_FILE,
  newAgentBetaOwner,
  processIdentity,
  sweepStaleAgentBetaDirs,
  type AgentBetaOwner,
  type ProcessIdentity,
} from "../agentBetaLifecycle.ts";

const linux = existsSync("/proc/self/stat");

/** A pid that has exited and been reaped. */
const deadIdentity = (): ProcessIdentity => {
  const result = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(result.pid, "could not start a throwaway process");
  return { pid: result.pid, start: "1" };
};

const withRoot = async (body: (root: string) => Promise<void>): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "polyth-beta-sweep-test-"));
  try {
    await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const makeBeta = (root: string, name: string, owner: AgentBetaOwner | null, ageMs = 0): string => {
  const path = join(root, `${AGENT_BETA_DIR_PREFIX}${name}`);
  mkdirSync(join(path, "data"), { recursive: true });
  writeFileSync(join(path, "data", "sessions.db"), "");
  if (owner) writeFileSync(join(path, AGENT_BETA_OWNER_FILE), JSON.stringify(owner));
  if (ageMs) {
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
  }
  return path;
};

const owned = (launcher: ProcessIdentity, server: ProcessIdentity | null = null): AgentBetaOwner => ({
  ...newAgentBetaOwner(),
  launcher,
  server,
});

const HOUR = 60 * 60 * 1000;

test("sweep removes a beta whose launcher and server are both gone", async () => {
  await withRoot(async (root) => {
    const path = makeBeta(root, "dead", owned(deadIdentity(), deadIdentity()));
    const sweep = await sweepStaleAgentBetaDirs({ root });
    assert.deepEqual(sweep.removed, [path]);
    assert.equal(existsSync(path), false);
  });
});

test("sweep keeps a beta whose launcher or server still runs", async () => {
  await withRoot(async (root) => {
    const launcherAlive = makeBeta(root, "launcher", owned(processIdentity(process.pid)));
    const serverAlive = makeBeta(root, "server", owned(deadIdentity(), processIdentity(process.pid)));
    const sweep = await sweepStaleAgentBetaDirs({ root });
    assert.deepEqual(sweep.removed, []);
    assert.equal(existsSync(launcherAlive), true);
    assert.equal(existsSync(serverAlive), true);
  });
});

test("sweep does not mistake a reused pid or a previous boot for the owner", { skip: !linux }, async () => {
  await withRoot(async (root) => {
    const reused = makeBeta(root, "reused", owned({ pid: process.pid, start: "1" }));
    const rebooted = makeBeta(root, "rebooted", { ...owned(processIdentity(process.pid)), bootId: "previous-boot" });
    const sweep = await sweepStaleAgentBetaDirs({ root });
    assert.deepEqual(sweep.removed.sort(), [rebooted, reused].sort());
  });
});

test("sweep judges an unrecorded beta by age and by its data-directory lease", async () => {
  await withRoot(async (root) => {
    const fresh = makeBeta(root, "fresh", null);
    const locked = makeBeta(root, "locked", null, 2 * HOUR);
    const old = makeBeta(root, "old", null, 2 * HOUR);
    const lease = new DatabaseSync(join(locked, "data", ".polyth-writer.lock"));
    lease.exec("CREATE TABLE IF NOT EXISTS lease(singleton INTEGER PRIMARY KEY); BEGIN EXCLUSIVE;");
    // Creating the lease file touched nothing at the root, but keep the age explicit.
    utimesSync(locked, new Date(Date.now() - 2 * HOUR), new Date(Date.now() - 2 * HOUR));
    try {
      const sweep = await sweepStaleAgentBetaDirs({ root });
      assert.deepEqual(sweep.removed, [old]);
      assert.equal(existsSync(fresh), true);
      assert.equal(existsSync(locked), true);
      assert.match(sweep.kept.find((entry) => entry.path === locked)?.reason ?? "", /locked by a running server/);
    } finally {
      lease.close();
    }
    const after = await sweepStaleAgentBetaDirs({ root });
    assert.deepEqual(after.removed, [locked]);
  });
});

test("sweep never follows a symlink and ignores other names", async () => {
  await withRoot(async (root) => {
    const target = join(root, "target");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "keep");
    const link = join(root, `${AGENT_BETA_DIR_PREFIX}link`);
    symlinkSync(target, link);
    const other = join(root, "polyth-restart-project-x");
    mkdirSync(other);
    const sweep = await sweepStaleAgentBetaDirs({ root, unrecordedMinAgeMs: 0 });
    assert.deepEqual(sweep.removed, []);
    assert.equal(existsSync(join(target, "keep.txt")), true);
    assert.equal(existsSync(other), true);
  });
});
