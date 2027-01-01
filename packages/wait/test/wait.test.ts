import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject, ToolExecutionContext } from "@polyth/contracts";
import { SERVER_SESSION_WAIT_OWNERS, type ServerPackageHost, type ServerSessionWaitRef } from "@polyth/plugins";
import { createWaitPackage, waitInstruction } from "../src/serverEntry.ts";
import { createWaitManager, MAX_PENDING_PER_CHAT, uuidFromHash } from "../src/manager.ts";
import type { WaitConditionProvider } from "../src/index.ts";

interface Rig {
  host: ServerPackageHost;
  dir: string;
  project: string;
  sent: Array<{ sessionId: string; text: string; delivery: string | undefined; id: string | undefined; via: string | undefined }>;
  events: Array<{ type: string; data: Record<string, unknown> }>;
  holds: string[];
  releases: string[];
  state: { status: string; failSends: number; projectId: string; remote: boolean; notified: number; nativeTasks?: Array<{ id: string; description?: string }>; actor?: string };
  ctx(over?: Partial<ToolExecutionContext>): ToolExecutionContext;
  cleanup(): void;
}

function rig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "wait-test-"));
  const project = join(dir, "project");
  mkdirSync(project);
  const r = {
    dir, project, sent: [], events: [], holds: [], releases: [],
    state: { status: "idle", failSends: 0, projectId: "p1", remote: false, notified: 0 },
  } as unknown as Rig;
  const space = (spaceId: string, userId = "system") => ({ spaceId, userId, role: "member" });
  r.host = {
    pluginId: "wait",
    spaceStorage: (ctx: { spaceId: string }) => ({ packageDir: (id: string) => join(dir, "spaces", ctx.spaceId, id) }),
    systemSpaceContext: (spaceId: string) => space(spaceId),
    personSpaceContext: (userId: string, spaceId: string) => space(spaceId, userId),
    forSpace: () => ({
      sessions: {
        async send(sessionId: string, input: { text: string; delivery?: string; clientOperationId?: string }, opts: { author?: { via?: string } }) {
          if (r.state.failSends > 0) { r.state.failSends -= 1; throw new Error("send failed"); }
          r.sent.push({ sessionId, text: input.text, delivery: input.delivery, id: input.clientOperationId, via: opts.author?.via });
          return {};
        },
      },
    }),
    projects: {
      get: async () => ({ id: "p1", path: project, spaceId: "s1", ...(r.state.remote ? { remote: { kind: "ssh", connectionId: "c" } } : {}) }),
      list: async () => [{ id: "p1", path: project, spaceId: "s1" }],
    },
    sessions: {
      holdRuntime: (sessionId: string, holdId: string) => { r.holds.push(`${sessionId}:${holdId}`); },
      releaseRuntimeHold: (sessionId: string, holdId: string) => { r.releases.push(`${sessionId}:${holdId}`); },
    },
    store: {
      projection: async (sessionId: string) => sessionId === "gone" ? null : {
        projectId: r.state.projectId, spaceId: "s1", status: r.state.status,
        ...(r.state.nativeTasks ? { nativeBackgroundTasks: { tasks: r.state.nativeTasks } } : {}),
        ...(r.state.actor ? { actor: { userId: r.state.actor } } : {}),
      },
    },
    events: { append: async (_id: string, type: string, data: Record<string, unknown>) => { r.events.push({ type, data }); } },
    services: { get: () => ({ notify: () => { r.state.notified += 1; } }), provide: () => undefined },
  } as unknown as ServerPackageHost;
  r.ctx = (over = {}) => ({ sessionId: "c1", projectId: "p1", cwd: project, spaceId: "s1", actorUserId: "u1", ...over });
  r.cleanup = () => rmSync(dir, { recursive: true, force: true });
  return r;
}

