import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findCodexRollout } from "../src/serverEntry.ts";

const two = (value: number) => String(value).padStart(2, "0");

test("a v7 thread's rollout is found in the day folder its id names", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "polyth-codex-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const created = Date.UTC(2026, 10, 6, 13, 30, 24);
  const id = `${created.toString(16).padStart(12, "0").replace(/^(.{8})(.{4})$/, "$1-$2")}-7461-b625-bed9e9f57ae4`;
  const at = new Date(created);
  const day = join(home, "sessions", String(at.getFullYear()), two(at.getMonth() + 1), two(at.getDate()));
  await mkdir(day, { recursive: true });
  const file = join(day, `rollout-2026-11-06T13-30-24-${id}.jsonl`);
  await writeFile(file, "{}\n");
  await writeFile(join(day, "rollout-2026-11-06T13-30-24-other.jsonl"), "{}\n");
  assert.equal(await findCodexRollout(home, id), file);
  assert.equal(await findCodexRollout(home, `${id.slice(0, -1)}0`), undefined);
});

test("any other id is looked for in every day folder, and an unsafe id never reaches the disk", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "polyth-codex-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const day = join(home, "sessions", "2025", "01", "02");
  await mkdir(day, { recursive: true });
  const file = join(day, "rollout-2025-01-02T00-00-00-legacy-thread-1.jsonl");
  await writeFile(file, "{}\n");
  assert.equal(await findCodexRollout(home, "legacy-thread-1"), file);
  assert.equal(await findCodexRollout(home, "../../etc/passwd"), undefined);
});
