// One agent's slow start holds up no other agent's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScheduleService, type ScheduleTask } from "../src/index.ts";

const flush = () => new Promise((resolve) => setImmediate(resolve));

function service(t: { after(fn: () => void): void }, over: Partial<Parameters<typeof createScheduleService>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-agent-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { now: 1_000 };
  const started: string[] = [];
  const release = new Map<string, () => void>();
  /** Agents named "slow…" start when the test lets them. */
  const run = (task: ScheduleTask): Promise<void> => {
    started.push(task.title!);
    return task.title!.startsWith("slow") ? new Promise((resolve) => { release.set(task.title!, resolve); }) : Promise.resolve();
  };
  const svc = createScheduleService({ file: join(dir, "schedule.json"), runner: { run }, now: () => clock.now, ...over });
  t.after(() => { for (const go of release.values()) go(); });
  return { svc, clock, started, release };
}

test("agents due together start together, whatever one of them waits for", async (t) => {
  const { svc, clock, started, release } = service(t);
  for (const title of ["slow", "b", "c"]) svc.create({ projectId: "p", title, prompt: "x", kind: "every", everyMinutes: 5 });
  clock.now += 6 * 60_000;
  const ticking = svc.tick();
  await flush();
  assert.deepEqual(started, ["slow", "b", "c"]);
  assert.equal(await svc.tick(), 0, "none is started twice");
  release.get("slow")!();
  assert.equal(await ticking, 3);
});

test("starts together still count towards the most that may run at once", async (t) => {
  const { svc, clock, started, release } = service(t, { maxConcurrentRuns: 2 });
  for (const title of ["slow-1", "slow-2", "slow-3"]) svc.create({ projectId: "p", title, prompt: "x", kind: "every", everyMinutes: 5 });
  clock.now += 6 * 60_000;
  const ticking = svc.tick();
  await flush();
  assert.deepEqual(started, ["slow-1", "slow-2"]);
  for (const go of release.values()) go();
  assert.equal(await ticking, 2);
});

test("an event wakes its agents together, past a slow start and a slow wake script, four scripts at a time", async (t) => {
  const scripts: Array<() => void> = [];
  const { svc, clock, started, release } = service(t, {
    maxConcurrentRuns: 10,
    runScript: () => new Promise((resolve) => { scripts.push(() => resolve({ ok: true, decision: { action: "run" } })); }),
  });
  const watch = (title: string, script?: string) => svc.create({
    projectId: "p", title, prompt: "x", kind: "every", everyMinutes: 60, manualOnly: true,
    eventTriggers: [{ id: "done", kind: "session", on: ["completed"], ...(script ? { script } : {}) }],
  } as never);
  for (let index = 1; index <= 5; index += 1) watch(`script-${index}`, "export default () => ({ action: 'run' })");
  watch("slow");
  watch("last");
  svc.dispatchEvent({ id: "e1", kind: "session", at: clock.now, projectId: "p", outcome: "completed", sessionId: "chat", chainDepth: 0, fields: {} });
  clock.now += 60 * 60_000;
  const flushing = svc.flushEvents();
  await flush();
  assert.deepEqual(started, ["slow", "last"]);
  assert.equal(scripts.length, 4);
  scripts[0]!();
  await flush();
  assert.equal(scripts.length, 5, "the fifth has the first one's place");
  assert.deepEqual(started, ["slow", "last", "script-1"]);
  for (const end of scripts) end();
  release.get("slow")!();
  assert.equal(await flushing, 7);
});
