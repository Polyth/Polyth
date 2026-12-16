import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SessionEvent, SessionProjection, SpaceContext } from "@polyth/contracts";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { createCoachSessionFlow } from "../src/sessionFlow.ts";
import {
  createCoachConversations,
  personalCoachConversationRoutes,
  plainPreview,
  PREVIEW_CACHE_MAX,
  TAIL_EVENTS,
} from "../src/conversations.ts";
import { personalCoachRoutes } from "../src/routes.ts";
import { createPersonalCoachService } from "../src/service.ts";
import { fakePeople } from "./fakePeople.ts";
import { coachRow, fakeProjects, notFoundShape, scoped } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";

const NOW = Date.parse("2026-12-12T10:00:00Z");
const space: SpaceContext = { spaceId: "a", userId: "u" } as SpaceContext;
const newStore = (): CoachStore => createCoachStore(join(tempDir(join(tmpdir(), "polyth-coach-day-")), "coach.db"), { now: () => NOW });

function row(id: string, patch: Partial<SessionProjection> = {}): SessionProjection {
  return { id, projectId: "p", spaceId: "a", createdAt: NOW - 1000, updatedAt: NOW - 1000, status: "idle", title: "Coach", ...patch };
}

function dayRig(store: CoachStore, rows: SessionProjection[]) {
  const sent: string[] = [];
  let created = 0;
  const flow = createCoachSessionFlow({
    store: async () => store,
    prepare: async () => {},
    context: async () => {},
    now: () => NOW,
    sessions: () => ({
      list: async () => rows,
      create: async (input) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const id = `day-${++created}`;
        rows.push(row(id, { title: input.title ?? "" }));
        return { id };
      },
      send: async (id, input) => { sent.push(`${id}:${input.text}`); return { turnId: "t" }; },
    }),
  });
  return { flow, sent, created: () => created };
}

test("day mode makes one chat per day, titled with the date, and resumes it", async () => {
  const store = newStore();
  const rows: SessionProjection[] = [];
  const rig = dayRig(store, rows);
  const first = await rig.flow(space, "p", { day: true });
  assert.deepEqual(first, { sessionId: "day-1", dayKey: "2026-12-12" });
  assert.equal(rows[0]!.title, "Saturday, Dec 12");
  assert.equal(rig.sent.length, 0); // no text: only resolved/created
  const again = await rig.flow(space, "p", { day: true, text: "Plan my day" });
  assert.deepEqual(again, { sessionId: "day-1", resumed: true, dayKey: "2026-12-12" });
  assert.deepEqual(rig.sent, ["day-1:Plan my day"]);
  assert.equal(rig.created(), 1);
  assert.equal(store.daySessionId("2026-12-12"), "day-1");
  assert.equal(store.canonicalSessionId(), undefined); // never takes over "Ask Coach"
  store.close();
});

test("the day's composer repeats a message by its id, never by its text", async () => {
  const store = newStore();
  const rig = dayRig(store, []);
  // The same words twice are two messages: the composer is used all day.
  await rig.flow(space, "p", { day: true, text: "ok" });
  await rig.flow(space, "p", { day: true, text: "ok" });
  assert.deepEqual(rig.sent, ["day-1:ok", "day-1:ok"]);
  // A retry or a second tab carries the same id and is not sent again...
  await rig.flow(space, "p", { day: true, text: "Move the walk", clientId: "m-1" });
  const retry = await rig.flow(space, "p", { day: true, text: "Move the walk", clientId: "m-1" });
  assert.deepEqual(retry, { sessionId: "day-1", resumed: true, dayKey: "2026-12-12" });
  assert.equal(rig.sent.filter((entry) => entry === "day-1:Move the walk").length, 1);
  // ...while the same words under a new id are a new message.
  await rig.flow(space, "p", { day: true, text: "Move the walk", clientId: "m-2" });
  assert.equal(rig.sent.filter((entry) => entry === "day-1:Move the walk").length, 2);
  await assert.rejects(rig.flow(space, "p", { day: true, text: "x", clientId: "y".repeat(65) }), { code: "invalid-input" });
  store.close();
});

test("concurrent day calls end with one chat", async () => {
  const store = newStore();
  const rig = dayRig(store, []);
  const results = await Promise.all([1, 2, 3].map(() => rig.flow(space, "p", { day: true })));
  assert.equal(rig.created(), 1);
  assert.equal(new Set(results.map((r) => r.sessionId)).size, 1);
  store.close();
});

