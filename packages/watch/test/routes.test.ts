import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import type { RouteRequest, SaidQuery, SessionEvent, SpaceContext } from "@polyth/contracts";
import { conversationMessages } from "@polyth/session/conversation";
import { accountScopedClientOperationId, sessionIdForCreateOperation } from "@polyth/session/create-operation";
import registerPackage, { WATCH_REMOTE_ACCESS } from "../src/serverEntry.ts";
import { wav } from "./wav.ts";

const space = (userId = "usr_a"): SpaceContext =>
  ({ spaceId: "spc_1", spaceSlug: "s", userId, role: "member", deployment: "local-trusted", storageDir: "/x" }) as SpaceContext;

function rig(extra: { dictation?: object | null; services?: Record<string, object> } = {}) {
  const sent: Array<{ id: string; input: Record<string, unknown> }> = [];
  const started: Array<Record<string, unknown>> = [];
  const replies: unknown[][] = [];
  const known = new Map<string, Record<string, unknown> & { id: string; projectId: string }>();
  known.set("chat1", { id: "chat1", projectId: "p1", title: "One", status: "idle", createdAt: 1, updatedAt: 2 });
  const events: Array<{ id: string; sessionId: string; seq: number; time: number; type: string; data: Record<string, unknown>; v: number }> = Array.from({ length: 30 }, (_, i) => ({
    id: `e${i}`, sessionId: "chat1", seq: i + 1, time: i,
    type: i % 2 ? "assistant/message" : "user/message", data: { text: `m${i + 1}`, ...(i % 2 ? { partId: `p${i + 1}` } : {}) }, v: 1,
  }));
  events.push({ id: "r", sessionId: "chat1", seq: 31, time: 31, type: "permission/requested", data: { requestId: "perm1", tool: "bash", patterns: ["ls"] }, v: 1 });
  events.push({ id: "h", sessionId: "chat1", seq: 32, time: 32, type: "permission/requested", data: { requestId: "risky", tool: "bash", preview: { title: "bash", risk: "high" } }, v: 1 });
  const missing = () => Object.assign(new Error("nope"), { code: "not-found" });
  const calls: unknown[][] = [];
  const note = (name: string) => async (...args: unknown[]) => { calls.push([name, ...args]); };
  const sessions = {
    async said({ sessionIds, limit = 200, before }: SaidQuery) {
      const rows = conversationMessages(events.filter((e) => sessionIds.includes(e.sessionId)) as unknown as SessionEvent[])
        .filter((m) => m.finalized && (!before || m.eventSeq < before.seq))
        .map((m) => ({ id: m.id, sessionId: sessionIds[0]!, seq: m.eventSeq, role: m.role, text: m.text, time: m.time }));
      const messages = rows.slice(-limit);
      const first = messages[0];
      return { messages, before: rows.length > messages.length && first ? { time: first.time, sessionId: first.sessionId, seq: first.seq } : null };
    },
    replyQuestion: note("replyQuestion"), abort: note("abort"), continuePaused: note("continuePaused"), archive: note("archive"), markRead: note("markRead"),
    async queueList() { return [{ id: "w1", text: "raw", displayText: "later" }, { id: "w2", text: "hidden", hiddenUserMessage: true }]; },
    async snapshot(id: string) { const s = known.get(id); if (!s) throw missing(); return s; },
    async events(id: string, after?: number, page?: { limit?: number; beforeSeq?: number }) {
      if (!known.has(id)) throw missing();
      const below = events.filter((e) => e.sessionId === id && e.seq > (after ?? 0) && (!page?.beforeSeq || e.seq < page.beforeSeq));
      return page?.limit ? below.slice(-page.limit) : below;
    },
    async send(id: string, input: Record<string, unknown>) { sent.push({ id, input }); return {}; },
    async replyPermission(...args: unknown[]) { replies.push(args); },
    async start(input: Record<string, unknown>) {
      started.push(input);
      known.set(input.id as string, { id: input.id as string, projectId: input.projectId as string, title: "", status: "idle", createdAt: 1, updatedAt: 1 });
      return { id: input.id };
    },
    async summaries(query: { attentionOnly?: boolean; pinned?: boolean }) {
      const rows = [...known.values()].filter((row) => !query.pinned || row.pinned);
      return { sessions: rows, complete: true, revision: 1 };
    },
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
    services: { get: ({ id }: { id: string }) => {
      const name = id.replace("polyth.service.", "");
      return name === "dictation" ? dictation ?? undefined : extra.services?.[name];
    } },
  };
  const pkg = registerPackage(host as never);
  const call = async (method: string, path: string, body: unknown = {}, o: { raw?: Buffer; type?: string; ctx?: SpaceContext; deny?: string; res?: EventEmitter } = {}) => {
    let status = 0; let payload: unknown;
    const res = o.res ?? new EventEmitter();
    const url = new URL(`http://x${path}`);
    const req = Object.assign(Readable.from(o.raw ? [o.raw] : []), { headers: { "content-type": o.type ?? "application/json", ...(o.raw ? { "content-length": String(o.raw.length) } : {}) } });
    const rc = {
      req, res, url, path: url.pathname, method, space: o.ctx ?? space(),
      requireCapability: (c: string) => { if (c === o.deny) throw Object.assign(new Error("denied"), { code: "forbidden" }); },
      body: async () => body, json: (c: number, v: unknown) => { status = c; payload = v; },
    } as unknown as RouteRequest;
    assert.equal(await pkg.routes!(rc), true);
    return { status, body: payload as Record<string, any> };
  };
  const say = (type: string, data: Record<string, unknown>, sessionId = "chat1") =>
    events.push({ id: `n${events.length}`, sessionId, seq: events.length + 1, time: events.length + 1, type, data, v: 1 });
  return { call, sent, started, replies, cancelled, calls, known, events, say };
}

