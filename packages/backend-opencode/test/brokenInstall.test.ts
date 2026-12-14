import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOpenCodeHarness } from "../src/harness.ts";
import { POLYTH_OPENCODE_BIN_ENV } from "../src/runtimeStorage.ts";

test("an OpenCode launcher left pointing at a removed install reads as a broken install", { skip: process.platform === "win32" }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-broken-"));
    const launcher = join(dir, "opencode");
    await writeFile(launcher, `#!/bin/sh\nexec ${join(dir, "removed", "opencode")} "$@"\n`);
    await chmod(launcher, 0o755);
    const previous = process.env[POLYTH_OPENCODE_BIN_ENV];
    process.env[POLYTH_OPENCODE_BIN_ENV] = launcher;
    try {
        const provider = createOpenCodeHarness((async () => { throw new Error("no runtime in this test"); }) as never);
        const probe = await provider.probe({ spaceId: "s", projectId: "p", cwd: dir, remote: false });
        assert.equal(probe.installed, false);
        assert.equal(probe.state, "not-installed");
        assert.equal(probe.installBroken?.command, launcher);
        assert.match(probe.installBroken?.reason ?? "", /not found/);
    } finally {
        if (previous === undefined) delete process.env[POLYTH_OPENCODE_BIN_ENV];
        else process.env[POLYTH_OPENCODE_BIN_ENV] = previous;
        await rm(dir, { recursive: true, force: true });
    }
});
