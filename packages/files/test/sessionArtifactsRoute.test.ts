import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { JsonObject, RouteRequest, SessionEvent } from "@polyth/contracts";
import { createFileService } from "../src/index.ts";
import { workspaceRoutes } from "../src/serverEntry.ts";
import { sessionArtifactsRoute, type SessionArtifact } from "../src/sessionArtifacts.ts";

function fixture(t: test.TestContext, options: { git?: boolean } = {}) {
  const base = mkdtempSync(join(tmpdir(), "polyth-artifacts-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const app = join(base, "app");
  const isolate = join(base, "isolate");
  const put = (root: string, rel: string, text = "x"): void => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  for (const root of [app, isolate]) {
    put(root, ".gitignore", "_inbox/\n.scratch/\n");
    if (options.git !== false) execFileSync("git", ["init", "-q", root]);
  }
  const logs: Record<string, SessionEvent[]> = {};
  let reads = 0;
  const add = (sessionId: string, type: string, data: JsonObject): void => {
    const log = logs[sessionId] ??= [];
    log.push({ id: `${sessionId}${log.length}`, sessionId, seq: log.length + 1, time: 1, type, data, v: 1 });
  };
  const sessions: Record<string, { id: string; projectId: string; worktreePath?: string }> = {
    chat: { id: "chat", projectId: "p" },
    isolated: { id: "isolated", projectId: "p", worktreePath: isolate },
    foreign: { id: "foreign", projectId: "other" },
    room: { id: "room", projectId: "people" },
  };
  const projects: Record<string, object> = {
    p: { id: "p", name: "App", path: app, createdAt: 1 },
    people: { id: "people", name: "People", path: app, createdAt: 1, people: true },
  };
  const route = sessionArtifactsRoute({
    forSpace: () => ({
      projects: { get: async (id: string) => projects[id] ?? null } as never,
      sessions: { snapshot: async (id: string) => sessions[id] ?? Promise.reject(new Error("no such chat")) } as never,
    }),
    store: {
      latestSeq: async (id) => logs[id]?.at(-1)?.seq ?? 0,
      events: async () => [],
      eventsOfTypes: async (id, types, after, through, limit = 500) => {
        const page = (logs[id] ?? []).filter((event) => types.includes(event.type) && event.seq > after && event.seq <= through).slice(0, limit);
        reads += page.length;
        return page;
      },
    },
    filesFor: async () => createFileService(),
  });
  const get = async (query: string, method = "GET"): Promise<SessionArtifact[]> => {
    let body: { artifacts: SessionArtifact[] } | undefined;
    const handled = await route({
      path: "/api/files/session-artifacts", method,
      url: new URL(`http://x/api/files/session-artifacts?${query}`),
      space: { spaceId: "s" },
      json: (_status: number, value: unknown) => { body = value as typeof body; },
    } as unknown as RouteRequest);
    if (!handled) return [];
    return body!.artifacts;
  };
  const fileRoutes = workspaceRoutes({
    projects: { get: async (id: string) => projects[id] ?? null } as never,
    sessions: { snapshot: async (id: string) => sessions[id] ?? Promise.reject(new Error("no such chat")) } as never,
    files: createFileService(),
  });
  const raw = async (path: string, sessionId?: string): Promise<string> => {
    let text = "";
    const query = new URLSearchParams({ projectId: "p", path, ...(sessionId ? { sessionId } : {}) });
    await fileRoutes({
      path: "/api/files/raw", method: "GET", url: new URL(`http://x/api/files/raw?${query}`), space: { spaceId: "s" },
      json: () => {}, req: { headers: {} }, res: { writeHead: () => {}, end: (data?: Buffer) => { text = String(data ?? ""); } },
    } as unknown as RouteRequest);
    return text;
  };
  return { app, isolate, put, add, get, raw, logs, reads: () => reads };
}
const paths = (list: SessionArtifact[]): string[] => list.map((item) => item.path).sort();

test("lists what exists, keeps tracked texts out and marks what Git ignores", async (t) => {
  const h = fixture(t);
  h.put(h.app, "_inbox/report.bin", "12345");
  for (const file of ["docs/ui.md", ".scratch/report.html", "logo.png"]) h.put(h.app, file);
  h.add("chat", "user/message", { text: "go" });
  h.add("chat", "tool/call", { callId: "a", tool: "Bash", input: { command: "cp x _inbox/report.bin; cp y _inbox/never-made.bin" } });
  h.add("chat", "assistant/message", { text: "See `docs/ui.md`, `.scratch/report.html`, `logo.png`, `gone.pdf`." });
  assert.deepEqual((await h.get("projectId=p&sessionId=chat")).sort((a, b) => (a.path < b.path ? -1 : 1)), [
    { path: ".scratch/report.html", seq: 3, from: "agent", size: 1, ignored: true },
    { path: "_inbox/report.bin", seq: 3, from: "agent", size: 5, ignored: true },
    { path: "logo.png", seq: 3, from: "agent", size: 1, ignored: false },
  ]);
});

test("without Git every named text counts", async (t) => {
  const h = fixture(t, { git: false });
  h.put(h.app, "plan.md");
  h.add("chat", "assistant/message", { text: "`plan.md`" });
  assert.deepEqual(paths(await h.get("projectId=p&sessionId=chat")), ["plan.md"]);
});

test("an isolated chat finds its files in its own checkout, its inbox in either", async (t) => {
  const h = fixture(t);
  h.put(h.isolate, "_inbox/mine.bin");
  h.put(h.isolate, "shots/a.png");
  h.put(h.app, "_inbox/uploaded.bin");
  h.put(h.app, "shots/other.png");
  h.add("isolated", "user/message", { text: "go", attachments: [{ path: "_inbox/uploaded.bin" }] });
  h.add("isolated", "tool/call", { callId: "a", tool: "Bash", input: { command: `cp a ${h.isolate}/_inbox/mine.bin` } });
  h.add("isolated", "assistant/message", { text: "`shots/a.png` `shots/other.png`" });
  assert.deepEqual((await h.get("projectId=p&sessionId=isolated")).map((item) => `${item.from} ${item.path}`).sort(),
    ["agent _inbox/mine.bin", "agent shots/a.png", "person _inbox/uploaded.bin"]);
});

test("a new answer reads only the new events; a replaced history starts over", async (t) => {
  const h = fixture(t);
  h.put(h.app, "a.png");
  h.put(h.app, "b.png");
  h.add("chat", "assistant/message", { text: "`a.png`" });
  await h.get("projectId=p&sessionId=chat");
  h.add("chat", "user/message", { text: "more" });
  h.add("chat", "assistant/message", { text: "`b.png`" });
  assert.deepEqual(paths(await h.get("projectId=p&sessionId=chat")), ["a.png", "b.png"]);
  assert.equal(h.reads(), 3);
  h.logs.chat = [];
  h.add("chat", "assistant/message", { text: "`b.png`" });
  assert.deepEqual(paths(await h.get("projectId=p&sessionId=chat")), ["b.png"]);
});

test("refuses a missing project, someone else's chat and a chat of another project", async (t) => {
  const h = fixture(t);
  for (const query of ["", "projectId=p", "projectId=p&sessionId=../x"]) {
    await assert.rejects(h.get(query), (error: { code?: string }) => error.code === "invalid-input", query);
  }
  for (const query of ["projectId=no&sessionId=chat", "projectId=p&sessionId=hidden", "projectId=p&sessionId=foreign"]) {
    await assert.rejects(h.get(query), (error: { code?: string }) => error.code === "not-found", query);
  }
  h.add("room", "assistant/message", { text: "`a.png`" });
  h.put(h.app, "a.png");
  assert.deepEqual(await h.get("projectId=people&sessionId=room"), [], "people's chats have no agent");
  assert.deepEqual(await h.get("projectId=p&sessionId=chat", "POST"), []);
});

test("a file an isolated agent put in its own _inbox opens from its chat only", async (t) => {
  const h = fixture(t);
  h.put(h.isolate, "_inbox/mine.txt", "from the isolate");
  h.put(h.isolate, "_inbox/both.txt", "isolate");
  h.put(h.app, "_inbox/both.txt", "project");
  assert.equal(await h.raw("_inbox/mine.txt", "isolated"), "from the isolate");
  assert.equal(await h.raw("_inbox/both.txt", "isolated"), "project", "an upload keeps its one home");
  await assert.rejects(h.raw("_inbox/mine.txt", "chat"), (error: { code?: string }) => error.code === "not-found");
  await assert.rejects(h.raw("_inbox/mine.txt"), (error: { code?: string }) => error.code === "not-found");
});
