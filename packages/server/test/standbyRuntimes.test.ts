import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { availableMemoryBytes, createStandbyLedger, hostHasMemoryToSpare, hostHasProcessorToSpare } from "../src/standbyRuntimes.ts";

// The host-side bounds of a process kept ready
// (docs/architecture/multi-harness.md#a-process-kept-ready).

const GIB = 1024 ** 3;

test("a process may wait only while a tenth of memory, and at least 1 GiB, stays available", () => {
  assert.equal(hostHasMemoryToSpare(2 * GIB, 8 * GIB), true);
  assert.equal(hostHasMemoryToSpare(GIB - 1, 4 * GIB), false);
  assert.equal(hostHasMemoryToSpare(3 * GIB, 64 * GIB), false);
  assert.equal(availableMemoryBytes("MemTotal: 8 kB\nMemAvailable:    2048 kB\n"), 2048 * 1024);
});

test("a process is started in the background only while one processor is idle", () => {
  assert.equal(hostHasProcessorToSpare(3, 4), true);
  assert.equal(hostHasProcessorToSpare(3.2, 4), false);
  assert.equal(hostHasProcessorToSpare(6, 4), false);
  assert.equal(hostHasProcessorToSpare(0.1, 1), false, "a single processor is never idle enough");
  assert.equal(hostHasProcessorToSpare(0, 2), true);
});

test("the ledger of reserved ids survives a restart and tolerates a damaged file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "standby-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "nested", "standby-runtimes.json");
  const entry = { sessionId: "reserved-1", spaceId: "space-a", projectId: "p1", cwd: "/work/p1", harnessId: "pi" };
  const ledger = createStandbyLedger(file);
  assert.deepEqual(ledger.list(), []);
  ledger.record(entry);
  ledger.record({ ...entry, sessionId: "reserved-2", spaceId: "space-b" });
  ledger.record(entry);
  assert.deepEqual(createStandbyLedger(file).list().map((item) => item.sessionId).sort(), ["reserved-1", "reserved-2"]);
  ledger.remove("reserved-1");
  assert.deepEqual(createStandbyLedger(file).list(), [{ ...entry, sessionId: "reserved-2", spaceId: "space-b" }]);
  writeFileSync(file, "{ not json");
  assert.deepEqual(createStandbyLedger(file).list(), []);
});
