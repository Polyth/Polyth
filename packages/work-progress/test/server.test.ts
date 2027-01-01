import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { JsonObject, SessionProjection, SessionService, SpaceContext } from "@polyth/contracts";
import {
  createServerServiceRegistry, SERVER_DELEGATION_GATE, SERVER_TURN_STARTED_BUS, SERVER_TURN_STOPPED_BUS, SESSION_ATTENTION_SERVICE,
  type ServerPackageHost,
} from "@polyth/plugins";
import { createStore } from "@polyth/session";
import { createWorkProgress } from "../src/serverEntry.ts";
import type { WorkBrief, WorkDto } from "../src/work.ts";

type Chat = Partial<SessionProjection> & { id: string };

/** The package on a real store; only the chats' own service is a stand-in. */
async function rig(t: TestContext, {
  deployment = "local-trusted", sharing = {} as Record<string, string>, hidden = [] as string[], sendFails = false, onSend = async (): Promise<void> => {},
  settleMs = 0, againMs = 60_000,
} = {}) {
  const store = createStore(":memory:");
  const sent: { to: string; text: string; by: string }[] = [];
  const told: string[] = [];
  const withCounts = async (row: SessionProjection): Promise<SessionProjection> => ({
    ...row, attention: (await store.attentionFor([row.id]))[row.id] ?? { questions: 0, permissions: 0, unread: 0 },
    ...(sharing[row.id] ? { sharing: { access: sharing[row.id] } } : {}),
  } as SessionProjection);
  const sessions = (spaceId: string, userId: string) => ({
    async snapshot(id: string) {
      const row = await store.projection(id);
      if (!row || row.spaceId !== spaceId || hidden.includes(id)) throw Object.assign(new Error("session not found"), { code: "not-found" });
      return withCounts(row);
    },
    async summaries(query: object) {
      const page = await store.summaries!({ ...query, spaceId });
      return { ...page, sessions: await Promise.all(page.sessions.map(withCounts)) };
    },
    async send(to: string, { text }: { text: string }) {
      if (sendFails) throw Object.assign(new Error("The model is signed out"), { code: "unavailable" });
      sent.push({ to, text, by: userId });
      await store.append(to, "user/message", { text, author: { userId } });
      await onSend();
      return {};
    },
  }) as unknown as SessionService;
  const bus = <T>() => {
    const listeners = new Set<(event: T) => void>();
    return { publish: (event: T) => { for (const one of listeners) one(event); }, subscribe: (one: (event: T) => void) => { listeners.add(one); return { dispose: () => { listeners.delete(one); } }; } };
  };
  const started = bus<{ sessionId: string; turnId: string }>();
  const stopped = bus<{ sessionId: string; reason: "completed" }>();
  const services = createServerServiceRegistry();
  services.provide(SERVER_TURN_STARTED_BUS, started);
  services.provide(SERVER_TURN_STOPPED_BUS, stopped);
  services.provide(SESSION_ATTENTION_SERVICE, { waitingForPerson: (id: string) => { told.push(id); } });
  const host = {
    deployment, store, services,
    projects: { get: async (id: string) => ({ id, spaceId: "space" }), list: async () => [{ id: "p", spaceId: "space" }] },
    forSpace: ({ spaceId, userId }: SpaceContext) => ({ sessions: sessions(spaceId, userId) }),
    systemSpaceContext: (spaceId: string) => ({ spaceId, userId: "system:polyth-runtime", storageDir: "/nowhere" }),
    events: {
      async append(id: string, type: string, data: JsonObject, opts?: object) {
        if ((await store.projection(id))?.status === "archived") throw Object.assign(new Error("session is archived"), { code: "conflict" });
        return store.append(id, type, data, opts);
      },
    },
  } as unknown as ServerPackageHost;
  const entry = createWorkProgress(host, { settleMs, againMs });
  await entry.onEnable?.();
  t.after(async () => { await entry.onDisable?.(); await store.close(); });

  const ask = async <T>(method: string, path: string, body: JsonObject = {}, space = "space"): Promise<T> => {
    let answer: unknown;
    const url = new URL(`http://x/api/sessions/${path}`);
    const handled = await entry.routes!({
      method, path: url.pathname, url, space: { spaceId: space, userId: "person" }, body: async () => body, json: (_status: number, value: unknown) => { answer = value; },
    } as never);
    assert.equal(handled, true);
    return answer as T;
  };
  return {
    store, sent, told, entry,
    chat: (row: Chat) => store.upsertProjection({ spaceId: "space", projectId: "p", title: row.id, status: "idle", createdAt: 1, updatedAt: 1, lastTurnAt: 1, ...row } as SessionProjection),
    patch: (id: string, more: Partial<SessionProjection>) => store.patchProjection!(id, (row) => ({ ...row, ...more })),
    /** An agent in `id` opens a chat, or writes to the chat `to`. */
    refusal: async (id: string, to?: string) => {
      const refused = await services.get(SERVER_DELEGATION_GATE)!.refusal(id, to);
      return refused && `${refused.reason}\n${refused.advice}`;
    },
    ends: async (sessionId: string) => { stopped.publish({ sessionId, reason: "completed" }); await settle(); },
    begins: async (sessionId: string) => { started.publish({ sessionId, turnId: "t" }); await settle(); },
    brief: (id = "main") => ask<WorkBrief>("GET", `${id}/work?brief=1`),
    ask,
    types: async (id = "main") => (await store.events(id)).map(({ type }) => type),
  };
}

