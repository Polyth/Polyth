import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HELD_ENV,
  MAX_HOLD_MS,
  RUN_ID_ENV,
  SLOT_DIR_ENV,
  SLOTS_ENV,
  STALE_MS,
  acquireSlot,
  listHolders,
  processStart,
  slotCount,
  tryTakeSlot,
} from "../test-slots.mjs";

const GB = 1024 ** 3;
const runTests = join(import.meta.dirname, "../run-tests.mjs");

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const record = (pid: number, extra: Record<string, unknown> = {}) => JSON.stringify({ pid, ...extra });

function deadPid(): number {
  const result = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(result.stdout);
}

test("the default slot count is a quarter of RAM at 1 GB a slot, at most cpus-1, at least one", () => {
  assert.equal(slotCount({}, { cpus: 4, memory: 24 * GB }), 3);
  assert.equal(slotCount({}, { cpus: 16, memory: 8 * GB }), 2);
  assert.equal(slotCount({}, { cpus: 1, memory: 64 * GB }), 1);
  assert.equal(slotCount({}, { cpus: 8, memory: 2 * GB }), 1);
  assert.equal(slotCount({ [SLOTS_ENV]: "5" }, { cpus: 2, memory: 1 * GB }), 5);
  assert.equal(slotCount({ [SLOTS_ENV]: "0" }, { cpus: 4, memory: 24 * GB }), 0);
  assert.equal(slotCount({ [SLOTS_ENV]: "many" }, { cpus: 4, memory: 24 * GB }), 3);
});

test("slots are taken up to the count, freed on release, and a live holder keeps its slot", async (t) => {
  const dir = tempDir(t, "polyth-slots-take-");
  const first = await acquireSlot({ dir, slots: 2, record: { run: "a" } });
  const second = await acquireSlot({ dir, slots: 2, record: { run: "b" } });
  assert.notEqual(first.path, second.path);
  assert.equal(tryTakeSlot(dir, 2, record(process.pid)), undefined);
  assert.deepEqual(listHolders(dir).map((holder) => holder.run).sort(), ["a", "b"]);
  first.release();
  const third = tryTakeSlot(dir, 2, record(process.pid, { run: "c" }));
  assert.equal(third, first.path);
  second.release();
  assert.deepEqual(readdirSync(dir), ["slot-0"]);
});

test("a slot whose holder died, whose pid was reused, that stopped its heartbeat or that is unreadable is reclaimed", (t) => {
  const dir = tempDir(t, "polyth-slots-reclaim-");
  const live = record(process.pid, { start: processStart(process.pid) });
  const cases: Array<[string, string, number?]> = [
    ["dead holder", record(deadPid())],
    ["stopped heartbeat", live, Date.now() - STALE_MS - 1000],
    ["hung past the hold limit", record(process.pid, { since: new Date(Date.now() - MAX_HOLD_MS - 1000).toISOString() })],
    ["unreadable record", "{"],
  ];
  if (process.platform === "linux") cases.push(["reused pid", record(process.pid, { start: "1" })]);
  for (const [name, raw, mtime] of cases) {
    const path = join(dir, "slot-0");
    writeFileSync(path, raw);
    if (mtime !== undefined) utimesSync(path, mtime / 1000, mtime / 1000);
    const mine = record(process.pid, { run: name });
    assert.equal(tryTakeSlot(dir, 1, mine), path, name);
    assert.equal(readFileSync(path, "utf8"), mine, name);
  }
  writeFileSync(join(dir, "slot-0"), live);
  assert.equal(tryTakeSlot(dir, 1, record(process.pid, { run: "late" })), undefined, "a fresh live holder keeps the slot");
  assert.deepEqual(readdirSync(dir), ["slot-0"], "no scratch files are left behind");
});

function probeFiles(dir: string, count: number, name: string): string[] {
  return Array.from({ length: count }, (_, index) => {
    const file = join(dir, `${name}-${index}.test.mjs`);
    writeFileSync(file, [
      'import { spawnSync } from "node:child_process";',
      'import { appendFileSync } from "node:fs";',
      'import test from "node:test";',
      `test(${JSON.stringify(`${name} ${index}`)}, async () => {`,
      "  const start = Date.now();",
      // A worker started the way a test forks one inherits the preload and the
      // test context; it must not wait for a second slot (that would deadlock).
      "  const nested = spawnSync(process.execPath, [...process.execArgv, '-e', ''], { env: process.env, timeout: 20000 });",
      "  if (nested.status !== 0) throw new Error('nested process did not finish');",
      "  await new Promise((resolve) => setTimeout(resolve, 300));",
      `  appendFileSync(process.env.PROBE_LOG, \`\${start} \${Date.now()} ${name}\\n\`);`,
      "});",
    ].join("\n"));
    return file;
  });
}

function runSuite(files: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runTests, "--test-concurrency=3", ...files], { env, timeout: 60_000 });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (status) => resolve({ status, output }));
  });
}

test("two concurrent runs share one slot: no two test files run at the same time", async (t) => {
  const dir = tempDir(t, "polyth-slots-runs-");
  const slotDir = join(dir, "slots");
  const log = join(dir, "log.txt");
  writeFileSync(log, "");
  // This file may itself hold a slot under run-tests; the nested runs must
  // not inherit that, or their files would skip the slots.
  const { NODE_TEST_CONTEXT: _context, [HELD_ENV]: _held, [RUN_ID_ENV]: _run, ...base } = process.env;
  const env = { ...base, [SLOT_DIR_ENV]: slotDir, [SLOTS_ENV]: "1", PROBE_LOG: log };
  const results = await Promise.all([
    runSuite(probeFiles(dir, 2, "first"), env),
    runSuite(probeFiles(dir, 2, "second"), env),
  ]);
  for (const result of results) assert.equal(result.status, 0, result.output);
  const spans = readFileSync(log, "utf8").trim().split("\n").map((line) => line.split(" ").map(Number)).sort((a, b) => a[0] - b[0]);
  assert.equal(spans.length, 4);
  for (let index = 1; index < spans.length; index++) {
    assert.ok(spans[index][0] >= spans[index - 1][1], `files overlapped: ${JSON.stringify(spans)}`);
  }
  assert.deepEqual(readdirSync(slotDir), [], "every slot is freed when its file exits");
});
