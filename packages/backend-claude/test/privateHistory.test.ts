import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { SessionProjection } from "@polyth/contracts";
import {
    claudeAcceptsPrivateFile, countClaudeSideFiles, forgetClaudeSideFiles, privateClaudeSessionIds,
    returnClaudeSideFiles, startPrivateClaudeFile, takeClaudeSideFiles,
} from "../src/privateHistory.ts";

const MINE = "11111111-2222-4333-8444-555555555555";
const THEIRS = "99999999-2222-4333-8444-555555555555";
const there = (path: string) => stat(path).then(() => true, () => false);
const posix = process.platform !== "win32";

async function fixture(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "polyth-claude-kept-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, "kept");
    const config = join(root, "config");
    await mkdir(dir);
    await startPrivateClaudeFile(dir, MINE, "/work", "2.1.358");
    const output = async (id: string, text: string, folder = "-work") => {
        const at = join(config, "projects", folder, id, "tool-results");
        await mkdir(at, { recursive: true });
        await writeFile(join(at, "out.txt"), text);
        return join(at, "out.txt");
    };
    return { root, dir, config, output };
}

test("a new private chat starts from one line only its owner can read, and never replaces a file", async (t) => {
    const f = await fixture(t);
    const file = join(f.dir, `${MINE}.jsonl`);
    const lines = (await readFile(file, "utf8")).split("\n");
    assert.equal(lines.length, 2);
    assert.deepEqual([JSON.parse(lines[0]!).type, JSON.parse(lines[0]!).sessionId, JSON.parse(lines[0]!).cwd], ["system", MINE, "/work"]);
    if (posix) {
        assert.equal((await stat(file)).mode & 0o777, 0o600);
        assert.equal((await stat(join(f.dir, MINE))).mode & 0o777, 0o700);
    }
    await writeFile(file, "a conversation\n");
    await assert.rejects(startPrivateClaudeFile(f.dir, MINE, "/work"), { code: "EEXIST" });
    assert.equal(await readFile(file, "utf8"), "a conversation\n");
});

test("side files come to the chat, go back to the same path, and other sessions' stay", async (t) => {
    const f = await fixture(t);
    const mine = await f.output(MINE, "large output");
    const theirs = await f.output(THEIRS, "someone's own");
    await mkdir(join(f.config, "session-env", MINE), { recursive: true });
    await mkdir(join(f.config, "session-env", THEIRS), { recursive: true });
    await takeClaudeSideFiles([f.dir], f.config);
    assert.equal(await there(join(f.config, "projects", "-work", MINE)), false);
    assert.equal(await there(join(f.config, "session-env", MINE)), false);
    assert.equal(await there(join(f.config, "session-env", THEIRS)), true);
    assert.equal(await readFile(theirs, "utf8"), "someone's own");
    const kept = join(f.dir, MINE, "-work", "tool-results", "out.txt");
    assert.equal(await readFile(kept, "utf8"), "large output");
    if (posix) assert.equal((await stat(kept)).mode & 0o777, 0o600);
    await returnClaudeSideFiles(f.dir, MINE, f.config);
    assert.equal(await readFile(mine, "utf8"), "large output");
    assert.equal(await there(kept), false);
    // The next process's newer version wins on the way back in.
    await writeFile(mine, "newer output");
    await takeClaudeSideFiles([f.dir], f.config, MINE);
    assert.equal(await readFile(kept, "utf8"), "newer output");
});

test("an interrupted move finishes on the next pass, and a project folder left empty goes", async (t) => {
    const f = await fixture(t);
    await f.output(MINE, "same");
    const kept = join(f.dir, MINE, "-work", "tool-results");
    await mkdir(kept, { recursive: true });
    await writeFile(join(kept, "out.txt"), "same");
    await takeClaudeSideFiles([f.dir], f.config);
    assert.deepEqual(await readdir(join(f.config, "projects")), []);
    assert.equal(await readFile(join(kept, "out.txt"), "utf8"), "same");
});

test("a copy that fails leaves the original where it was", { skip: !posix || process.getuid?.() === 0 }, async (t) => {
    const f = await fixture(t);
    const mine = await f.output(MINE, "large output");
    const kept = join(f.dir, MINE, "-work", "tool-results");
    await mkdir(kept, { recursive: true });
    await chmod(kept, 0o500);
    await assert.rejects(takeClaudeSideFiles([f.dir], f.config));
    await chmod(kept, 0o700);
    assert.equal(await readFile(mine, "utf8"), "large output");
});