const until = async (check: () => boolean, ms = 4000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

test("a pid wait wakes exactly once with outcome exited, and holds then releases the runtime", async () => {
  const r = rig();
  const manager = createWaitManager({ host: r.host, tickMs: 50 });
  try {
    const child = spawn("sleep", ["0.3"], { stdio: "ignore", cwd: r.ctx().cwd });
    const answer = await manager.runTool({ pid: child.pid!, note: "read the log" }, r.ctx());
    const id = /id (w_\w+)/.exec(answer)![1]!;
    assert.match(answer, /End your turn now; do not poll/);
    assert.deepEqual(r.holds, [`c1:${id}`]);
    await until(() => r.sent.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(r.sent.length, 1);
    assert.match(r.sent[0]!.text, /has exited; its exit status is not known/);
    assert.match(r.sent[0]!.text, /Your note: read the log\nContinue your task\.$/);
    assert.equal(r.sent[0]!.via, "schedule");
    assert.equal(r.sent[0]!.id, uuidFromHash(`polyth-wait:${id}`));
    assert.match(r.sent[0]!.id!, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(manager.records("s1")[0]!.outcome, "exited");
    assert.deepEqual(r.releases, [`c1:${id}`]);
    assert.deepEqual(r.events.map((e) => e.type), ["session/wait-armed", "session/wait-ended"]);
  } finally { manager.dispose(); r.cleanup(); }
});

test("an unknown, reused-looking or invalid pid is rejected at start", async () => {
  const r = rig();
  const manager = createWaitManager({ host: r.host });
  try {
    await assert.rejects(manager.runTool({ pid: 4194000 }, r.ctx()), /No process with pid/);
    await assert.rejects(manager.runTool({ pid: 1 }, r.ctx()), /greater than 1/);
    await assert.rejects(manager.runTool({ pid: process.pid }, r.ctx()), /server itself/);
    await assert.rejects(manager.runTool({ pid: 12, file: "x" }, r.ctx()), /exactly one/);
  } finally { manager.dispose(); r.cleanup(); }
});

test("a file wait wakes once the file exists; escapes and symlinks out are refused", async () => {
  const r = rig();
  const manager = createWaitManager({ host: r.host, tickMs: 50 });
  try {
    await manager.runTool({ file: ".polyth-wait/build.exit" }, r.ctx());
    mkdirSync(join(r.project, ".polyth-wait"));
    writeFileSync(join(r.project, ".polyth-wait", "build.exit"), "0\n");
    await until(() => r.sent.length > 0);
    assert.match(r.sent[0]!.text, /now exists \(2 bytes, modified \d{4}-/);
    assert.doesNotMatch(r.sent[0]!.text, /^0$/m);
    await assert.rejects(manager.runTool({ file: "../../../../../../../../etc/passwd" }, r.ctx()), /outside this chat's workspace/);
    await assert.rejects(manager.runTool({ file: "/etc/passwd" }, r.ctx()), /outside/);
    const outside = mkdtempSync("/var/tmp/wait-outside-");
    try {
      symlinkSync(outside, join(r.project, "link"));
      await assert.rejects(manager.runTool({ file: "link/secret.txt" }, r.ctx()), /outside/);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  } finally { manager.dispose(); r.cleanup(); }
});

test("seconds elapses and a deadline times out", async () => {
  const r = rig();
  let t = 1_000_000;
  const manager = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  try {
    await manager.runTool({ seconds: 30 }, r.ctx());
    await manager.runTool({ file: "never.txt", timeoutMinutes: 5, note: "retry" }, r.ctx());
    await manager.tick();
    assert.equal(r.sent.length, 0);
    t += 31_000;
    await manager.tick();
    assert.match(r.sent[0]!.text, /timer elapsed/);
    t += 5 * 60_000;
    await manager.tick();
    assert.equal(r.sent.length, 2);
    assert.match(r.sent[1]!.text, /still not done after 5 minutes; the wait has ended/);
    assert.deepEqual(manager.records("s1").map((row) => row.outcome), ["elapsed", "timed-out"]);
    assert.equal(r.releases.length, 1);
  } finally { manager.dispose(); r.cleanup(); }
});

test("a timer says what else is set, and after several how to wait for less", async () => {
  const r = rig();
  let t = 1_000_000;
  const manager = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  const set = (seconds: number, note?: string, over?: Partial<ToolExecutionContext>) => manager.runTool({ seconds, ...(note ? { note } : {}) }, r.ctx(over));
  try {
    const first = await set(3600, "hourly check");
    assert.match(first, /End your turn now; do not poll\.$/, "one timer needs no advice");
    const id = /id (w_\w+)/.exec(first)![1]!;
    assert.match(await set(600), new RegExp(`already has another timer: ${id}: 3600 seconds .*hourly check\\. Cancel`));
    assert.doesNotMatch(await set(60, undefined, { sessionId: "c2" }), /another timer/, "another chat's timers are its own");
    t += 3_600_000;
    await manager.tick();
    assert.match(await set(60), /do not poll\.$/, "two are no habit yet");
    t += 60_000;
    await manager.tick();
    assert.match(await set(60), /Timers woke this chat 3 times in the last day.*background shell loop.*wait on that file/s);
    t += 25 * 3_600_000;
    await manager.tick();
    assert.match(await set(60), /do not poll\.$/, "yesterday's are forgotten");
  } finally { manager.dispose(); r.cleanup(); }
});

test("a guard answers a timer in place of arming it; one that fails lets it through", async () => {
  const r = rig();
  let t = 1_000_000;
  const manager = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  const asked: unknown[] = [];
  const failing = manager.guardTimers!(() => { throw new Error("broken"); });
  const guard = manager.guardTimers!((timer) => {
    asked.push(timer);
    return timer.earlier.length ? "use your own clock." : undefined;
  });
  try {
    assert.match(await manager.runTool({ seconds: 900 }, r.ctx()), /^Waiting for 900 seconds/);
    t += 900_000;
    await manager.tick();
    assert.equal(await manager.runTool({ seconds: 1800 }, r.ctx()), "No wait was registered: use your own clock.");
    assert.deepEqual(asked.at(-1), {
      seconds: 1800, earlier: [900],
      context: { spaceId: "s1", projectId: "p1", sessionId: "c1", actorUserId: "u1", cwd: r.project },
    });
    assert.equal(manager.records("s1").filter((row) => row.state === "pending").length, 0);
    await manager.runTool({ file: "later.txt" }, r.ctx());
    assert.equal(asked.length, 2, "only timers are asked about");
    await assert.rejects(manager.runTool({ seconds: 0 }, r.ctx()), /from 1 to 86400/);
    guard.dispose();
    failing.dispose();
    assert.match(await manager.runTool({ seconds: 1800 }, r.ctx()), /^Waiting for 1800 seconds/);
  } finally { manager.dispose(); r.cleanup(); }
});

test("a wake is a notice: a working chat hears it in its turn, in the same words as an idle one", async () => {
  const r = rig();
  let t = Date.UTC(2026, 11, 1, 4, 21, 14);
  const manager = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  try {
    for (const status of ["working", "waiting", "idle"]) {
      await manager.runTool({ seconds: 30, note: "run phase 2" }, r.ctx());
      r.state.status = status;
      t += 31_000;
      await manager.tick();
    }
    assert.deepEqual(r.sent.map(({ text, delivery }) => ({ text, delivery })), Array(3).fill({
      text: "The timer elapsed (30 seconds).\nYour note: run phase 2\nContinue your task.",
      delivery: "notice",
    }));
  } finally { manager.dispose(); r.cleanup(); }
});

test("a pid wait on the harness's own background task is not registered", { skip: process.platform !== "linux" }, async () => {
  const r = rig();
  const manager = createWaitManager({ host: r.host, tickMs: 3_600_000 });
  // How Claude Code runs a run_in_background command: a shell whose output
  // goes to a file named after the task, running the command as its child.
  const tasks = join(r.dir, "tasks");
  mkdirSync(tasks);
  const out = openSync(join(tasks, "bq1task.output"), "w");
  const shell = spawn("sh", ["-c", "sleep 30 > /dev/null; true"], { stdio: ["ignore", out, out], cwd: r.project });
  closeSync(out);
  let inner = 0;
  try {
    await until(() => {
      try { inner = Number(readFileSync(`/proc/${shell.pid}/task/${shell.pid}/children`, "utf8").trim().split(/\s+/)[0]); } catch { /* not yet */ }
      return inner > 1;
    });
    r.state.nativeTasks = [{ id: "bq1task", description: "Run the build" }];
    for (const pid of [shell.pid!, inner]) {
      const answer = await manager.runTool({ pid, note: "read the log" }, r.ctx());
      assert.match(answer, new RegExp(`^No wait was registered: process ${pid} belongs to your background task bq1task \\(Run the build\\), and your harness wakes this chat itself`));
    }
    assert.equal(manager.records("s1").length, 0);
    assert.deepEqual(r.holds, []);
    assert.deepEqual(r.events, []);
    // Another task's output, or none reported, leaves the wait as it was.
    r.state.nativeTasks = [{ id: "bq1tas" }, { id: "other" }];
    assert.match(await manager.runTool({ pid: shell.pid! }, r.ctx()), /^Waiting for process/);
    r.state.nativeTasks = undefined;
    assert.match(await manager.runTool({ pid: inner }, r.ctx()), /^Waiting for process/);
    assert.equal(manager.records("s1").length, 2);
  } finally {
    if (inner > 1) try { process.kill(inner, "SIGKILL"); } catch { /* already gone */ }
    shell.kill("SIGKILL");
    manager.dispose();
    r.cleanup();
  }
});

test("cancel and list act on this chat only, and the limits hold", async () => {
  const r = rig();
  const manager = createWaitManager({ host: r.host, tickMs: 3_600_000 });
  try {
    const first = await manager.runTool({ seconds: 600 }, r.ctx());
    const id = /id (w_\w+)/.exec(first)![1]!;
    assert.match(await manager.runTool({ action: "list" }, r.ctx()), new RegExp(id));
    assert.match(await manager.runTool({ action: "list" }, r.ctx({ sessionId: "c2" })), /no pending waits/);
    await assert.rejects(manager.runTool({ action: "cancel", id }, r.ctx({ sessionId: "c2" })), /no pending wait with that id/);
    for (let i = 1; i < MAX_PENDING_PER_CHAT; i++) await manager.runTool({ seconds: 600 }, r.ctx());
    await assert.rejects(manager.runTool({ seconds: 600 }, r.ctx()), /already has 8 pending waits/);
    assert.match(await manager.runTool({ action: "cancel", id }, r.ctx()), /Cancelled/);
    await manager.runTool({ seconds: 600 }, r.ctx());
    await assert.rejects(manager.runTool({ seconds: 5 }, r.ctx({ actorUserId: undefined })), /acts for no one/);
    await assert.rejects(manager.runTool({ seconds: 5 }, r.ctx({ projectId: "other" })), /not available/);
  } finally { manager.dispose(); r.cleanup(); }
});

test("a remote workspace refuses pid and file but allows seconds", async () => {
  const r = rig();
  r.state.remote = true;
  const manager = createWaitManager({ host: r.host, tickMs: 3_600_000 });
  try {
    await assert.rejects(manager.runTool({ file: "a" }, r.ctx()), /remote host/);
    await assert.rejects(manager.runTool({ pid: 5000 }, r.ctx()), /remote host/);
    assert.match(await manager.runTool({ seconds: 5 }, r.ctx()), /Waiting for 5 seconds/);
    assert.deepEqual(r.holds, []);
  } finally { manager.dispose(); r.cleanup(); }
});

test("restart: a firing record re-sends the same operation id; a gone pid fires as exited", async () => {
  const r = rig();
  const first = createWaitManager({ host: r.host, tickMs: 3_600_000 });
  r.state.failSends = 1;
  let id = "";
  try {
    id = /id (w_\w+)/.exec(await first.runTool({ seconds: 1 }, r.ctx()))![1]!;
    // Backdate through the clock seam of a second manager instead.
  } finally { first.dispose(); }
  let t = Date.now() + 2000;
  const second = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  try {
    await second.resume();
    await second.tick();
    assert.equal(r.sent.length, 0, "first send failed");
    assert.equal(second.records("s1")[0]!.state, "firing");
    const third = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
    try {
      await third.resume();
      await third.tick();
      assert.equal(r.sent.length, 1);
      assert.equal(r.sent[0]!.id, uuidFromHash(`polyth-wait:${id}`));
      assert.equal(third.records("s1")[0]!.state, "done");
    } finally { third.dispose(); }

    const child = spawn("sleep", ["30"], { stdio: "ignore", cwd: r.ctx().cwd });
    const answer = await second.runTool({ pid: child.pid! }, r.ctx());
    const pidId = /id (w_\w+)/.exec(answer)![1]!;
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    const restarted = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
    try {
      await restarted.resume();
      await restarted.tick();
      const row = restarted.records("s1").find((x) => x.id === pidId)!;
      assert.equal(row.outcome, "exited");
      assert.match(r.sent.at(-1)!.text, /Polyth restarted while you waited, so its exit status is unknown/);
      assert.ok(r.holds.filter((h) => h === `c1:${pidId}`).length >= 2, "hold re-applied on resume");
    } finally { restarted.dispose(); }
  } finally { second.dispose(); r.cleanup(); }
});

test("an archived or moved chat cancels the wait without a wake", async () => {
  const r = rig();
  let t = 5_000_000;
  const manager = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  try {
    await manager.runTool({ seconds: 10 }, r.ctx());
    r.state.status = "archived";
    t += 20_000;
    await manager.tick();
    assert.equal(r.sent.length, 0);
    assert.equal(manager.records("s1")[0]!.state, "cancelled");
    r.state.status = "idle";
    await manager.runTool({ seconds: 10 }, r.ctx());
    r.state.projectId = "p2";
    t += 20_000;
    await manager.tick();
    assert.equal(r.sent.length, 0);
  } finally { manager.dispose(); r.cleanup(); }
});

test("ten failed sends mark the wait wake-failed and notify", async () => {
  const r = rig();
  let t = 9_000_000;
  const manager = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  r.state.failSends = 100;
  try {
    await manager.runTool({ seconds: 1 }, r.ctx());
    for (let i = 0; i < 12; i++) { t += 20 * 60_000; await manager.tick(); }
    const row = manager.records("s1")[0]!;
    assert.equal(row.state, "done");
    assert.equal(row.outcome, "wake-failed");
    assert.equal(r.state.notified, 1);
    assert.equal(r.sent.length, 0);
  } finally { manager.dispose(); r.cleanup(); }
});

test("a registered provider drives a custom kind; without one the start is refused", async () => {
  const r = rig();
  let t = 20_000_000;
  const manager = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  try {
    await assert.rejects(manager.runTool({ github_run: { id: 5 } }, r.ctx()), /GitHub support is not available/);
    let finished = false;
    const provider: WaitConditionProvider = {
      kind: "github_run", intervalMs: 5000,
      async start(input: JsonObject) { return { label: `run #${input.id}`, target: { id: input.id as number } }; },
      async poll() { return finished ? { done: true, outcome: "completed", text: "The run finished." } : { done: false }; },
    };
    const registration = manager.register(provider);
    await manager.runTool({ github_run: { id: 5 } }, r.ctx());
    await manager.tick();
    assert.equal(r.sent.length, 0);
    finished = true;
    t += 6000;
    await manager.tick();
    assert.equal(r.sent.length, 1);
    assert.match(r.sent[0]!.text, /The run finished\./);
    assert.equal(manager.records("s1")[0]!.outcome, "completed");
    registration.dispose();
  } finally { manager.dispose(); r.cleanup(); }
});

test("another package starts a provider wait; a keyed start supersedes, a quiet end does not wake", async () => {
  const r = rig();
  let t = 30_000_000;
  const manager = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  try {
    const context = { spaceId: "s1", projectId: "p1", sessionId: "c1", actorUserId: "u1", cwd: r.project };
    await assert.rejects(manager.start({ kind: "git_ci", input: {}, context }), /No wait provider/);
    const results = new Map<string, { done: true; outcome: string; text: string; wake?: boolean }>();
    manager.register({
      kind: "git_ci", intervalMs: 5000,
      async start(input: JsonObject) { return { label: `CI for ${input.sha}`, target: { sha: input.sha as string }, key: "branch:main" }; },
      async poll(record) { return results.get(String(record.target.sha)) ?? { done: false }; },
    });
    const first = await manager.start({ kind: "git_ci", input: { sha: "aaa" }, context, note: "merge when green", timeoutMinutes: 240 });
    assert.deepEqual(first.superseded, []);
    assert.equal(first.deadline, t + 240 * 60_000);
    const second = await manager.start({ kind: "git_ci", input: { sha: "bbb" }, context });
    assert.deepEqual(second.superseded, [first.id]);
    assert.equal(manager.records("s1").find((row) => row.id === first.id)!.outcome, "superseded");

    // Nothing ran for the commit: the wait ends without a turn.
    results.set("bbb", { done: true, outcome: "no-runs", text: "No CI ran.", wake: false });
    t += 6000;
    await manager.tick();
    assert.equal(r.sent.length, 0);
    const ended = manager.records("s1").find((row) => row.id === second.id)!;
    assert.equal(ended.state, "done");
    assert.equal(ended.outcome, "no-runs");

    const third = await manager.start({ kind: "git_ci", input: { sha: "ccc" }, context, note: "merge when green" });
    results.set("ccc", { done: true, outcome: "success", text: "CI passed." });
    t += 6000;
    await manager.tick();
    assert.equal(r.sent.length, 1);
    assert.match(r.sent[0]!.text, /CI passed\.\nYour note: merge when green/);
    assert.equal(manager.records("s1").find((row) => row.id === third.id)!.outcome, "success");

    // Only as the person the chat acts for, and only for a chat of this project.
    r.state.actor = "u2";
    await assert.rejects(manager.start({ kind: "git_ci", input: { sha: "ddd" }, context }), /different person/);
    r.state.actor = undefined;
    await assert.rejects(manager.start({ kind: "git_ci", input: { sha: "ddd" }, context: { ...context, projectId: "p2" } }), /not available/);
    await assert.rejects(manager.start({ kind: "git_ci", input: { sha: "ddd" }, context, timeoutMinutes: 0 }), /timeoutMinutes/);
  } finally { manager.dispose(); r.cleanup(); }
});

const waitId = (answer: string): string => /id (w_\w+)/.exec(answer)![1]!;

test("a wait a person cancels lets go of the runtime and never wakes the chat", async () => {
  const r = rig();
  const manager = createWaitManager({ host: r.host, tickMs: 3_600_000 });
  try {
    const id = waitId(await manager.runTool({ file: "done.txt" }, r.ctx()));
    const wait = { spaceId: "s1", sessionId: "c1", id };
    for (const other of [{ sessionId: "c2" }, { spaceId: "s2" }, { id: "w_unknown" }]) {
      assert.equal(await manager.cancel({ ...wait, ...other }), false, JSON.stringify(other));
    }
    assert.equal(manager.records("s1")[0]!.state, "pending", "another chat or Space cancels nothing");

    assert.equal(await manager.cancel(wait), true);
    assert.deepEqual(r.releases, [`c1:${id}`]);
    assert.deepEqual(r.events.map((event) => event.type), ["session/wait-armed"], "the host records the end, with who asked");
    writeFileSync(join(r.project, "done.txt"), "0\n");
    await manager.tick();
    assert.equal(r.sent.length, 0);
    assert.equal(await manager.cancel(wait), false, "it is over");

    const restarted = createWaitManager({ host: r.host, tickMs: 3_600_000 });
    try {
      await restarted.resume();
      await restarted.tick();
      assert.equal(r.sent.length, 0, "it stays cancelled after a restart");
    } finally { restarted.dispose(); }
  } finally { manager.dispose(); r.cleanup(); }
});

test("a cancelled wait does not wait for a slow poll, and what the poll finds wakes nobody", async () => {
  for (const found of [{ outcome: "completed", text: "The run finished." }, { outcome: "nothing", text: "", wake: false }]) {
    const r = rig();
    const manager = createWaitManager({ host: r.host, tickMs: 3_600_000 });
    try {
      let asked = () => {};
      let answer = (_found: typeof found) => {};
      const polling = new Promise<void>((resolve) => { asked = resolve; });
      manager.register({
        kind: "github_run", intervalMs: 5000,
        start: async () => ({ label: "run #5", target: {} }),
        poll: () => {
          asked();
          return new Promise((resolve) => { answer = (result) => resolve({ done: true, ...result }); });
        },
      });
      const id = waitId(await manager.runTool({ github_run: { id: 5 } }, r.ctx()));
      const scan = manager.tick();
      await polling;
      assert.equal(await manager.cancel({ spaceId: "s1", sessionId: "c1", id }), true, "answered while the poll is out");
      answer(found);
      await scan;
      assert.equal(r.sent.length, 0);
      assert.equal(manager.records("s1")[0]!.state, "cancelled");
    } finally { manager.dispose(); r.cleanup(); }
  }
});

test("a wake that could not be sent is not retried once its wait is cancelled", async () => {
  const r = rig();
  let t = 40_000_000;
  const manager = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  try {
    const id = waitId(await manager.runTool({ seconds: 10 }, r.ctx()));
    r.state.failSends = 1;
    t += 11_000;
    await manager.tick();
    assert.equal(manager.records("s1")[0]!.state, "firing", "the chat still shows it");
    assert.equal(await manager.cancel({ spaceId: "s1", sessionId: "c1", id }), true);
    t += 3_600_000;
    await manager.tick();
    assert.equal(r.sent.length, 0);
    assert.equal(r.state.notified, 0);
  } finally { manager.dispose(); r.cleanup(); }
});

test("a wait cancelled in its chat while the package was off stays cancelled; one never shown is shown", async () => {
  const r = rig();
  const armed: string[] = [];
  Object.assign(r.host.sessions, {
    recordWait: async (_sessionId: string, change: { op: string; wait?: { id: string } }) => { if (change.op === "armed") armed.push(change.wait!.id); },
  });
  let t = 50_000_000;
  const first = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  const cancelled = waitId(await first.runTool({ seconds: 600 }, r.ctx()));
  const unseen = waitId(await first.runTool({ seconds: 900 }, r.ctx()));
  const unsent = waitId(await first.runTool({ seconds: 10 }, r.ctx()));
  r.state.failSends = 1;
  t += 11_000;
  await first.tick();
  assert.deepEqual(first.records("s1").map((row) => row.state), ["pending", "pending", "firing"]);
  first.dispose();
  armed.length = 0;
  Object.assign(r.host.store, {
    eventsOfTypes: async (_sessionId: string, types: string[], after: number) => types.includes("session/wait-ended") && after === 0
      ? [cancelled, unsent].map((id, at) => ({ seq: 7 + at, type: "session/wait-ended", data: { id } }))
      : [],
  });
  const second = createWaitManager({ host: r.host, now: () => t, tickMs: 3_600_000 });
  try {
    await second.resume();
    await second.tick();
    assert.deepEqual(armed, [unseen]);
    assert.deepEqual(second.records("s1").map((row) => [row.id, row.state]), [[cancelled, "cancelled"], [unseen, "pending"], [unsent, "cancelled"]]);
    assert.equal(r.sent.length, 0);
  } finally { second.dispose(); r.cleanup(); }
});

test("the package registers the tool, skill and instruction and disposes them", async () => {
  const r = rig();
  const registered: Array<{ owner: string; id: string; kind: string; trust?: string; mutating?: boolean }> = [];
  let disposed = 0;
  const provided: string[] = [];
  let release: ((wait: ServerSessionWaitRef) => Promise<boolean>) | undefined;
  (r.host.services as unknown as { get: unknown }).get = (key: { id: string }) => key.id === SERVER_SESSION_WAIT_OWNERS.id ? {
    register: (owner: NonNullable<typeof release>) => {
      release = owner;
      return { dispose: () => { release = undefined; } };
    },
  } : {
    register: (owner: string, c: { descriptor: { id: string; kind: string; trust?: string; mutating?: boolean } }) => {
      registered.push({ owner, id: c.descriptor.id, kind: c.descriptor.kind, trust: c.descriptor.trust, mutating: c.descriptor.mutating });
      return { dispose: () => { disposed += 1; } };
    },
  };
  (r.host.services as unknown as { provide: unknown }).provide = (key: { id?: string }) => { provided.push(String(key?.id ?? key)); };
  const pkg = createWaitPackage(r.host, { tickMs: 3_600_000 });
  assert.equal(provided.length, 1, "wait.conditions is published at load time");
  try {
    await pkg.onEnable?.();
    assert.deepEqual(registered.map((c) => c.kind).sort(), ["instruction", "skill", "tool"]);
    assert.equal(registered.find((c) => c.kind === "tool")!.mutating, true);
    assert.match(waitInstruction.descriptor.text, /register polyth_wait before ending the turn/);
    assert.equal(await release?.({ spaceId: "s1", sessionId: "c1", id: "w_none" }), false, "a person's cancel reaches it");
    await pkg.onDisable?.();
    assert.equal(disposed, 3);
    assert.equal(release, undefined);
  } finally { r.cleanup(); }
});

test("a process started outside the chat's workspace cannot be waited on, nor its command line read", { skip: process.platform !== "linux" }, async () => {
  const r = rig();
  const manager = createWaitManager({ host: r.host, tickMs: 3_600_000 });
  const child = spawn("sleep", ["5"], { stdio: "ignore", cwd: "/" });
  try {
    await assert.rejects(manager.runTool({ pid: child.pid! }, r.ctx()), /not started from this chat's workspace/);
    assert.equal(manager.records("s1").length, 0);
  } finally {
    child.kill("SIGKILL");
    manager.dispose();
    r.cleanup();
  }
});

test("a host that lists waits records the start and the end on the chat", async () => {
  const r = rig();
  const changes: Array<{ sessionId: string; change: Record<string, unknown> }> = [];
  (r.host.sessions as unknown as Record<string, unknown>).recordWait = async (sessionId: string, change: Record<string, unknown>) => {
    changes.push({ sessionId, change });
  };
  const manager = createWaitManager({ host: r.host, tickMs: 3_600_000 });
  try {
    const answer = await manager.runTool({ seconds: 600, note: "check the deploy" }, r.ctx());
    const id = /id (w_\w+)/.exec(answer)![1]!;
    assert.equal(changes.length, 1);
    const armed = changes[0]!.change as { op: string; wait: { id: string; kind: string; label: string; since: number; deadline: number } };
    assert.equal(changes[0]!.sessionId, "c1");
    assert.equal(armed.op, "armed");
    assert.equal(armed.wait.id, id);
    assert.equal(armed.wait.kind, "seconds");
    assert.ok(armed.wait.label);
    assert.ok(armed.wait.deadline > armed.wait.since);
    await manager.runTool({ action: "cancel", id }, r.ctx());
    assert.deepEqual(changes[1], { sessionId: "c1", change: { op: "ended", id, outcome: "cancelled" } });
    assert.deepEqual(r.events, [], "the host records the events itself");
  } finally { manager.dispose(); r.cleanup(); }
});
