import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { JsonObject, RouteRequest, SessionEvent, SessionProjection } from "@polyth/contracts";
import { SERVER_TURN_STOPPED_BUS, SERVER_VOICE_NOTICES, SESSION_ATTENTION_SERVICE, serverServiceKey } from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";
import type { ScheduleTask, ScheduleTaskInput } from "../src/index.ts";

const at = (iso: string): number => Date.parse(iso);
type Notice = { key: string; title: string; body: string; sessionId?: string; projectId?: string; actions?: Array<{ id: string; title: string; mode: string }>; tap?: string };
type Press = (input: JsonObject) => Promise<{ status: string; open?: JsonObject }>;

/** The whole package on a host of fakes; its own minute timer is what looks. */
async function server(t: TestContext, extra: Partial<ScheduleTaskInput> = {}) {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: at("2026-12-21T21:00+02:00") });
  const dir = mkdtempSync(join(tmpdir(), "agent-remind-"));
  const services = new Map<string, unknown>();
  const chats = new Map<string, Partial<SessionProjection>>();
  const logs = new Map<string, SessionEvent[]>();
  const read = new Map<string, number>();
  const notices: Array<Notice & { to: JsonObject }> = [];
  let claimed: ((id: string) => boolean) | undefined;
  let attention: ((request: JsonObject) => "held" | "done" | false) | undefined;
  const told: string[] = [];
  let press: Press | undefined;
  let stopped: ((event: JsonObject) => unknown) | undefined;
  const project = { id: "p", spaceId: "home", path: dir };
  const projection = (id: string) => ({ id, projectId: "p", spaceId: "home", status: "idle", updatedAt: 1, ...chats.get(id) });
  const sessions = {
    create: async () => { const id = `c${chats.size + 1}`; chats.set(id, { status: "working", purpose: "agents.matter" }); return { id }; },
    send: async () => ({}), snapshot: async (id: string) => projection(id),
    said: async () => ({ messages: [], before: null }), searchSaid: async () => ({ hits: [], total: 0, before: null }), saidDays: async () => [],
  };
  const space = (spaceId: string, userId: string) => ({ spaceId, userId, storageDir: join(dir, spaceId) });
  services.set(SERVER_VOICE_NOTICES.id, {
    deliver: async (to: JsonObject, notice: Notice) => { notices.push({ ...notice, to }); },
    onAction: (namespace: string, handler: Press) => { assert.equal(namespace, "agents"); press = handler; return () => { press = undefined; }; },
  });
  services.set(SESSION_ATTENTION_SERVICE.id, { claimTurnNotifications: (owns: typeof claimed, options: { attention: typeof attention }) => { claimed = owns; attention = options.attention; return { dispose() {}, told: (id: string) => { told.push(id); } }; } });
  services.set(SERVER_TURN_STOPPED_BUS.id, { subscribe: (listener: typeof stopped) => { stopped = listener; return { dispose() {} }; } });
  const host = {
    pluginId: "agents", deployment: "local-trusted", storageDir: join(dir, "shared"),
    projects: { list: async () => [project], get: async (id: string) => (id === "p" ? project : undefined) },
    systemSpaceContext: (id: string) => space(id, "system"), personSpaceContext: (userId: string, id: string) => space(id, userId),
    spaceStorage: (ctx: { spaceId: string }) => ({ root: join(dir, ctx.spaceId), packageDir: (id: string) => join(dir, ctx.spaceId, "packages", id), path: (one: string) => join(dir, ctx.spaceId, one) }),
    forSpace: () => ({ projects: { get: async (id: string) => (id === "p" ? project : undefined) }, sessions }),
    store: {
      projection: async (id: string) => (chats.has(id) ? projection(id) : undefined),
      latestSeq: async (id: string) => logs.get(id)?.length ?? 0, events: async (id: string) => logs.get(id) ?? [],
      personStates: ([id]: string[], userId: string) => (userId === "olena" && read.has(id!) ? { [id!]: { readSeq: read.get(id!) } } : {}),
    },
    events: { append: async () => ({ seq: 1 }) },
    services: { provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); }, get: (key: { id: string }) => services.get(key.id) },
  };
  const pkg = registerPackage(host as never);
  await pkg.onEnable!();
  t.after(async () => { await pkg.onDisable!(); assert.equal(press, undefined); });
  const schedule = services.get(serverServiceKey("agents").id) as { create(input: unknown): ScheduleTask; get(id: string): ScheduleTask };
  const agent = schedule.create({
    projectId: "p", spaceId: "home", ownerUserId: "olena", title: "Склад", prompt: "Стеж за залишками.",
    kind: "cron", cadence: { kind: "cron", expression: "0 12 1 1 *", timeZone: "Europe/Kyiv" }, ...extra,
  });
  const ask = async (path: string, body: JsonObject = {}) => {
    let answer: any;
    const url = new URL(`http://x/api/agent-standing/${path}?agent=${agent.id}`);
    await pkg.routes!({ method: "POST", path: url.pathname, url, space: { spaceId: "home", userId: "olena", role: "owner" }, body: async () => body, json: (_status: number, value: unknown) => { answer = value; } } as unknown as RouteRequest);
    return answer;
  };
  const settle = async () => { for (let turn = 0; turn < 40; turn += 1) await new Promise((done) => { setImmediate(done); }); };
  return {
    agent, task: () => schedule.get(agent.id), notices, read, ask, told, settle, dir, claimed: (id: string) => claimed!(id),
    /** A question stands in the chat, and the host asks whose notice it is. */
    asks(sessionId: string, chat: Partial<SessionProjection> = {}, kind = "question") {
      this.happens(sessionId, kind === "question" ? "question/asked" : "permission/requested", { status: "waiting", attention: { questions: kind === "question" ? 1 : 0, permissions: kind === "question" ? 0 : 1, unread: 0 }, ...chat });
      return attention!({ sessionId, kind });
    },
    begin: async (title: string): Promise<{ id: string; sessionId: string }> => ask("matters", { text: title, title }),
    /** Something happens in a matter's chat now. */
    happens(sessionId: string, type: string, chat: Partial<SessionProjection>, data: JsonObject = {}) {
      const log = logs.get(sessionId) ?? [];
      logs.set(sessionId, [...log, { id: `${sessionId}:${log.length + 1}`, sessionId, seq: log.length + 1, time: Date.now(), type, data, v: 1 }]);
      chats.set(sessionId, { ...chats.get(sessionId), lastTurnAt: Date.now(), updatedAt: Date.now(), ...chat });
      return stopped!({ sessionId, reason: "completed" });
    },
    /** The minute that ends at this moment. */
    async minute(iso: string) { t.mock.timers.setTime(at(iso) - 60_000); await settle(); t.mock.timers.tick(60_000); await settle(); },
    press: (notice: Notice, actionId: string, userId = "olena") =>
      press!({ account: { userId, spaceId: "home" }, notification: { id: "n", key: notice.key }, actionId } as unknown as JsonObject),
  };
}

