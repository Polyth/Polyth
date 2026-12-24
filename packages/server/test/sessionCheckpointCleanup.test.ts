import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Broadcaster, PermissionService, Project, ProjectService, SessionProjection } from "@polyth/contracts";
import { createStore } from "@polyth/session";
import { createWorkspaceCheckpoints } from "../../git/src/checkpoints.ts";
import { createSessionCleanup } from "../src/sessionCleanup.ts";
import { createSessionService } from "../src/sessions.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();

/** The real session service and checkpoint store over a real repository. */
function fixture(t: TestContext, cleanupIsolation?: (release: (cwd: string) => Promise<void>, worktree: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "polyth-checkpoint-cleanup-"));
  const repo = join(root, "repo");
  const worktree = join(root, "worktree");
  git(root, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "a.txt"), "a");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  git(repo, "worktree", "add", "-q", "-b", "polyth/isolate/x", worktree);
  const store = createStore(join(root, "s.db"));
  t.after(async () => { await store.close(); rmSync(root, { recursive: true, force: true }); });
  const project: Project = { id: "p1", path: repo, name: "p", createdAt: 1 };
  const service = createWorkspaceCheckpoints();
  const cleanup = createSessionCleanup({
    checkpoints: () => service,
    isolation: () => ({ cleanupForSessionDelete: (_session, release) => cleanupIsolation!(release, worktree) }),
    project: async (id) => id === "p1" ? project : undefined,
  });
  const binding = (id: string, directory: string) => ({ canonicalSessionId: id, backendSessionId: `be_${id}`, authorityId: "owned:x", generation: 1, continuity: "verified" as const, location: { directory } });
  const sessions = createSessionService({
    store, queue: store,
    projects: { list: async () => [project], get: async (id: string) => id === "p1" ? project : undefined } as unknown as ProjectService,
    permissions: { evaluate: () => "allow", addRule: () => {}, rules: () => [] } as unknown as PermissionService,
    broadcast: { event: () => {}, projection: () => {} } as Broadcaster,
    runtimes: {
      forProject: async () => { throw new Error("a deletion starts no runtime"); },
      releaseSessionExecution: async (projection: SessionProjection) => ({ kind: "confirmed", value: binding(projection.id, worktree) }),
      retireSession: async () => {},
    } as never,
    cleanupSessionResources: cleanup.beforeDelete,
    onSessionDeleted: (_id, projection) => cleanup.afterDelete(projection),
  });
  const add = async (id: string, isolated = false) => {
    const cwd = isolated ? worktree : repo;
    await store.upsertProjection({
      id, projectId: "p1", title: "T", status: "idle", createdAt: 1, updatedAt: 1,
      ...(isolated ? {
        backendSessionId: `be_${id}`, worktreePath: worktree,
        runtimeBinding: { ...binding(id, worktree), protocol: "legacy" },
        isolation: { kind: "git-worktree", worktreePath: worktree, worktreeBranch: "polyth/isolate/x", targetBranch: "main", targetPath: repo, originPath: repo, baseCommit: git(repo, "rev-parse", "HEAD"), createdAt: "2026-01-01T00:00:00.000Z", state: "active" },
      } : {}),
    } as SessionProjection);
    const made = await service.capture({ cwd, sessionId: id, promptSeq: 1, phase: "before", budgetMs: 10_000 });
    assert.ok("commit" in made, JSON.stringify(made));
  };
  const refs = () => git(repo, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean);
  const refsOf = (id: string) => refs().filter((ref) => ref.startsWith(`refs/polyth/checkpoints/${id}/`));
  return { store, sessions, add, refs, refsOf, repo, worktree };
}

test("an ordinary chat's file checkpoints go with it, and no other ref of the repository is touched", async (t) => {
  const f = fixture(t);
  await f.add("ses_1");
  await f.add("ses_10");
  git(f.repo, "tag", "v1");
  const others = f.refs().filter((ref) => !ref.startsWith("refs/polyth/checkpoints/ses_1/"));
  assert.equal(f.refsOf("ses_1").length, 1);
  await f.sessions.delete!("ses_1");
  assert.deepEqual(f.refsOf("ses_1"), []);
  assert.deepEqual(f.refs(), others, "another chat's checkpoints, branches and tags stay");
});

test("a refused deletion keeps the checkpoints", async (t) => {
  const f = fixture(t, async () => { throw Object.assign(new Error("another session still depends on it"), { code: "conflict" }); });
  await f.add("ses_1");
  await assert.rejects(f.sessions.delete!("ses_1", { expectedLastEventSeq: 99 }));
  assert.equal(f.refsOf("ses_1").length, 1);
  await f.add("ses_iso", true);
  await assert.rejects(f.sessions.delete!("ses_iso"), { code: "conflict" });
  assert.ok(await f.store.projection("ses_iso"));
  assert.equal(f.refsOf("ses_iso").length, 1, "the chat is still there, and so is its undo");
});

test("an isolated chat's checkpoints go after its checks passed and before its worktree does", async (t) => {
  let seen: string[] | undefined;
  const f = fixture(t, async (release, worktree) => {
    await release(worktree);
    seen = f.refsOf("ses_iso");
    git(f.repo, "worktree", "remove", "--force", worktree);
  });
  await f.add("ses_iso", true);
  await f.sessions.delete!("ses_iso");
  assert.deepEqual(seen, []);
  assert.equal(existsSync(f.worktree), false);
  assert.deepEqual(f.refsOf("ses_iso"), []);
});
