import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, RouteHandler, SpaceContext } from "@polyth/contracts";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import { bookRecords } from "../src/book.ts";
import { createCoachStore } from "../src/index.ts";
import { registerCoachCapabilities } from "../src/capabilities.ts";
import { personalCoachHoldRoutes } from "../src/holdRoutes.ts";
import { buildCoachHome } from "../src/home.ts";
import { afterSkipCandidates, silenceCandidate } from "../src/outreach.ts";
import { nextPracticeNotice } from "../src/practiceNotices.ts";
import { localDateAt } from "../src/home.ts";
import { scoped } from "./projectHarness.ts";

const projectId = "__polyth_pkg_0123456789abcdef0123456789abcdef";
const space: SpaceContext = { spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner", deployment: "local-trusted", storageDir: "/tmp/space-a" };

function setup() {
  const clock = { t: Date.parse("2030-01-02T15:00:00Z") };
  const store = createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-hold-")), "coach.db"), { now: () => clock.t });
  store.updateProfile({ timeZone: "UTC", onboardingState: "complete", rhythm: "active" });
  store.setIntake({ goal: "Run" });
  const registry = createCapabilityContributionRegistry();
  registerCoachCapabilities({
    registry, space: { spaceId: "space-a" }, projectId,
    storeFor: async () => store, now: () => clock.t,
  });
  const tool = async (name: string, input: JsonObject) => {
    const item = registry.resolve({ sessionId: "s", spaceId: "space-a", projectId, cwd: "/tmp" })
      .find((entry) => entry.kind === "tool" && entry.name === name)!;
    const result = await registry.executor(item.id)!(input, { sessionId: "s", spaceId: "space-a", projectId, cwd: "/tmp" });
    return JSON.parse(result.output) as any;
  };
  const route: RouteHandler = personalCoachHoldRoutes({ coachProject: async () => ({ id: projectId }), forProject: async () => store });
  const release = async (input: Record<string, unknown>) => {
    let status = 0;
    let value: unknown;
    const { url, body } = scoped("/api/personal-coach/hold/release", "POST", input, projectId);
    await route({
      req: {} as never, res: {} as never, path: url.pathname, method: "POST", url, space,
      requireCapability: () => {}, body: async () => body,
      json: (code: number, payload: unknown) => { status = code; value = payload; },
    } as never);
    return { status, value: value as any };
  };
  return { store, clock, tool, release };
}

const routineAt = (h: ReturnType<typeof setup>, title = "Ранкова пробіжка") =>
  h.store.createRoutine({
    title, cadence: { kind: "daily" }, preferredMinuteOfDay: 9 * 60, minutes: 20,
    easy: { minutes: 5, summary: "Прогулянка" },
    steps: [{ title: "Біг", minutes: 20 }],
  });

test("what waits for the person's answer is not lifted by the route, one by one or all at once", async () => {
  const h = setup();
  const [strong, doctor, tired] = ["A", "B", "C"].map((title) => routineAt(h, title).id) as [string, string, string];
  const { key: dateKey } = localDateAt(h.clock.t, "UTC");
  h.store.holdPractices({ itemIds: [strong], scope: "until_better", reason: "strong pain", dateKey, reviewOn: "2099-01-01", whole: true });
  h.store.holdPractices({ itemIds: [doctor], scope: "until_better", reason: "a doctor", dateKey, doctor: true });
  h.store.holdPractices({ itemIds: [tired], scope: "today", reason: "tired", dateKey });
  for (const itemId of [strong, doctor]) await assert.rejects(h.release({ itemId }), { code: "conflict" });
  assert.deepEqual((await h.release({})).value, { released: 1 });
  assert.deepEqual(h.store.listPracticeHolds({ activeOnly: true }).map(({ itemId }) => itemId).sort(), [strong, doctor].sort());
});

test("coach_hold_practice holds due practices, home tells why, and release lifts the hold", async () => {
  const h = setup();
  const routine = routineAt(h);
  const task = h.store.createCommitment({ title: "Розтяжка", plannedFor: h.clock.t });
  // Pin it inside today's window.
  const day = localDateAt(h.clock.t, "UTC");
  h.store.updateCommitment(task.id, { plannedFor: Date.parse(`${day.key}T12:00:00Z`) });
  // Before the hold after-skip can exist.
  assert.ok(afterSkipCandidates(h.store, h.clock.t).length > 0);

  const held = await h.tool("coach_hold_practice", { scope: "today", reason: "щоб коліно відпочило" });
  assert.equal(held.scope, "today");
  assert.equal(held.reason, "щоб коліно відпочило");
  assert.ok(held.held.some((item: any) => item.itemId === routine.id));
  assert.ok(held.held.some((item: any) => item.itemId === task.id));

  const home = buildCoachHome(h.store, { now: h.clock.t }) as any;
  const heldRoutine = home.today.routines.find((item: any) => item.routine.id === routine.id);
  assert.deepEqual(heldRoutine.held, { reason: "щоб коліно відпочило", since: h.clock.t, scope: "today" });
  const heldAction = home.today.actions.find((item: any) => item.id === task.id);
  assert.deepEqual(heldAction.held, { reason: "щоб коліно відпочило", since: h.clock.t, scope: "today" });
  assert.equal(home.today.count.total, 0, "held items are not due work today");

  assert.deepEqual(afterSkipCandidates(h.store, h.clock.t), [], "no after-skip message for a held practice");
  assert.equal(silenceCandidate(h.store, h.clock.t), undefined, "no silence message while a hold applies today");
  h.store.setReminderPrefs({ practiceLeadMinutes: 10 });
  assert.notEqual(nextPracticeNotice(h.store, h.clock.t)?.dateKey, day.key, "no practice notice for today's held practice");

  // Release one item by itemId: the other stays held.
  assert.equal((await h.release({ itemId: routine.id })).value.released, 1);
  assert.equal(h.store.listPracticeHolds({ activeOnly: true }).some((hold) => hold.itemId === routine.id), false);
  assert.equal(h.store.listPracticeHolds({ activeOnly: true }).some((hold) => hold.itemId === task.id), true);
  // Release the rest.
  assert.equal((await h.release({})).value.released, 1);
  assert.deepEqual(h.store.listPracticeHolds({ activeOnly: true }), []);
  assert.equal((await h.release({})).value.released, 0);
  await assert.rejects(() => h.release({ itemId: 42 }), (error: { code?: string }) => error.code === "invalid-input");
  h.store.close();
});

test("a hold keeps a past day from becoming missed, and until_better outlives its day", async () => {
  const h = setup();
  const routine = routineAt(h);
  const today = localDateAt(h.clock.t, "UTC");
  await h.tool("coach_hold_practice", { scope: "until_better", reason: "щоб коліно відпочило" });
  // Move to the next day: yesterday is not missed because its due practice is held.
  h.clock.t += 24 * 3_600_000;
  const next = buildCoachHome(h.store, { now: h.clock.t }) as any;
  const yesterday = next.week.find((day: any) => day.dateKey === today.key);
  assert.equal(yesterday.status, "rest", "a held practice is not missed in the week");
  assert.ok(next.today.routines.find((item: any) => item.routine.id === routine.id).held, "until_better still holds the next day");
  // A today-only hold does not carry over.
  h.store.releasePracticeHold();
  await h.tool("coach_hold_practice", { scope: "today", reason: "щоб коліно відпочило" });
  h.clock.t += 24 * 3_600_000;
  const later = buildCoachHome(h.store, { now: h.clock.t }) as any;
  const heldNext = later.today.routines.find((item: any) => item.routine.id === routine.id);
  assert.equal(heldNext.held, undefined, "a today hold applies only to its own day");
  h.store.close();
});

test("until_better rests a practice of another day too, only what was named, with the day to look again", async () => {
  const h = setup();
  const daily = routineAt(h);
  // 2030-01-02 is a Wednesday; this one falls on Fridays.
  const friday = h.store.createRoutine({ title: "Спуски", cadence: { kind: "weekly", days: [5] }, minutes: 30, steps: [{ title: "Спуск", minutes: 30 }] });
  const all = await h.tool("coach_hold_practice", { scope: "until_better", reason: "коліно тягне" });
  assert.deepEqual(new Set(all.held.map((item: any) => item.itemId)), new Set([daily.id, friday.id]));
  h.store.releasePracticeHold();

  await h.tool("coach_hold_practice", { scope: "until_better", reason: "коліно тягне", items: [friday.id], reviewOn: "2030-01-09" });
  const home = buildCoachHome(h.store, { now: h.clock.t });
  assert.deepEqual(home.held, [{ id: friday.id, title: "Спуски", reason: "коліно тягне", since: h.clock.t, scope: "until_better", reviewOn: "2030-01-09" }]);
  assert.equal(home.today.routines.find((item) => item.routine.id === daily.id)?.held, undefined, "what is safe goes on");
  h.clock.t += 10 * 24 * 3_600_000;
  assert.equal(buildCoachHome(h.store, { now: h.clock.t }).held.length, 1, "the day to look again does not lift it");

  await assert.rejects(() => h.tool("coach_hold_practice", { scope: "until_better", reason: "коліно", items: ["nobody"] }), /not an active practice/);
  await assert.rejects(() => h.tool("coach_hold_practice", { scope: "until_better", reason: "коліно", reviewOn: "2030-01-02" }), /after today/);
  h.store.updateRoutine(friday.id, { status: "archived" });
  assert.deepEqual(buildCoachHome(h.store, { now: h.clock.t }).held, [], "a practice that is gone waits for nothing");
  h.store.close();
});

test("a forgotten fact comes back as itself: its id, day, chat and state; twice is once", () => {
  const h = setup();
  const said = h.store.rememberAbout({ topic: "injuries", text: "Тягне коліно", avoid: "спуски", source: "talk", sessionId: "s1" });
  h.clock.t += 5 * 24 * 3_600_000;
  h.store.forgetAbout(said.id);
  assert.equal(h.store.getAbout(said.id), undefined);
  const back = h.store.restoreAbout({ ...said });
  assert.deepEqual({ ...back, updatedAt: 0 }, { ...said, updatedAt: 0 });
  assert.deepEqual(h.store.getAbout(said.id), back);
  assert.equal(h.store.restoreAbout({ ...said }).id, said.id);
  assert.equal(h.store.listAbout().length, 1);
  assert.throws(() => h.store.restoreAbout({ ...said, id: "other", text: "Інше", createdAt: h.clock.t + 1 }), /past time/);
  assert.throws(() => h.store.restoreAbout({ topic: "injuries", text: "Без ключа", createdAt: 1 }), /id is required/);
  h.store.close();
});

test("a forgotten fact leaves its line, and none once it is back: after a reload it stands once, as itself", () => {
  const h = setup();
  const said = h.store.rememberAbout({ topic: "injuries", text: "Тягне коліно", avoid: "спуски", source: "talk", sessionId: "s1" });
  const facts = () => bookRecords(h.store, "UTC", 0, h.clock.t + 1).filter((record) => record.kind === "fact").map(({ id, data }) => [id, data?.forgotten === true]);
  h.clock.t += 24 * 3_600_000;
  h.store.forgetAbout(said.id);
  assert.deepEqual(facts(), [[`fact:${said.id}`, true]]);
  h.store.restoreAbout({ ...said });
  assert.deepEqual(facts(), [[`fact:${said.id}`, false]]);
  h.clock.t += 24 * 3_600_000;
  h.store.forgetAbout(said.id);
  assert.ok(facts().length > 0 && facts().every(([, forgotten]) => forgotten), "forgotten again, it says so again");
  h.store.close();
});

test("the behaviour instruction requires the hold in the same turn", async () => {
  const { BEHAVIOR } = await import("../src/capabilities.ts");
  assert.ok(BEHAVIOR.includes("coach_hold_practice in the same turn"));
  assert.ok(BEHAVIOR.includes("never propose more load in that conversation"));
  assert.ok(BEHAVIOR.includes("unanswered question about safety means the gentler plan"));
});
