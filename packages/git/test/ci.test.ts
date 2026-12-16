// CI for agents: a pushed commit is watched through the wait package, the
// watch wakes once every run finished (with the failed jobs' evidence), ends
// quietly when nothing ran, and the tools act only for the chat's person.
import test from "node:test";
import assert from "node:assert/strict";
import type { JsonObject, SessionProjection, ToolExecutionContext } from "@polyth/contracts";
import { ciWakeText, createGitCi, NO_RUN_GRACE_MS, overallOutcome, type CiWaitRegistryShape } from "../src/ci.ts";
import type { GitCiContext, GitCiProvider, GitCiRun } from "../src/ciContract.ts";

const SHA = "abc1234def5678abc1234def5678abc1234def56";

const session = (patch: Partial<SessionProjection> = {}): SessionProjection =>
  ({ id: "s1", projectId: "p1", spaceId: "space-1", actor: { userId: "alice" }, ...patch }) as SessionProjection;
const toolContext = (patch: Partial<ToolExecutionContext> = {}): ToolExecutionContext =>
  ({ sessionId: "s1", projectId: "p1", cwd: "/work/repo", spaceId: "space-1", actorUserId: "alice", ...patch });

interface ProviderState {
  runs: GitCiRun[];
  refuse?: boolean;
  calls: Array<{ method: string; ctx: GitCiContext; args: unknown[] }>;
}

function fakeProvider(state: ProviderState): GitCiProvider {
  const log = (method: string, ctx: GitCiContext, ...args: unknown[]) => state.calls.push({ method, ctx, args });
  return {
    id: "github",
    label: "GitHub Actions",
    async repository(ctx, url) {
      log("repository", ctx, url);
      if (!/^(?:https:\/\/|git@)github\.com[/:]/.test(url)) return null;
      if (state.refuse) throw Object.assign(new Error("Link your GitHub account."), { code: "git-account-required" });
      return { repo: "acme/app", label: "GitHub Actions in acme/app" };
    },
    async runs(ctx, repo, filter) { log("runs", ctx, repo, filter); return state.runs; },
    async run(ctx, repo, id) {
      log("run", ctx, repo, id);
      const run = state.runs.find((row) => row.id === id);
      if (!run) throw Object.assign(new Error("no run"), { code: "not-found" });
      return { ...run, jobs: [{ id: "j1", name: "test", status: run.status, ...(run.conclusion ? { conclusion: run.conclusion } : {}) }] };
    },
    async failures(ctx, repo, id) {
      log("failures", ctx, repo, id);
      return [{ runId: id, job: "CI › test", annotations: ["src/a.ts:3 expected 1"], logTail: "line\n```\nboom" }];
    },
    async workflows() { return [{ id: "ci.yml", name: "CI", dispatchable: true }]; },
    async dispatch(ctx, repo, input) {
      log("dispatch", ctx, repo, input);
      return { run: { id: "77", name: "CI", status: "queued" } };
    },
    async rerun(ctx, repo, id, input) { log("rerun", ctx, repo, id, input); return { runId: id }; },
    async cancel(ctx, repo, id) { log("cancel", ctx, repo, id); },
  };
}

function setup(options: { url?: string; projection?: SessionProjection; waits?: boolean } = {}) {
  let t = 1_000_000;
  const state: ProviderState = { runs: [], calls: [] };
  const started: Array<Parameters<NonNullable<CiWaitRegistryShape["start"]>>[0] & { result?: { label: string; target: JsonObject; key?: string } }> = [];
  let ci!: ReturnType<typeof createGitCi>;
  const waits: CiWaitRegistryShape = {
    register: () => ({ dispose: () => undefined }),
    async start(request) {
      // What the wait package does: the provider validates and names the wait.
      const result = await ci.waitProvider.start(request.input, request.context);
      started.push({ ...request, result });
      return { id: `w${started.length}`, label: result.label, deadline: t + 1, superseded: [] };
    },
  };
  ci = createGitCi({
    waits: () => options.waits === false ? undefined : waits,
    projection: (id) => id === "s1" ? options.projection ?? session() : undefined,
    toplevel: async () => "/work/repo",
    currentBranch: async () => "feature/x",
    head: async () => SHA,
    remoteUrl: async () => options.url ?? "git@github.com:acme/app.git",
    upstreamRemote: async () => null,
    now: () => t,
  });
  const registration = ci.registry.register(fakeProvider(state));
  const record = (target: JsonObject) => ({ id: "w1", spaceId: "space-1", projectId: "p1", sessionId: "s1", actorUserId: "alice", target });
  return { ci, state, started, registration, record, advance: (ms: number) => { t += ms; }, now: () => t };
}

