import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HarnessContext } from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import { createCodexProvider } from "../src/serverEntry.ts";

test("Codex left pointing at a removed install is reported as a broken install", { skip: process.platform === "win32" }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "polyth-codex-broken-")));
  const saved = process.env.POLYTH_CODEX_BIN;
  t.after(() => {
    if (saved === undefined) delete process.env.POLYTH_CODEX_BIN;
    else process.env.POLYTH_CODEX_BIN = saved;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "bin"));
  const launcher = join(root, "bin", "codex");
  writeFileSync(launcher, `#!/bin/sh\nexec ${root}/removed/codex "$@"\n`);
  chmodSync(launcher, 0o755);
  process.env.POLYTH_CODEX_BIN = launcher;
  const context: HarnessContext = { spaceId: "s", projectId: "p", cwd: root };
  const probe = await (createCodexProvider({} as ServerPackageHost)).probe(context);
  assert.equal(probe.installBroken?.command, launcher);
  assert.equal(probe.state, "not-installed");
  assert.equal(probe.installed, false);
});
