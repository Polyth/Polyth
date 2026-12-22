import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject, RouteRequest, SaidMessage, SessionProjection, ToolExecutionContext } from "@polyth/contracts";
import {
  firstSentence, matterTitle, matterTools, openMatters, standingRoutes, type MatterStart, type MatterStore, type StandingMatters,
} from "../src/server.ts";
import { fakeSessions, message } from "./fakeSaid.ts";

const NOW = Date.parse("2026-12-22T12:00:00+02:00");
const day = (iso: string): number => Date.parse(iso);
const fileOf = (): string => join(mkdtempSync(join(tmpdir(), "matters-")), "one", "matters.json");

type Chats = Map<string, Partial<SessionProjection>>;
/** The reader's own sessions: what is not in the map does not exist for them. */
const reader = (chats: Chats, messages: readonly SaidMessage[] = []) => ({
  ...fakeSessions(messages),
  snapshot: async (id: string): Promise<SessionProjection> => {
    const chat = chats.get(id);
    if (!chat) throw Object.assign(new Error("not found"), { code: "not-found" });
    return { id, projectId: "p", title: id, status: "idle", createdAt: 1, updatedAt: NOW - 1_000, ...chat };
  },
});

// ---- the store ----

test("records are kept, changed and found by their chat", () => {
  const file = fileOf();
  const store = openMatters(file);
  assert.deepEqual(store.list(), []);
  const one = store.add({ sessionId: "s1", title: "Лист майстерні", asked: "Напиши\n**майстерні** про горнята", at: 5 });
  assert.match(one.id, /^matter_[0-9a-z]{12}$/);
  assert.deepEqual({ at: one.at, spokeAt: one.spokeAt, asked: one.asked }, { at: 5, spokeAt: 5, asked: "Напиши майстерні про горнята" });
  assert.equal(store.bySession("s1")?.id, one.id);
  assert.equal(store.bySession("s2"), null);
  store.say("s1", { line: `Надіслано. ${"дуже ".repeat(60)}`, said: "waiting", until: 90, turn: 3 });
  assert.equal(store.list()[0]!.line!.length <= 160, true);
  assert.equal(store.list()[0]!.until, 90);
  store.say("s1", { line: "Відповіли", said: "result", until: 90 });
  assert.equal("until" in store.list()[0]!, false, "a moment to look again goes with waiting only");
  store.close(one.id, 9);
  assert.equal(openMatters(file).list()[0]!.closedAt, 9);
  store.reopen(one.id);
  assert.equal("closedAt" in store.list()[0]!, false);
  assert.throws(() => store.close("matter_none", 9), { code: "not-found" });
  assert.throws(() => store.say("s2", { line: "x" }), { code: "not-found" });
});

test("several handles writing at once lose nothing", async () => {
  const file = fileOf();
  await Promise.all(Array.from({ length: 40 }, async (_, index) => {
    await null;
    openMatters(file).add({ sessionId: `s${index}`, title: `Справа ${index}`, at: index });
  }));
  assert.equal(openMatters(file).list().length, 40);
  const first = openMatters(file);
  const second = openMatters(file);
  first.list(); second.list();
  first.say("s1", { line: "перше" });
  second.say("s2", { line: "друге" });
  assert.deepEqual(first.list().filter((matter) => matter.line).map((matter) => matter.line), ["перше", "друге"]);
});

test("a damaged file is reported and never written over", () => {
  const file = fileOf();
  openMatters(file).add({ sessionId: "s1", title: "Перша", at: 1 });
  const error = console.error;
  console.error = () => undefined;
  try {
    for (const damaged of ["{\"matters\":[", "{\"matters\":[{\"id\":1}]}", "[]"]) {
      writeFileSync(file, damaged);
      assert.throws(() => openMatters(file).list(), { code: "unavailable" });
      assert.throws(() => openMatters(file).add({ sessionId: "s2", title: "Друга", at: 2 }), { code: "unavailable" });
      assert.equal(readFileSync(file, "utf8"), damaged);
    }
  } finally { console.error = error; }
});

