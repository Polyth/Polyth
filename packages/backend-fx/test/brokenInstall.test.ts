import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AcpProfile } from "@polyth/backend-acp";
import type { ServerPackageHost } from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";

/** The probe of the provider the package registers. */
const probeOf = async (context: Parameters<NonNullable<AcpProfile["probe"]>>[0]) => {
  let provider: { probe: (context: typeof context) => Promise<Awaited<ReturnType<AcpProfile["probe"]>>> } | undefined;
  const registry = { register: (value: typeof provider) => { provider = value; return { dispose: async () => undefined }; } };
  const pkg = registerPackage({ services: { require: () => registry } } as unknown as ServerPackageHost);
  pkg.onEnable();
  try { return await provider!.probe(context); } finally { await pkg.onDisable(); }
};

test("a launcher left pointing at a removed install reads as a broken install, not an installed one", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "fx-broken-"));
  const launcher = join(dir, "fx");
  await writeFile(launcher, `#!/bin/sh\nexec ${join(dir, "removed", "fx")} "$@"\n`);
  await chmod(launcher, 0o755);
  const previous = process.env.POLYTH_FX_BIN;
  process.env.POLYTH_FX_BIN = launcher;
  try {
    const probe = await (probeOf)({ spaceId: "s", projectId: "p", cwd: dir, remote: false });
    assert.equal(probe.installed, false);
    assert.equal(probe.state, "not-installed");
    assert.equal(probe.installBroken?.command, launcher);
  } finally {
    if (previous === undefined) delete process.env.POLYTH_FX_BIN;
    else process.env.POLYTH_FX_BIN = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