/** Long enough for a zero timer and the reads behind it. */
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((done) => setTimeout(done, 1)); };
const code = (expected: string) => (error: { code?: string }) => error.code === expected;

async function twoHelpers(t: TestContext, options: Parameters<typeof rig>[1] = {}) {
  const work = await rig(t, options);
  await work.chat({ id: "main", costTotal: 40 });
  await work.chat({ id: "one", parentId: "main", costTotal: 30 });
  await work.chat({ id: "two", parentId: "one", costTotal: 6.4, status: "working" });
  return work;
}

test("the page counts helpers of helpers, from whichever of their chats it is asked", async (t) => {
  const work = await twoHelpers(t);
  await work.chat({ id: "fork", parentId: "main", forkOf: "main", costTotal: 500 });
  await work.chat({ id: "idle", parentId: "main", lastTurnAt: undefined, costTotal: 0 });
  await work.chat({ id: "foreign", parentId: "main", spaceId: "other", costTotal: 500 });
  await work.store.append("main", "user/message", { text: "Do the big thing" });
  await work.store.append("one", "assistant/message", { text: "Result: The first half is in." });
  await work.store.append("one", "turn/stopped", { reason: "completed" });
  for (const id of ["main", "two"]) {
    const dto = await work.ask<WorkDto>("GET", `${id}/work`);
    assert.deepEqual([dto.sessionId, dto.total, dto.working, dto.cost, dto.editable], ["main", 2, 1, 76.4, true]);
    assert.deepEqual(dto.entries.map((entry) => entry.kind === "helper" ? [entry.id, entry.state, entry.line] : entry.said), [
      ["two", "working", undefined], ["one", "done", "The first half is in."], [{ text: "Do the big thing" }],
    ]);
  }
  await assert.rejects(work.ask("GET", "main/work", {}, "other"), code("not-found"));
});

test("without a limit, or with money left, helpers start as ever", async (t) => {
  const work = await twoHelpers(t);
  assert.equal(await work.refusal("main"), undefined);
  await work.ask("PUT", "main/work/limit", { cost: 100 });
  assert.equal(await work.refusal("one"), undefined);
  assert.deepEqual((await work.brief()).limit, { cost: 100 });
  assert.deepEqual(await work.types(), ["work/limit-set"]);
});

test("a spent limit refuses a start, lets the rest finish and only then asks", async (t) => {
  const work = await twoHelpers(t);
  await work.ask("PUT", "main/work/limit", { cost: 75 });
  // A helper deep in the work is refused for the same limit, once in the log.
  for (const id of ["two", "main"]) assert.match((await work.refusal(id))!, /\$76\.40 of \$75.*\n[\s\S]*Polyth asks the person/);
  await work.ends("main");
  assert.equal((await work.brief()).limit!.ask, undefined, "someone is still at work");
  await work.patch("two", { status: "idle", costTotal: 8 });
  await work.patch("main", { status: "working" });
  await work.ends("two");
  assert.equal((await work.brief()).limit!.ask, undefined, "the main chat was just woken");
  await work.patch("main", { status: "idle" });
  await work.ends("main");
  const { limit, waits } = await work.brief();
  assert.deepEqual([limit!.ask!.spent, waits], [78, true]);
  await work.ends("main");
  assert.deepEqual(await work.types(), ["work/limit-set", "work/limit-held", "ask/opened"]);
  assert.deepEqual(work.told, ["main"]);
});