test("a name and a line are made from words", () => {
  assert.equal(matterTitle("Підготуй, будь ласка, лист майстерні про сорок горнят. І спитай ціну."), "Підготуй, будь ласка, лист майстерні");
  assert.equal(matterTitle("Знайти фізіотерапевта поруч, щоб приймав у суботу"), "Знайти фізіотерапевта поруч");
  assert.equal(matterTitle("Find a physio nearby who works on Saturdays"), "Find a physio nearby");
  assert.equal(matterTitle("Склади, що замовити на січень"), "Склади, що замовити на січень");
  assert.equal(firstSentence("## Готово\n\nЛист **написано**. Далі деталі."), "Готово Лист написано.");
  assert.equal(firstSentence("Ціна 182.50 за штуку, це найдешевше. Беремо?"), "Ціна 182.50 за штуку, це найдешевше.");
});

// ---- routes ----

interface Rig { store: MatterStore; get(path: string): Promise<{ status: number; body: any }>; post(path: string, body?: JsonObject): Promise<{ status: number; body: any }>; started: MatterStart[] }
const rigOf = (chats: Chats, { messages = [], spaceId = "home", store = openMatters(fileOf()) }: { messages?: SaidMessage[]; spaceId?: string; store?: MatterStore } = {}): Rig => {
  const started: MatterStart[] = [];
  const routes = standingRoutes({
    prefix: "/api/x/standing",
    now: () => NOW,
    // The owner opens its book by the Space of the request, never by what the browser says.
    open: async (request) => (request.space.spaceId !== "home" ? null : {
      timeZone: "Europe/Kyiv", sessions: ["talk"],
      matters: {
        ...store,
        start: async (input) => {
          started.push(input);
          const id = `new${started.length}`;
          chats.set(id, { status: "working", lastTurnAt: NOW });
          return store.add({ sessionId: id, title: input.title ?? matterTitle(input.text), asked: input.text, at: NOW, ...(input.from ? { from: input.from } : {}) });
        },
      } satisfies StandingMatters,
    }),
    sessions: () => reader(chats, messages),
  });
  const call = async (method: "GET" | "POST", path: string, body: JsonObject = {}) => {
    const answer = { status: 0, body: undefined as unknown };
    const url = new URL(`http://x/api/x/standing/${path}`);
    const taken = await routes({
      method, path: url.pathname, url, space: { spaceId }, body: async () => body,
      json: (status: number, value: unknown) => { answer.status = status; answer.body = JSON.parse(JSON.stringify(value)); },
    } as unknown as RouteRequest);
    assert.equal(taken, true);
    return answer as { status: number; body: any };
  };
  return { store, started, get: (path) => call("GET", path), post: (path, body) => call("POST", path, body) };
};