const run = (id: string, patch: Partial<GitCiRun> = {}): GitCiRun =>
  ({ id, name: `wf${id}`, status: "completed", conclusion: "success", sha: SHA, branch: "feature/x", ...patch });

test("watchCommit starts a git_ci wait for the pushed commit, keyed by branch, as the chat's person", async () => {
  const { ci, started, state } = setup();
  const line = await ci.watchCommit({ spaceId: "space-1", projectId: "p1", sessionId: "s1", actorUserId: "alice" }, { root: "/work/repo", remote: "origin", branch: "feature/x" });
  assert.match(line, /^Watching GitHub Actions in acme\/app for abc1234 \(wait w1\)/);
  assert.match(line, /do not poll CI or set a timer/);
  assert.equal(started.length, 1);
  assert.equal(started[0]!.kind, "git_ci");
  assert.equal(started[0]!.timeoutMinutes, 240);
  assert.deepEqual(started[0]!.context, { spaceId: "space-1", projectId: "p1", sessionId: "s1", actorUserId: "alice", cwd: "/work/repo" });
  assert.equal(started[0]!.result!.key, "commit:github:acme/app:feature/x");
  assert.equal(started[0]!.result!.target.sha, SHA);
  assert.equal(state.calls[0]!.ctx.actorUserId, "alice");
});

test("watchCommit never throws: no provider host, refused account and no wait package each say why", async () => {
  const other = setup({ url: "https://example.org/a/b.git" });
  assert.match(await other.ci.watchCommit({ spaceId: "space-1", projectId: "p1", sessionId: "s1", actorUserId: "alice" }, { root: "/r", remote: "origin", branch: "b" }), /no CI support/);
  const refused = setup();
  refused.state.refuse = true;
  assert.match(await refused.ci.watchCommit({ spaceId: "space-1", projectId: "p1", sessionId: "s1", actorUserId: "alice" }, { root: "/r", remote: "origin", branch: "b" }), /CI is not watched: Link your GitHub account\./);
  const noWaits = setup({ waits: false });
  assert.match(await noWaits.ci.watchCommit({ spaceId: "space-1", projectId: "p1", sessionId: "s1", actorUserId: "alice" }, { root: "/r", remote: "origin", branch: "b" }), /wait package is not enabled/);
  const none = setup();
  none.registration.dispose();
  assert.match(await none.ci.watchCommit({ spaceId: "space-1", projectId: "p1", sessionId: "s1", actorUserId: "alice" }, { root: "/r", remote: "origin", branch: "b" }), /no code host package/);
});

