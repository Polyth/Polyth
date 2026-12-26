// The server reads the code of every package before it answers anybody. A
// library the size of a compiler belongs behind the request that needs it.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { discoverServerPackages } from "@polyth/plugins";

const HUGE_BYTES = 1_000_000;

const child = `
import { registerHooks } from "node:module";
import { statSync } from "node:fs";
const huge = [];
registerHooks({ load(url, context, next) {
  if (url.startsWith("file:")) {
    const { size } = statSync(new URL(url));
    if (size > ${HUGE_BYTES}) huge.push(url.replace(/.*\\/(packages|node_modules)\\//, "") + " (" + size + ")");
  }
  return next(url, context);
} });
const entries = JSON.parse(process.env.START_CODE_ENTRIES);
for (const entry of entries) await import(entry);
process.stdout.write(JSON.stringify({ entries: entries.length, huge }), () => process.exit(0));
`;

test("no package makes the server read a huge library at its start", async () => {
  const packages = await discoverServerPackages(resolve(import.meta.dirname, "../.."));
  const entries = packages.map(({ dir, entryPath }) => pathToFileURL(resolve(dir, entryPath)).href);
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", child], {
    encoding: "utf8",
    env: { ...process.env, START_CODE_ENTRIES: JSON.stringify(entries) },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { entries: entries.length, huge: [] });
});
