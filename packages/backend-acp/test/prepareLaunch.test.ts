// `AcpProfile.prepareLaunch`: a private directory and environment for every
// local launch, released and removed once its process is closed.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HarnessContext } from "@polyth/contracts";
import type { AcpProfile } from "../src/index.ts";
import { connectAcp, STALE_LAUNCH_DIR_MS, sweepStaleLaunchDirs } from "../src/index.ts";

const root = mkdtempSync(join(tmpdir(), "polyth-acp-prepare-"));
const agent = join(root, "agent.mjs");
// A tiny ACP agent: newline-delimited JSON-RPC, `initialize` answers with the
// auth method the test names through the launch environment.
writeFileSync(agent, `
import { appendFileSync, existsSync } from "node:fs";
const log = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\\n");
if (process.argv.includes("--version")) { console.log("fake-acp 1.0.0"); process.exit(0); }
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") log({
      argv: process.argv.slice(2),
      marker: process.env.POLYTH_PREPARE_MARK ?? null,
      dirExists: process.env.POLYTH_PREPARE_DIR ? existsSync(process.env.POLYTH_PREPARE_DIR) : null,
      hermesHome: process.env.HERMES_HOME ?? null,
    });
    if (message.id === undefined) continue;
    const result = message.method === "initialize"
      ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [
          ...(process.env.FAKE_AUTH ? [{ id: process.env.FAKE_AUTH, name: "fake" }] : []),
          { id: "hermes-setup", type: "terminal" },
        ] }
      : message.method === "session/new" ? { sessionId: "native-1" } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`);

const context = { spaceId: "s", projectId: "p", cwd: root } as HarnessContext;
const profile = (log: string, extra: Partial<AcpProfile> = {}): AcpProfile => ({
  descriptor: { id: "fake", name: "Fake", integration: "ACP v1", priority: 99 },
  command: process.execPath,
  args: [agent],
  // The fake agent logs here and names its auth method from the launch env.
  env: { ...process.env, FAKE_AUTH: "kept", FAKE_LOG: log },
  probe: async () => ({ harnessId: "fake", installed: true, authenticated: "unknown", healthy: true }),
  ...extra,
});

test("prepareLaunch env and args reach the process, the directory exists for it, and release runs once", async () => {
    const log = join(root, "launch.jsonl");
    writeFileSync(log, "");
    let dir = "";
    let releases = 0;
    const connection = await connectAcp(profile(log, {
        prepareLaunch: async ({ dir: privateDir, env, cwd, command }) => {
            dir = privateDir;
            assert.equal(cwd, root);
            // The executable this launch runs, so a release can stop the same copy.
            assert.equal(command, process.execPath);
            assert.ok(existsSync(privateDir), "the launch directory exists before the process starts");
            return {
                env: {
                    POLYTH_PREPARE_MARK: "merged",
                    POLYTH_PREPARE_DIR: privateDir,
                    // Proves the hook merges over the launch environment instead of replacing it.
                    FAKE_AUTH: env.FAKE_AUTH ?? "kept",
                },
                args: ["--added"],
                release: async () => { releases += 1; },
            };
        },
    }), context);
    // `initialize` already ran: the agent saw the prepared environment.
    assert.deepEqual(connection.authMethods, [{ id: "kept", name: "fake" }, { id: "hermes-setup" }]);
    const entry = JSON.parse(readFileSync(log, "utf8").trim());
    assert.deepEqual(entry, { argv: ["--added"], marker: "merged", dirExists: true, hermesHome: null });

    assert.equal(releases, 0);
    await connection.rpc.close();
    assert.equal(releases, 1, "release runs exactly once on close");
    assert.equal(existsSync(dir), false, "the private directory is removed after release");
    // A second close from the abort path must not release again.
    await connection.rpc.close();
    assert.equal(releases, 1);
});

test("a launch that cannot start still releases and removes the directory", async () => {
    let dir = "";
    let releases = 0;
    const failing = profile(join(root, "unused.jsonl"), {
        command: join(root, "does-not-exist"),
        prepareLaunch: async ({ dir: privateDir }) => {
            dir = privateDir;
            assert.ok(existsSync(privateDir));
            return { env: { POLYTH_PREPARE_MARK: "merged" }, release: async () => { releases += 1; } };
        },
    });
    await assert.rejects(connectAcp(failing, context));
    assert.equal(releases, 1);
    assert.equal(existsSync(dir), false);
});

test("a stale temporary launch directory is swept; a fresh one and other folders stay", async () => {
    const tmp = mkdtempSync(join(root, "sweep-"));
    const now = Date.now();
    const stale = join(tmp, "polyth-acp-launch-stale");
    const fresh = join(tmp, "polyth-acp-launch-fresh");
    const other = join(tmp, "polyth-other-old");
    for (const dir of [stale, fresh, other]) mkdirSync(join(dir, "home"), { recursive: true });
    const old = new Date(now - STALE_LAUNCH_DIR_MS - 60_000);
    utimesSync(stale, old, old);
    utimesSync(other, old, old);
    await sweepStaleLaunchDirs(tmp, now);
    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(fresh), true);
    assert.equal(existsSync(other), true);
});

test("a person's sandbox names the launch directory and the profile's own folders", async () => {
    const log = join(root, "sandboxed.jsonl");
    writeFileSync(log, "");
    const sandbox = { policy: { enforcer: "bwrap", executable: "/usr/bin/bwrap" }, projectRoots: [], readOnly: [], readWrite: [] };
    const sandboxed = { ...context, launchEnv: { env: {}, pathPrepend: [], sandbox } } as unknown as HarnessContext;
    let seen: { readOnly: string[]; readWrite: string[] } | undefined;
    let dir = "";
    await assert.rejects(connectAcp(profile(log, {
        sandboxPaths: () => ({ readOnly: ["/assets/patch.yml", undefined], readWrite: ["/home/x/.login"] }),
        prepareLaunch: async (input) => {
            dir = input.dir;
            seen = JSON.parse(input.env.POLYTH_LAUNCH_SANDBOX ?? "null");
            throw new Error("stop before the process starts");
        },
    }), sandboxed, join(root, "sandboxed.json")), /stop before/);
    assert.deepEqual(seen?.readWrite, [dir, "/home/x/.login"]);
    assert.deepEqual(seen?.readOnly, ["/assets/patch.yml"]);
});