const answer = { status: "idle" } as const;

test("a night's six matters: one notice in the morning, one a day later, and never again", async (t) => {
  const one = await server(t);
  const begun = [];
  for (const title of ["Лист майстерні", "Рахунок за глину", "Вітрина", "Печі", "Пакунки", "Полиці"]) begun.push(await one.begin(title));
  await one.minute("2026-12-21T23:00+02:00");
  for (const { sessionId } of begun) one.happens(sessionId, "assistant/message", answer);
  for (const night of ["2026-12-21T23:05+02:00", "2026-12-22T03:00+02:00", "2026-12-22T07:59+02:00"]) await one.minute(night);
  assert.equal(one.notices.length, 0);
  await one.minute("2026-12-22T08:00+02:00");
  assert.deepEqual(one.notices.map(({ to, title, body, sessionId, projectId, actions, tap }) => ({ to, title, body, sessionId, projectId, actions, tap })), [{
    to: { userId: "olena", spaceId: "home" }, title: "Склад", body: "Привіт! На сьогодні: Лист майстерні · Рахунок за глину · Вітрина · ще 3",
    sessionId: undefined, projectId: "p", actions: [{ id: "open", title: "Відкрити", mode: "open" }, { id: "later", title: "Пізніше", mode: "background" }],
    tap: "open",
  }]);
  assert.equal(one.claimed(begun[0]!.sessionId), true, "its chat does not say it as well");
  await one.minute("2026-12-22T15:00+02:00");
  await one.minute("2026-12-23T08:00+02:00");
  assert.equal(one.notices.length, 2);
  assert.match(one.notices[1]!.body, /ще 3\. Більше не нагадаю\.$/);
  for (const day of [24, 25, 28]) await one.minute(`2026-12-${day}T09:00+02:00`);
  assert.equal(one.notices.length, 2);
});