test("links are never followed", { skip: !posix }, async (t) => {
    const f = await fixture(t);
    const outside = join(f.root, "outside");
    await mkdir(join(outside, MINE), { recursive: true });
    await writeFile(join(outside, MINE, "keep.txt"), "keep");
    await mkdir(join(f.config, "projects", "-work"), { recursive: true });
    await symlink(outside, join(f.config, "projects", "-linked"));
    await symlink(join(outside, MINE), join(f.config, "projects", "-work", MINE));
    await takeClaudeSideFiles([f.dir], f.config);
    await forgetClaudeSideFiles([f.dir], f.config, join(f.root, "no-temp"));
    assert.equal(await readFile(join(outside, MINE, "keep.txt"), "utf8"), "keep");
});

test("a deleted chat's side files go everywhere Claude Code keeps them, and only its own", async (t) => {
    const f = await fixture(t);
    await f.output(MINE, "large output");
    const theirs = await f.output(THEIRS, "someone's own");
    const temp = join(f.root, "claude-1000");
    for (const id of [MINE, THEIRS]) await mkdir(join(temp, "-work", id, "tasks"), { recursive: true });
    await mkdir(join(f.config, "session-env", MINE), { recursive: true });
    await forgetClaudeSideFiles([f.dir], f.config, temp);
    assert.equal(await there(join(f.config, "projects", "-work", MINE)), false);
    assert.equal(await there(join(f.config, "session-env", MINE)), false);
    assert.deepEqual(await readdir(join(temp, "-work")), [THEIRS]);
    assert.equal(await readFile(theirs, "utf8"), "someone's own");
});

test("a version is asked once whether it takes such a file; only a clear refusal counts", async () => {
    let asked = 0;
    const answer = (verdict: boolean | undefined) => async () => { asked += 1; return verdict; };
    assert.equal(await claudeAcceptsPrivateFile("/x/claude", "1.0.0", {}, answer(false)), false);
    assert.equal(await claudeAcceptsPrivateFile("/x/claude", "1.0.0", {}, answer(true)), false, "remembered");
    assert.equal(asked, 1);
    assert.equal(await claudeAcceptsPrivateFile("/x/claude", "2.0.0", {}, answer(undefined)), true);
    assert.equal(await claudeAcceptsPrivateFile("/x/claude", "2.0.0", {}, answer(false)), false, "an unclear answer is asked again");
});

test("the start without a prompt tells a CLI that refuses the file from one that takes it", { skip: !posix }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "polyth-claude-fake-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cli = async (name: string, body: string) => {
        const path = join(root, name);
        await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        return path;
    };
    const takes = await cli("takes", 'read line\necho \'{"type":"control_response"}\'\ncat >/dev/null');
    const refuses = await cli("refuses", 'echo "No conversation found with session ID: x" >&2\nexit 1');
    const broken = await cli("broken", 'echo "segfault" >&2\nexit 139');
    assert.equal(await claudeAcceptsPrivateFile(takes, "1", process.env), true);
    assert.equal(await claudeAcceptsPrivateFile(refuses, "1", process.env), false);
    assert.equal(await claudeAcceptsPrivateFile(broken, "1", process.env), true);
    // Existing chats depend on this answer too: words alone are no refusal.
    assert.equal(await claudeAcceptsPrivateFile(await cli("wordy", 'echo "getaddrinfo ENOTFOUND, see session ID and --resume" >&2; exit 1'), "1", process.env), true);
});

test("earlier private chats' leftovers are counted and left exactly as they are", async (t) => {
    const f = await fixture(t);
    const first = await f.output(MINE, "12345");
    const second = await f.output(MINE, "1234567", "-other");
    await f.output(THEIRS, "saved session's output");
    // A transcript beside it: that session was a saved one.
    await writeFile(join(f.config, "projects", "-work", `${THEIRS}.jsonl`), "{}\n");
    const chat = (id: string, over: Partial<SessionProjection>) => ({ id, resolvedHarnessId: "claude", ...over }) as SessionProjection;
    const ids = await privateClaudeSessionIds([
        chat("a", { privateSession: true, backendSessionId: THEIRS }),
        chat("b", { backendSessionId: "22222222-2222-4333-8444-555555555555" }),
        chat("c", { privateSession: true, resolvedHarnessId: "codex", backendSessionId: "33333333-2222-4333-8444-555555555555" }),
    ], async (id) => id === "a" ? [{ receipt: MINE }, {}, { receipt: "not-an-id" }] : []);
    assert.deepEqual([...ids].sort(), [MINE, THEIRS]);
    assert.deepEqual(await countClaudeSideFiles(ids, f.config), { sessions: 2, files: 2, bytes: 12 });
    assert.deepEqual([await readFile(first, "utf8"), await readFile(second, "utf8")], ["12345", "1234567"]);
    assert.deepEqual(await countClaudeSideFiles(ids, join(f.root, "absent")), { sessions: 0, files: 0, bytes: 0 });
});
