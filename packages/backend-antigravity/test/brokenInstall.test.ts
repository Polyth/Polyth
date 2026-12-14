import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HarnessContext } from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import { createHarnessRegistry } from "@polyth/harness-runtime";
import { createAntigravityPackage } from "../src/serverEntry.ts";

test("Antigravity left pointing at a removed install is reported as a broken install", { skip: process.platform === "win32" }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "polyth-antigravity-broken-")));
  const saved = process.env.POLYTH_ANTIGRAVITY_BIN;
  t.after(() => {
    if (saved === undefined) delete process.env.POLYTH_ANTIGRAVITY_BIN;
    else process.env.POLYTH_ANTIGRAVITY_BIN = saved;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "bin"));
  const launcher = join(root, "bin", "agy");
  writeFileSync(launcher, `#!/bin/sh\nexec ${root}/removed/agy "$@"\n`);
  chmodSync(launcher, 0o755);
  process.env.POLYTH_ANTIGRAVITY_BIN = launcher;
  const context: HarnessContext = { spaceId: "s", projectId: "p", cwd: root };
  const registry = createHarnessRegistry();
  const pkg = createAntigravityPackage({ services: { require: () => registry } } as unknown as ServerPackageHost);
  pkg.onEnable();
  t.after(() => pkg.onDisable());
  const probe = await registry.get("antigravity")!.probe(context);
  assert.equal(probe.installBroken?.command, launcher);
  assert.equal(probe.state, "not-installed");
  assert.equal(probe.installed, false);
});