test("read in its chat, muted or silenced with its agent: nothing; opened from the notice: no second one", async (t) => {
  const one = await server(t);
  const [read, muted, opened] = [await one.begin("Прочитана"), await one.begin("Тиха"), await one.begin("Відкрита")];
  await one.minute("2026-12-22T10:00+02:00");
  for (const { sessionId } of [read, muted, opened]) one.happens(sessionId, "assistant/message", answer);
  one.read.set(read.sessionId, 1);
  assert.equal((await one.ask(`matters/${muted.id}/mute`)).muted, true);
  await one.minute("2026-12-22T10:05+02:00");
  assert.deepEqual(one.notices.map(({ body, sessionId }) => [body, sessionId]), [["Відкрита: готово, чекає на тебе", opened.sessionId]]);
  assert.equal((await one.press(one.notices[0]!, "open", "bohdan")).status, "stale");
  assert.equal((await one.press(one.notices[0]!, "pay")).status, "stale");
  assert.deepEqual(await one.press(one.notices[0]!, "open"), {
    status: "done", open: { projectId: "p", intent: `matter:${one.agent.id}:${opened.id}` },
  });
  await one.minute("2026-12-23T08:00+02:00");
  assert.equal(one.notices.length, 1);
});

test("later: three hours on it comes again", async (t) => {
  const one = await server(t);
  const { sessionId } = await one.begin("Лист");
  await one.minute("2026-12-22T10:00+02:00");
  one.happens(sessionId, "assistant/message", answer);
  await one.minute("2026-12-22T10:05+02:00");
  assert.deepEqual(await one.press(one.notices[0]!, "later"), { status: "done" });
  await one.minute("2026-12-22T13:04+02:00");
  assert.equal(one.notices.length, 1);
  await one.minute("2026-12-22T13:06+02:00");
  assert.deepEqual(one.notices.map(({ body }) => body), ["Лист: готово, чекає на тебе", "Лист: готово, чекає на тебе"]);
});

test("a question and a permission by day: told at once, once, in place of the host's; the next question starts anew", async (t) => {
  const one = await server(t);
  const [first, second] = [await one.begin("Лист"), await one.begin("Печі")];
  await one.minute("2026-12-22T10:00+02:00");
  assert.equal(one.asks(first.sessionId), "held");
  await one.settle();
  assert.deepEqual([one.notices.map(({ body }) => body), one.told], [["Лист: є запитання до тебе"], [first.sessionId]]);
  assert.equal(one.asks(second.sessionId, {}, "permission"), "held");
  await one.settle();
  assert.equal(one.notices[1]!.body, "Печі: потрібен твій дозвіл");
  await one.minute("2026-12-22T10:05+02:00");
  assert.equal(one.notices.length, 2);
  // The same turn asks once more. Two were heard today: it waits for the morning.
  assert.equal(one.asks(first.sessionId, { lastTurnAt: at("2026-12-22T10:00+02:00") }), "held");
  await one.minute("2026-12-22T11:00+02:00");
  assert.equal(one.notices.length, 2);
  await one.minute("2026-12-23T08:00+02:00");
  assert.equal(one.notices[2]!.body, "Привіт! На сьогодні: Печі · Лист. Востаннє нагадую: Печі.");
});

