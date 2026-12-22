// A matter of the coach's waits for the person: when they hear of it, in which words, and where it leads.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { JsonObject, RouteRequest, SessionEvent, SessionProjection, SpaceContext } from "@polyth/contracts";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import { SERVER_TURN_STOPPED_BUS, SERVER_VOICE_NOTICES, serverServiceKey, SESSION_ATTENTION_SERVICE } from "@polyth/plugins";
import type { CoachStore } from "../src/index.ts";
import registerPackage, { type PersonalCoachService } from "../src/serverEntry.ts";
import { fakePeople } from "./fakePeople.ts";
import { coachRow } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";

type Notice = { key: string; title: string; body: string; sessionId?: string; projectId?: string; actions?: Array<{ id: string; title: string; mode: string }> };
type Answer = { status: string; message?: string; open?: JsonObject };
/** A morning message at 8:30 and quiet hours from 22 to 8, in UTC. */
const at = (day: number, time: string): number => Date.parse(`2026-12-${day}T${time}:00Z`);
const HEALTH = "Фізіотерапевт для коліна";

/** The whole package on a host of fakes; its own timers are what looks. */
async function server(t: TestContext, setup: (store: CoachStore) => void = () => {}) {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: at(21, "20:00") });
  const root = tempDir("coach-remind-");
  const space = (userId: string): SpaceContext => ({ spaceId: "home", spaceSlug: "home", userId, role: "owner", deployment: "local-trusted", storageDir: root });
  const chats = new Map<string, Partial<SessionProjection>>();
  const logs = new Map<string, SessionEvent[]>();
  const read = new Map<string, number>();
  const notices: Array<Notice & { to: JsonObject }> = [];
  const told: string[] = [];
  const failing = { deliver: 0 };
  let claims: { owns(id: string): boolean; attention(request: JsonObject): "held" | "done" | false } | undefined;
  let press: ((input: JsonObject) => Promise<Answer>) | undefined;
  let stopped: ((event: JsonObject) => unknown) | undefined;
  const projection = (id: string) => ({ id, projectId: "coach-1", spaceId: "home", status: "idle", updatedAt: 1, ...chats.get(id) }) as SessionProjection;
  const sessions = {
    list: async () => [], archive: async () => {}, autoAcceptSet: async () => {}, send: async () => ({}),
    create: async () => { const id = `c${chats.size + 1}`; chats.set(id, { status: "working" }); return { id }; },
    snapshot: async (id: string) => projection(id),
    said: async () => ({ messages: [], before: null }), searchSaid: async () => ({ hits: [], total: 0, before: null }), saidDays: async () => [],
  };
  const project = coachRow("coach-1", "home", "Коліно і я");
  const services = new Map<string, unknown>([
    [serverServiceKey("harness.capabilities").id, createCapabilityContributionRegistry()],
    [SERVER_VOICE_NOTICES.id, {
      deliver: async (to: JsonObject, notice: Notice) => { if (failing.deliver-- > 0) throw new Error("offline"); notices.push({ ...notice, to }); },
      onAction: (_namespace: string, handler: typeof press) => { press = handler; return () => { press = undefined; }; },
    }],
    [SESSION_ATTENTION_SERVICE.id, { claimTurnNotifications: (owns: (id: string) => boolean, { attention }: { attention: NonNullable<typeof claims>["attention"] }) => {
      claims = { owns, attention };
      return { dispose() { claims = undefined; }, told: (id: string) => { told.push(id); } };
    } }],
    [SERVER_TURN_STOPPED_BUS.id, { subscribe: (listener: typeof stopped) => { stopped = listener; return { dispose() { stopped = undefined; } }; } }],
  ]);
  const visible = (userId: string) => ({ get: async (id: string) => (id === "coach-1" && userId === "olena" ? project : undefined) });
  const host = {
    pluginId: "personal-coach", people: fakePeople(root),
    services: { provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); }, get: (key: { id: string }) => services.get(key.id), require: (key: { id: string }) => services.get(key.id) },
    projects: { get: async (id: string) => (id === "coach-1" ? project : undefined), list: async () => [project] },
    forSpace: (ctx: SpaceContext) => ({ projects: visible(ctx.userId), sessions }),
    personSpaceContext: (userId: string) => space(userId),
    projectTemplates: { register: () => () => {}, projects: () => [{ id: "coach-1", spaceId: "home", ownerUserId: "olena" }] },
    events: { append: async () => ({ seq: 1 }) },
    store: {
      latestSeq: async (id: string) => logs.get(id)?.length ?? 0, events: async (id: string) => logs.get(id) ?? [],
      personStates: ([id]: string[], userId: string) => (userId === "olena" && read.has(id!) ? { [id!]: { readSeq: read.get(id!) } } : {}),
    },
  };
  const settle = async () => { for (let turn = 0; turn < 60; turn += 1) await new Promise((done) => { setImmediate(done); }); };
  let pkg = registerPackage(host as never);
  const service = () => services.get(serverServiceKey("personal-coach").id) as PersonalCoachService;
  const store = await service().forProject(space("olena"), "coach-1");
  store.updateProfile({ timeZone: "UTC", onboardingState: "complete", rhythm: "off" });
  store.setLocale("uk");
  store.setReminderPrefs({ enabled: true, quietHours: { startMinute: 22 * 60, endMinute: 8 * 60 } } as never);
  setup(store);
  await pkg.onEnable!(); await settle();
  t.after(async () => { await pkg.onDisable!(); assert.deepEqual([claims, press, stopped], [undefined, undefined, undefined]); });
  const ask = async (path: string, body: JsonObject = {}) => {
    let answer: any;
    const url = new URL(`http://x/api/personal-coach/standing/${path}`);
    await pkg.routes!({ method: "POST", path: url.pathname, url, space: space("olena"), requireCapability() {}, body: async () => ({ ...body, projectId: "coach-1" }), json: (_code: number, value: unknown) => { answer = value; } } as unknown as RouteRequest);
    return answer;
  };
  const happens = (sessionId: string, type: string, chat: Partial<SessionProjection> = {}) => {
    const log = logs.get(sessionId) ?? [];
    logs.set(sessionId, [...log, { id: `${sessionId}:${log.length + 1}`, sessionId, seq: log.length + 1, time: Date.now(), type, data: {}, v: 1 } as unknown as SessionEvent]);
    chats.set(sessionId, { ...chats.get(sessionId), status: "idle", lastTurnAt: Date.now(), updatedAt: Date.now(), ...chat });
  };
  return {
    notices, told, read, ask, happens, failing, settle,
    store: () => service().forProject(space("olena"), "coach-1"),
    matters: async () => (await service().mattersForProject(space("olena"), "coach-1")).list(),
    owns: (id: string) => claims!.owns(id),
    begin: async (title: string): Promise<{ id: string; sessionId: string }> => ask("matters", { text: title, title, projectId: "coach-1" }),
    ends(sessionId: string) { happens(sessionId, "assistant/message"); stopped!({ sessionId, reason: "completed" }); },
    asks(sessionId: string) {
      happens(sessionId, "question/asked", { status: "waiting", attention: { questions: 1, permissions: 0, unread: 0 } } as never);
      return claims!.attention({ sessionId, kind: "question" });
    },
    /** The minute that ends at this moment. */
    async minute(day: number, time: string) { t.mock.timers.setTime(at(day, time) - 60_000); await settle(); t.mock.timers.tick(60_000); await settle(); },
    press: (notice: Notice, actionId: string, userId = "olena") => press!({ account: { userId, spaceId: "home" }, notification: { id: "n", key: notice.key, projectId: "coach-1" }, actionId }),
    async restart() { await pkg.onDisable!(); pkg = registerPackage(host as never); await pkg.onEnable!(); await settle(); },
  };
}
const morning = (store: CoachStore) => store.setMoment({ kind: "morning", enabled: true, minuteOfDay: 510 });
/** So many of the day's messages are taken already. */
const spent = (store: CoachStore, day: number, count: number) => {
  for (let i = 0; i < count; i += 1) {
    const { row } = store.createOutreach({ kind: "silence", key: `spent:${day}:${i}`, dateKey: `2026-12-${day}`, dueAt: at(day, "08:01"), payload: {}, expiresAt: at(day, "23:00") });
    store.markOutreach(row.id, { status: "sent", sentAt: at(day, "08:01") });
  }
};