test("an archived or deleted day chat is replaced and re-recorded", async () => {
  const store = newStore();
  const rows: SessionProjection[] = [];
  const rig = dayRig(store, rows);
  await rig.flow(space, "p", { day: true });
  rows[0]!.status = "archived";
  assert.equal((await rig.flow(space, "p", { day: true })).sessionId, "day-2");
  rows.length = 0; // deleted
  assert.equal((await rig.flow(space, "p", { day: true })).sessionId, "day-3");
  assert.equal(store.daySessionId("2026-12-12"), "day-3");
  // A recorded id of another project or Space is never adopted.
  store.setDaySessionId("2026-12-12", "foreign");
  rows.push(row("foreign", { projectId: "other" }));
  assert.notEqual((await rig.flow(space, "p", { day: true })).sessionId, "foreign");
  store.close();
});

test("day must be a boolean", async () => {
  const store = newStore();
  await assert.rejects(() => dayRig(store, []).flow(space, "p", { day: "yes" }), (c) => (c as { code?: string }).code === "invalid-input");
  store.close();
});

const ev = (seq: number, type: string, text: string, time = NOW): SessionEvent =>
  ({ id: `e${seq}`, sessionId: "s", seq, time, type, data: { text }, v: 1 });

test("previews are plain one-liners cut at a word", () => {
  assert.equal(plainPreview("## Hi **there**\n\n- first `item`\n- [link](http://x) _soft_"), "Hi there first item link soft");
  const long = plainPreview(`${"word ".repeat(80)}`);
  assert.ok(long.length <= 200 && long.endsWith("…") && !long.includes("  "));
});

test("previews drop a markdown table when prose surrounds it, and keep its cells when it stands alone", () => {
  const routine = [
    "Я створив у Коучі пропозицію рутини. Вона чекає на твоє рішення.",
    "",
    "| Статус | Час | Що робити |",
    "| --- | :---: | --- |",
    "| todo | 1-8 хв · Шия | Підборіддя назад |",
    "| todo | 8-12 хв | Присідання |",
    "",
    "Поки ти її не приймеш, нічого не зміниться.",
  ].join("\n");
  assert.equal(plainPreview(routine), "Я створив у Коучі пропозицію рутини. Вона чекає на твоє рішення. Поки ти її не приймеш, нічого не зміниться.");
  assert.equal(plainPreview("| Day | Plan |\n|---|---|\n| Mon | Walk |\n| Tue | Rest |"), "Day · Plan; Mon · Walk; Tue · Rest");
  assert.equal(plainPreview("Use a | b when unsure."), "Use a | b when unsure.");
});

function convRig(store: CoachStore, rows: SessionProjection[], logs: Record<string, SessionEvent[]>, reads: Array<{ id: string; limit?: number }> = []) {
  return createCoachConversations({
    store: async () => store,
    now: () => NOW,
    sessions: () => ({
      list: async () => rows,
      events: async (id, _after, page) => {
        reads.push({ id, ...(page?.limit !== undefined ? { limit: page.limit } : {}) });
        const log = logs[id] ?? [];
        const before = page?.beforeSeq ?? Infinity;
        return log.filter((e) => e.seq < before).slice(-(page?.limit ?? log.length));
      },
    }),
  });
}

