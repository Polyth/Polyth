import { test } from "node:test";
import assert from "node:assert/strict";
import type { SpaceContext } from "@polyth/contracts";
import { cleanTrace, createGitlabCiProvider, mapGitlabStatus, type GitCiContextShape } from "../src/ciProvider.ts";
import { createGitlabCiAccess } from "../src/serverEntry.ts";
import type { GitlabApiClient } from "../src/client.ts";

const ctx: GitCiContextShape = { spaceId: "spc_1", projectId: "proj_1", sessionId: "s1", actorUserId: "usr_1" };
const SECRET = "glpat-SECRET-TOKEN-123";
interface Call { path: string; options?: { method?: string; body?: unknown; text?: { tailBytes: number } } }

function harness(respond: (path: string, options?: Call["options"]) => unknown) {
  const calls: Call[] = [];
  const client = { request: async (path: string, options?: Call["options"]) => { calls.push({ path, ...(options ? { options } : {}) }); return respond(path, options); }, list: async () => [] } as unknown as GitlabApiClient;
  const provider = createGitlabCiProvider({
    access: async (_c, target) => "url" in target && !target.url.includes("gitlab.example") ? null : { client },
  });
  return { calls, provider };
}
const failing = (code: string, extra: object = {}) => Object.assign(new Error(`failed with ${SECRET}`), { code, ...extra });

test("status map covers every GitLab pipeline status", () => {
  for (const status of ["created", "waiting_for_resource", "preparing", "pending", "scheduled"]) assert.deepEqual(mapGitlabStatus(status), { status: "queued" });
  assert.deepEqual(mapGitlabStatus("running"), { status: "running" });
  assert.deepEqual(mapGitlabStatus("success"), { status: "completed", conclusion: "success" });
  assert.deepEqual(mapGitlabStatus("failed"), { status: "completed", conclusion: "failure" });
  assert.deepEqual(mapGitlabStatus("canceled"), { status: "completed", conclusion: "cancelled" });
  assert.deepEqual(mapGitlabStatus("skipped"), { status: "completed", conclusion: "skipped" });
  assert.deepEqual(mapGitlabStatus("manual"), { status: "completed", conclusion: "manual" });
});

test("repository parses https, scp and ssh remotes and proves reach", async () => {
  const { provider, calls } = harness(() => ({ id: 7 }));
  for (const url of ["https://gitlab.example/group/sub/app.git", "git@gitlab.example:group/sub/app.git", "ssh://git@gitlab.example:2222/group/sub/app"]) {
    assert.deepEqual(await provider.repository(ctx, url), { repo: "group/sub/app", label: "GitLab CI in group/sub/app" }, url);
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.path, "projects/group%2Fsub%2Fapp");
});

test("repository: unknown host is null; unreachable project is git-account-required or not-found", async () => {
  assert.equal(await harness(() => ({})).provider.repository(ctx, "https://github.com/o/r.git"), null);
  assert.equal(await harness(() => ({})).provider.repository(ctx, "not a url"), null);
  await assert.rejects(harness(() => { throw failing("invalid-token"); }).provider.repository(ctx, "https://gitlab.example/g/p.git"), { code: "git-account-required" });
  await assert.rejects(harness(() => { throw failing("not-found"); }).provider.repository(ctx, "https://gitlab.example/g/p.git"), { code: "not-found" });
});

test("runs queries by sha and ref, newest first, and maps rows", async () => {
  const { provider, calls } = harness(() => [
    { id: 11, sha: "abc", ref: "main", status: "running", source: "push", web_url: "https://gitlab.example/g/p/-/pipelines/11", created_at: "2026-01-01T00:00:00Z" },
    { id: 10, sha: "abc", ref: "main", status: "failed", source: "push", name: "Build" },
  ]);
  const runs = await provider.runs(ctx, "g/p", { sha: "abc", branch: "main", workflow: "ignored", limit: 5 });
  const query = new URLSearchParams(calls[0]!.path.split("?")[1]);
  assert.equal(calls[0]!.path.split("?")[0], "projects/g%2Fp/pipelines");
  assert.deepEqual([query.get("sha"), query.get("ref"), query.get("per_page"), query.get("order_by"), query.get("sort")], ["abc", "main", "5", "id", "desc"]);
  assert.deepEqual(runs[0], { id: "11", name: "pipeline", status: "running", sha: "abc", branch: "main", event: "push", url: "https://gitlab.example/g/p/-/pipelines/11", createdAt: "2026-01-01T00:00:00Z" });
  assert.deepEqual([runs[1]!.name, runs[1]!.status, runs[1]!.conclusion], ["Build", "completed", "failure"]);
});

