import test from "node:test";
import assert from "node:assert/strict";
import type { Project, SessionEvent, SessionProjection } from "@polyth/contracts";
import { activityOf, chatRow, chatState, fitAnswer, liveMessage, shownMessage, watchMessage, wholeMessage } from "../src/chat.ts";
import { buildOverview, cardRequest } from "../src/overview.ts";
import { checkedAnswers, mayAllow, openRequests, questionItems } from "../src/requests.ts";
import { parseWatchWav } from "../src/wav.ts";
import { wav } from "./wav.ts";

let n = 0;
const event = (type: string, data: object, seq = ++n): SessionEvent =>
  ({ id: `e${seq}`, sessionId: "s", seq, time: seq, type, data, v: 1 }) as SessionEvent;
const session = (extra: Partial<SessionProjection>): SessionProjection =>
  ({ id: "s1", projectId: "p1", title: "T", status: "idle", createdAt: 1, updatedAt: 5, ...extra }) as SessionProjection;

test("state: attention beats working, failed is error, the rest idle", () => {
  assert.equal(chatState({ status: "working", attention: { permissions: 1, questions: 0, unread: 0 } }), "attention");
  assert.equal(chatState({ status: "idle", attention: { permissions: 0, questions: 1, unread: 0 } }), "attention");
  assert.equal(chatState({ status: "waiting" }), "attention");
  assert.equal(chatState({ status: "working" }), "working");
  assert.equal(chatState({ status: "reconciling" }), "working");
  assert.equal(chatState({ status: "failed" }), "error");
  assert.equal(chatState({ status: "finished" }), "idle");
  assert.equal(chatState({ status: "idle" }), "idle");
});

test("a stored message shows what the timeline shows, never what it hides", () => {
  for (const hidden of [
    event("user/message", { text: "hidden", hiddenUserMessage: true }), event("user/message", { text: "auto", autoResume: true }),
    event("assistant/message", { text: "  " }), event("user/message", { text: "whole prompt", displayText: "" }), event("tool/call", { text: "x" }),
  ]) assert.equal(shownMessage(hidden), undefined);
  // A package may send the model more than the person said (the coach's state).
  assert.equal(shownMessage(event("user/message", { text: "<coach-state>{}</coach-state>\nhi", displayText: "hi" }))!.text, "hi");
  assert.equal(shownMessage(event("person/message", { text: "from a person" }))!.role, "user");
  assert.equal(shownMessage(event("assistant/message", { text: "ok", partId: "p7" }))!.id, "p7");
});

test("a message: plain and cut for the first app, blocks for the next one", () => {
  const long = { id: "a", seq: 3, role: "assistant" as const, text: "é".repeat(1500), time: 9 };
  assert.deepEqual(watchMessage(long, false), { seq: 3, role: "assistant", text: "é".repeat(1200), truncated: true });
  const rich = watchMessage(long, true);
  assert.deepEqual([rich.id, rich.at, rich.text, rich.truncated, rich.blocks!.length], ["a", 9, undefined, true, 1]);
  assert.deepEqual(watchMessage({ ...long, text: "**Done**\n\n- one" }, true), {
    id: "a", seq: 3, role: "assistant", at: 9, blocks: [{ k: "p", t: "**Done**" }, { k: "li", t: "one", d: 1 }],
  });
  assert.equal(watchMessage({ ...long, role: "user", text: "ok" }, true).text, "ok");
  // A growing answer keeps its newest words.
  const live = watchMessage({ ...long, live: true, text: `${"old words ".repeat(300)}\nthe newest line` }, true);
  assert.equal(live.blocks!.at(-1)!.t, "the newest line");
  assert.equal(live.live, true);
});

