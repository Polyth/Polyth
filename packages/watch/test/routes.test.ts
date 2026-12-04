import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { RouteRequest, SpaceContext } from "@polyth/contracts";
import { accountScopedClientOperationId, sessionIdForCreateOperation } from "@polyth/session/create-operation";
import registerPackage, { WATCH_REMOTE_ACCESS } from "../src/serverEntry.ts";
import { wav } from "./wav.ts";

const space = (userId = "usr_a"): SpaceContext =>
  ({ spaceId: "spc_1", spaceSlug: "s", userId, role: "member", deployment: "local-trusted", storageDir: "/x" }) as SpaceContext;

function rig(extra: { dictation?: object | null } = {}) {
  const sent: Array<{ id: string; input: Record<string, unknown> }> = [];
  const started: Array<Record<string, unknown>> = [];
  const replies: unknown[][] = [];
  const known = new Map<string, { id: string; projectId: string; title: string; status: string; createdAt: number; updatedAt: number }>();
  known.set("chat1", { id: "chat1", projectId: "p1", title: "One", status: "idle", createdAt: 1, updatedAt: 2 });
  const events: Array<{ id: string; sessionId: string; seq: number; time: number; type: string; data: Record<string, unknown>; v: number }> = Array.from({ length: 30 }, (_, i) => ({
    id: `e${i}`, sessionId: "chat1", seq: i + 1, time: i,
    type: i % 2 ? "assistant/message" : "user/message", data: { text: `m${i + 1}` }, v: 1,
  }));
  events.push({ id: "r", sessionId: "chat1", seq: 31, time: 31, type: "permission/requested", data: { requestId: "perm1", tool: "bash", patterns: ["ls"] }, v: 1 });
  events.push({ id: "h", sessionId: "chat1", seq: 32, time: 32, type: "permission/requested", data: { requestId: "risky", tool: "bash", preview: { title: "bash", risk: "high" } }, v: 1 });
  const missing = () => Object.assign(new Error("nope"), { code: "not-found" });
  const sessions = {
    async snapshot(id: string) { const s = known.get(id); if (!s) throw missing(); return s; },
    async events(id: string, _after?: number, page?: { limit?: number; beforeSeq?: number }) {
      if (!known.has(id)) throw missing();
      const below = events.filter((e) => !page?.beforeSeq || e.seq < page.beforeSeq);
      return page?.limit ? below.slice(-page.limit) : below;
    },
    async send(id: string, input: Record<string, unknown>) { sent.push({ id, input }); return {}; },
    async replyPermission(...args: unknown[]) { replies.push(args); },
    async start(input: Record<string, unknown>) {
      started.push(input);
      known.set(input.id as string, { id: input.id as string, projectId: input.projectId as string, title: "", status: "idle", createdAt: 1, updatedAt: 1 });
      return { id: input.id };
    },
    async summaries() { return { sessions: [...known.values()], complete: true, revision: 1 }; },
  };
  const projects = {
    async list() { return [{ id: "p1", name: "Home", path: "/h" }]; },
    async get(id: string) { return id === "p1" ? { id, name: "Home", path: "/h" } : undefined; },
  };
  const cancelled: string[] = [];
  const dictation = extra.dictation === undefined ? {
    capability: () => ({ available: true }),
    create: () => ({ id: "d1" }),
    push: async () => ({}),
    finalize: async () => ({ status: "done", transcript: " hello " }),
    cancel: (id: string) => { cancelled.push(id); },
  } : extra.dictation;
  const host = {
    forSpace: () => ({ projects, sessions }),
    services: { get: () => dictation ?? undefined },
  };
  const pkg = registerPackage(host as never);
  const call = async (method: string, path: string, body: unknown = {}, o: { raw?: Buffer; type?: string; ctx?: SpaceContext; deny?: string } = {}) => {
    let status = 0; let payload: unknown;
    const url = new URL(`http://x${path}`);
    const req = Object.assign(Readable.from(o.raw ? [o.raw] : []), { headers: { "content-type": o.type ?? "application/json", ...(o.raw ? { "content-length": String(o.raw.length) } : {}) } });
    const rc = {
      req, url, path: url.pathname, method, space: o.ctx ?? space(),
      requireCapability: (c: string) => { if (c === o.deny) throw Object.assign(new Error("denied"), { code: "forbidden" }); },
      body: async () => body, json: (c: number, v: unknown) => { status = c; payload = v; },
    } as unknown as RouteRequest;
    assert.equal(await pkg.routes!(rc), true);
    return { status, body: payload as Record<string, any> };
  };
  return { call, sent, started, replies, cancelled };
}