test("a question at night waits for the morning; the host keeps it until it is told", async (t) => {
  const one = await server(t);
  const { sessionId } = await one.begin("Лист");
  await one.minute("2026-12-22T01:00+02:00");
  assert.equal(one.asks(sessionId), "held");
  await one.minute("2026-12-22T03:00+02:00");
  assert.deepEqual([one.notices.length, one.told], [0, []]);
  await one.minute("2026-12-22T08:00+02:00");
  assert.deepEqual([one.notices.map(({ body }) => body), one.told], [["Привіт! На сьогодні: Лист"], [sessionId]]);
});

test("the host tells what is not a matter's, and a matter's when its records cannot be read; a muted one nobody", async (t) => {
  const one = await server(t);
  const { id, sessionId } = await one.begin("Лист");
  await one.minute("2026-12-22T10:00+02:00");
  assert.equal(one.asks("ordinary"), false);
  await one.ask(`matters/${id}/mute`);
  assert.equal(one.asks(sessionId), "done");
  writeFileSync(join(one.dir, "home", "packages", "agents", "matters", `${one.agent.id}.json`), "{");
  const error = console.error;
  console.error = () => undefined;
  try { assert.throws(() => one.asks(sessionId)); await one.settle(); } finally { console.error = error; }
  assert.equal(one.notices.length, 0);
});

test("an agent that is to be silent never sounds, nor do its matters' chats", async (t) => {
  const one = await server(t, { notify: "off" });
  const { sessionId } = await one.begin("Лист");
  await one.minute("2026-12-22T10:00+02:00");
  one.happens(sessionId, "assistant/message", answer);
  await one.minute("2026-12-22T10:05+02:00");
  assert.deepEqual([one.notices.length, one.claimed(sessionId), one.asks(sessionId)], [0, true, "done"]);
  await one.minute("2026-12-22T10:10+02:00");
  assert.equal(one.notices.length, 0);
});

const asked = (...texts: string[]) => [{ runId: "r1", status: "ok", trigger: "schedule", startedAt: at("2026-12-21T12:00+02:00"), needs: texts.map((text) => ({ text })) }] as unknown as ScheduleTask["history"];
const setAside = (text: string) => [{ id: "n1", text, at: 1, by: "user" }] as unknown as ScheduleTask["nextWake"];

test("the morning: what its reports ask, once a day, with no matters at all; the page of the agent opens", async (t) => {
  const one = await server(t);
  one.task().history = asked("Перевірити ключ npm", "Оновити угоду Apple");
  await one.minute("2026-12-22T07:59+02:00");
  assert.equal(one.notices.length, 0);
  await one.minute("2026-12-22T08:00+02:00");
  assert.deepEqual(one.notices.map(({ title, body, sessionId }) => [title, body, sessionId]), [["Склад", "Привіт! На сьогодні: Перевірити ключ npm · Оновити угоду Apple", undefined]]);
  assert.deepEqual(await one.press(one.notices[0]!, "open"), { status: "done", open: { projectId: "p", intent: `agent:${one.agent.id}` } });
  for (const time of ["08:01", "09:30", "14:00"]) await one.minute(`2026-12-22T${time}+02:00`);
  assert.equal(one.notices.length, 1);
  await one.minute("2026-12-23T08:00+02:00");
  assert.equal(one.notices.length, 2);
  one.task().history![0]!.needs!.forEach((need) => { need.done = { at: 1, by: "user" }; });
  await one.minute("2026-12-24T08:00+02:00");
  assert.equal(one.notices.length, 2, "settled: nothing to say");
});

test("the morning: a matter and a request in one notice, the matter first and not reminded of again that day", async (t) => {
  const one = await server(t);
  const { sessionId } = await one.begin("Лист майстерні");
  await one.minute("2026-12-21T23:00+02:00");
  one.happens(sessionId, "assistant/message", answer);
  one.task().history = asked("Перевірити ключ npm");
  await one.minute("2026-12-22T08:00+02:00");
  assert.deepEqual([one.notices.map(({ body }) => body), one.told], [["Привіт! На сьогодні: Лист майстерні · Перевірити ключ npm"], [sessionId]]);
  await one.minute("2026-12-22T12:00+02:00");
  assert.equal(one.notices.length, 1);
});

