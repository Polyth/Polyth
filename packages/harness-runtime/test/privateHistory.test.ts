import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPrivateHistory } from "../src/privateHistory.ts";

const NATIVE = "11111111-2222-4333-8444-555555555555";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "polyth-private-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const state = { live: new Set<string>(), deleted: new Set<string>(), failForget: false, spaces: ["space-a", "space-b"], gate: Promise.resolve() };
  const logs: unknown[] = [];
  const history = createPrivateHistory({
    storageDir: (spaceId) => {
      if (!state.spaces.includes(spaceId)) throw new Error("not open");
      return join(root, spaceId);
    },
    spaceIds: async () => [...state.spaces, "closed"],
    noteSpace: () => {},
    provider: (harnessId) => harnessId !== "claude" ? undefined : { privateHistory: {
      settle: async (dirs) => { await state.gate; calls.push(`settle ${dirs.map((dir) => dir.slice(root.length + 1)).sort().join(",")}`); },
      forget: async (dirs) => {
        if (state.failForget) throw new Error("busy");
        calls.push(`forget ${dirs.map((dir) => dir.slice(root.length + 1)).join(",")}`);
      },
    } },
    isLive: (sessionId) => state.live.has(sessionId),
    wasDeleted: async (sessionId) => state.deleted.has(sessionId),
    log: (...entry) => logs.push(entry),
  });
  const keep = async (space: string, chat: string) => {
    const dir = join(root, space, chat, "claude");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${NATIVE}.jsonl`), "{}\n");
    return dir;
  };
  return { root, history, state, calls, logs, keep };
}
const there = (path: string) => stat(path).then(() => true, () => false);

test("a private chat gets its own folder in its Space, for its owner only", async (t) => {
  const f = await fixture(t);
  const dir = await f.history.open("space-a", "ses_1", "claude");
  assert.equal(dir, join(f.root, "space-a", "ses_1", "claude"));
  if (process.platform !== "win32") {
    assert.equal((await stat(dir!)).mode & 0o777, 0o700);
    assert.equal((await stat(join(f.root, "space-a", "ses_1"))).mode & 0o777, 0o700);
  }
  // Names that could leave the folder, and a Space that is not open.
  assert.equal(await f.history.open("space-a", "../ses_2", "claude"), undefined);
  assert.equal(await f.history.open("space-a", "ses_1", "../claude"), undefined);
  assert.equal(await f.history.open("closed", "ses_1", "claude"), undefined);
  await f.keep("space-a", "ses_1");
  assert.equal(await f.history.file({ id: "ses_1", spaceId: "space-a" }, "claude", NATIVE), join(dir!, `${NATIVE}.jsonl`));
  assert.equal(await f.history.file({ id: "ses_1", spaceId: "space-b" }, "claude", NATIVE), undefined, "another Space");
  assert.equal(await f.history.file({ id: "ses_1", spaceId: "space-a" }, "claude", `../claude/${NATIVE}`), undefined);
});

test("deleting a chat removes its folder after what the harness left elsewhere; a failure keeps the folder for later", async (t) => {
  const f = await fixture(t);
  await f.keep("space-a", "ses_1");
  await f.keep("space-a", "ses_2");
  f.state.failForget = true;
  await assert.rejects(f.history.forget({ id: "ses_1", spaceId: "space-a" }));
  assert.equal(await there(join(f.root, "space-a", "ses_1")), true);
  f.state.failForget = false;
  await f.history.forget({ id: "ses_1", spaceId: "space-a" });
  assert.deepEqual(f.calls, [`forget ${join("space-a", "ses_1", "claude")}`]);
  assert.deepEqual(await readdir(join(f.root, "space-a")), ["ses_2"]);
});

test("after a crash only chats the store proves deleted are dropped", async (t) => {
  const f = await fixture(t);
  await f.keep("space-a", "ses_1");
  await f.keep("space-b", "ses_2");
  f.state.deleted.add("ses_2");
  assert.deepEqual(await f.history.dropDeleted(), { removed: 1, failed: 0 });
  assert.equal(await there(join(f.root, "space-a", "ses_1", "claude", `${NATIVE}.jsonl`)), true);
  assert.equal(await there(join(f.root, "space-b", "ses_2")), false);
});

test("the start-up pass leaves out chats with a process, and a chat opened meanwhile waits for it", async (t) => {
  const f = await fixture(t);
  for (const chat of ["ses_1", "ses_live", "ses_opened"]) await f.keep("space-a", chat);
  f.state.live.add("ses_live");
  await f.history.open("space-a", "ses_opened", "claude");
  let release!: () => void;
  f.state.gate = new Promise((resolve) => { release = resolve; });
  const settling = f.history.settle();
  await new Promise((resolve) => setTimeout(resolve, 100));
  let opened = false;
  const opening = f.history.open("space-a", "ses_1", "claude").then(() => { opened = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(opened, false);
  release();
  await Promise.all([settling, opening]);
  assert.equal(opened, true);
  assert.ok(f.calls.every((call) => !/ses_live|ses_opened/.test(call)), f.calls.join());
});
