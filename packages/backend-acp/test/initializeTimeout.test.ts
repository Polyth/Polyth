// A cold agent on a busy machine is slow to answer `initialize`. The launch
// waits for it, and still gives up on one that never answers.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HarnessContext } from "@polyth/contracts";
import { connectAcp, type AcpProfile } from "../src/index.ts";

const root = mkdtempSync(join(tmpdir(), "polyth-acp-init-"));
const agent = join(root, "agent.mjs");
// Answers `initialize` only once the test creates the FAKE_GO file.
writeFileSync(agent, `
import { existsSync, writeFileSync } from "node:fs";
process.stdin.on("data", (chunk) => {
  const message = JSON.parse(String(chunk).split("\\n")[0]);
  writeFileSync(process.env.FAKE_SEEN, "");
  const wait = setInterval(() => {
    if (!existsSync(process.env.FAKE_GO)) return;
    clearInterval(wait);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } }) + "\\n");
  }, 10);
});
process.stdin.on("end", () => process.exit(0));
`);

const context = { spaceId: "s", projectId: "p", cwd: root } as HarnessContext;
const launch = (name: string) => {
    const seen = join(root, `${name}.seen`);
    const go = join(root, `${name}.go`);
    const profile: AcpProfile = {
        descriptor: { id: "fake", name: "Fake", integration: "ACP v1", priority: 99 },
        command: process.execPath,
        args: [agent],
        env: { ...process.env, FAKE_SEEN: seen, FAKE_GO: go },
        probe: async () => ({ harnessId: "fake", installed: true, authenticated: "unknown", healthy: true }),
    };
    return { profile, go, initializeReceived: async () => {
        while (!existsSync(seen)) await new Promise((resolve) => setImmediate(resolve));
    } };
};

test("initialize that takes 45 s still connects", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const slow = launch("slow");
    const connecting = connectAcp(slow.profile, context);
    connecting.catch(() => {});
    await slow.initializeReceived();
    t.mock.timers.tick(45_000);
    // Before any await: a failed launch closes its process on real timers.
    t.mock.timers.reset();
    writeFileSync(slow.go, "");
    const connection = await connecting;
    await connection.rpc.close();
});

test("an agent that never answers initialize times out", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const silent = launch("silent");
    const connecting = connectAcp(silent.profile, context);
    const failed = assert.rejects(connecting, /Runtime response timed out/);
    await silent.initializeReceived();
    t.mock.timers.tick(60_000);
    t.mock.timers.reset();
    await failed;
});
