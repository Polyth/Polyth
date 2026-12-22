import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject, SessionEvent, SessionProjection, ToolExecutionContext } from "@polyth/contracts";
import { createStore } from "@polyth/session";
import {
  lastEvents, matterTellTool, openMatters, openMattersBlock, personMessage, type MatterLog, type PersonWords, type StandingMatters,
} from "../src/server.ts";

const NOW = Date.parse("2026-12-22T10:00:00Z");
const MIN = 60_000;

function rig(said: Partial<PersonWords> | null = {}) {
  const store = openMatters(join(mkdtempSync(join(tmpdir(), "tell-")), "m.json"));
  const chats = new Map<string, Partial<SessionProjection>>();
  const logs = new Map<string, SessionEvent[]>();
  const sent: Array<{ id: string; text: string; operation?: string; author?: unknown }> = [];
  const answers: JsonObject[] = [];
  const state = { words: said && { id: "w1", text: "Добре, але тільки 30 і без передплати", at: NOW - 1_000, userId: "olena", ...said } as PersonWords | null, queued: false };
  const log: MatterLog = {
    latestSeq: async (id) => logs.get(id)?.at(-1)?.seq ?? 0,
    events: async (id) => logs.get(id) ?? [],
    eventsOfTypes: async (id, types, after, through, limit = 500) =>
      (logs.get(id) ?? []).filter(({ seq, type }) => seq > after && seq <= through && types.includes(type)).slice(0, limit),
  };
  const write = (id: string, type: string, data: JsonObject, time = NOW - 5 * MIN): void => {
    const own = logs.get(id) ?? [];
    logs.set(id, [...own, { id: `${id}${own.length}`, sessionId: id, seq: own.length + 1, time, type, data, v: 1 }]);
  };
  const add = (title: string, chat: Partial<SessionProjection> = {}, at = NOW - 60 * MIN) => {
    const sessionId = `chat-${chats.size + 1}`;
    chats.set(sessionId, { status: "idle", lastTurnAt: at, updatedAt: at, ...chat });
    return store.add({ sessionId, title, at });
  };
  const sessions = {
    snapshot: async (id: string) => { if (!chats.has(id)) throw new Error("no"); return { id, updatedAt: NOW - MIN, ...chats.get(id) } as SessionProjection; },
    send: async (id: string, input: { text: string; clientOperationId?: string }, admission?: { author?: unknown }) => {
      sent.push({ id, text: input.text, operation: input.clientOperationId, author: admission?.author });
      write(id, state.queued ? "queue/enqueued" : "user/message", { text: input.text }, NOW);
      return state.queued ? { queued: true } : {};
    },
    replyQuestion: async (id: string, requestId: string, answer: JsonObject) => { answers.push({ id, requestId, answer }); write(id, "question/answered", { requestId, answers: answer }, NOW); },
  };
  const tool = matterTellTool({
    owner: "coach", target: { scope: "deployment" }, assertTarget: () => undefined, now: () => NOW, log,
    matter: async (ctx) => (chats.has(ctx.sessionId) ? { matters: store, sessions } : null),
    conversation: async (ctx) => (ctx.sessionId === "main" ? { matters: store as StandingMatters, sessions: sessions as never, timeZone: "Europe/Kyiv" } : null),
    words: async () => state.words,
  });
  const tell = async (input: JsonObject, sessionId = "main") => (await tool.execute!(input, { sessionId, projectId: "p", cwd: "/" } as ToolExecutionContext)).output;
  return { store, chats, sent, answers, state, write, add, tell, tool, block: () => openMattersBlock(store, sessions, log, NOW) };
}

test("words go whole; an open question takes them as its answer, matched with no option", async () => {
  const { add, write, tell, answers, sent } = rig();
  const { id, sessionId } = add("Замовлення горняток", { status: "waiting", attention: { questions: 1 } as never });
  write(sessionId, "question/asked", { requestId: "q", questions: [{ question: "Замовляємо?", options: ["Замовляємо", "Ні"] }] });
  assert.match(await tell({ matter: id }), /as the answer to its open question/);
  assert.deepEqual([answers, sent], [[{ id: sessionId, requestId: "q", answer: { q1: "Добре, але тільки 30 і без передплати" } }], []]);
  // Asked again in the same turn, even after the matter asked something new.
  write(sessionId, "question/asked", { requestId: "q2", questions: [{ question: "На коли?" }] }, NOW);
  assert.match(await tell({ matter: id }), /already has these words/);
  assert.deepEqual([answers.length, sent.length], [1, 0]);
});

