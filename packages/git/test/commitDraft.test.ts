// polyth_commit_message: an agent fills the person's Source control commit box
// for its checkout, and the draft is gone once a commit uses it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject, ProjectService, SessionProjection, SessionService, ToolExecutionContext } from "@polyth/contracts";
import { gitHasStaged, gitHead, gitToplevel } from "../src/agentPublish.ts";
import { commitMessageInstruction, createCommitDraftStore, createCommitMessageTool, COMMIT_DRAFT_MAX_CHARS } from "../src/commitDraft.ts";
import { createGitService } from "../src/index.ts";
import { finishCommitMessage, gitRoutes } from "../src/serverEntry.ts";
import { cleanup, gitIn, tempRepo } from "./routeHarness.ts";

const alice = { spaceId: "space-1", userId: "alice" };

test("a draft is read from any folder of its checkout, for its person only", async (t) => {
  const dirs: string[] = [];
  t.after(() => cleanup(dirs));
  const root = tempRepo(dirs);
  mkdirSync(join(root, "sub"));
  const drafts = createCommitDraftStore({ toplevel: gitToplevel, head: gitHead });
  const written = await drafts.put(alice, join(root, "sub"), "Fix things", "s1");
  assert.equal(written.message, "Fix things");
  assert.equal((await drafts.read(alice, root))?.revision, written.revision);
  assert.equal(await drafts.read({ ...alice, userId: "bob" }, root), null);
  assert.equal(await drafts.read({ ...alice, spaceId: "space-2" }, root), null);
  const other = tempRepo(dirs);
  assert.equal(await drafts.read(alice, other), null);
  const again = await drafts.put(alice, root, "Fix more things", "s1");
  assert.notEqual(again.revision, written.revision);
  assert.equal((await drafts.read(alice, root))?.message, "Fix more things");
});

test("a commit made anywhere drops the draft", async (t) => {
  const dirs: string[] = [];
  t.after(() => cleanup(dirs));
  const root = tempRepo(dirs);
  const drafts = createCommitDraftStore({ toplevel: gitToplevel, head: gitHead });
  await drafts.put(alice, root, "Add b", "s1");
  writeFileSync(join(root, "b.txt"), "b\n");
  gitIn(root, "add", ".");
  gitIn(root, "commit", "-qm", "Add b from the shell");
  assert.equal(await drafts.read(alice, root), null);
});

test("an old draft expires", async () => {
  let now = 1_000;
  const drafts = createCommitDraftStore({ toplevel: async () => "/repo", head: async () => "abc", now: () => now });
  await drafts.put(alice, "/repo", "Old", "s1");
  now += 8 * 24 * 60 * 60 * 1_000;
  assert.equal(await drafts.read(alice, "/repo"), null);
});

const session = (patch: Partial<SessionProjection> = {}): SessionProjection =>
  ({ id: "s1", projectId: "p1", spaceId: "space-1", actor: { userId: "alice" }, ...patch }) as SessionProjection;
const context = (patch: Partial<ToolExecutionContext> = {}): ToolExecutionContext =>
  ({ sessionId: "s1", projectId: "p1", cwd: "/repo/sub", spaceId: "space-1", actorUserId: "alice", ...patch });

function toolSetup(projection: SessionProjection | undefined, remote = false) {
  const drafts = createCommitDraftStore({ toplevel: async (path) => path.startsWith("/repo") ? "/repo" : null, head: async () => "abc" });
  const tool = createCommitMessageTool({
    projection: (id) => id === "s1" ? projection : undefined,
    drafts,
    remoteProject: async () => remote,
    finish: (_spaceId, message) => finishCommitMessage(message, undefined),
  });
  const run = (input: JsonObject, ctx: ToolExecutionContext = context()) => tool.execute!(input, ctx);
  return { tool, drafts, run };
}

test("the tool fills the acting person's box and needs no approval", async () => {
  const { tool, drafts, run } = toolSetup(session());
  assert.equal(tool.descriptor.kind, "tool");
  if (tool.descriptor.kind !== "tool") return;
  assert.equal(tool.descriptor.name, "polyth_commit_message");
  assert.equal(tool.descriptor.trust, "pure");
  assert.equal(tool.descriptor.mutating, false);
  const result = await run({ message: "```\nFix the thing\r\n\r\nBecause.\n```" });
  assert.match(String((result as { output: string }).output), /Source control/);
  assert.equal((await drafts.read(alice, "/repo"))?.message, "Fix the thing\n\nBecause.");
});

test("the instruction teaches the plain request", () => {
  assert.equal(commitMessageInstruction.descriptor.kind, "instruction");
  assert.match(commitMessageInstruction.descriptor.text, /polyth_commit_message/);
  assert.match(commitMessageInstruction.descriptor.text, /підготуй коміт повідомлення/);
});