test("run adds the jobs of the pipeline", async () => {
  const { provider } = harness(path => path.endsWith("/jobs?per_page=100")
    ? [{ id: 1, name: "rspec", stage: "test", status: "failed", web_url: "u" }, { id: 2, name: "lint", stage: "test", status: "pending" }]
    : { id: 5, status: "running", ref: "main" });
  const run = await provider.run(ctx, "g/p", "5");
  assert.deepEqual(run.jobs.map(j => [j.id, j.name, j.status, j.conclusion]), [["1", "test: rspec", "completed", "failure"], ["2", "test: lint", "queued", undefined]]);
});

test("failures keep the de-ANSIed tail of the failed jobs, hard failures first", async () => {
  const trace = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n") + "\nsection_start:1700000000:step[collapsed=true]\r\x1b[0K\x1b[31;1mERROR: boom\x1b[0m\nsection_end:1700000001:step\r\x1b[0K\n";
  const { provider, calls } = harness(path => {
    if (path.includes("/trace")) return trace;
    return [{ id: 3, name: "allowed", status: "failed", allow_failure: true }, { id: 2, name: "hard", stage: "test", status: "failed", web_url: "https://x/2" }, { id: 1, name: "ok", status: "success" }];
  });
  const found = await provider.failures(ctx, "g/p", "9", 5);
  assert.deepEqual(found.map(f => f.job), ["test: hard", "allowed"]);
  assert.equal(calls.filter(c => c.path.includes("/trace"))[0]!.path, "projects/g%2Fp/jobs/2/trace");
  assert.deepEqual(calls.find(c => c.path.includes("/trace"))!.options, { text: { tailBytes: 65536 } });
  const tail = found[0]!.logTail!;
  assert.ok(tail.includes("ERROR: boom") && !tail.includes("\x1b") && !tail.includes("section_"));
  assert.equal(tail.split("\n").length <= 150, true);
  assert.ok(!tail.includes("line 0\n") && tail.includes("line 399"));
  assert.deepEqual(found[0]!.annotations, []);
  assert.equal((await provider.failures(ctx, "g/p", "9", 1)).length, 1);
});

test("cleanTrace strips escapes and markers", () => {
  assert.equal(cleanTrace("section_start:1:a[collapsed=true]\r\x1b[0K\x1b[32mok\x1b[0m\r\n"), "ok");
});

test("workflows is the single pipeline definition", async () => {
  assert.deepEqual(await harness(() => ({})).provider.workflows(ctx, "g/p"), [{ id: ".gitlab-ci.yml", name: "pipeline", path: ".gitlab-ci.yml", dispatchable: true }]);
});

test("dispatch posts ref and variables and validates them", async () => {
  const { provider, calls } = harness(() => ({ id: 20, ref: "main", status: "created" }));
  const result = await provider.dispatch(ctx, "g/p", { ref: "feature/x", inputs: { DEPLOY: "yes" } });
  assert.equal(result.run!.id, "20");
  assert.deepEqual(calls[0], { path: "projects/g%2Fp/pipeline", options: { method: "POST", body: { ref: "feature/x", variables: [{ key: "DEPLOY", value: "yes" }] } } });
  await assert.rejects(provider.dispatch(ctx, "g/p", { ref: "a b" }), { code: "invalid-input" });
  await assert.rejects(provider.dispatch(ctx, "g/p", { ref: "../x" }), { code: "invalid-input" });
  await assert.rejects(provider.dispatch(ctx, "g/p", { ref: "main", inputs: { "1bad": "x" } }), { code: "invalid-input" });
  await assert.rejects(provider.dispatch(ctx, "g/p", { ref: "main", inputs: { OK: "x".repeat(1001) } }), { code: "invalid-input" });
  assert.equal(calls.length, 1);
});

test("a 400 on pipeline create is invalid-input with GitLab's bounded message", async () => {
  const { provider } = harness(() => { throw failing("gitlab-http-error", { status: 400, detail: "x".repeat(900) }); });
  await assert.rejects(provider.dispatch(ctx, "g/p", { ref: "main" }), (error: Error & { code?: string }) => error.code === "invalid-input" && error.message.length < 400);
});

test("rerun retries failed jobs, or creates a new pipeline on the same ref", async () => {
  const { provider, calls } = harness((path, options) => path.endsWith("/retry") ? { id: 5 } : options?.method === "POST" ? { id: 6 } : { id: 5, ref: "main", sha: "abc", status: "failed" });
  assert.deepEqual(await provider.rerun(ctx, "g/p", "5", { failedOnly: true }), { runId: "5" });
  assert.deepEqual(calls[0], { path: "projects/g%2Fp/pipelines/5/retry", options: { method: "POST" } });
  assert.deepEqual(await provider.rerun(ctx, "g/p", "5", { failedOnly: false }), { runId: "6" });
  assert.deepEqual(calls.at(-1), { path: "projects/g%2Fp/pipeline", options: { method: "POST", body: { ref: "main" } } });
});

test("cancel posts to the pipeline cancel endpoint", async () => {
  const { provider, calls } = harness(() => ({}));
  await provider.cancel(ctx, "g/p", "5");
  assert.deepEqual(calls[0], { path: "projects/g%2Fp/pipelines/5/cancel", options: { method: "POST" } });
});

test("errors map to contract codes and never carry the token", async () => {
  for (const [code, expected] of [["not-found", "not-found"], ["invalid-token", "git-account-required"], ["forbidden", "git-account-required"], ["auth-required", "git-account-required"], ["boom", "gitlab-unavailable"]] as const) {
    await assert.rejects(harness(() => { throw failing(code); }).provider.runs(ctx, "g/p", { limit: 1 }), (error: Error & { code?: string }) => {
      assert.equal(error.code, expected);
      assert.ok(!error.message.includes(SECRET) && !JSON.stringify(error).includes(SECRET));
      return true;
    });
  }
});

// ---- the access seam: whose account, which project ------------------------------------
function accessHarness(options: { member?: boolean; personal?: boolean; foreignProject?: boolean } = {}) {
  const space = { spaceId: "spc_1", spaceSlug: "s", userId: "usr_1", role: "member", deployment: "hosted", storageDir: "/tmp/x" } as unknown as SpaceContext;
  const used: string[] = [];
  const host = {
    deployment: "hosted",
    people: { isMember: () => options.member !== false, servicePolicy: () => ({ agentsMayUseService: false }) },
    personSpaceContext: (userId: string, spaceId: string) => options.member === false || userId !== "usr_1" ? undefined : { ...space, spaceId },
    forSpace: () => ({ projects: { get: async (id: string) => id === "proj_1" ? { id, path: "/repo", ...(options.foreignProject ? { spaceId: "spc_other" } : {}) } : undefined } }),
    spaceStorage: () => ({ root: "/nonexistent-gitlab-ci-test", packageDir: () => "/nonexistent-gitlab-ci-test/gitlab" }),
  } as unknown as Parameters<typeof createGitlabCiAccess>[0];
  const people = { enabledIn: () => options.personal === false ? [] : [{ id: "p-1", login: "alice", origin: "https://gitlab.example", label: "me" }], token: () => SECRET };
  const exec = async (_bin: "git", args: string[]) => ({ stdout: args[0] === "remote" && args[1] === undefined ? "origin\n" : "git@gitlab.example:g/p.git\n", stderr: "" });
  const access = createGitlabCiAccess(host, {
    accounts: { list: () => [], get: () => undefined } as never,
    people: people as never, exec,
    client: ((id: string) => { used.push(id); return { request: async () => ({}) }; }) as never,
  });
  return { access, used };
}

test("access uses the actor's own account and refuses without one", async () => {
  const ok = accessHarness();
  assert.ok(await ok.access(ctx, { url: "https://gitlab.example/g/p.git" }));
  assert.ok(await ok.access(ctx, { repo: "g/p" }));
  assert.deepEqual(ok.used, ["p-1", "p-1"]);
  assert.equal(await ok.access(ctx, { url: "https://other.example/g/p.git" }), null);
  await assert.rejects(accessHarness({ personal: false }).access(ctx, { repo: "g/p" }), { code: "git-account-required" });
  await assert.rejects(accessHarness({ member: false }).access(ctx, { repo: "g/p" }), { code: "git-account-required" });
  await assert.rejects(ok.access({ ...ctx, actorUserId: "usr_other" }, { repo: "g/p" }), { code: "git-account-required" });
});

test("access rejects a project outside the Space", async () => {
  await assert.rejects(accessHarness({ foreignProject: true }).access(ctx, { repo: "g/p" }), { code: "not-found" });
  await assert.rejects(accessHarness().access({ ...ctx, projectId: "proj_missing" }, { repo: "g/p" }), { code: "not-found" });
});