test("conversations list kinds, previews, the whisper and ignore tool output", async () => {
  const store = newStore();
  store.setDaySessionId("2026-12-12", "day");
  const rows = [
    row("day", { title: "Saturday, Dec 12", updatedAt: NOW - 10, status: "working" }),
    row("daily", { title: "Coach · Daily check-in · Morning", updatedAt: NOW - 20, createdAt: NOW - 20 }),
    row("weekly", { title: "Coach · Weekly review", updatedAt: NOW - 30, createdAt: NOW - 30 }),
    row("evening", { title: "Coach · Evening wrap-up · Morning", updatedAt: NOW - 35, createdAt: NOW - 35 }),
    row("old", { title: "Coach", updatedAt: NOW - 4 * 86_400_000, createdAt: NOW - 5 * 86_400_000 }),
    row("gone", { status: "archived" }),
    row("elsewhere", { projectId: "other" }),
    row("child", { parentId: "day" }),
  ];
  const logs = {
    day: [ev(1, "assistant/message", "Earlier words", NOW - 500), ev(2, "tool/result", "SECRET tool output"), ev(3, "assistant/message", "**Start** with the *report*.", NOW - 400), ev(4, "assistant/reasoning-chunk", "private thoughts")],
    daily: [ev(1, "assistant/message", "How is your energy?", NOW - 300)],
    old: [ev(1, "assistant/message", "Long ago")],
  };
  const out = await convRig(store, rows, logs)(space, "p");
  assert.equal(out.today, "2026-12-12");
  assert.deepEqual(out.conversations.map((c) => [c.sessionId, c.kind, c.dayKey]), [
    ["day", "day", "2026-12-12"], ["daily", "checkin", "2026-12-12"], ["weekly", "review", "2026-12-12"], ["evening", "checkin", "2026-12-12"], ["old", "other", "2026-12-07"],
  ]);
  assert.equal(out.conversations[0]!.busy, true);
  assert.equal(out.conversations[0]!.preview, "Start with the report.");
  assert.equal(out.conversations[2]!.preview, undefined);
  // The day chat wins even though the check-in is not older than it.
  assert.deepEqual(out.whisper, { sessionId: "day", text: "Start with the report.", at: NOW - 400, replying: true });
  assert.ok(!JSON.stringify(out).includes("SECRET") && !JSON.stringify(out).includes("private"));
  store.close();
});

test("without a day chat the newest words of today win; none today means no whisper", async () => {
  const store = newStore();
  const rows = [row("a", { title: "Coach · Daily check-in", updatedAt: NOW - 5 }), row("b", { updatedAt: NOW - 9 })];
  const out = await convRig(store, rows, {
    a: [ev(1, "assistant/message", "older", NOW - 800)], b: [ev(1, "assistant/message", "newer", NOW - 100)],
  })(space, "p");
  assert.equal(out.whisper?.sessionId, "b");
  const none = await convRig(store, [row("c", { createdAt: NOW - 3 * 86_400_000 })], { c: [ev(1, "assistant/message", "x")] })(space, "p");
  assert.equal(none.whisper, undefined);
  store.close();
});

test("previews are tail reads, cached per updatedAt, and the cache is bounded and partitioned", async () => {
  const store = newStore();
  const rows = [row("s")];
  const big = Array.from({ length: 5000 }, (_, i) => ev(i + 1, "tool/result", "noise"));
  big[big.length - 100] = ev(big.length - 99, "assistant/message", "found", NOW);
  const reads: Array<{ id: string; limit?: number }> = [];
  const list = convRig(store, rows, { s: big }, reads);
  assert.equal((await list(space, "p")).conversations[0]!.preview, "found");
  assert.ok(reads.every((r) => r.limit === TAIL_EVENTS) && reads.length <= 3);
  const used = reads.length;
  await list(space, "p");
  assert.equal(reads.length, used); // same updatedAt: served from memory
  rows[0]!.updatedAt += 1;
  await list(space, "p");
  assert.ok(reads.length > used); // a new turn invalidates it
  // Another person in the same Space and project never reads this person's cached preview.
  const before = reads.length;
  await list({ spaceId: "a", userId: "other" } as SpaceContext, "p");
  assert.ok(reads.length > before);

  const many = Array.from({ length: 30 }, (_, i) => row(`m${i}`, { updatedAt: NOW - i }));
  const manyList = convRig(store, many, {});
  for (let person = 0; person < Math.ceil(PREVIEW_CACHE_MAX / 30) + 2; person++) {
    await manyList({ spaceId: "a", userId: `p${person}` } as SpaceContext, "p");
  }
  store.close();
});

test("a chat that cannot be read has no preview but the list still answers", async () => {
  const store = newStore();
  const list = createCoachConversations({
    store: async () => store,
    sessions: () => ({ list: async () => [row("s")], events: async () => { throw new Error("log unavailable"); } }),
  });
  assert.equal((await list(space, "p")).conversations[0]!.preview, undefined);
  store.close();
});