const refusals: Array<[string, string, JsonObject, Partial<ToolExecutionContext>, SessionProjection | undefined, boolean?]> = [
  ["no Space", "forbidden", { message: "x" }, { spaceId: undefined }, session()],
  ["unknown chat", "not-found", { message: "x" }, {}, undefined],
  ["another project's chat", "not-found", { message: "x" }, { projectId: "p2" }, session()],
  ["another Space's chat", "not-found", { message: "x" }, {}, session({ spaceId: "space-2" })],
  ["no person", "forbidden", { message: "x" }, { actorUserId: undefined }, session()],
  ["someone else's chat", "forbidden", { message: "x" }, { actorUserId: "bob" }, session()],
  ["remote project", "unsupported", { message: "x" }, {}, session(), true],
  ["not a checkout", "invalid-input", { message: "x" }, { cwd: "/elsewhere" }, session()],
  ["empty message", "invalid-input", { message: "  \n " }, {}, session()],
  ["no message", "invalid-input", {}, {}, session()],
  ["huge message", "invalid-input", { message: "x".repeat(COMMIT_DRAFT_MAX_CHARS + 1) }, {}, session()],
];
for (const [name, code, input, ctx, projection, remote] of refusals) {
  test(`refuses: ${name}`, async () => {
    const { drafts, run } = toolSetup(projection, remote === true);
    await assert.rejects(run(input, context(ctx)), (error: { code?: string }) => error.code === code);
    assert.equal(await drafts.read(alice, "/repo"), null);
  });
}

test("status carries the reader's draft and a Source control commit uses it up", async (t) => {
  const dirs: string[] = [];
  t.after(() => cleanup(dirs));
  const root = tempRepo(dirs);
  const commitDrafts = createCommitDraftStore({ toplevel: gitToplevel, head: gitHead });
  const routes = gitRoutes({
    projects: { get: async (id: string) => (id === "p1" ? { id, path: root, name: id } : undefined) } as unknown as ProjectService,
    sessions: { list: async () => [] } as unknown as SessionService,
    git: createGitService(),
    commitMessage: async () => "",
    commitDrafts,
  });
  const call = async (method: string, path: string, userId: string, payload: Record<string, unknown> = {}) => {
    let body: Record<string, unknown> = {};
    await routes({
      req: {}, res: {},
      principal: { kind: "ui-session" },
      // The local instance owner commits with the checkout's own identity.
      space: { userId, spaceId: "space-1", spaceSlug: "space-1", role: "owner", deployment: "local-trusted", storageDir: "/unused", instanceOwner: true },
      url: new URL(`http://x${path}`), path: path.split("?")[0], method,
      body: async () => payload,
      json: (_code: number, data: Record<string, unknown>) => { body = data; },
    } as never);
    return body;
  };
  const draft = await commitDrafts.put(alice, root, "Add b", "s1");
  assert.deepEqual((await call("GET", "/api/git/status?projectId=p1", "alice")).commitDraft, draft);
  assert.equal((await call("GET", "/api/git/status?projectId=p1", "bob")).commitDraft, undefined);
  writeFileSync(join(root, "b.txt"), "b\n");
  await call("POST", "/api/git/stage", "alice", { projectId: "p1", paths: ["b.txt"] });
  await commitDrafts.put(alice, root, "Add b", "s1");
  await call("POST", "/api/git/commit", "alice", { projectId: "p1", message: "Add b" });
  assert.match(gitIn(root, "log", "-1", "--format=%s"), /^Add b/);
  assert.equal((await call("GET", "/api/git/status?projectId=p1", "alice")).commitDraft, undefined);
});

test("the tool tells the agent to stage when nothing is staged", async (t) => {
  const dirs: string[] = [];
  t.after(() => cleanup(dirs));
  const root = tempRepo(dirs);
  const drafts = createCommitDraftStore({ toplevel: gitToplevel, head: gitHead });
  const tool = createCommitMessageTool({ projection: () => session(), drafts, hasStaged: gitHasStaged });
  const run = async () => String((await tool.execute!({ message: "Add b" }, context({ cwd: root })) as { output: string }).output);
  assert.equal(await gitHasStaged(root), false);
  assert.match(await run(), /Nothing is staged yet/);
  writeFileSync(join(root, "b.txt"), "b\n");
  gitIn(root, "add", "b.txt");
  assert.equal(await gitHasStaged(root), true);
  assert.doesNotMatch(await run(), /Nothing is staged/);
  assert.equal((await drafts.read(alice, root))?.message, "Add b");
});
