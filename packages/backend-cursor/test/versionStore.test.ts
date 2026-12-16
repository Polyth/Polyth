import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURSOR_VERSION_STORE, createCursorProfile } from "../src/serverEntry.ts";

test("Cursor prunes only its installer's side-by-side releases", () => {
    const versions = "/home/me/.local/share/cursor-agent/versions";
    assert.equal(CURSOR_VERSION_STORE.directory(`${versions}/2026.10.16-e3cb207/cursor-agent`), versions);
    assert.equal(CURSOR_VERSION_STORE.directory("/usr/lib/node_modules/cursor-agent/bin/cursor-agent"), undefined);
    assert.equal(CURSOR_VERSION_STORE.directory("/opt/cursor/versions/2026.10.16-e3cb207/cursor-agent"), undefined);
    assert.equal(CURSOR_VERSION_STORE.entry.test("2026.10.16-e3cb207"), true);
    assert.equal(CURSOR_VERSION_STORE.entry.test("2026.10.16-e3cb207.tmp"), false);
    assert.equal(createCursorProfile().versionStore, CURSOR_VERSION_STORE);
});

test("a launcher left pointing at a removed install reads as a broken install, not an installed one", { skip: process.platform === "win32" }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "cursor-broken-"));
    const launcher = join(dir, "agent");
    await writeFile(launcher, `#!/bin/sh\nexec ${join(dir, "removed", "agent")} "$@"\n`);
    await chmod(launcher, 0o755);
    const previous = process.env.POLYTH_CURSOR_BIN;
    process.env.POLYTH_CURSOR_BIN = launcher;
    try {
        const probe = await createCursorProfile().probe({ spaceId: "s", projectId: "p", cwd: dir, remote: false });
        assert.equal(probe.installed, false);
        assert.equal(probe.state, "not-installed");
        assert.equal(probe.installBroken?.command, launcher);
    } finally {
        if (previous === undefined) delete process.env.POLYTH_CURSOR_BIN;
        else process.env.POLYTH_CURSOR_BIN = previous;
        await rm(dir, { recursive: true, force: true });
    }
});