test("every rule is exact, mutating for POST, bounded and asks for the capability of what it does", () => {
  const rules = WATCH_REMOTE_ACCESS.http;
  assert.deepEqual(rules.map((rule) => `${rule.methods.join()} ${rule.path.replace("/api/watch/", "")} ${rule.capability}`), [
    "GET overview core.sessions.read",
    "GET chats/:id core.sessions.read",
    "GET chats/:id/messages/:item core.sessions.read",
    "POST chats/:id/messages core.sessions.message",
    "POST chats core.sessions.create",
    "POST chats/:id/request core.requests.respond",
    "POST chats/:id/question core.requests.respond",
    "POST chats/:id/stop core.sessions.control",
    "POST chats/:id/continue core.sessions.control",
    "POST chats/:id/read core.sessions.read",
    "POST chats/:id/archive core.sessions.control",
    "GET agents/:id watch.agents",
    "GET agents/:id/reports/:item watch.agents",
    "POST agents/:id/say watch.agents",
    "POST agents/:id/stop watch.agents",
    "POST agents/:id/enabled watch.agents",
    "POST agents/:id/settle watch.agents",
    "POST agents/:id/seen watch.agents",
    "GET coach watch.coach",
    "POST coach/say watch.coach",
    "POST coach/act watch.coach",
    "POST coach/mark watch.coach",
    "POST transcribe dictation.use",
  ]);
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
  const { seen, ...request } = first.body.request;
  assert.deepEqual(request, { id: "perm1", kind: "permission", chatId: "chat1", at: 31, title: "bash", detail: "ls", answerable: true, allow: "tap" });
  assert.match(seen, /^[0-9a-f]{16}$/);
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

test("the next app's chat page: blocks, order, requests, queue, and only what is new", async () => {
  const { call, say, known } = rig();
  known.get("chat1")!.status = "working";
  known.get("chat1")!.lastTurnAt = 30;
  const first = (await call("GET", "/api/watch/chats/chat1?v=2")).body;
  assert.equal(first.messages.length, 12);
  assert.deepEqual(first.order, first.messages.map((message: { id: string }) => message.id));
  assert.deepEqual(first.messages.at(-1).blocks, [{ k: "p", t: "m30" }]);
  assert.deepEqual(first.requests.map((request: { id: string; allow: string }) => [request.id, request.allow]), [["perm1", "tap"], ["risky", "confirm"]]);
  assert.equal(first.activity, undefined, "a request says more than what the agent does");
  assert.deepEqual(first.queued, [{ id: "w1", text: "later" }]);

  assert.deepEqual((await call("GET", `/api/watch/chats/chat1?v=2&since=30&tag=${first.tag}`)).body, { same: true, tag: first.tag });
  say("permission/resolved", { requestId: "perm1" });
  say("permission/resolved", { requestId: "risky" });
  say("turn/started", { turnId: "t" });
  say("assistant/chunk", { partId: "live1", text: "Working **on** it" });
  const next = (await call("GET", `/api/watch/chats/chat1?v=2&since=30&tag=${first.tag}`)).body;
  assert.notEqual(next.tag, first.tag);
  assert.deepEqual(next.requests, []);
  assert.deepEqual(next.activity, { kind: "writing", since: 30 });
  assert.deepEqual(next.messages.map((message: { id: string; live: boolean }) => [message.id, message.live]), [["live1", true]]);
  assert.equal(next.order.length, 13, "older messages are named, not repeated");
  say("assistant/message", { partId: "live1", text: "Working **on** it. Done." });
  known.get("chat1")!.status = "idle";
  const done = (await call("GET", `/api/watch/chats/chat1?v=2&since=30&tag=${next.tag}`)).body;
  assert.deepEqual(done.messages.map((message: { id: string; live?: boolean }) => [message.id, message.live]), [["live1", undefined]]);
  assert.equal(done.activity, undefined);
});

test("the next app's chat page offers ready replies and a fresh suggestion once the agent is done", async () => {
  const { call, say, known } = rig();
  say("permission/resolved", { requestId: "perm1" });
  say("permission/resolved", { requestId: "risky" });
  say("assistant/message", { partId: "c", text: "Pick:\n\n```ui\nchoice Ship it?\n- Yes\n- Not yet\n```" });
  known.get("chat1")!.assist = { recap: "r", suggestion: "Run the tests", atSeq: 99, generatedAt: 1 };
  const page = (await call("GET", "/api/watch/chats/chat1?v=2")).body;
  assert.deepEqual(page.replies.options.map((option: { send: string }) => option.send), ["Ship it? — Yes", "Ship it? — Not yet"]);
  assert.equal(page.suggestion, "Run the tests");
  known.get("chat1")!.assist = { recap: "r", suggestion: "Stale", atSeq: 3, generatedAt: 1 };
  assert.equal((await call("GET", "/api/watch/chats/chat1?v=2")).body.suggestion, undefined);
});

test("one whole message, and nothing hidden or foreign", async () => {
  const { call, say } = rig();
  say("assistant/message", { partId: "long", text: Array.from({ length: 40 }, (_, i) => `${i} ${"y".repeat(500)}`).join("\n\n") });
  say("user/message", { text: "secret prompt", hiddenUserMessage: true });
  const first = (await call("GET", "/api/watch/chats/chat1/messages/33")).body;
  assert.equal(first.role, "assistant");
  const second = (await call("GET", `/api/watch/chats/chat1/messages/33?from=${first.next}`)).body;
  assert.ok(second.blocks[0].t.startsWith(`${first.next} `));
  for (const seq of ["34", "31", "999"]) assert.equal((await call("GET", `/api/watch/chats/chat1/messages/${seq}`)).status, 404, seq);
  assert.equal((await call("GET", "/api/watch/chats/other/messages/33")).status, 404);
  assert.equal((await call("GET", "/api/watch/chats/chat1/messages/x1")).status, 400);
});

test("a held request answers when something happened, says 'same' when nothing did, and ends with its client", async () => {
  const waiting: Array<() => void> = [];
  const waits = {
    event: (_id: string, ms: number, signal: AbortSignal) => new Promise<void>((done) => {
      const timer = setTimeout(done, ms);
      const end = () => { clearTimeout(timer); done(); };
      waiting.push(end); signal.addEventListener("abort", end, { once: true });
    }),
    projection: async () => {},
  };
  const { call, say } = rig({ services: { "session.waits": waits } });
  const listening = async () => {
    for (let tries = 0; !waiting.length; tries++) { assert.ok(tries < 200, "the request never waited"); await new Promise((done) => setTimeout(done, 5)); }
  };
  const { tag } = (await call("GET", "/api/watch/chats/chat1?v=2")).body;
  const held = call("GET", `/api/watch/chats/chat1?v=2&since=30&tag=${tag}&wait=20000`);
  await listening();
  say("user/message", { text: "news" });
  waiting.pop()!();
  const woken = (await held).body;
  assert.deepEqual(woken.messages.map((message: { text: string }) => message.text), ["news"]);
  assert.deepEqual((await call("GET", `/api/watch/chats/chat1?v=2&tag=${woken.tag}&wait=30`)).body, { same: true, tag: woken.tag });

  const res = new EventEmitter();
  waiting.length = 0;
  const left = call("GET", `/api/watch/chats/chat1?v=2&tag=${woken.tag}&wait=20000`, {}, { res });
  await listening();
  res.emit("close");
  assert.equal((await left).body.same, true);
  assert.equal(res.listenerCount("close"), 0);
  assert.equal((await call("GET", "/api/watch/chats/chat1?v=2&wait=soon")).status, 400);
});

test("a risky request is allowed only with the proof of what was on the screen", async () => {
  const { call, replies } = rig();
  const risky = (await call("GET", "/api/watch/chats/chat1?v=2")).body.requests[1];
  assert.equal((await call("POST", "/api/watch/chats/chat1/request", { id: "risky", reply: "once", seen: "0000000000000000" })).status, 409);
  assert.equal((await call("POST", "/api/watch/chats/chat1/request", { id: "risky", reply: "once", seen: risky.seen })).status, 200);
  assert.deepEqual(replies, [["chat1", "risky", "once"]]);
});

test("a question is answered as asked, or put aside", async () => {
  const { call, say, calls } = rig();
  say("question/asked", { requestId: "q", questions: [{ id: "colour", prompt: "Which?", options: ["Red", "Blue"] }] });
  say("question/asked", { requestId: "kid", questions: [{ prompt: "Child?", options: ["Yes"] }], sourceSessionId: "child" });
  assert.deepEqual((await call("POST", "/api/watch/chats/chat1/question", { id: "q", answers: { colour: "Blue" } })).body, { ok: true });
  assert.deepEqual((await call("POST", "/api/watch/chats/chat1/question", { id: "kid", answers: { q1: "Yes" } })).body, { ok: true });
  assert.deepEqual((await call("POST", "/api/watch/chats/chat1/question", { id: "q", dismiss: true })).body, { ok: true });
  for (const answers of [{}, { other: "x" }, { colour: ["Red"] }, undefined]) {
    assert.deepEqual((await call("POST", "/api/watch/chats/chat1/question", { id: "q", answers })).body, { error: "invalid" });
  }
  assert.deepEqual((await call("POST", "/api/watch/chats/chat1/question", { id: "gone", answers: { colour: "Red" } })).body, { error: "conflict" });
  assert.deepEqual(calls, [
    ["replyQuestion", "chat1", "q", { colour: "Blue" }], ["replyQuestion", "child", "kid", { q1: "Yes" }],
    ["replyQuestion", "chat1", "q", { __reject: true }],
  ]);
});

test("stop, continue, read and archive go to the same calls the web makes", async () => {
  const { call, calls } = rig();
  await call("POST", "/api/watch/chats/chat1/stop");
  await call("POST", "/api/watch/chats/chat1/continue");
  await call("POST", "/api/watch/chats/chat1/read", { seq: 30 });
  await call("POST", "/api/watch/chats/chat1/archive");
  assert.equal((await call("POST", "/api/watch/chats/chat1/read", { seq: 0 })).status, 400);
  assert.deepEqual(calls, [
    ["abort", "chat1", { source: "watch" }], ["continuePaused", "chat1", { source: "watch" }], ["markRead", "chat1", 30], ["archive", "chat1"],
  ]);
});

const agent = {
  id: "ag1", projectId: "p1", name: "Scout", icon: "search", color: "blue", description: "Reads the news", phase: "needs-you", unread: 1, headline: "Found two", at: 50,
  waiting: [{ kind: "question", requestId: "aq", sessionId: "run1", title: "Which?", since: 45 }],
  needs: [{ runId: "r1", index: 0, text: "Send it?", kind: "decision" }, { runId: "r1", index: 1, text: "Just so you know" }],
};
const day = {
  projectId: "pc", name: "Coach", sessionId: "coach1", date: "2026-12-28", ring: { done: 1, total: 3 }, overdue: 0,
  today: [{ kind: "task", id: "t0", title: "Held", done: false, held: true }, { kind: "practice", id: "t1", title: "Walk", at: 70, done: false }],
  cards: [{ id: "c1", title: "Morning", body: "How was the night?", at: 60, actions: [{ id: "good", title: "Good" }] }, { id: "c2", title: "Old", body: "x", at: 1, actions: [], answered: "Yes" }],
};

function companions() {
  const said: unknown[][] = [];
  const note = (name: string, answer?: unknown) => async (ctx: SpaceContext, ...args: unknown[]) => { said.push([name, ctx.userId, ...args]); return answer; };
  const feed = [{ runId: "r1", at: 50, status: "ok", said: ["go"], headline: "Found two", text: `# Found two\n\n${"word ".repeat(600)}`, needs: agent.needs }];
  return {
    said,
    services: {
      "agents.companion": {
        list: note("list", [agent]),
        page: async (ctx: SpaceContext, id: string, opts: object) => { said.push(["page", ctx.userId, id, opts]); return id === "ag1" ? { agent, feed, older: false, queued: [{ id: "m1", text: "later" }] } : undefined; },
        say: note("say"), stop: note("stop", 1), setEnabled: note("setEnabled"), seen: note("seen"),
        settle: async (ctx: SpaceContext, id: string, input: { answer?: string }, allow: (change: unknown) => Promise<unknown>) => {
          said.push(["settle", ctx.userId, id, input]);
          if (input.answer) await allow("what it asked for");
        },
      },
      "server.settings-tree": { allow: async (rc: { space: SpaceContext }, change: unknown) => { said.push(["allow", rc.space.userId, change]); } },
      "personal-coach.companion": {
        glance: note("glance", day), say: note("coachSay", { sessionId: "coach1" }), act: note("act", { status: "done", message: "Noted" }), mark: note("mark"),
      },
    },
  };
}

test("home: chats with their last words, what needs the person, agents and the coach's day", async () => {
  const { services } = companions();
  const { call, known, say } = rig({ services });
  Object.assign(known.get("chat1")!, { attention: { permissions: 2, questions: 0, unread: 0 } });
  known.set("run1", { id: "run1", projectId: "p1", title: "Scout run", status: "waiting", origin: { source: "agents", wake: "schedule", label: "Scout" }, createdAt: 1, updatedAt: 90 });
  say("question/asked", { requestId: "aq", questions: [{ prompt: "Which?", options: ["A"] }] }, "run1");
  const { now, ...home } = (await call("GET", "/api/watch/overview?v=2")).body;
  assert.ok(Math.abs(now - Date.now()) < 5000);
  assert.deepEqual(home.can, { message: true, create: true, respond: true, control: true, dictate: true });
  assert.deepEqual(home.chats.map((chat: { id: string; preview: string }) => [chat.id, chat.preview]), [["chat1", "m30"]], "an agent's run lives on its agent");
  assert.deepEqual(home.needs.map((need: Record<string, any>) => [need.from, need.name, need.request?.id ?? need.need?.text ?? need.card?.id]), [
    ["coach", "Coach", "c1"], ["agent", "Scout", "Send it?"], ["agent", "Scout", "aq"], ["chat", "One", "risky"], ["chat", "One", "perm1"],
  ]);
  assert.deepEqual(home.agents, [{ id: "ag1", name: "Scout", icon: "search", color: "blue", phase: "needs-you", unread: 1, asks: 3, headline: "Found two", at: 50 }]);
  assert.deepEqual(home.coach, { name: "Coach", sessionId: "coach1", ring: { done: 1, total: 3 }, next: { kind: "practice", id: "t1", title: "Walk", at: 70 }, cards: 1 });
  assert.deepEqual((await call("GET", `/api/watch/overview?v=2&tag=${home.tag}`)).body, { same: true, tag: home.tag });

  // A device without those capabilities gets no trace of either.
  const plain = (await call("GET", "/api/watch/overview?v=2", {}, { deny: "watch.agents" })).body;
  assert.equal(plain.agents, undefined);
  assert.ok(plain.chats.some((chat: { id: string }) => chat.id === "run1"), "its runs are then listed among the chats");
  assert.equal((await call("GET", "/api/watch/overview?v=2", {}, { deny: "watch.coach" })).body.coach, undefined);
  await assert.rejects(call("GET", "/api/watch/agents/ag1", {}, { deny: "watch.agents" }));
  await assert.rejects(call("GET", "/api/watch/coach", {}, { deny: "watch.coach" }));
});

test("home survives an agents or coach package that fails", async () => {
  const broken = async () => { throw new Error("boom"); };
  const { call } = rig({ services: { "agents.companion": { list: broken }, "personal-coach.companion": { glance: broken } } });
  const error = console.error; console.error = () => {};
  try {
    const home = (await call("GET", "/api/watch/overview?v=2")).body;
    assert.deepEqual([home.chats.length, home.agents, home.coach], [1, undefined, undefined]);
  } finally { console.error = error; }
});

test("an agent's page and what the person tells it", async () => {
  const { services, said } = companions();
  const { call, known, say } = rig({ services });
  known.set("run1", { id: "run1", projectId: "p1", title: "Scout run", status: "waiting", createdAt: 1, updatedAt: 90 });
  say("question/asked", { requestId: "aq", questions: [{ prompt: "Which?", options: ["A"] }] }, "run1");
  const page = (await call("GET", "/api/watch/agents/ag1")).body;
  assert.deepEqual([page.agent.name, page.agent.description, page.requests.map((r: { id: string; chatId: string }) => [r.id, r.chatId])], ["Scout", "Reads the news", [["aq", "run1"]]]);
  assert.deepEqual([page.feed[0].blocks[0], page.feed[0].cut, page.feed[0].text], [{ k: "h", t: "Found two" }, true, undefined]);
  assert.deepEqual(page.queued, [{ id: "m1", text: "later" }]);
  const report = (await call("GET", "/api/watch/agents/ag1/reports/r1")).body;
  assert.equal(report.blocks[1].t.length, "word ".repeat(600).trim().length);
  assert.equal((await call("GET", "/api/watch/agents/ag1/reports/r9")).status, 404);
  assert.equal((await call("GET", "/api/watch/agents/nope")).status, 404);
  said.length = 0;
  const key = "abcdef12-key";
  await call("POST", "/api/watch/agents/ag1/say", { text: " go on ", key });
  await call("POST", "/api/watch/agents/ag1/say", { key });
  assert.deepEqual((await call("POST", "/api/watch/agents/ag1/stop")).body, { ok: true, stopped: 1 });
  await call("POST", "/api/watch/agents/ag1/enabled", { on: false });
  await call("POST", "/api/watch/agents/ag1/settle", { runId: "r1", index: 0, answer: "yes", key });
  await call("POST", "/api/watch/agents/ag1/settle", { runId: "r1", index: 1, options: ["A"], text: "and more", key });
  await call("POST", "/api/watch/agents/ag1/seen");
  assert.deepEqual(said, [
    ["say", "usr_a", "ag1", { text: "go on", clientId: key }], ["say", "usr_a", "ag1", { clientId: key }], ["stop", "usr_a", "ag1"], ["setEnabled", "usr_a", "ag1", false],
    ["settle", "usr_a", "ag1", { runId: "r1", index: 0, clientId: key, answer: "yes" }], ["allow", "usr_a", "what it asked for"],
    ["settle", "usr_a", "ag1", { runId: "r1", index: 1, clientId: key, options: ["A"], text: "and more" }], ["seen", "usr_a", "ag1"],
  ]);
  for (const [path, body] of [["say", { text: "x" }], ["enabled", { on: "yes" }], ["settle", { runId: "r1", index: -1, key }], ["settle", { runId: "r1", index: 0, answer: "maybe", key }]] as const) {
    assert.equal((await call("POST", `/api/watch/agents/ag1/${path}`, body)).status, 400, path);
  }
  assert.equal((await rig().call("GET", "/api/watch/agents/ag1")).status, 404, "a server without the agents package");
});

test("the coach's day, a word to the coach, a card's button and a done item", async () => {
  const { services, said } = companions();
  const { call } = rig({ services });
  const { day: shown, tag } = (await call("GET", "/api/watch/coach")).body;
  assert.deepEqual(shown, day);
  assert.deepEqual((await call("GET", `/api/watch/coach?tag=${tag}`)).body, { same: true, tag });
  said.length = 0;
  const key = "abcdef12-key";
  assert.deepEqual((await call("POST", "/api/watch/coach/say", { text: "hi", key, timeZone: "Europe/Kyiv" })).body, { id: "coach1" });
  assert.deepEqual((await call("POST", "/api/watch/coach/act", { card: "c1", action: "good" })).body, { status: "done", message: "Noted" });
  assert.deepEqual((await call("POST", "/api/watch/coach/mark", { kind: "task", id: "t1", done: true })).body, { ok: true });
  assert.deepEqual(said, [
    ["coachSay", "usr_a", { text: "hi", clientId: key, timeZone: "Europe/Kyiv" }], ["act", "usr_a", { cardId: "c1", actionId: "good" }], ["mark", "usr_a", { kind: "task", id: "t1", done: true }],
  ]);
  assert.equal((await call("POST", "/api/watch/coach/mark", { kind: "goal", id: "t1", done: true })).status, 400);
  assert.equal((await rig().call("GET", "/api/watch/coach")).status, 404, "a server without a coach");
});