test("the whole message comes in pages that end between blocks", () => {
  const text = Array.from({ length: 30 }, (_, i) => `${i} ${"x".repeat(600)}`).join("\n\n");
  const first = wholeMessage(text, 0);
  assert.ok(first.next! > 1 && first.next === first.blocks.length);
  const read = [...first.blocks];
  for (let from: number | undefined = first.next; from !== undefined;) { const page = wholeMessage(text, from); read.push(...page.blocks); from = page.next; }
  assert.equal(read.length, 30);
  assert.deepEqual(wholeMessage("short", 0), { blocks: [{ k: "p", t: "short" }] });
});

test("what the agent does now: the newest call still running, else thinking or writing", () => {
  const start = event("turn/started", { turnId: "t" });
  const a = event("tool/started", { callId: "a", tool: "mcp__files__read_file", input: { path: "src/a.ts" } });
  const b = event("tool/started", { callId: "b", tool: "Bash", input: { command: "npm test", description: "Run the tests" } });
  const done = event("tool/result", { callId: "b", tool: "Bash", output: "" });
  assert.deepEqual(activityOf([start], 5), { kind: "starting", since: 5 });
  assert.deepEqual(activityOf([start, a, b]), { kind: "tool", tool: "Bash", text: "Run the tests" });
  assert.deepEqual(activityOf([start, a, b, done]), { kind: "tool", tool: "read file", text: "src/a.ts" });
  assert.deepEqual(activityOf([start, b, done]), { kind: "thinking" });
  assert.deepEqual(activityOf([start, event("assistant/chunk", { partId: "p", text: "Hel" })]), { kind: "writing" });
  assert.deepEqual(activityOf([start, event("assistant/reasoning-chunk", { partId: "r", text: "hm" })]), { kind: "thinking" });
});

test("an answer being written is live; a finished one is not", () => {
  const chunks = [event("assistant/chunk", { partId: "p", text: "Hel" }), event("assistant/chunk", { partId: "p", text: "lo" })];
  const live = liveMessage(chunks)!;
  assert.deepEqual([live.id, live.text, live.live], ["p", "Hello", true]);
  assert.equal(liveMessage([...chunks, event("assistant/message", { partId: "p", text: "Hello" })]), undefined);
});

test("a chat row: last words, unread, pin, pause and since when it works", () => {
  const row = chatRow(session({
    status: "working", lastTurnAt: 40, pinned: { position: 1 }, paused: { at: 1, stopSeq: 1 }, attention: { questions: 0, permissions: 0, unread: 2 },
  }), "Home", { role: "user", text: "**Ship** it\nnow" });
  assert.deepEqual(row, {
    id: "s1", title: "T", projectName: "Home", state: "working", updatedAt: 40, preview: "Ship it now", mine: true,
    unread: 2, pinned: true, paused: true, since: 40,
  });
  assert.equal(chatRow(session({ assist: { recap: "Fixed the build", atSeq: 1, generatedAt: 1 } })).preview, "Fixed the build");
});

test("the 48 KiB cap drops the oldest messages and sets older", () => {
  const messages = Array.from({ length: 12 }, (_, i) => ({ seq: i, role: "user" as const, text: "😀".repeat(1200) }));
  const answer = fitAnswer({ messages, older: false });
  assert.ok(Buffer.byteLength(JSON.stringify(answer)) <= 48 * 1024);
  assert.equal(answer.older, true);
  assert.ok(answer.messages.length < 12 && answer.messages.length > 0);
  assert.equal(answer.messages.at(-1)!.seq, 11);
});

const requests = (events: SessionEvent[]) => [...openRequests("s", events).values()].map((open) => open.request);