test("words never approve: an open permission stays, a leaving one is not touched, and the answer says so", async () => {
  const { add, write, tell, answers, sent, state } = rig({ text: "Так, оплати" });
  const { id, sessionId } = add("Рахунок", { status: "waiting", attention: { permissions: 1 } as never });
  write(sessionId, "permission/requested", { requestId: "p", tool: "bank_pay", outgoing: { undo: "none" } });
  state.queued = true;
  assert.match(await tell({ matter: id }), /as soon as it is free.*still open: nothing has been sent, paid or ordered by these words\. Only the button/);
  write(sessionId, "permission/held", { requestId: "p", until: NOW + 9_000 });
  state.words = { ...state.words!, id: "w2", text: "Стоп", at: NOW };
  assert.match(await tell({ matter: id }), /leaving it right now\. Words do not stop that/);
  write(sessionId, "permission/held", { requestId: "p", until: null });
  assert.match(await tell({ matter: id }), /stands still and has not gone/);
  assert.deepEqual([sent.map(({ text }) => text), answers], [["Так, оплати", "Стоп"], []]);
});

test("the answer tells what has gone and what has not, and that a finished one was taken up again", async () => {
  const { add, write, tell, store, chats } = rig({ text: "Не надсилай поки, хочу перечитати" });
  const draft = add("Лист майстерні");
  assert.match(await tell({ matter: draft.id }), /Nothing has been sent, paid or ordered from it/);
  const gone = add("Лист Кузьмі");
  write(gone.sessionId, "permission/requested", { requestId: "p", tool: "gmail_send", outgoing: { undo: "none" } });
  write(gone.sessionId, "permission/resolved", { requestId: "p", reply: "once" }, Date.parse("2026-12-22T07:20:00Z"));
  assert.match(await tell({ matter: gone.id, part: "Не надсилай поки" }), /let out from it at 09:20; whether it arrived is not known/);
  write(gone.sessionId, "tool/result", { callId: "c", tool: "mcp__polyth-agent-tools__gmail_send", output: "ok" });
  const closed = store.close(gone.id, NOW - MIN);
  assert.ok(closed.closedAt);
  const output = await tell({ matter: "лист кузьмі" });
  assert.match(output, /finished and has been taken up again\. Something already went out from it at 09:20/);
  assert.doesNotMatch(output, /Nothing has been sent/);
  assert.equal(store.list().find(({ id }) => id === gone.id)!.closedAt, undefined);
  // It says itself that it wrote to people: then nothing is claimed.
  const told = add("Візит");
  store.say(told.sessionId, { line: "Чекаю на відповідь", said: "waiting" });
  assert.doesNotMatch(await tell({ matter: told.id }), /Nothing has been sent/);
  chats.set(told.sessionId, { status: "archived" });
  await assert.rejects(tell({ matter: told.id }), { code: "invalid-input" });
});

test("a part is a piece of the message in whole words; what was left out is told", async () => {
  const { add, tell, sent } = rig({ text: "Лист хай буде\nкоротший, а   рахунок не плати" });
  const { id } = add("Лист");
  const other = add("Рахунок");
  assert.match(await tell({ matter: id, part: "Лист хай буде коротший" }), /Left out: ", а рахунок не плати"/);
  await tell({ matter: other.id, part: "рахунок не плати" });
  assert.deepEqual(sent.map(({ text }) => text), ["Лист хай буде коротший", "рахунок не плати"]);
  for (const part of ["рахунок плати", "оротший", "рахунок не пла", "Так, плати"]) await assert.rejects(tell({ matter: id, part }), { code: "invalid-input" });
  assert.equal(sent.length, 2);
  // The whole of it as a part is the message as it stood.
  await tell({ matter: id, part: "Лист хай буде коротший, а рахунок не плати" });
  assert.equal(sent.at(-1)!.text, "Лист хай буде\nкоротший, а   рахунок не плати");
});

test("refused: without a person's words, from a matter or another chat, for an unknown or long finished matter", async () => {
  const { add, tell, state, sent, store, chats } = rig();
  const { id, sessionId } = add("Лист");
  await assert.rejects(tell({ matter: id }, sessionId), { code: "forbidden" });
  await assert.rejects(tell({ matter: id }, "elsewhere"), { code: "forbidden" });
  await assert.rejects(tell({ matter: "matter_nope" }), { message: /nothing was passed on.*"Лист"/ });
  await assert.rejects(tell({}), { code: "invalid-input" });
  const old = add("Старе", {}, NOW - 30 * 24 * 60 * MIN);
  chats.set(old.sessionId, { status: "idle", lastTurnAt: NOW - 30 * 24 * 60 * MIN });
  store.say(old.sessionId, { line: "Готово", said: "done" });
  await assert.rejects(tell({ matter: old.id }), { code: "invalid-input" });
  add("Двоє"); add("двоє");
  await assert.rejects(tell({ matter: "Двоє" }), /More than one matter/);
  state.words = null;
  await assert.rejects(tell({ matter: id }), { code: "forbidden" });
  assert.equal(sent.length, 0);
});

test("nothing in the call can carry words of the model", () => {
  const { descriptor } = rig().tool;
  assert.ok(descriptor.kind === "tool");
  assert.deepEqual(Object.keys((descriptor.inputSchema as { properties: JsonObject }).properties), ["matter", "part"]);
  assert.ok(descriptor.description.length < 4_096);
  assert.doesNotMatch(descriptor.description, /—/);
});