test("every rule is exact, mutating for POST, bounded and uses a core capability", () => {
  const rules = WATCH_REMOTE_ACCESS.http;
  assert.equal(rules.length, 6);
  for (const rule of rules) {
    assert.equal(rule.mutation, rule.methods[0] === "POST");
    assert.ok(rule.path.startsWith("/api/watch/"));
    if (rule.mutation) assert.ok(rule.maxBodyBytes! > 0);
  }
  assert.equal(rules.find((r) => r.path.endsWith("transcribe"))!.maxBodyBytes, 2202009);
  assert.ok(rules.filter((r) => !r.path.endsWith("transcribe")).every((r) => r.methods[0] === "GET" || r.maxBodyBytes === 16384));
});

test("chat read: newest 12, older flag, request, and paging by before", async () => {
  const { call } = rig();
  const first = await call("GET", "/api/watch/chats/chat1");
  assert.equal(first.status, 200);
  assert.equal(first.body.messages.length, 12);
  assert.equal(first.body.messages.at(-1).text, "m30");
  assert.equal(first.body.older, true);
  assert.deepEqual(first.body.request, { id: "perm1", title: "bash", detail: "ls", answerable: true });
  assert.equal(first.body.chat.projectName, "Home");
  const older = await call("GET", `/api/watch/chats/chat1?before=${first.body.messages[0].seq}`);
  assert.equal(older.body.messages.at(-1).seq, first.body.messages[0].seq - 1);
  assert.equal(older.body.request, null);
  assert.equal((await call("GET", "/api/watch/chats/chat1?before=abc")).status, 400);
  const overview = await call("GET", "/api/watch/overview");
  assert.equal(overview.body.chats[0].id, "chat1");
  assert.deepEqual(overview.body.projects, [{ id: "p1", name: "Home" }]);
});

test("send: validates, queues, and scopes the key to account and chat", async () => {
  const { call, sent } = rig();
  const key = "abcdef12-key";
  assert.deepEqual((await call("POST", "/api/watch/chats/chat1/messages", { text: " hi ", key })).body, { ok: true });
  await call("POST", "/api/watch/chats/chat1/messages", { text: "hi", key }, { ctx: space("usr_b") });
  assert.equal(sent[0]!.input.delivery, "queue");
  assert.equal(sent[0]!.input.text, "hi");
  assert.equal(sent[0]!.input.clientOperationId, accountScopedClientOperationId(`watch.chat1.${key}`, "usr_a"));
  assert.notEqual(sent[0]!.input.clientOperationId, sent[1]!.input.clientOperationId);
  for (const bad of [{ text: "", key }, { text: "x".repeat(4001), key }, { text: "x", key: "short" }, { text: "x", key: "has space!!" }, { key }]) {
    assert.deepEqual((await call("POST", "/api/watch/chats/chat1/messages", bad)).body, { error: "invalid" });
  }
  assert.equal(sent.length, 2);
});

test("create: one chat per (person, key); a repeat returns the id and starts nothing twice", async () => {
  const { call, started } = rig();
  const key = "create-key-1";
  const body = { projectId: "p1", text: "build it", key };
  const [a, b] = await Promise.all([call("POST", "/api/watch/chats", body), call("POST", "/api/watch/chats", body)]);
  const c = await call("POST", "/api/watch/chats", body);
  assert.equal(a.body.id, sessionIdForCreateOperation(`watch.${key}`, space()));
  assert.deepEqual([b.body.id, c.body.id], [a.body.id, a.body.id]);
  assert.equal(started.filter((s) => s.id === a.body.id).length, 3, "start itself is the idempotent turn admission");
  assert.ok(started.every((s) => s.clientOperationId === accountScopedClientOperationId(`watch.${key}`, "usr_a")));
  const other = await call("POST", "/api/watch/chats", body, { ctx: space("usr_b") });
  assert.notEqual(other.body.id, a.body.id);
  assert.deepEqual((await call("POST", "/api/watch/chats", { ...body, projectId: "nope" })).body, { error: "not-found" });
  assert.equal((await call("POST", "/api/watch/chats", { ...body, key: "x" })).status, 400);
});