test("open requests: oldest first; resolved, expired, answered and let-out ones close", () => {
  const events = [
    event("permission/requested", { requestId: "a", tool: "bash", patterns: ["rm -rf x"] }),
    event("permission/requested", { requestId: "b", preview: { title: "Edit file", lines: ["a.ts", "b.ts"], risk: "low" } }),
    event("question/asked", { requestId: "q", questions: [{ prompt: "Which one?", options: ["One", "Two"] }] }),
    event("secret/requested", { requestId: "k", handle: "npm", label: "npm token", purpose: "to publish" }),
  ];
  const [a, b, q, k] = requests(events);
  assert.deepEqual([a!.id, a!.kind, a!.title, a!.detail, a!.allow, a!.answerable, a!.chatId], ["a", "permission", "bash", "rm -rf x", "tap", true, "s"]);
  assert.deepEqual([b!.title, b!.detail, b!.risk], ["Edit file", "a.ts\nb.ts", "low"]);
  assert.deepEqual([q!.title, q!.answerable, q!.allow], ["Which one?", false, undefined]);
  assert.deepEqual(q!.questions, [{
    id: "q1", text: "Which one?", kind: "single", required: true, other: true,
    options: [{ value: "One", label: "One" }, { value: "Two", label: "Two" }],
  }]);
  assert.deepEqual([k!.title, k!.detail, k!.elsewhere], ["npm token", "to publish", "secret"]);
  assert.deepEqual(requests([...events, event("permission/resolved", { requestId: "a" }), event("permission/expired", { requestId: "b" }),
    event("question/answered", { requestId: "q" }), event("secret/resolved", { requestId: "k" })]), []);
  assert.deepEqual(requests([events[0]!, event("permission/held", { requestId: "a", until: 5 })]), []);
  assert.equal(requests([events[0]!, event("permission/held", { requestId: "a", until: 5 }), event("permission/hold-cancelled", { requestId: "a" })]).length, 1);
});

test("Allow: at once for a plain request, with proof for a risky one, never for what the wrist cannot show whole", () => {
  const one = (data: object) => requests([event("permission/requested", { requestId: "x", tool: "x", patterns: ["ls"], ...data })])[0]!;
  const plain = one({});
  assert.ok(mayAllow(plain, undefined) && mayAllow(plain, plain.seen) && !mayAllow(plain, "stale"));
  for (const risky of [one({ manual: true }), one({ preview: { title: "x", risk: "high", reasons: ["deletes"] } })]) {
    assert.equal(risky.allow, "confirm");
    assert.equal(risky.answerable, false, "the first watch app shows no Allow");
    assert.ok(!mayAllow(risky, undefined) && !mayAllow(risky, "guess") && mayAllow(risky, risky.seen));
  }
  assert.notEqual(one({ patterns: ["ls -a"] }).seen, plain.seen);
  for (const [data, why] of [
    [{ outgoing: { undo: "none" }, manual: true }, "outgoing"], [{ allowedScopes: ["session"] }, "scope"], [{ patterns: ["y".repeat(1600)] }, "long"],
  ] as const) {
    const request = one(data);
    assert.deepEqual([request.allow, request.seen, request.elsewhere], [undefined, undefined, why]);
    assert.ok(!mayAllow(request, undefined) && !mayAllow(request, request.seen));
  }
  assert.ok(one({ patterns: ["y".repeat(1600)] }).detail!.endsWith("…"));
  assert.ok(!mayAllow(undefined, undefined));
});

test("a subagent's request is answered in the subagent's own chat", () => {
  assert.equal(requests([event("permission/requested", { requestId: "c", tool: "bash", sourceSessionId: "child" })])[0]!.chatId, "child");
});

test("answers are held against the open questions", () => {
  const items = questionItems({ questions: [
    { id: "one", prompt: "One?", options: ["a", "b"] }, { id: "many", prompt: "Many?", multiple: true, options: ["x", "y"], required: false },
    { id: "free", prompt: "Say", required: false },
  ] });
  assert.deepEqual(checkedAnswers(items, { one: "a", many: ["x", "x", "y", ""], free: "words" }), { one: "a", many: ["x", "y"], free: "words" });
  assert.deepEqual(checkedAnswers(items, { one: "my own" }), { one: "my own" });
  for (const bad of [{}, { one: "" }, { one: ["a"] }, { one: "a", many: "x" }, { one: "a", many: ["x", "own", "another"] }, { one: "a", extra: "1" }, { one: 5 }, "a", null, [1]]) {
    assert.throws(() => checkedAnswers(items, bad), { code: "invalid" }, JSON.stringify(bad));
  }
  const closed = questionItems({ questions: [{ id: "one", prompt: "One?", options: ["a", "b"], allowOther: false }] });
  assert.throws(() => checkedAnswers(closed, { one: "my own" }), { code: "invalid" });
});