test("a matter that waits is told without its name, and its notice opens its page", async (t) => {
  const one = await server(t);
  const { id, sessionId } = await one.begin(HEALTH);
  assert.equal(one.owns(sessionId), true, "its chat does not tell it with its title");
  assert.equal(one.owns("another"), false);
  await one.minute(22, "10:00");
  one.ends(sessionId);
  await one.minute(22, "10:05");
  assert.deepEqual(one.notices.map(({ key: _, ...notice }) => notice), [{
    to: { userId: "olena", spaceId: "home" }, title: "Справа чекає на тебе", body: "Coach", projectId: "coach-1",
    actions: [{ id: "open", title: "Відкрити", mode: "open" }, { id: "later", title: "Пізніше", mode: "background" }], tap: "open",
  }]);
  const [notice] = one.notices;
  assert.deepEqual(one.told, [sessionId]);
  assert.equal((await one.press(notice!, "open", "bohdan")).status, "stale");
  assert.equal((await one.press(notice!, "pay")).status, "stale");
  assert.equal((await one.matters())[0]!.lookedAt, undefined);
  assert.deepEqual(await one.press(notice!, "open"), { status: "done", open: { projectId: "coach-1", intent: `matter:${id}` } });
  assert.equal((await one.matters())[0]!.lookedAt, at(22, "10:05"));
  await one.minute(23, "10:06");
  assert.equal(one.notices.length, 1, "what was opened is not told again");
});