test("a matter stands in the stream where it last became the person's move, once, with a trace on the day it began", async () => {
  const chats: Chats = new Map([["s1", { status: "working", lastTurnAt: day("2026-12-20T09:00:00+02:00") }]]);
  const rig = rigOf(chats, { messages: [message("2026-12-22T08:00:00+02:00", "user", "Доброго ранку", { sessionId: "talk" })] });
  const { id } = rig.store.add({ sessionId: "s1", title: "Лист майстерні", at: day("2026-12-20T09:00:00+02:00") });
  const entries = async (date: string) => (await rig.get(`day?day=${date}`)).body.days[0].entries;
  assert.deepEqual(await entries("2026-12-20"), [{ id: `matter:${id}`, kind: "matter", at: day("2026-12-20T09:00:00+02:00"), data: { matter: id } }]);
  assert.equal((await entries("2026-12-22")).length, 1);

  chats.set("s1", { status: "waiting", lastTurnAt: day("2026-12-20T09:00:00+02:00"), updatedAt: day("2026-12-22T09:30:00+02:00"), attention: { questions: 1, permissions: 0, unread: 0 } });
  const moved = (await entries("2026-12-22")).at(-1);
  assert.deepEqual(moved, { id: `matter:${id}`, kind: "matter", at: day("2026-12-22T09:30:00+02:00"), data: { matter: id } });
  assert.deepEqual(await entries("2026-12-20"), [{ id: `matter:${id}:trace`, kind: "matter", at: day("2026-12-20T09:00:00+02:00"), data: { matter: id, trace: true } }]);

  // The same move read again later stands where it stood.
  chats.set("s1", { ...chats.get("s1"), updatedAt: day("2026-12-22T11:00:00+02:00") });
  assert.equal((await entries("2026-12-22")).at(-1).at, moved.at);
  // Answered: it works, and its line stays. Then a result of the same turn is a new move.
  chats.set("s1", { status: "working", lastTurnAt: day("2026-12-20T09:00:00+02:00"), updatedAt: day("2026-12-22T11:10:00+02:00") });
  assert.equal((await entries("2026-12-22")).at(-1).at, moved.at);
  chats.set("s1", { status: "idle", lastTurnAt: day("2026-12-20T09:00:00+02:00"), updatedAt: day("2026-12-22T11:20:00+02:00") });
  assert.equal((await entries("2026-12-22")).at(-1).at, day("2026-12-22T11:20:00+02:00"));

  const contents = (await rig.get("contents")).body;
  assert.deepEqual(contents.days.map((one: any) => [one.day, one.kinds]), [["2026-12-20", { matter: 1 }], ["2026-12-22", { you: 1, matter: 1 }]]);
  // The day it branched off on is told by its name too.
  assert.equal(contents.days[0].facts.gist, "Лист майстерні");
  assert.equal(contents.days[1].facts.gist, "Лист майстерні");
});

test("what ended without a word about itself says its last ones, what an earlier turn said is not repeated", async () => {
  const chats: Chats = new Map([["s1", { lastTurnAt: 100 }], ["s2", { lastTurnAt: 200 }], ["s3", { status: "working", lastTurnAt: 200 }]]);
  const rig = rigOf(chats, { messages: [
    message("2026-12-22T09:00:00+02:00", "assistant", "Знайшов три майстерні. Найшвидша на Подолі.", { sessionId: "s1" }),
    message("2026-12-22T09:00:00+02:00", "assistant", "Ціни оновлено. Усі двадцять чотири.", { sessionId: "s2" }),
  ] });
  for (const id of ["s1", "s2", "s3"]) rig.store.add({ sessionId: id, title: id, at: 1 });
  rig.store.say("s2", { line: "Чекаю на майстерню", said: "waiting", turn: 100 });
  rig.store.say("s3", { line: "Звіряє накладні", turn: 200 });
  const { matters } = (await rig.get("matters")).body;
  assert.deepEqual(matters.map((one: any) => [one.line, one.said]), [
    ["Знайшов три майстерні.", undefined], ["Ціни оновлено.", undefined], ["Звіряє накладні", undefined],
  ]);
  assert.equal(matters.some((one: any) => "move" in one || "saidTurn" in one || "begun" in one), false, "the server's own marks stay there");
});

test("a chat the reader may not open is nowhere: not in the list, the days, the counts, the search", async () => {
  const at = day("2026-12-21T10:00:00+02:00");
  const chats: Chats = new Map([["mine", { status: "working", lastTurnAt: at }]]);
  const rig = rigOf(chats);
  rig.store.add({ sessionId: "mine", title: "Моя накладна", at });
  const other = rig.store.add({ sessionId: "theirs", title: "Чужа накладна", asked: "Таємне", at: day("2026-12-19T10:00:00+02:00") });
  assert.deepEqual((await rig.get("matters")).body.matters.map((one: any) => one.title), ["Моя накладна"]);
  assert.deepEqual((await rig.get("contents")).body.days.map((one: any) => [one.day, one.kinds]), [["2026-12-21", { matter: 1 }]]);
  assert.deepEqual((await rig.get("day?day=2026-12-19")).body.days[0].entries, []);
  const found = (await rig.get(`search?q=${encodeURIComponent("накладна")}`)).body;
  assert.deepEqual([found.total, found.kinds, found.hits.length], [1, { matter: 1 }, 1]);
  assert.equal((await rig.get(`search?q=${encodeURIComponent("таємне")}`)).body.total, 0);
  for (const act of ["close", "reopen"]) assert.equal((await rig.post(`matters/${other.id}/${act}`)).status, 404);
  assert.equal(rig.store.list()[1]!.closedAt, undefined);
});

