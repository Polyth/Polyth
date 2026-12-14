import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVibeProfile } from "../src/serverEntry.ts";

test("a launcher left pointing at a removed install reads as a broken install, not an installed one", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibe-broken-"));
  const launcher = join(dir, "vibe-acp");
  await writeFile(launcher, `#!/bin/sh\nexec ${join(dir, "removed", "vibe-acp")} "$@"\n`);
  await chmod(launcher, 0o755);
  const previous = process.env.POLYTH_VIBE_BIN;
  process.env.POLYTH_VIBE_BIN = launcher;
  try {
    const probe = await (createVibeProfile().probe)({ spaceId: "s", projectId: "p", cwd: dir, remote: false });
    assert.equal(probe.installed, false);
    assert.equal(probe.state, "not-installed");
    assert.equal(probe.installBroken?.command, launcher);
  } finally {
    if (previous === undefined) delete process.env.POLYTH_VIBE_BIN;
    else process.env.POLYTH_VIBE_BIN = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
