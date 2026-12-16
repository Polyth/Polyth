import assert from "node:assert/strict";
import test from "node:test";
import type { ServerPackageHost } from "@polyth/plugins";
import type { ExecFn } from "../src/index.ts";
import { createGithubCiProvider, parseRemote } from "../src/ciProvider.ts";

const host = {
  projects: { get: async (id: string) => id === "p1" ? { id, path: "/nonexistent-repo", spaceId: "s1" } : undefined },
  personSpaceContext: (userId: string, spaceId: string) => userId === "u1" ? { spaceId, userId, role: "member" } : undefined,
} as unknown as ServerPackageHost;
const ctx = { spaceId: "s1", projectId: "p1", sessionId: "c1", actorUserId: "u1" };

type Reply = string | Error | ((args: string[]) => string | Error);
function setup(reply: Reply = "[]", options: { refused?: boolean; now?: () => number } = {}) {
  const calls: string[][] = [];
  const exec: ExecFn = async (_bin, args) => {
    calls.push(args);
    const out = typeof reply === "function" ? reply(args) : reply;
    if (out instanceof Error) throw out;
    return { stdout: out, stderr: "" };
  };
  const provider = createGithubCiProvider({
    host, exec, sleep: async () => {},
    ...(options.now ? { now: options.now } : {}),
    remoteHosts: async () => ["github.com"],
    decide: () => options.refused ? { kind: "refused", reason: "Connect your GitHub account." } : { kind: "installation" },
  });
  return { provider, calls };
}

test("remote URLs in the three forms parse; other shapes do not", () => {
  assert.deepEqual(parseRemote("https://github.com/o/r.git"), { host: "github.com", repo: "o/r" });
  assert.deepEqual(parseRemote("git@github.com:o/r.git"), { host: "github.com", repo: "o/r" });
  assert.deepEqual(parseRemote("ssh://git@github.com/o/r"), { host: "github.com", repo: "o/r" });
  assert.equal(parseRemote("https://github.com/o"), null);
  assert.equal(parseRemote("https://github.com/o/r;rm"), null);
});

test("repository proves reach with one call, skips other hosts and refuses without an account", async () => {
  const { provider, calls } = setup("o/r\n");
  assert.deepEqual(await provider.repository(ctx, "git@github.com:o/r.git"), { repo: "o/r", label: "GitHub Actions in o/r" });
  assert.deepEqual(calls, [["api", "repos/o/r", "--jq", ".full_name"]]);
  assert.equal(await provider.repository(ctx, "https://gitlab.com/o/r.git"), null);
  assert.equal(calls.length, 1, "a foreign host costs no gh call");
  await assert.rejects(setup("", { refused: true }).provider.repository(ctx, "https://github.com/o/r"), { code: "git-account-required" });
  await assert.rejects(setup(new Error("HTTP 404: Not Found")).provider.repository(ctx, "https://github.com/o/r"), { code: "git-account-required" });
  await assert.rejects(provider.repository({ ...ctx, actorUserId: "u2" }, "https://github.com/o/r"), { code: "git-account-required" });
  await assert.rejects(provider.repository({ ...ctx, spaceId: "other" }, "https://github.com/o/r"), { code: "git-account-required" });
});

test("runs name the repository and commit, and map status and conclusion", async () => {
  const raw = [
    { databaseId: 1, workflowName: "CI", name: "x", status: "in_progress", conclusion: "", headSha: "abc1234", event: "push" },
    { databaseId: 2, name: "Lint", status: "waiting" },
    { databaseId: 3, displayTitle: "t", status: "completed", conclusion: "startup_failure" },
    { databaseId: 4, name: "n", status: "completed", conclusion: "stale" },
    { databaseId: 5, name: "n", status: "completed", conclusion: "timed_out" },
  ];
  const { provider, calls } = setup(JSON.stringify(raw));
  const runs = await provider.runs(ctx, "o/r", { sha: "abc1234", branch: "main", limit: 5 });
  assert.deepEqual(calls[0]!.slice(0, 7), ["run", "list", "--repo", "o/r", "--commit", "abc1234", "--branch"]);
  assert.ok(calls[0]!.includes("--limit") && calls[0]!.includes("5"));
  assert.deepEqual(runs.map((run) => [run.id, run.name, run.status, run.conclusion]), [
    ["1", "CI", "running", undefined], ["2", "Lint", "queued", undefined], ["3", "t", "completed", "failure"],
    ["4", "n", "completed", "cancelled"], ["5", "n", "completed", "timed_out"],
  ]);
  await assert.rejects(provider.runs(ctx, "o/r", { sha: "--evil", limit: 1 }), { code: "invalid-input" });
  await assert.rejects(provider.runs(ctx, "o/r", { branch: "-x", limit: 1 }), { code: "invalid-input" });
  await assert.rejects(provider.runs(ctx, "o r", { limit: 1 }), { code: "invalid-input" });
});