test("another Space has no such conversation, and an id of another conversation is not known in this one", async () => {
  const chats: Chats = new Map([["s1", {}]]);
  const store = openMatters(fileOf());
  const { id } = store.add({ sessionId: "s1", title: "Одна", at: 1 });
  const away = rigOf(chats, { store, spaceId: "away" });
  assert.deepEqual([(await away.get("matters")).status, (await away.post(`matters/${id}/close`)).status, (await away.post("matters", { text: "x" })).status], [404, 404, 404]);
  assert.equal(away.started.length, 0);
  assert.equal((await rigOf(chats).post(`matters/${id}/close`)).status, 404);
  assert.equal(store.list()[0]!.closedAt, undefined);
});

test("found by its name, by what was asked and by its line; the trace is no second hit", async () => {
  const chats: Chats = new Map([["s1", { lastTurnAt: 1, updatedAt: day("2026-12-22T09:00:00+02:00") }]]);
  const rig = rigOf(chats);
  const { id } = rig.store.add({ sessionId: "s1", title: "Лист майстерні", asked: "Спитай про горнята", at: day("2026-12-18T09:00:00+02:00") });
  rig.store.say("s1", { line: "Обіцяють до п’ятниці", said: "result" });
  for (const q of ["майстерні", "горнята", "п’ятниці"]) {
    const found = (await rig.get(`search?q=${encodeURIComponent(q)}`)).body;
    assert.deepEqual(found.hits.map((hit: any) => [hit.id, hit.kind]), [[`matter:${id}`, "matter"]], q);
  }
  assert.equal((await rig.get("search?q=&kind=matter")).body.hits.length, 1);
});

test("the person begins one, puts it away and takes it back", async () => {
  const rig = rigOf(new Map());
  const begun = await rig.post("matters", { text: "Знайди, де полагодити вітрину", from: "m7" });
  assert.equal(begun.status, 201);
  assert.deepEqual(rig.started, [{ text: "Знайди, де полагодити вітрину", from: "m7" }]);
  assert.equal((await rig.post(`matters/${begun.body.id}/close`)).body.closedAt, NOW);
  assert.equal("closedAt" in (await rig.post(`matters/${begun.body.id}/reopen`)).body, false);
  await assert.rejects(rig.post("matters", { text: "  " }), { code: "invalid-input" });
  await assert.rejects(rig.post("matters", { text: { a: 1 } as never }), { code: "invalid-input" });
});

test("a damaged file of matters leaves the conversation as it is", async () => {
  const file = fileOf();
  const store = openMatters(file);
  store.add({ sessionId: "s1", title: "Одна", at: 1 });
  writeFileSync(file, "{");
  const rig = rigOf(new Map([["s1", {}]]), { store, messages: [message("2026-12-22T08:00:00+02:00", "user", "Привіт", { sessionId: "talk" })] });
  const error = console.error;
  console.error = () => undefined;
  try {
    assert.equal((await rig.get("day?day=2026-12-22")).body.days[0].entries.length, 1);
    await assert.rejects(rig.get("matters"), { code: "unavailable" });
  } finally { console.error = error; }
});

// ---- tools ----