/** The work stands at the question. */
async function asked(t: TestContext, options: Parameters<typeof rig>[1] = {}) {
  const work = await twoHelpers(t, options);
  await work.patch("two", { status: "idle" });
  await work.ask("PUT", "main/work/limit", { cost: 75 });
  await work.refusal("main");
  await work.ends("main");
  assert.ok((await work.brief()).limit!.ask);
  return work;
}

test("raising the limit closes the question and tells the chat to go on", async (t) => {
  const work = await asked(t);
  const still = await work.ask<WorkBrief>("PUT", "main/work/limit", { cost: 76, say: "Go on" });
  assert.deepEqual([still.limit!.cost, !!still.limit!.ask, work.sent.length], [76, true, 0], "no room yet, so it still asks");
  const after = await work.ask<WorkBrief>("PUT", "main/work/limit", { cost: 100, say: "Go on, the limit is $100." });
  assert.deepEqual([after.limit, after.waits], [{ cost: 100 }, false]);
  assert.deepEqual(work.sent, [{ to: "main", text: "Go on, the limit is $100.", by: "person" }]);
  assert.equal(await work.refusal("main"), undefined);
  await work.ends("main");
  assert.equal((await work.brief()).waits, false);
});

test("a limit taken away while it holds the work lets it go on too", async (t) => {
  const work = await twoHelpers(t);
  await work.ask("PUT", "main/work/limit", { cost: 75 });
  await work.refusal("main");
  await work.ask("PUT", "main/work/limit", { cost: null, say: "Go on" });
  assert.equal(work.sent.length, 1);
  assert.equal((await work.brief()).limit, undefined);
  assert.equal(await work.refusal("main"), undefined);
});

test("finishing keeps the limit and is not asked about again until the person wants something new", async (t) => {
  const work = await asked(t);
  const after = await work.ask<WorkBrief>("POST", "main/work/finish", { say: "Finish up." });
  assert.deepEqual([after.limit, after.waits, work.sent.at(-1)!.text], [{ cost: 75 }, false, "Finish up."]);
  assert.match((await work.refusal("main"))!, /already chosen to finish/);
  await work.ends("main");
  assert.equal((await work.brief()).waits, false);
  await assert.rejects(work.ask("POST", "main/work/finish", {}), code("conflict"));
  await work.store.append("main", "user/message", { text: "Now the other half, please" });
  assert.match((await work.refusal("main"))!, /Polyth asks the person/);
  await work.ends("main");
  assert.equal((await work.brief()).waits, true);
});

test("when the chat cannot be told, the question and the limit stay as they were", async (t) => {
  const work = await asked(t, { sendFails: true });
  await assert.rejects(work.ask("POST", "main/work/finish", { say: "Finish up." }), code("unavailable"));
  await assert.rejects(work.ask("PUT", "main/work/limit", { cost: 100, say: "Go on" }), code("unavailable"));
  const { waits, limit } = await work.brief();
  assert.deepEqual([waits, limit!.cost, !!limit!.ask], [true, 75, true]);
});

test("the same while others are still at work: it asks when they have ended", async (t) => {
  const work = await twoHelpers(t, { sendFails: true });
  await work.ask("PUT", "main/work/limit", { cost: 75 });
  await work.refusal("main");
  await assert.rejects(work.ask("PUT", "main/work/limit", { cost: 100, say: "Go on" }), code("unavailable"));
  assert.deepEqual((await work.brief()).limit, { cost: 75 });
  await work.patch("two", { status: "idle" });
  await work.ends("two");
  assert.ok((await work.brief()).limit!.ask);
});

test("told to go on, the agent can hand work out at once", async (t) => {
  let tried: string | undefined = "not tried";
  const work = await asked(t, { onSend: async () => { tried = await work.refusal("main"); } });
  await work.ask("PUT", "main/work/limit", { cost: 100, say: "Go on" });
  assert.equal(tried, undefined);
  assert.deepEqual((await work.brief()).limit, { cost: 100 });
});

test("two answers at once tell the chat one thing", async (t) => {
  const work = await asked(t);
  await Promise.all([1, 2].map(() => work.ask("PUT", "main/work/limit", { cost: 100, say: "Go on" })));
  assert.deepEqual([work.sent.length, (await work.brief()).limit], [1, { cost: 100 }]);
});

