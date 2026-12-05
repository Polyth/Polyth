import test from "node:test";
import assert from "node:assert/strict";
import type { Project, SessionEvent, SessionProjection } from "@polyth/contracts";
import { chatState, fitAnswer, lastMessages, messageOf, pendingRequest } from "../src/chat.ts";
import { buildOverview } from "../src/overview.ts";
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

test("messages: newest 12, hidden and empty skipped, long text cut and flagged", () => {
  const events = [
    event("user/message", { text: "hidden", hiddenUserMessage: true }),
    event("assistant/message", { text: "  " }),
    event("tool/call", { text: "x" }),
    ...Array.from({ length: 20 }, (_, i) => event(i % 2 ? "assistant/message" : "user/message", { text: `m${i}` })),
  ];
  const { messages, more } = lastMessages(events);
  assert.equal(messages.length, 12);
  assert.equal(messages[0]!.text, "m8");
  assert.equal(messages[11]!.text, "m19");
  assert.equal(more, true);
  const long = messageOf(event("assistant/message", { text: "é".repeat(1500) }))!;
  assert.equal(Array.from(long.text).length, 1200);
  assert.equal(long.truncated, true);
  assert.equal(messageOf(event("user/message", { text: "ok" }))!.truncated, undefined);
});

test("the 48 KiB cap drops the oldest messages and sets older", () => {
  const messages = Array.from({ length: 12 }, (_, i) => ({ seq: i, role: "user" as const, text: "😀".repeat(1200) }));
  const answer = fitAnswer({ messages, older: false });
  assert.ok(Buffer.byteLength(JSON.stringify(answer)) <= 48 * 1024);
  assert.equal(answer.older, true);
  assert.ok(answer.messages.length < 12 && answer.messages.length > 0);
  assert.equal(answer.messages.at(-1)!.seq, 11);
});

test("pending request: oldest unanswered; resolved, expired and answered ones close", () => {
  const events = [
    event("permission/requested", { requestId: "a", tool: "bash", patterns: ["rm -rf x"] }),
    event("permission/requested", { requestId: "b", preview: { title: "Edit file", lines: ["a.ts"] } }),
    event("question/asked", { requestId: "q", questions: [{ prompt: "Which one?" }] }),
  ];
  assert.deepEqual(pendingRequest(events), { id: "a", title: "bash", detail: "rm -rf x", answerable: true });
  assert.equal(pendingRequest([...events, event("permission/resolved", { requestId: "a" })])!.id, "b");
  const rest = [...events, event("permission/resolved", { requestId: "a" }), event("permission/expired", { requestId: "b" })];
  assert.deepEqual(pendingRequest(rest), { id: "q", title: "Which one?", answerable: false });
  assert.equal(pendingRequest([...rest, event("question/answered", { requestId: "q" })]), null);
  assert.equal(pendingRequest([event("permission/requested", { requestId: "m", tool: "x", manual: true })])!.answerable, false);
  assert.equal(pendingRequest([event("permission/requested", { requestId: "h", tool: "x", preview: { risk: "high" } })])!.answerable, false);
  const longDetail = pendingRequest([event("permission/requested", { requestId: "l", tool: "x", patterns: ["y".repeat(900)] })])!;
  assert.equal(longDetail.detail!.length, 400);
});

test("overview: top-level non-archived, newest 30, projects named, capped", () => {
  const sessions = [
    ...Array.from({ length: 40 }, (_, i) => session({ id: `s${i}`, updatedAt: i })),
    session({ id: "child", parentId: "s1", updatedAt: 999 }),
    session({ id: "gone", status: "archived", updatedAt: 998 }),
  ];
  const projects = [{ id: "p1", name: "Home", path: "/x" }, { id: "pp", name: "Room", path: "/y", people: true }] as Project[];
  const view = buildOverview(sessions, projects);
  assert.equal(view.chats.length, 30);
  assert.equal(view.chats[0]!.id, "s39");
  assert.equal(view.chats[0]!.projectName, "Home");
  assert.deepEqual(view.projects, [{ id: "p1", name: "Home" }]);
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

