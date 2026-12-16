import test from "node:test";
import assert from "node:assert/strict";
import type { ProjectService } from "@polyth/contracts";
import { createWorkspaceSources, type WorkspaceFiles, type WorkspaceGit } from "../src/workspaceSources.ts";

const projects = { get: async (id: string) => (id === "prj_a" ? { id, path: "/work/a" } : undefined) } as unknown as ProjectService;
const ctx = (params?: Record<string, unknown>) => ({ projectId: "prj_a", sessionId: "s", space: {} as never, ...(params ? { params: params as never } : {}) });

function sources(git?: WorkspaceGit, files?: WorkspaceFiles) {
  const list = createWorkspaceSources({ projects, git: () => git, files: () => files });
  return Object.fromEntries(list.map((source) => [source.id, source]));
}

test("handoff owns the workspace sources and resolves git and files only when collecting", async () => {
  let gitLookups = 0;
  const list = createWorkspaceSources({ projects, git: () => { gitLookups += 1; return undefined; }, files: () => undefined });
  assert.deepEqual(list.map((source) => source.id), ["git-diff", "changed-files", "file"]);
  assert.equal(gitLookups, 0, "no service lookup while registering");
  for (const source of list) assert.deepEqual(await source.collect(ctx({ paths: ["a.ts"] })), { sections: [], status: "missing" });
  assert.equal(gitLookups, 2);
});

test("git diff reads the project's checkout through the git service", async () => {
  const seen: string[] = [];
  const git: WorkspaceGit = {
    diff: async (path) => { seen.push(`diff:${path}`); return { diff: "--- a\n+++ b\n" }; },
    status: async (path) => { seen.push(`status:${path}`); return { staged: [{ path: "b" }], unstaged: [], untracked: [{ path: "a" }] }; },
  };
  const result = await sources(git)["git-diff"]!.collect(ctx());
  assert.equal(result.status, "ok");
  assert.equal(result.sections[0]!.body, "--- a\n+++ b\n");
  assert.equal(result.sections[0]!.tokens, 3);
  assert.deepEqual(seen.sort(), ["diff:/work/a", "status:/work/a"]);
  const empty = await sources({ ...git, diff: async () => ({ diff: "  \n" }) })["git-diff"]!.collect(ctx());
  assert.equal(empty.status, "missing");
  assert.equal((await sources(git)["git-diff"]!.collect({ ...ctx(), projectId: "prj_gone" })).status, "missing");
});

test("selected files go through the file service and stop at the safety limit", async () => {
  const reads: Array<[string, string]> = [];
  const files: WorkspaceFiles = {
    read: async (root, rel) => {
      reads.push([root, rel]);
      if (rel === "secret") throw new Error("refused");
      return { content: `body of ${rel}` };
    },
  };
  const paths = ["secret", ...Array.from({ length: 21 }, (_, i) => `f${i}.ts`)];
  const result = await sources(undefined, files).file!.collect(ctx({ paths }));
  assert.equal(result.status, "ok");
  assert.equal(reads.length, 20);
  assert.ok(reads.every(([root]) => root === "/work/a"));
  assert.doesNotMatch(result.sections[0]!.body, /secret/);
  assert.deepEqual(result.omission, { total: 22, included: 20, omitted: 2, reason: "configured safety limit" });
  const refused = await sources(undefined, files).file!.collect(ctx({ paths: ["secret"] }));
  assert.equal(refused.status, "missing");
});