test("a question too big for the wrist is left for a bigger screen", () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ prompt: `Q${i}` }));
  const [request] = requests([event("question/asked", { requestId: "q", questions: many })]);
  assert.deepEqual([request!.questions, request!.elsewhere], [undefined, "long"]);
});

test("a home card with a cut request offers no approval", () => {
  const [short, long] = requests([
    event("permission/requested", { requestId: "s", tool: "bash", patterns: ["ls"] }),
    event("permission/requested", { requestId: "l", tool: "bash", patterns: ["z".repeat(600)] }),
  ]);
  assert.equal(cardRequest(short!), short);
  assert.deepEqual([cardRequest(long!).allow, cardRequest(long!).seen, cardRequest(long!).answerable], [undefined, undefined, false]);
});

test("overview: top-level non-archived, newest 30, projects named, capped", () => {
  const sessions = [
    ...Array.from({ length: 40 }, (_, i) => session({ id: `s${i}`, updatedAt: i })),
    session({ id: "child", parentId: "s1", updatedAt: 999 }),
    session({ id: "gone", status: "archived", updatedAt: 998 }),
    session({ id: "mine-gone", archivedForMe: true, updatedAt: 997 }),
  ];
  const projects = [{ id: "p1", name: "Home", path: "/x" }, { id: "pp", name: "Room", path: "/y", people: true }] as Project[];
  const view = buildOverview(sessions, projects);
  assert.equal(view.chats.length, 30);
  assert.equal(view.chats[0]!.id, "s39");
  assert.equal(view.chats[0]!.projectName, "Home");
  assert.deepEqual(view.projects, [{ id: "p1", name: "Home" }]);
  // A fork keeps its parent but is a chat of its own; an agent's run is listed
  // among the chats only while the agents have no place of their own.
  const run = session({ id: "run", updatedAt: 996, origin: { source: "agents", wake: "schedule", label: "Scout" } as SessionProjection["origin"] });
  const fork = session({ id: "fork", parentId: "s1", forkOf: "s1", updatedAt: 995 });
  assert.deepEqual(buildOverview([run, fork], projects).chats.map((chat) => chat.id), ["run", "fork"]);
  assert.deepEqual(buildOverview([run, fork], projects, { agents: [] }).chats.map((chat) => chat.id), ["fork"]);
  const huge = Array.from({ length: 30 }, (_, i) => session({ id: `h${i}`, title: "x".repeat(10) }));
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, name: "n".repeat(3000), path: "/" })) as Project[];
  assert.ok(Buffer.byteLength(JSON.stringify(buildOverview(huge, many))) <= 48 * 1024);
});

test("wav: valid, extra chunks, wrong rate, stereo, 8-bit, float, truncated, garbage", () => {
  assert.equal(parseWatchWav(wav()).pcm.byteLength, 320);
  assert.equal(parseWatchWav(wav({ extra: true })).pcm.byteLength, 320);
  for (const bad of [wav({ rate: 44100 }), wav({ channels: 2 }), wav({ bits: 8 }), wav({ format: 3 }),
    wav({ claim: 5000 }), wav({ samples: 0 }), new Uint8Array(10), new Uint8Array(64)]) {
    assert.throws(() => parseWatchWav(bad), { code: "audio-invalid" });
  }
  assert.throws(() => parseWatchWav(wav().subarray(0, 100)), { code: "audio-invalid" });
});