test("run maps jobs; rerun --failed and cancel use the repo and a numeric id", async () => {
  const { provider, calls } = setup(JSON.stringify({ databaseId: 9, name: "CI", status: "queued", jobs: [{ databaseId: 5, name: "build", status: "completed", conclusion: "failure", url: "u" }] }));
  const run = await provider.run(ctx, "o/r", "9");
  assert.deepEqual(run.jobs, [{ id: "5", name: "build", status: "completed", conclusion: "failure", url: "u" }]);
  assert.deepEqual(await provider.rerun(ctx, "o/r", "9", { failedOnly: true }), { runId: "9" });
  assert.deepEqual(calls.at(-1), ["run", "rerun", "9", "--repo", "o/r", "--failed"]);
  await provider.rerun(ctx, "o/r", "9", { failedOnly: false });
  assert.deepEqual(calls.at(-1), ["run", "rerun", "9", "--repo", "o/r"]);
  await provider.cancel(ctx, "o/r", "9");
  assert.deepEqual(calls.at(-1), ["run", "cancel", "9", "--repo", "o/r"]);
  await assert.rejects(provider.cancel(ctx, "o/r", "9; rm"), { code: "invalid-input" });
  await assert.rejects(setup(new Error("HTTP 404")).provider.cancel(ctx, "o/r", "9"), { code: "not-found" });
});

test("failures reuse the shared job evidence for failed jobs only", async () => {
  const { provider, calls } = setup((args) => {
    if (args[0] === "run" && args[1] === "view" && args[2] === "9") {
      return JSON.stringify({ databaseId: 9, jobs: [
        { databaseId: 11, name: "test", status: "completed", conclusion: "failure", url: "ju" },
        { databaseId: 12, name: "lint", status: "completed", conclusion: "success" },
      ] });
    }
    if (args[0] === "api") return JSON.stringify([{ path: "a.ts", start_line: 3, annotation_level: "failure", message: "boom" }, { message: "Process completed with exit code 1." }]);
    return "test\tStep\t2026 FAIL a.test\n";
  });
  const out = await provider.failures(ctx, "o/r", "9", 3);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], { runId: "9", job: "test", url: "ju", annotations: ["a.ts:3 boom"], logTail: "2026 FAIL a.test\n" });
  assert.ok(calls.some((args) => args[0] === "api" && args[1] === "repos/o/r/check-runs/11/annotations?per_page=20"));
  assert.ok(calls.some((args) => args.includes("--log-failed") && args.includes("--repo") && args.includes("o/r")));
});

test("workflows list file names; dispatch needs a workflow and finds the new run", async () => {
  const wf = setup(JSON.stringify({ workflows: [{ id: 7, name: "CI", path: ".github/workflows/ci.yml", state: "active" }] }));
  assert.deepEqual(await wf.provider.workflows(ctx, "o/r"), [{ id: "ci.yml", name: "CI", path: ".github/workflows/ci.yml", state: "active" }]);
  assert.deepEqual(wf.calls[0], ["api", "repos/o/r/actions/workflows?per_page=100"]);

  let listed = 0;
  const { provider, calls } = setup((args) => {
    if (args[0] === "workflow") return "";
    listed++;
    return JSON.stringify(listed < 2 ? [{ databaseId: 1, name: "CI", status: "completed", createdAt: "2020-01-01T00:00:00Z" }] : [{ databaseId: 2, name: "CI", status: "queued", createdAt: new Date(Date.now() + 1000).toISOString() }]);
  });
  const result = await provider.dispatch(ctx, "o/r", { workflow: "ci.yml", ref: "main", inputs: { env: "prod" } });
  assert.deepEqual(calls[0], ["workflow", "run", "ci.yml", "--repo", "o/r", "--ref", "main", "-f", "env=prod"]);
  assert.equal(result.run?.id, "2");
  assert.ok(calls[1]!.includes("workflow_dispatch"));
  await assert.rejects(provider.dispatch(ctx, "o/r", { ref: "main" }), { code: "invalid-input" });
  await assert.rejects(provider.dispatch(ctx, "o/r", { workflow: "ci.yml", ref: "main", inputs: { "bad key": "x" } }), { code: "invalid-input" });
  await assert.rejects(provider.dispatch(ctx, "o/r", { workflow: "ci.yml", ref: "main", inputs: { k: "x".repeat(1001) } }), { code: "invalid-input" });
  const never = setup((args) => args[0] === "workflow" ? "" : "[]");
  assert.deepEqual(await never.provider.dispatch(ctx, "o/r", { workflow: "ci.yml", ref: "main" }), { note: "started; the run did not appear yet" });
  await assert.rejects(setup(new Error("HTTP 422: Workflow does not have 'workflow_dispatch' trigger")).provider.dispatch(ctx, "o/r", { workflow: "ci.yml", ref: "main" }), { code: "unsupported" });
});

test("covers: a watching call is remembered for five minutes, bounded", async () => {
  let clock = 1_000_000;
  const { provider } = setup("[]", { now: () => clock });
  assert.equal(provider.covers("c1", "ABC"), false);
  await provider.runs({ ...ctx, watch: { waitId: "w", sha: "ABC" } }, "o/r", { limit: 1 });
  await provider.runs(ctx, "o/r", { limit: 1 });
  assert.equal(provider.covers("c1", "abc"), true);
  assert.equal(provider.covers("c2", "abc"), false, "another chat is not covered");
  clock += 5 * 60_000 + 1;
  assert.equal(provider.covers("c1", "abc"), false);
  for (let i = 0; i < 600; i++) await provider.runs({ ...ctx, watch: { waitId: "w", sha: `s${i}` } }, "o/r", { limit: 1 });
  assert.equal(provider.covers("c1", "s0"), false, "old entries are pruned");
  assert.equal(provider.covers("c1", "s599"), true);
});