test("the morning is one of the day's two: after it a single matter still sounds, the next waits", async (t) => {
  const one = await server(t);
  one.task().history = asked("Перевірити ключ npm");
  const [first, second] = [await one.begin("Лист"), await one.begin("Печі")];
  await one.minute("2026-12-22T08:00+02:00");
  one.happens(first.sessionId, "assistant/message", answer);
  await one.minute("2026-12-22T10:00+02:00");
  one.happens(second.sessionId, "assistant/message", answer);
  await one.minute("2026-12-22T11:00+02:00");
  assert.deepEqual(one.notices.map(({ body }) => body), ["Привіт! На сьогодні: Перевірити ключ npm", "Лист: готово, чекає на тебе"]);
  await one.minute("2026-12-23T08:00+02:00");
  assert.match(one.notices[2]!.body, /Печі/);
});

test("the morning later: three hours on it comes again, and is kept over a restart in between", async (t) => {
  const one = await server(t);
  one.task().history = asked("Перевірити ключ npm");
  await one.minute("2026-12-22T08:00+02:00");
  assert.equal((await one.press(one.notices[0]!, "later", "bohdan")).status, "stale");
  assert.deepEqual(await one.press(one.notices[0]!, "later"), { status: "done" });
  assert.equal((await one.press(one.notices[0]!, "later")).status, "stale");
  assert.equal(JSON.parse(readFileSync(join(one.dir, "home", "packages", "agents", "matters", `${one.agent.id}.morning`), "utf8")).day, "2026-12-22");
  await one.minute("2026-12-22T10:59+02:00");
  assert.equal(one.notices.length, 1);
  await one.minute("2026-12-22T11:01+02:00");
  await one.minute("2026-12-22T15:00+02:00");
  assert.equal(one.notices.length, 2);
});

test("the morning by «Notify me»: what is set aside only on every update and only for a wake of today; silent, paused or stopped: nothing", async (t) => {
  const bodies = async (extra: Partial<ScheduleTaskInput>, change: (task: ScheduleTask) => void = () => undefined): Promise<string[]> => {
    let said: string[] = [];
    await t.test(JSON.stringify(extra), async (inner) => {
      const one = await server(inner, extra);
      one.task().history = asked("Перевірити ключ npm");
      one.task().nextWake = setAside("Звірити залишки глини — по всіх складах");
      change(one.task());
      await one.minute("2026-12-22T08:00+02:00");
      said = one.notices.map(({ body }) => body);
    });
    return said;
  };
  const today = (task: ScheduleTask) => { task.nextRunAt = at("2026-12-22T18:00+02:00"); };
  assert.deepEqual(await bodies({}, today), ["Привіт! На сьогодні: Перевірити ключ npm"]);
  assert.deepEqual(await bodies({ notify: "updates" }, today), ["Привіт! На сьогодні: Перевірити ключ npm · Звірити залишки глини"]);
  assert.deepEqual(await bodies({ notify: "updates" }), ["Привіт! На сьогодні: Перевірити ключ npm"], "its next wake is another day");
  assert.deepEqual(await bodies({ notify: "off" }, today), []);
  assert.deepEqual(await bodies({ enabled: false }), []);
  assert.deepEqual(await bodies({}, (task) => { task.tripped = { at: 1, reason: "failures" } as unknown as ScheduleTask["tripped"]; }), []);
});

test("the morning in its own words: an agent whose report opened the day sends no list, a quiet run leaves it the list", async (t) => {
  const one = await server(t);
  const run = { runId: "r2", status: "ok", signal: "update", opensDay: true, trigger: "schedule", startedAt: at("2026-12-22T07:30+02:00") };
  one.task().history = [run, ...asked("Перевірити ключ npm")!] as unknown as ScheduleTask["history"];
  await one.minute("2026-12-22T08:00+02:00");
  assert.equal(one.notices.length, 0);
  one.task().history![0]!.status = "running";
  await one.minute("2026-12-22T08:01+02:00");
  assert.equal(one.notices.length, 0, "it is writing it now");
  Object.assign(one.task().history![0]!, { status: "ok", signal: "quiet" });
  await one.minute("2026-12-22T08:02+02:00");
  assert.deepEqual(one.notices.map(({ body }) => body), ["Привіт! На сьогодні: Перевірити ключ npm"]);
});