const toolsOf = (chats: Chats, store = openMatters(fileOf())) => {
  const sessions = reader(chats);
  const started: MatterStart[] = [];
  const tools = matterTools({
    owner: "x", target: { scope: "deployment" }, now: () => NOW,
    assertTarget: (ctx) => { if (ctx.spaceId !== "home") throw Object.assign(new Error("elsewhere"), { code: "forbidden" }); },
    conversation: async (ctx) => (ctx.sessionId === "talk" ? {
      sessions,
      matters: { ...store, start: async (input) => {
        started.push(input);
        const id = `m${started.length}`;
        chats.set(id, { status: "working", lastTurnAt: NOW });
        await null;
        return store.add({ sessionId: id, title: input.title!, at: NOW, ...(input.begun ? { begun: input.begun } : {}) });
      } },
    } : null),
    matter: async (ctx) => (store.bySession(ctx.sessionId) ? { matters: store, sessions } : null),
  });
  const call = (name: "start" | "say", sessionId: string, input: JsonObject, spaceId = "home") =>
    tools.find(({ descriptor }) => descriptor.id === `x.matter-${name}`)!.execute!(input, { sessionId, projectId: "p", cwd: "/", spaceId } as ToolExecutionContext);
  return { store, started, call, chats };
};

test("only the conversation itself begins a matter: not a matter, not another chat, not another Space", async () => {
  const { call, started, store } = toolsOf(new Map([["talk", { lastTurnAt: 1 }], ["other", {}]]));
  await call("start", "talk", { title: "Лист майстерні", task: "Напиши лист" });
  assert.deepEqual(started, [{ text: "Напиши лист", title: "Лист майстерні", begun: { sessionId: "talk", turn: 1 } }]);
  await assert.rejects(call("start", store.list()[0]!.sessionId, { title: "Ще", task: "Ще" }), /does not begin others/);
  await assert.rejects(call("start", "other", { title: "Ще", task: "Ще" }), { code: "forbidden" });
  await assert.rejects(call("start", "talk", { title: "Ще", task: "Ще" }, "away"), { code: "forbidden" });
  assert.equal(started.length, 1);
});

test("six in one turn and twelve open, also when they are begun at once", async () => {
  const { call, chats, store } = toolsOf(new Map([["talk", { lastTurnAt: 1 }]]));
  const many = async (n: number) => (await Promise.allSettled(Array.from({ length: n }, (_, index) => call("start", "talk", { title: `Справа ${index}`, task: "Зроби" }))));
  const first = await many(9);
  assert.deepEqual([first.filter((one) => one.status === "fulfilled").length, store.list().length], [6, 6]);
  assert.match(String((first.at(-1) as PromiseRejectedResult).reason), /Put what is left/);
  chats.set("talk", { lastTurnAt: 2 });
  assert.equal((await many(6)).filter((one) => one.status === "fulfilled").length, 6);
  chats.set("talk", { lastTurnAt: 3 });
  await assert.rejects(call("start", "talk", { title: "Ще", task: "Ще" }), /12 matters are open/);
  store.close(store.list()[0]!.id, NOW + 1);
  chats.set(store.list()[0]!.sessionId, { status: "idle", lastTurnAt: NOW });
  await call("start", "talk", { title: "Ще", task: "Ще" });
});

test("a matter changes its own line and cannot name another", async () => {
  const { call, store } = toolsOf(new Map([["a", { lastTurnAt: 7 }], ["b", {}], ["talk", {}]]));
  const a = store.add({ sessionId: "a", title: "А", at: 1 });
  const b = store.add({ sessionId: "b", title: "Б", at: 1 });
  await call("say", "a", { line: "Надіслано, чекаємо", said: "waiting", until: "2026-12-24T10:00:00+02:00", id: b.id, matter: b.id, sessionId: "b" });
  assert.deepEqual(store.list().map(({ line, said }) => [line, said]), [["Надіслано, чекаємо", "waiting"], [undefined, undefined]]);
  assert.equal(store.list().find((one) => one.id === a.id)!.saidTurn, 7);
  await assert.rejects(call("say", "talk", { line: "Я розмова" }), { code: "forbidden" });
  for (const bad of [{ line: "x", said: "planned" }, { line: "x", said: "planned", until: "2020-01-01" }, { line: "" }, { line: "x", said: "sent" }, { line: "x", said: "waiting", until: "учора" }, { line: "x", said: "waiting", until: "2020-01-01" }, { line: "x", said: "done", until: "2027-01-01" }] as JsonObject[]) {
    await assert.rejects(call("say", "a", bad), { code: "invalid-input" });
  }
});