test("request reply: once and reject only", async () => {
  const { call, replies } = rig();
  assert.equal((await call("POST", "/api/watch/chats/chat1/request", { id: "perm1", reply: "once" })).status, 200);
  assert.equal((await call("POST", "/api/watch/chats/chat1/request", { id: "perm1", reply: "reject" })).status, 200);
  for (const reply of ["always", "ALWAYS", undefined, 1]) {
    assert.deepEqual((await call("POST", "/api/watch/chats/chat1/request", { id: "perm1", reply })).body, { error: "invalid" });
  }
  assert.deepEqual(replies, [["chat1", "perm1", "once"], ["chat1", "perm1", "reject"]]);
});

test("request reply: the watch may allow only what it was shown as answerable", async () => {
  const { call, replies } = rig();
  // High-risk: allowed on the phone only, but refusing it from the wrist is fine.
  assert.deepEqual(await call("POST", "/api/watch/chats/chat1/request", { id: "risky", reply: "once" }), { status: 409, body: { error: "conflict" } });
  // Not open (unknown, already resolved, or outside the page the watch read).
  assert.deepEqual(await call("POST", "/api/watch/chats/chat1/request", { id: "gone", reply: "once" }), { status: 409, body: { error: "conflict" } });
  assert.equal((await call("POST", "/api/watch/chats/chat1/request", { id: "risky", reply: "reject" })).status, 200);
  assert.deepEqual(replies, [["chat1", "risky", "reject"]]);
});

test("a denied capability stops the route before any work", async () => {
  const { call, sent } = rig();
  await assert.rejects(call("POST", "/api/watch/chats/chat1/messages", { text: "x", key: "abcdefgh" }, { deny: "core.sessions.message" }));
  assert.equal(sent.length, 0);
});

test("transcribe: success cleans up; missing service, no engine, failure and bad audio", async () => {
  const good = rig();
  const ok = await good.call("POST", "/api/watch/transcribe?language=uk", {}, { raw: Buffer.from(wav()), type: "audio/wav" });
  assert.deepEqual([ok.status, ok.body], [200, { text: "hello" }]);
  assert.deepEqual(good.cancelled, ["d1"]);

  const missing = rig({ dictation: null });
  const gone = await missing.call("POST", "/api/watch/transcribe", {}, { raw: Buffer.from(wav()), type: "audio/wav" });
  assert.deepEqual([gone.status, gone.body], [503, { error: "dictation-unavailable" }]);

  const noEngine = rig({ dictation: { capability: () => ({ available: false }), create: () => { throw new Error("no"); } } });
  assert.equal((await noEngine.call("POST", "/api/watch/transcribe", {}, { raw: Buffer.from(wav()), type: "audio/wav" })).status, 503);

  const failing = rig({ dictation: {
    capability: () => ({ available: true }), create: () => ({ id: "d9" }), push: async () => ({}),
    finalize: async () => { throw new Error("boom"); }, cancel: () => { failing.cancelled.push("d9"); },
  } });
  const failed = await failing.call("POST", "/api/watch/transcribe", {}, { raw: Buffer.from(wav()), type: "audio/wav" });
  assert.equal(failed.status, 503);
  assert.deepEqual(failing.cancelled, ["d9"]);

  for (const [raw, type] of [[Buffer.from(wav({ rate: 8000 })), "audio/wav"], [Buffer.from("junk"), "audio/wav"], [Buffer.from(wav()), "text/plain"], [Buffer.alloc(2 * 1024 * 1024 + 1), "audio/wav"]] as const) {
    const bad = await good.call("POST", "/api/watch/transcribe", {}, { raw, type });
    assert.deepEqual([bad.status, bad.body], [400, { error: "audio-invalid" }]);
  }
  assert.equal((await good.call("POST", "/api/watch/transcribe?language=%20x", {}, { raw: Buffer.from(wav()), type: "audio/wav" })).status, 400);
});