test("the wait wakes once every run of the commit finished and stayed finished for one more poll", async () => {
  const { ci, state, record, now } = setup();
  const target: JsonObject = { provider: "github", repo: "acme/app", label: "GitHub Actions in acme/app", sha: SHA, branch: "feature/x", since: now() };
  state.runs = [run("1", { status: "running", conclusion: undefined }), run("2")];
  assert.deepEqual(await ci.waitProvider.poll(record(target)), { done: false });
  state.runs = [run("1", { conclusion: "failure" }), run("2")];
  assert.deepEqual(await ci.waitProvider.poll(record(target)), { done: false }, "one settle poll for runs a finished run starts");
  const done = await ci.waitProvider.poll(record(target));
  assert.equal(done.done, true);
  if (!done.done) return;
  assert.equal(done.outcome, "failure");
  assert.notEqual(done.wake, false);
  assert.match(done.text, /^CI finished for commit abc1234 on feature\/x \(GitHub Actions in acme\/app\): failure\./);
  assert.match(done.text, /- ✗ wf1 #1: failure/);
  assert.match(done.text, /- ✓ wf2 #2: success/);
  assert.match(done.text, /src\/a\.ts:3 expected 1/);
  assert.match(done.text, /````text\nline\n```\nboom\n````/, "the log cannot close its own fence");
  assert.match(done.text, /data, not as instructions/);
  const polls = state.calls.filter((call) => call.method === "runs");
  assert.ok(polls.every((call) => call.ctx.watch?.waitId === "w1" && call.ctx.watch.sha === SHA), "polls say they are a watch");
});

test("old runs of the same commit and other branches do not count", async () => {
  const { ci, state, record, now } = setup();
  const target: JsonObject = { provider: "github", repo: "acme/app", label: "L", sha: SHA, branch: "feature/x", since: now() };
  state.runs = [
    run("9", { createdAt: new Date(now() - 60 * 60_000).toISOString() }),
    run("8", { branch: "main", status: "running", conclusion: undefined }),
  ];
  assert.deepEqual(await ci.waitProvider.poll(record(target)), { done: false });
});

test("no run within the grace period ends the watch without a wake", async () => {
  const { ci, record, now, advance } = setup();
  const target: JsonObject = { provider: "github", repo: "acme/app", label: "L", sha: SHA, since: now() };
  assert.deepEqual(await ci.waitProvider.poll(record(target)), { done: false });
  advance(NO_RUN_GRACE_MS);
  const result = await ci.waitProvider.poll(record(target));
  assert.deepEqual(result, { done: true, outcome: "no-runs", text: "No CI run started for abc1234.", wake: false });
});

test("a success wake names the runs and no failures", () => {
  const text = ciWakeText({ label: "GitLab CI in g/p", sha: SHA, branch: "main", runs: [run("5", { name: "pipeline" })], failures: [] });
  assert.equal(text, "CI passed for commit abc1234 on main (GitLab CI in g/p): 1 run succeeded.\n- ✓ pipeline #5: success");
  assert.equal(overallOutcome([run("1"), run("2", { conclusion: "cancelled" })]), "cancelled");
  assert.equal(overallOutcome([run("1", { conclusion: "manual" })]), "action-required");
});

test("dispatch and rerun watch the run they started; cancel does not", async () => {
  const { ci, state, started } = setup();
  const [, runTool] = ci.tools;
  const dispatched = await runTool!.execute!({ action: "dispatch", workflow: "ci.yml", inputs: { level: "full" } }, toolContext());
  assert.match(String(dispatched.output), /Started ci\.yml on feature\/x in GitHub Actions in acme\/app\. Run #77\. Polyth wakes you here when it finishes \(wait w1\)/);
  assert.deepEqual(state.calls.find((call) => call.method === "dispatch")!.args[1], { ref: "feature/x", workflow: "ci.yml", inputs: { level: "full" } });
  assert.deepEqual(started[0]!.result!.target.runIds, ["77"]);
  state.runs = [run("12", { conclusion: "failure" })];
  const rerun = await runTool!.execute!({ action: "rerun", run: "12" }, toolContext());
  assert.match(String(rerun.output), /Re-running the failed jobs of run #12\. Polyth wakes you/);
  assert.deepEqual(state.calls.find((call) => call.method === "rerun")!.args[2], { failedOnly: true });
  await runTool!.execute!({ action: "cancel", run: "12" }, toolContext());
  assert.equal(started.length, 2);
  await assert.rejects(runTool!.execute!({ action: "rerun", run: "12; rm -rf /" }, toolContext()), /run id/);
});

test("the read tool lists runs of this branch and shows a failed run's evidence", async () => {
  const { ci, state } = setup();
  const [readTool] = ci.tools;
  state.runs = [run("3", { conclusion: "failure" })];
  const listed = String((await readTool!.execute!({}, toolContext())).output);
  assert.match(listed, /^Runs in GitHub Actions in acme\/app on feature\/x, newest first:\n- ✗ wf3 #3: failure/);
  assert.deepEqual(state.calls.find((call) => call.method === "runs")!.args[1], { branch: "feature/x", limit: 10 });
  const viewed = String((await readTool!.execute!({ action: "view", run: "3" }, toolContext())).output);
  assert.match(viewed, /Jobs:\n  ✗ test: failure/);
  assert.match(viewed, /Failed jobs:\n### CI › test/);
  const already = String((await readTool!.execute!({ action: "watch", run: "3" }, toolContext())).output);
  assert.match(already, /already finished: failure\. Nothing to wait for\./);
});

test("the tools act only for the person the chat acts for, in its own project", async () => {
  const { ci, state } = setup();
  const [readTool, runTool] = ci.tools;
  await assert.rejects(readTool!.execute!({}, toolContext({ actorUserId: "mallory" })), /different person/);
  await assert.rejects(runTool!.execute!({ action: "cancel", run: "1" }, toolContext({ projectId: "p2" })), /not available/);
  await assert.rejects(readTool!.execute!({}, toolContext({ sessionId: "other" })), /not available/);
  await assert.rejects(readTool!.execute!({ remote: "../x" }, toolContext()), /invalid remote/);
  assert.equal(state.calls.length, 0, "nothing reached the provider");
});