test("«Пізніше» comes again in three hours, even when the day's messages are spent", async (t) => {
  const one = await server(t);
  const begun = [await one.begin(HEALTH), await one.begin("Лист")];
  await one.minute(22, "10:00");
  for (const { sessionId } of begun) one.ends(sessionId);
  await one.minute(22, "10:05");
  assert.deepEqual(one.notices.map(({ title }) => title), ["2 справи чекають на тебе"]);
  assert.deepEqual((await one.press(one.notices[0]!, "open")).open, { projectId: "coach-1", intent: "matters" });
  assert.deepEqual(await one.press(one.notices[0]!, "later"), { status: "done", message: "Нагадаю о 13:05" });
  assert.equal((await one.press(one.notices[0]!, "later")).status, "stale");
  spent(await one.store(), 22, 3);
  await one.minute(22, "13:00");
  assert.equal(one.notices.length, 1);
  await one.minute(22, "13:06");
  assert.equal(one.notices.length, 2);
});

test("what waits in the morning goes with the coach's own morning message, once, also when its delivery is tried again", async (t) => {
  const one = await server(t, morning);
  const begun = [await one.begin(HEALTH), await one.begin("Лист"), await one.begin("Меню")];
  await one.minute(21, "23:00");
  for (const { sessionId } of begun.slice(0, 2)) one.ends(sessionId);
  assert.equal(one.asks(begun[2]!.sessionId), "held");
  await one.settle();
  for (const [day, time] of [[21, "23:10"], [22, "03:00"], [22, "08:01"], [22, "08:20"]] as const) await one.minute(day, time);
  assert.deepEqual([one.notices, one.told], [[], []]);
  one.failing.deliver = 1;
  await one.minute(22, "08:30");
  assert.equal(one.notices.length, 0);
  await one.minute(22, "08:32");
  assert.deepEqual(one.notices.map(({ title, body, actions }) => [title, body, actions!.map(({ id }) => id)]),
    [["Добрий ранок", "Як ти сьогодні? 3 справи чекають на тебе", ["mood-3", "mood-1"]]]);
  assert.deepEqual(one.told.toSorted(), begun.map(({ sessionId }) => sessionId).toSorted());
  for (const time of ["08:33", "09:00", "15:00"]) await one.minute(22, time);
  assert.equal(one.notices.length, 1);
  // Nothing new the next day but the second and last reminder: again in the same message.
  await one.minute(23, "08:15"); await one.minute(23, "08:31");
  assert.deepEqual(one.notices.slice(1).map(({ title }) => title), ["Добрий ранок"]);
  assert.match(one.notices[1]!.body, /3 справи/);
  await one.minute(24, "08:31");
  assert.equal(one.notices[2]!.body, "Як ти сьогодні?");
});

test("without a morning message the end of the coach's own quiet hours is the hour; its notices count in the day's limit", async (t) => {
  const one = await server(t, (store) => store.setReminderPrefs({ quietHours: { startMinute: 21 * 60, endMinute: 9 * 60 } } as never));
  const first = await one.begin(HEALTH); const second = await one.begin("Лист");
  await one.minute(21, "21:30");
  one.ends(first.sessionId);
  await one.minute(22, "08:30");
  assert.equal(one.notices.length, 0, "the base alone would speak at eight");
  await one.minute(22, "09:00");
  assert.equal(one.notices.length, 1);
  spent(await one.store(), 22, 2);
  one.ends(second.sessionId);
  await one.minute(22, "12:00");
  assert.equal(one.notices.length, 1, "two others and this one are the three of the day");
  await one.minute(23, "09:00");
  assert.deepEqual(one.notices.slice(1).map(({ title }) => title), ["2 справи чекають на тебе"]);
});

test("silent when muted, read in its chat, or when the coach is not to write at all; the host does not say it instead", async (t) => {
  const one = await server(t);
  const [muted, read, off] = [await one.begin("Тиха"), await one.begin("Прочитана"), await one.begin(HEALTH)];
  await one.minute(22, "10:00");
  await one.ask(`matters/${muted.id}/mute`);
  assert.equal(one.asks(muted.sessionId), "held");
  one.ends(read.sessionId); one.read.set(read.sessionId, 1);
  await one.minute(22, "10:05");
  assert.deepEqual([one.notices.length, one.told.includes(muted.sessionId)], [0, true]);
  (await one.store()).setReminderPrefs({ enabled: false } as never);
  assert.equal(one.asks(off.sessionId), "held");
  await one.minute(22, "10:10");
  assert.deepEqual([one.notices.length, one.told.includes(off.sessionId), one.owns(off.sessionId)], [0, true, true]);
  // Written to again: what still waits is told.
  (await one.store()).setReminderPrefs({ enabled: true } as never);
  await one.minute(22, "10:20");
  assert.equal(one.notices.length, 1);
});

test("a question is told at once by day, and after a restart the coach still answers for its matters", async (t) => {
  const one = await server(t);
  const { sessionId } = await one.begin(HEALTH);
  await one.minute(22, "10:00");
  await one.restart();
  assert.equal(one.owns(sessionId), true);
  assert.equal(one.asks(sessionId), "held");
  await one.settle();
  assert.deepEqual(one.notices.map(({ title }) => title), ["Справа чекає на тебе"]);
});
