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
  assert.equal(await h.raw("_inbox/both.txt", "isolated"), "isolate", "another chat's file of that name is not this one's");
  h.add("isolated", "tool/call", { callId: "a", tool: "Bash", input: { command: "cp a _inbox/both.txt" } });
  h.add("isolated", "assistant/message", { text: "Done." });
  h.put(h.app, "_inbox/both.txt", "a longer text of another chat");
  assert.deepEqual((await h.get("projectId=p&sessionId=isolated")).map((item) => item.size), ["isolate".length]);
  await assert.rejects(h.raw("_inbox/mine.txt", "chat"), (error: { code?: string }) => error.code === "not-found");
  await assert.rejects(h.raw("_inbox/mine.txt"), (error: { code?: string }) => error.code === "not-found");
});

test("after a merge the chat still finds what it wrote by its former checkout's path", async (t) => {
  const h = fixture(t);
  const former = "/work/isolates/one";
  h.put(h.app, "_inbox/mine.pdf");
  h.put(h.app, "shots/a.png");
  // `chat` runs in the project now; only its history knows where it worked.
  h.add("chat", "session/created", { worktreePath: former });
  h.add("chat", "tool/call", { callId: "a", tool: "Write", input: { file_path: `${former}/_inbox/mine.pdf`, content: "" } });
  h.add("chat", "assistant/message", { text: `![a](${former}/shots/a.png)` });
  assert.deepEqual(paths(await h.get("projectId=p&sessionId=chat")), ["_inbox/mine.pdf", "shots/a.png"]);
});

test("a chat isolated or moved midway finds the files of each place it worked in", async (t) => {
  const h = fixture(t);
  for (const name of ["old", "new"]) h.put(h.app, `_inbox/${name}.bin`);
  h.add("chat", "session/created", { workspace: { repositories: [{ repositoryId: "primary", path: "/work/first" }] } });
  h.add("chat", "tool/call", { callId: "a", tool: "Bash", input: { command: "cp a /work/first/_inbox/old.bin" } });
  h.add("chat", "session/workspace-updated", { scalar: { worktreePath: "/work/isolates/two" } });
  h.add("chat", "tool/call", { callId: "b", tool: "Bash", input: { command: "cp a /work/isolates/two/_inbox/new.bin" } });
  h.add("chat", "assistant/message", { text: "Done." });
  assert.deepEqual(paths(await h.get("projectId=p&sessionId=chat")), ["_inbox/new.bin", "_inbox/old.bin"]);
});

test("a merged file whose name was taken is shown from its own copy", async (t) => {
  const h = fixture(t);
  h.put(h.app, "_inbox/report.pdf", "another chat's");
  h.put(h.app, "_inbox/chat-report.pdf", "mine");
  h.add("chat", "tool/call", { callId: "a", tool: "Bash", input: { command: "cp a _inbox/report.pdf" } });
  h.add("chat", "assistant/message", { text: "Done." });
  assert.deepEqual((await h.get("projectId=p&sessionId=chat")).map((item) => [item.path, item.size]), [["_inbox/chat-report.pdf", 4]]);
  assert.equal(await h.raw("_inbox/report.pdf", "chat"), "mine");
  assert.equal(await h.raw("_inbox/report.pdf", "isolated"), "another chat's");
});

test("a rewound turn takes its artifacts along; restoring it brings them back", async (t) => {
  const h = fixture(t);
  for (const file of ["a.png", "b.png", "c.png", "_inbox/late.bin"]) h.put(h.app, file);
  const list = async () => paths(await h.get("projectId=p&sessionId=chat"));
  h.add("chat", "user/message", { text: "one" });
  h.add("chat", "assistant/message", { text: "`a.png`" });
  h.add("chat", "user/message", { text: "two" });
  h.add("chat", "assistant/message", { text: "`b.png`" });
  assert.deepEqual(await list(), ["a.png", "b.png"]);
  h.add("chat", "session/rewound", { atSeq: 3 });
  h.add("chat", "tool/call", { callId: "a", tool: "Bash", input: { command: "cp a _inbox/late.bin" } });
  assert.deepEqual(await list(), ["a.png"], "also what the stopped turn still wrote");
  h.add("chat", "session/rewind-cleared", { rewindSeq: 5 });
  assert.deepEqual(await list(), ["_inbox/late.bin", "a.png", "b.png"]);
  h.add("chat", "session/rewound", { atSeq: 3 });
  h.add("chat", "session/rewind-cleared", { rewindSeq: 8, replaced: true });
  h.add("chat", "user/message", { text: "two again" });
  h.add("chat", "assistant/message", { text: "`c.png`" });
  assert.deepEqual(await list(), ["a.png", "c.png"]);
});