test("a spent limit holds for every chat at rest, but a report goes up and who is at work is heard", async (t) => {
  const work = await twoHelpers(t);
  await work.chat({ id: "three", parentId: "main", costTotal: 1, status: "working" });
  await work.chat({ id: "copy", parentId: "one", forkOf: "one" });
  await work.chat({ id: "aside" });
  await work.ask("PUT", "main/work/limit", { cost: 75 });
  for (const to of ["one", "copy", "aside"]) assert.match((await work.refusal("main", to))!, /limit of this work is spent/, to);
  assert.match((await work.refusal("three", "one"))!, /is spent/, "a helper of the same work, but not one it works for");
  for (const [from, to] of [["two", "one"], ["two", "main"], ["three", "main"], ["main", "two"]] as const) assert.equal(await work.refusal(from, to), undefined, `${from} to ${to}`);
  // At work is what the page calls so: it waits for its own work and goes on by itself.
  await work.patch("one", { waits: [{ id: "w" }] as never });
  assert.equal(await work.refusal("main", "one"), undefined);
  await work.patch("one", { waits: undefined });
  // Somebody else's helper stands under the limit of its own work; their main chat may always be written to.
  assert.match((await work.refusal("aside", "one"))!, /is spent/);
  assert.equal(await work.refusal("aside", "main"), undefined);
});

test("refused again after words steered in under the question, it asks again", async (t) => {
  const work = await asked(t);
  // A helper's wake has the chat in a turn; what the person writes joins it, so no turn begins.
  await work.patch("main", { status: "working" });
  await work.store.append("main", "user/message", { text: "Try the other half too" });
  assert.match((await work.refusal("main"))!, /Polyth asks the person/);
  await work.patch("main", { status: "idle" });
  await work.ends("main");
  assert.equal((await work.brief()).waits, true);
  assert.deepEqual((await work.types()).filter((type) => type.startsWith("ask/")), ["ask/opened", "ask/closed", "ask/opened"]);
});

test("a picture alone answers the question as words do", async (t) => {
  const work = await asked(t);
  await work.store.append("main", "user/message", { text: "", attachments: [{ id: "a" }], author: { userId: "person" } } as never);
  await work.begins("main");
  assert.equal((await work.brief()).waits, false);
});

test("what held the work back can go without a turn: it looks again by itself", async (t) => {
  const work = await twoHelpers(t, { againMs: 5 });
  await work.patch("two", { status: "idle", paused: { at: 1, stopSeq: 1 } as never });
  await work.ask("PUT", "main/work/limit", { cost: 75 });
  await work.refusal("main");
  await work.ends("main");
  assert.equal((await work.brief()).waits, false, "a helper on pause is not done yet");
  await work.patch("two", { status: "archived" });
  await settle();
  assert.equal((await work.brief()).waits, true);
});

test("spent again at once after it was raised, it asks anew", async (t) => {
  const work = await asked(t, { onSend: async () => { await work.patch("one", { costTotal: 90 }); await work.refusal("main"); } });
  await work.ask("PUT", "main/work/limit", { cost: 100, say: "Go on" });
  await work.ends("main");
  assert.deepEqual((await work.brief()).limit!.ask?.spent, 136.4);
});

test("a chat that could not be told is asked about even when everyone has ended meanwhile", async (t) => {
  const work = await twoHelpers(t, { settleMs: 15, onSend: async () => { await settle(); throw Object.assign(new Error("The model is signed out"), { code: "unavailable" }); } });
  await work.patch("two", { status: "idle" });
  await work.ask("PUT", "main/work/limit", { cost: 75 });
  await work.refusal("main");
  await assert.rejects(work.ask("PUT", "main/work/limit", { cost: 100, say: "Go on" }), code("unavailable"));
  await settle();
  const { waits, limit } = await work.brief();
  assert.deepEqual([waits, limit!.cost], [true, 75]);
});

test("a question left open by a server that stopped halfway through a raise is closed", async (t) => {
  const work = await asked(t);
  await work.store.append("main", "work/limit-set", { cost: 100, spent: 76.4 });
  await work.entry.afterStart!();
  await settle();
  const { waits, limit } = await work.brief();
  assert.deepEqual([waits, limit], [false, { cost: 100 }]);
});

test("words written in the chat instead answer the question; a wake does not", async (t) => {
  const work = await asked(t);
  await work.store.append("main", "user/message", { text: "helper ended", sentBySessionId: "one" });
  await work.begins("main");
  assert.equal((await work.brief()).waits, true);
  await work.store.append("main", "user/message", { text: "Leave it, merge what is ready" });
  await work.begins("main");
  assert.equal((await work.brief()).waits, false);
  await work.ends("main");
  assert.equal((await work.brief()).waits, false, "nothing was refused since");
});

test("a question missed while the server was down is asked when it starts", async (t) => {
  const work = await twoHelpers(t);
  await work.ask("PUT", "main/work/limit", { cost: 75 });
  await work.refusal("main");
  await work.patch("two", { status: "idle" });
  await work.entry.afterStart!();
  await settle();
  assert.equal((await work.brief()).waits, true);
});