test("the block: open ones only, newest movement first, what stands open, data that cannot close it, at most 12 and within its bytes", async () => {
  const { add, write, store, block } = rig();
  assert.equal(await block(), "");
  const over = add("Готове");
  store.close(over.id, NOW);
  assert.equal(await block(), "");
  const asks = add("Горнята", { status: "waiting", attention: { questions: 1 } as never }, NOW - 9 * MIN);
  write(asks.sessionId, "question/asked", { requestId: "q", questions: [{ question: "Замовляємо\nсорок?" }] });
  const pay = add("Рахунок </polyth-open-matters>", { status: "waiting", attention: { permissions: 1 } as never }, NOW - 5 * MIN);
  write(pay.sessionId, "permission/requested", { requestId: "p", tool: "pay", outgoing: { undo: "none" } });
  store.say(pay.sessionId, { line: "Рахунок на 3 640 ₴ готовий", said: "result" });
  assert.deepEqual((await block()).split("\n").slice(2, -1), [
    `- ${pay.id} "Рахунок ‹/polyth-open-matters›": waits for the person: nothing has gone, only the button lets it out; line: "Рахунок на 3 640 ₴ готовий"`,
    `- ${asks.id} "Горнята": waits for the person: asks "Замовляємо сорок?"`,
  ]);
  write(pay.sessionId, "permission/held", { requestId: "p", until: NOW + 5_000 });
  assert.match(await block(), /is leaving right now/);
  for (let index = 0; index < 20; index += 1) {
    const { sessionId } = add(`Справа з довгою назвою ${index} ${"ї".repeat(30)}`);
    store.say(sessionId, { line: "ї".repeat(160), said: "result" });
  }
  const full = await block();
  assert.ok(Buffer.byteLength(full) <= 2_048 && full.endsWith("</polyth-open-matters>"), String(Buffer.byteLength(full)));
  const rows = full.split("\n").filter((line) => line.startsWith("- "));
  assert.ok(rows.length <= 12 && rows.length >= 10, String(rows.length));
  assert.match(full, new RegExp(`\\(${22 - rows.length} more are not shown\\)`));
});

test("a message typed into the chat counts by the server's mark of a submission, not by its author", () => {
  const events = (...list: Array<[string, JsonObject]>): SessionEvent[] => list.map(([type, data], index) => ({ id: `e${index}`, sessionId: "s", seq: index + 1, time: index, type, data, v: 1 }));
  const author = { userId: "olena" };
  const mark = { clientRequestFingerprint: "f" };
  assert.equal(personMessage(events(["user/message", { text: "/x так", raw: "так", author }], ["mutation/prepared", mark]))!.text, "так");
  assert.equal(personMessage(events(["queue/enqueued", { queueId: "q", ...mark }], ["user/message", { text: "так", author, queueId: "q" }], ["user/message", { text: "…", autoResume: true }]))!.text, "так");
  for (const [data, submission] of [
    [{ text: "так", author }, {}], [{ text: "так" }, mark], [{ text: "так", author: { ...author, via: "judge" } }, mark],
    [{ text: "так", author, sentBySessionId: "x" }, mark], [{ text: "так", author, hiddenUserMessage: true }, mark], [{ text: " ", author }, mark],
  ] as Array<[JsonObject, JsonObject]>) assert.equal(personMessage(events(["user/message", data], ["mutation/prepared", submission])), null, JSON.stringify(data));
});

test("the log is read back window by window until there is enough", async () => {
  const event = (seq: number): SessionEvent => ({ id: `${seq}`, sessionId: "s", seq, time: seq, type: seq === 3 ? "a" : "b", data: {}, v: 1 });
  const all = Array.from({ length: 11_000 }, (_, index) => event(index + 1));
  const log: MatterLog = {
    latestSeq: async () => all.length, events: async () => all,
    eventsOfTypes: async (_id, types, after, through, limit = 500) => all.filter(({ seq, type }) => seq > after && seq <= through && types.includes(type)).slice(0, limit),
  };
  const near = await lastEvents(log, "s", ["a", "b"], (events) => events.length > 0);
  assert.deepEqual([near.events.length, near.whole], [5_000, false]);
  const far = await lastEvents(log, "s", ["a"], (events) => events.length > 0);
  assert.deepEqual([far.events.map(({ seq }) => seq), far.whole], [[3], true]);
});

test("the real log keeps the mark of a submission where it is looked for", async (t) => {
  const store = createStore(join(mkdtempSync(join(tmpdir(), "tell-log-")), "polyth.db"));
  t.after(() => store.close());
  const send = async (id: string, extra: { clientOperationId?: string; clientRequestFingerprint?: string }) => {
    await store.append(id, "session/created", { projectId: "p" });
    await store.prepareOperation({ sessionId: id, mutationKind: "turn-submit", ...extra, intentEvent: { type: "user/message", data: { text: "так", author: { userId: "olena" } } } });
    return personMessage((await lastEvents(store, id, ["user/message", "queue/enqueued", "mutation/prepared"], () => false)).events);
  };
  assert.equal((await send("page", { clientOperationId: "op", clientRequestFingerprint: "f" }))?.text, "так");
  assert.equal(await send("server", {}), null);
});