test("conversations and the new commitment routes refuse a foreign person's project like an unknown one", async () => {
  const root = tempDir(join(tmpdir(), "polyth-coach-conv-"));
  const coach = createPersonalCoachService({
    projectsFor: fakeProjects({ alice: [coachRow("coach-a1", "space-a")], bob: [coachRow("coach-b1", "space-a")] }),
    people: () => fakePeople(root),
  });
  const member = (userId: string): SpaceContext => ({ spaceId: "space-a", spaceSlug: "space-a", userId, role: "member", deployment: "local-trusted", storageDir: root });
  const listed: string[] = [];
  const conversations = personalCoachConversationRoutes(coach, {
    forSpace: () => ({
      sessions: {
        list: async (projectId?: string) => { listed.push(projectId ?? ""); return [row("alice-chat", { projectId: "coach-a1", spaceId: "space-a" }), row("bob-chat", { projectId: "coach-b1", spaceId: "space-a" })]; },
        events: async () => [],
      },
    }),
  });
  const routes = personalCoachRoutes(coach);
  const call = async (handler: RouteHandler, who: string, path: string, method: string, input: Record<string, unknown>, projectId: string) => {
    const { url, body } = scoped(path, method, input, projectId);
    let value: unknown;
    const handled = await handler({
      req: {} as never, res: {} as never, path: url.pathname, method, url,
      ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
      space: member(who), requireCapability: () => {}, body: async () => body, json: (_s, v) => { value = v; },
    });
    assert.equal(handled, true);
    return value as Record<string, unknown>;
  };

  const aliceItem = (await coach.forProject(member("alice"), "coach-a1")).createCommitment({ title: "Private", plannedFor: NOW });
  (await coach.forProject(member("alice"), "coach-a1")).completeCommitment(aliceItem.id);

  const own = await call(conversations, "alice", "/api/personal-coach/conversations", "GET", {}, "coach-a1");
  assert.deepEqual((own.conversations as Array<{ sessionId: string }>).map((c) => c.sessionId), ["alice-chat"]);

  const shapes: unknown[] = [];
  const refuse = async (run: () => Promise<unknown>) => assert.rejects(run, (cause) => { shapes.push(notFoundShape(cause)); return true; });
  // Bob names Alice's valid project, and then Alice's valid commitment id inside his own project.
  await refuse(() => call(conversations, "bob", "/api/personal-coach/conversations", "GET", {}, "coach-a1"));
  await refuse(() => call(conversations, "bob", "/api/personal-coach/conversations", "GET", {}, "no-such"));
  await refuse(() => call(routes, "bob", `/api/personal-coach/commitments/${aliceItem.id}/reopen`, "POST", {}, "coach-a1"));
  await refuse(() => call(routes, "bob", `/api/personal-coach/commitments/${aliceItem.id}`, "PATCH", { title: "x" }, "coach-a1"));
  for (const shape of shapes) assert.deepEqual(shape, shapes[0]);
  for (const [path, method] of [[`/api/personal-coach/commitments/${aliceItem.id}/reopen`, "POST"], [`/api/personal-coach/commitments/${aliceItem.id}`, "PATCH"]] as const) {
    await assert.rejects(
      () => call(routes, "bob", path, method, { title: "x" }, "coach-b1"),
      (cause) => (cause as { code?: string }).code === "not-found" && (cause as Error).message === "commitment not found",
    );
  }
  assert.equal((await coach.forProject(member("alice"), "coach-a1")).getCommitment(aliceItem.id)!.status, "done");

  // The new routes work for the owner end to end.
  const reopened = await call(routes, "alice", `/api/personal-coach/commitments/${aliceItem.id}/reopen`, "POST", {}, "coach-a1");
  assert.equal(reopened.status, "open");
  const patched = await call(routes, "alice", `/api/personal-coach/commitments/${aliceItem.id}`, "PATCH", { title: "Renamed", estimateMinutes: 15, dueAt: null }, "coach-a1");
  assert.equal(patched.title, "Renamed");
  assert.equal(patched.estimateMinutes, 15);
  const moved = await call(routes, "alice", `/api/personal-coach/commitments/${aliceItem.id}/reschedule`, "POST", { plannedFor: NOW + 86_400_000, dueAt: NOW + 90_000_000 }, "coach-a1");
  assert.equal(moved.dueAt, NOW + 90_000_000);
  await assert.rejects(() => call(routes, "alice", `/api/personal-coach/commitments/${aliceItem.id}`, "PATCH", { dueAt: "soon" }, "coach-a1"), (c) => (c as { code?: string }).code === "invalid-input");
  coach.close();
});
