// The git routes know nothing of the people room: its `Project.path` is a file,
// so no route finds a repository there. The real folder is made a repository
// with a file in it, so that a route that reached it would show or change it.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProjectService, SessionService } from "@polyth/contracts";
import { createProjectService } from "../../server/src/projects.ts";
import { gitRoutes } from "../src/serverEntry.ts";
import { createGitService } from "../src/index.ts";

const snapshot = (folder: string): string[] => readdirSync(folder, { recursive: true, encoding: "utf8" }).sort()
  .map((name) => {
    const entry = join(folder, name);
    return statSync(entry).isFile() ? `${name}=${readFileSync(entry).toString("base64")}` : name;
  });

test("no git route reads or changes anything in the people room's folder", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "polyth-git-people-room-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, "spaces", "spc", "people");
  const registry = createProjectService(join(root, "data"));
  const room = await registry.provision({ id: "9d0c6c4e-4a43-4d2b-9a4b-1f1f7f0f5a11", spaceId: "spc", path: folder, name: "People", people: true });
  mkdirSync(join(folder, "_inbox", "chat"), { recursive: true });
  writeFileSync(join(folder, "_inbox", "chat", "secret-name.txt"), "only us");
  execFileSync("git", ["init", "-q", folder]);
  const before = snapshot(folder);
  assert.notEqual(dirname(room.path), folder);
  assert.deepEqual(readdirSync(dirname(room.path)), ["no-workspace"]);

  const routes = gitRoutes({
    projects: registry as ProjectService,
    sessions: { snapshot: async () => undefined, list: async () => [] } as unknown as SessionService,
    git: createGitService(),
    commitMessage: async () => assert.fail("no message is drafted for the room"),
  });
  const table: Array<[string, string, Record<string, unknown>]> = [
    ...["status", "diff", "diff-stats", "show", "log", "graph", "branches", "stashes", "identity"]
      .map((name): [string, string, Record<string, unknown>] => ["GET", name, {}]),
    ["GET", "diff", { path: "_inbox/chat/secret-name.txt" }],
    ["POST", "init", {}],
    ["POST", "stage", { paths: ["_inbox/chat/secret-name.txt"] }],
    ["POST", "commit", { message: "take it", paths: ["_inbox/chat/secret-name.txt"] }],
    ["POST", "checkout", { branch: "other", create: true }],
    ["POST", "discard", { paths: ["_inbox/chat/secret-name.txt"] }],
    ["POST", "stash", {}],
    ["POST", "worktrees", { branch: "other" }],
  ];
  for (const [method, name, input] of table) {
    const url = new URL(`http://x/api/git/${name}`);
    const body = { projectId: room.id, ...input };
    if (method === "GET") for (const [key, value] of Object.entries(body)) url.searchParams.set(key, String(value));
    let answer: { status: number; data: unknown } | undefined;
    await Promise.resolve(routes({
      req: { headers: {} }, res: {}, space: { spaceId: "spc", userId: "u1" }, url, path: url.pathname, method,
      body: async () => body, json: (status: number, data: unknown) => { answer = { status, data }; },
    } as never)).catch(() => undefined);
    assert.doesNotMatch(JSON.stringify(answer ?? null), /secret-name|only us/, `${method} ${name}`);
    assert.deepEqual(snapshot(folder), before, `${method} ${name} changed the room`);
  }
  assert.deepEqual(readdirSync(dirname(room.path)), ["no-workspace"]);
});
