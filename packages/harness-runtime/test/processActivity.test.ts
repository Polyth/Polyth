// Is a silent tool call hung? Two samples of the processes it started, never
// their names: enough CPU or data in between is work, none is idle, and no
// process at all says nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  parsePsTable, parseWindowsTable, processActivityVerdict, runtimeProcessRoot, sampleProcessTree,
  trackRuntimeProcess, type ProcessActivitySample,
} from "../src/processActivity.ts";

const sample = (at: number, processes: Array<Partial<ProcessActivitySample["processes"][number]> & { id: string }>): ProcessActivitySample =>
  ({ at, childCpu: true, processes: processes.map((entry) => ({ cpuMs: 0, ...entry })) });
const verdict = (before: ProcessActivitySample, after: ProcessActivitySample) => processActivityVerdict(before, after).verdict;

test("no process is unknown; a process with no use is idle; clear CPU or data is working", () => {
  assert.equal(verdict(sample(0, []), sample(60_000, [])), "unknown");
  assert.equal(verdict(sample(0, [{ id: "a" }]), sample(60_000, [])), "unknown", "its processes are gone: nothing to judge");
  assert.equal(verdict(sample(0, [{ id: "a", cpuMs: 500 }]), sample(60_000, [{ id: "a", cpuMs: 500 }])), "idle");
  assert.equal(verdict(sample(0, [{ id: "a", cpuMs: 500 }]), sample(60_000, [{ id: "a", cpuMs: 9_500 }])), "working");
  const written = (bytes: number) => [{ id: "a", readBytes: 0, writtenBytes: bytes }];
  assert.equal(verdict(sample(0, written(0)), sample(60_000, written(8 * 1024 * 1024))), "working", "a slow download");
  assert.equal(verdict(sample(0, written(0)), sample(60_000, written(20_000))), "idle", "a few log lines");
  assert.equal(verdict(sample(60_000, [{ id: "a" }]), sample(60_000, [{ id: "a" }])), "unknown", "no time between them");
});

test("an idle dev server and a polling sleep loop are not work", () => {
  // About 1% of a core, and a new short process every second.
  assert.equal(verdict(
    sample(0, [{ id: "server", cpuMs: 4_000 }]), sample(60_000, [{ id: "server", cpuMs: 4_600 }])), "idle");
  const loop = processActivityVerdict(
    sample(0, [{ id: "loop", cpuMs: 100 }, { id: "sleep-1", parent: "loop" }]),
    sample(60_000, [{ id: "loop", cpuMs: 400 }, { id: "sleep-61", parent: "loop" }]));
  assert.deepEqual(loop, { verdict: "idle", processes: 2, started: 1, ended: 1 });
});

test("an ended child's earlier CPU, folded into its parent, is not counted as new work", () => {
  const before = sample(0, [{ id: "make", cpuMs: 10 }, { id: "cc", parent: "make", cpuMs: 50_000 }]);
  assert.equal(verdict(before, sample(60_000, [{ id: "make", cpuMs: 50_020 }])), "idle");
  assert.equal(verdict(before, sample(60_000, [{ id: "make", cpuMs: 70_000 }])), "working");
  // A sampler that cannot see ended children must not subtract them either.
  const partial = { ...before, childCpu: false };
  assert.equal(verdict(partial, { ...sample(60_000, [{ id: "make", cpuMs: 5_000 }]), childCpu: false }), "working");
});

test("the macOS and Windows tables keep numbers only, and reject what they cannot read", () => {
  const rows = parsePsTable("  501     1 Thu Dec 24 10:00:00 2026   1:02.50\n  502   501 Thu Dec 24 10:00:05 2026 01:00:00\nnoise\n");
  assert.deepEqual(rows.map((row) => [row.pid, row.ppid, row.cpuMs]), [[501, 1, 62_500], [502, 501, 3_600_000]]);
  assert.equal(rows[1]!.startedAt - rows[0]!.startedAt, 5_000);
  assert.deepEqual(parseWindowsTable("7,4,1766570400000,120,2048,4096\r\n8,x,1,1,1,1\r\n"),
    [{ pid: 7, ppid: 4, startedAt: 1766570400000, cpuMs: 120, readBytes: 2048, writtenBytes: 4096 }]);
});

test("a runtime's process root is known only by its own authority and generation, until it exits", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  trackRuntimeProcess("authority-a", 2, child);
  assert.equal(runtimeProcessRoot("authority-a", 2), child.pid);
  assert.equal(runtimeProcessRoot("authority-a", 1), undefined);
  assert.equal(runtimeProcessRoot("authority-b", 2), undefined);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  assert.equal(runtimeProcessRoot("authority-a", 2), undefined);
});

test("real processes: a busy child is working, a sleep is idle, one older than the call is not the call's",
  { skip: process.platform !== "linux" }, async (t) => {
    // The "runtime": a shell that starts a child on each line it reads.
    const runtime = (script: string) => {
      const child = spawn("sh", ["-c", script], { stdio: "ignore", detached: true });
      t.after(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } });
      return child.pid!;
    };
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const since = Date.now();
    const busy = runtime(`"${process.execPath}" -e "for(;;);" & wait`);
    const idle = runtime("sleep 60 & wait");
    await wait(700);
    const look = async (root: number, from = since) => (await sampleProcessTree(root, from))!;
    const [busyBefore, idleBefore] = [await look(busy), await look(idle)];
    await wait(1_200);
    const busyResult = processActivityVerdict(busyBefore, await look(busy));
    const idleResult = processActivityVerdict(idleBefore, await look(idle));
    assert.equal(busyResult.verdict, "working");
    assert.equal(idleResult.verdict, "idle");
    assert.equal(idleResult.processes, 1);
    assert.equal((await look(idle, Date.now() + 5_000)).processes.length, 0, "started before the call");
    assert.deepEqual(Object.keys(idleBefore.processes[0]!).filter((key) => !["id", "parent", "cpuMs", "readBytes", "writtenBytes"].includes(key)), [],
      "a sample holds numbers only, never a command line or path");
  });