test("a start refused between turns is asked about without waiting for another one", async (t) => {
  const work = await twoHelpers(t);
  await work.patch("two", { status: "idle" });
  await work.ask("PUT", "main/work/limit", { cost: 75 });
  await work.refusal("main");
  await settle();
  assert.equal((await work.brief()).waits, true);
});

test("a fork starts without the limit of its source", async (t) => {
  const work = await asked(t);
  await work.store.copyTo("main", "fork");
  await work.chat({ id: "fork", parentId: "main", forkOf: "main", costTotal: 90 });
  await work.store.append("fork", "session/forked", { fromSessionId: "main" });
  assert.equal(await work.refusal("fork"), undefined);
  assert.equal((await work.brief("fork")).limit, undefined);
});

test("only someone who works in the chat may change its limit, and only to a sensible one", async (t) => {
  const viewer = await twoHelpers(t, { sharing: { main: "view" } });
  assert.equal((await viewer.brief()).editable, false);
  await assert.rejects(viewer.ask("PUT", "main/work/limit", { cost: 10 }), code("forbidden"));
  const work = await twoHelpers(t, { sharing: { main: "collaborate" } });
  for (const cost of [0, -5, 1.5, 100_001, "75", undefined]) await assert.rejects(work.ask("PUT", "main/work/limit", { cost } as JsonObject), code("invalid-input"), String(cost));
  await assert.rejects(work.ask("PUT", "main/work/limit", { cost: 10 }, "other"), code("not-found"));
  await work.patch("main", { status: "archived" });
  await assert.rejects(work.ask("PUT", "main/work/limit", { cost: 10 }), code("forbidden"));
  assert.deepEqual(await work.types(), []);
  const hosted = await twoHelpers(t, { deployment: "multi-tenant" });
  assert.equal((await hosted.brief()).editable, false, "nobody would be there to ask when the work ends");
});

test("who may open a helper but not the chat above it changes no limit there", async (t) => {
  const work = await twoHelpers(t, { hidden: ["main"] });
  const seen = await work.brief("one");
  assert.deepEqual([seen.sessionId, seen.editable], ["one", false], "the gate reads the limit of the whole work");
  await assert.rejects(work.ask("PUT", "one/work/limit", { cost: 10 }), code("forbidden"));
  // A chat whose opener is gone for good leads its own work.
  await work.chat({ id: "left", parentId: "deleted" });
  assert.equal((await work.brief("left")).editable, true);
});

test("a switched-off package holds nobody back and takes its question back until it is on again", async (t) => {
  const work = await asked(t);
  await work.entry.onDisable!();
  assert.equal(await work.refusal("main"), undefined);
  assert.equal((await work.brief()).waits, false, "nobody could answer it");
  await work.entry.onEnable!();
  await work.entry.afterStart!();
  await settle();
  assert.equal((await work.brief()).waits, true);
});

test("one chat that cannot be written to does not keep the others' questions open", async (t) => {
  const work = await asked(t);
  await work.chat({ id: "second", costTotal: 90 });
  await work.chat({ id: "its helper", parentId: "second" });
  await work.ask("PUT", "second/work/limit", { cost: 50 });
  await work.refusal("second");
  await settle();
  assert.equal((await work.brief("second")).waits, true);
  await work.patch("main", { status: "archived" });
  const warned = t.mock.method(console, "warn", () => {});
  await work.entry.onDisable!();
  assert.equal((await work.brief("second")).waits, false);
  assert.equal(warned.mock.callCount(), 1);
});

test("a check under way when the package is switched off asks nothing", async (t) => {
  const work = await twoHelpers(t, { settleMs: 60_000 });
  await work.patch("two", { status: "idle" });
  await work.ask("PUT", "main/work/limit", { cost: 75 });
  await work.refusal("main");
  // Its first read comes back only after everything was put away.
  const read = work.store.projection.bind(work.store);
  let first = true;
  t.mock.method(work.store, "projection", async (id: string) => {
    if (first) { first = false; await new Promise((done) => setTimeout(done, 10)); }
    return read(id);
  });
  await Promise.all([work.begins("main"), work.entry.onDisable!()]);
  await settle();
  assert.equal((await work.brief()).waits, false);
});

test("a server that stops leaves the question open", async (t) => {
  const work = await asked(t);
  await work.entry.stopIngress?.();
  await work.entry.onDisable!();
  assert.equal((await work.types()).at(-1), "ask/opened");
});
