import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPiRpc } from "../src/rpc.ts";

// Pi guards its model and login files with a lock directory it removes on its
// way out. A Pi killed mid-write leaves the lock, and the next Pi waits up to
// 30 s for it before it answers anything (2026-12-24: "Pi did not confirm
// new_session"). A stand-in Pi plays both sides; no installed CLI is needed.

const standIn = (t: { after(fn: () => void): void }, body: string): { root: string; command: string } => {
  const root = mkdtempSync(join(tmpdir(), "polyth-pi-lifecycle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const command = join(root, "pi.mjs");
  writeFileSync(command, `#!${process.execPath}
import { writeFileSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
const reply = (message) => process.stdout.write(JSON.stringify({ type: "response", id: message.id, command: message.type, success: true, data: { cancelled: false } }) + "\\n");
${body}
`);
  chmodSync(command, 0o755);
  return { root, command };
};

const posixOnly = { skip: process.platform === "win32" ? "the stand-in is a POSIX script" : false, timeout: 20_000 };

test("closing Pi lets it finish and release its lock", posixOnly, async (t) => {
  const { root, command } = standIn(t, `
const lock = new URL("./models-store.json.lock", import.meta.url);
writeFileSync(lock, "");
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => reply(JSON.parse(line)));
lines.on("close", () => setTimeout(() => { rmSync(lock); process.exit(0); }, 100));
`);
  const rpc = await createPiRpc({ command, cwd: root });
  await rpc.request({ type: "get_state" }, 5_000);
  assert.equal(existsSync(join(root, "models-store.json.lock")), true);
  await rpc.close();
  assert.equal(existsSync(join(root, "models-store.json.lock")), false, "Pi was not killed while it held its lock");
});

test("a Pi that ignores the end of its input is still ended", posixOnly, async (t) => {
  const { root, command } = standIn(t, `
setInterval(() => {}, 1_000);
createInterface({ input: process.stdin }).on("line", (line) => reply({ ...JSON.parse(line) }));
process.on("SIGTERM", () => {});
`);
  const rpc = await createPiRpc({ command, cwd: root });
  await rpc.request({ type: "get_state" }, 5_000);
  let closed = false;
  rpc.onClose(() => { closed = true; });
  const began = Date.now();
  await rpc.close();
  assert.equal(closed, true);
  assert.ok(Date.now() - began < 10_000);
  await assert.rejects(rpc.request({ type: "get_state" }), { code: "outcome-unknown" });
});

test("a request waits for a slow start, and keeps its own limit afterwards", posixOnly, async (t) => {
  const { root, command } = standIn(t, `
setTimeout(() => {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type !== "silent") reply(message);
  });
}, 600);
`);
  const rpc = await createPiRpc({ command, cwd: root });
  try {
    assert.deepEqual(await rpc.request({ type: "new_session" }, 50), { cancelled: false });
    await assert.rejects(rpc.request({ type: "silent" }, 50), { code: "outcome-unknown", message: "Pi did not confirm silent" });
  } finally {
    await rpc.close();
  }
});
