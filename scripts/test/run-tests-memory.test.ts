import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { CHECK_NICE, HELD_ENV, RUN_ID_ENV, SLOTS_ENV } from "../test-slots.mjs";

const repo = join(import.meta.dirname, "../..");

function testFiles(dir: string, found: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) testFiles(path, found);
    else if (/\.test\.tsx?$/.test(entry.name)) found.push(path);
  }
  return found;
}

test("no test hands a Playwright handle straight to assert", () => {
  // A failed assert serialises its value; a handle drags its whole client
  // and connection along (12 GB in 90 s). See docs/agents/verification.md.
  const roots = [join(repo, "scripts/test")];
  for (const group of ["apps", "packages"]) {
    for (const name of readdirSync(join(repo, group))) roots.push(join(repo, group, name, "test"));
  }
  const handleAssert = /assert\.\w+\(\s*await\s+[\w.]+\.\$\$?\(/;
  const offenders = roots.flatMap((root) => testFiles(root))
    .filter((file) => handleAssert.test(readFileSync(file, "utf8")))
    .map((file) => relative(repo, file));
  assert.deepEqual(offenders, [], "assert a count or a boolean instead, e.g. await page.locator(sel).count()");
});

test("run-tests gives test processes a lower CPU priority than the live server", { skip: process.platform !== "linux" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-run-tests-nice-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "nice.test.mjs");
  writeFileSync(file, 'import { getPriority } from "node:os";\nimport test from "node:test";\ntest(`nice=${getPriority()}`, () => {});\n');
  const { NODE_TEST_CONTEXT: _context, [HELD_ENV]: _held, [RUN_ID_ENV]: _run, ...env } = process.env;
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../run-tests.mjs"), "--test-reporter=spec", file], {
    env: { ...env, [SLOTS_ENV]: "0" },
    encoding: "utf8",
    timeout: 60_000,
  });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  assert.ok(Number(/nice=(-?\d+)/.exec(output)?.[1]) >= CHECK_NICE, output);
});

test("run-tests kills one runaway test process and lets the rest of the run finish", { skip: process.platform !== "linux" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-run-tests-memory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runaway = join(dir, "runaway.test.mjs");
  writeFileSync(runaway, [
    'import test from "node:test";',
    'test("grows without bound", async () => {',
    "  const kept = [];",
    "  for (;;) {",
    "    kept.push(Buffer.alloc(16 * 1024 * 1024, 1));",
    "    await new Promise((resolve) => setTimeout(resolve, 20));",
    "  }",
    "});",
  ].join("\n"));
  const healthy = join(dir, "healthy.test.mjs");
  writeFileSync(healthy, [
    'import test from "node:test";',
    'test("healthy file passes", async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); });',
  ].join("\n"));
  const { NODE_TEST_CONTEXT: _context, [HELD_ENV]: _held, [RUN_ID_ENV]: _run, ...env } = process.env;
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../run-tests.mjs"), "--test-concurrency=2", "--test-reporter=spec", runaway, healthy], {
    env: { ...env, POLYTH_TEST_MAX_PROCESS_MB: "256", [SLOTS_ENV]: "0" },
    encoding: "utf8",
    timeout: 60_000,
  });
  const output = result.stdout + result.stderr;
  assert.notEqual(result.status, 0, output);
  assert.equal(result.signal, null, `the run ends on its own, not by the test timeout: ${output.slice(-2000)}`);
  assert.match(output, /\[run-tests\] killed \S*runaway\.test\.mjs: \d+ MB resident, over the 256 MB per-process cap/);
  assert.match(output, /✔ healthy file passes/, "the other file still ran to the end");
});
