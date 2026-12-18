import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionProjection, SpaceContext } from "@polyth/contracts";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { buildCoachHome } from "../src/home.ts";
import { createCoachConversations } from "../src/conversations.ts";
import { personalCoachRoutes } from "../src/routes.ts";
import { personalCoachWeekRoutes } from "../src/weekRoutes.ts";
import { createCoachSessionFlow } from "../src/sessionFlow.ts";
import { threadKey } from "../src/thread.ts";
import { outreachCards } from "../src/outreachRoutes.ts";
import { addRoutine, at, plannedStore, schedulerKit } from "./outreachKit.ts";
import { COACH_PROJECT, scoped } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";

const space = { spaceId: "a", userId: "u" } as SpaceContext;

// ---- 1. the structured evening digest -------------------------------------------

test("evening digest: items and numbers come from the day's records; body and leftCount stay", async () => {
  const { store, clock } = plannedStore({ startMs: at(0, "20:00") });
  const kit = schedulerKit({ store, clock });
  const goal = store.createGoal({ title: "Read", measure: { label: "Reading", unit: "pages", baseline: 0, target: 100 } });
  const reading = store.createRoutine({ title: "Read a book", goalId: goal.id, cadence: { kind: "daily" }, preferredMinuteOfDay: 7 * 60, minutes: 20, steps: [{ title: "Read", minutes: 20 }] });
  const result = store.savePracticeResult({ kind: "routine", itemId: reading.id, date: "2030-01-01", outcome: "done", activeSeconds: 14 * 60 });
  const entry = store.logMeasure(goal.id, { value: 12 }).entry;
  store.updatePracticeResult(result.id, { feel: "easy", measureEntryId: entry.id });
  const stretch = addRoutine(store, { title: "Stretch", minute: 22 * 60 });
  const report = store.createCommitment({ title: "Write the report", plannedFor: at(0, "15:00"), dueAt: at(0, "17:30") });
  const call = store.createCommitment({ title: "Call mum", plannedFor: at(0, "10:00") });
  store.setMoment({ kind: "evening", enabled: true, minuteOfDay: 21 * 60 });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(0, "21:00"));
  const [card] = outreachCards(store, clock.t);
  assert.ok(card, "the evening card is there");
  assert.match(card.body, /^Done: Read a book/, "the text body is kept for notices and old clients");
  const evening = card.evening!;
  assert.equal(evening.leftCount, 3);
  assert.equal(evening.doneCount, 1);
  const by = (title: string) => evening.items.find((item) => item.title === title)!;
  assert.deepEqual(by("Read a book"), { title: "Read a book", state: "done", detail: "12 pages, 14 min, easy" });
  assert.deepEqual(by("Write the report"), { title: "Write the report", state: "left", detail: "planned 17:30" });
  assert.deepEqual(by("Call mum"), { title: "Call mum", state: "left", detail: "left over" });
  assert.deepEqual(by("Stretch"), { title: "Stretch", state: "left", detail: "planned 22:00" });
  assert.equal(evening.items.length, 4);
  assert.equal(report.id.length > 0 && call.id.length > 0 && stretch.id.length > 0, true);
  // Other kinds carry no digest.
  assert.equal(outreachCards(store, clock.t).filter((c) => c.kind !== "evening").every((c) => c.evening === undefined), true);
  store.close();
});

// ---- 1b. the one line about the day ------------------------------------------------

function reflectionHarness() {
  const clock = { t: Date.parse("2030-01-02T10:00:00Z") };
  const dir = tempDir(join(tmpdir(), "polyth-coach-s6a-"));
  const store = createCoachStore(join(dir, "a.db"), { now: () => clock.t });
  const other = createCoachStore(join(dir, "b.db"), { now: () => clock.t });
  store.updateProfile({ timeZone: "UTC" });
  const resolver = {
    coachProject: async (_s: SpaceContext, projectId: unknown) => {
      if (projectId !== COACH_PROJECT && projectId !== "coach-2") throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return { id: projectId as string };
    },
    forProject: async (_s: SpaceContext, projectId: unknown) => (projectId === "coach-2" ? other : store),
  };
  const route = personalCoachRoutes(resolver as never, () => clock.t);
  const call = async (method: string, target: string, input: Record<string, unknown> = {}, projectId: string | null = COACH_PROJECT): Promise<any> => {
    let value: unknown;
    const { url, body } = scoped(target, method, input, projectId);
    const handled = await route({
      req: {} as never, res: {} as never, path: url.pathname, method, url,
      ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
      space, requireCapability: () => {}, body: async () => body, json: (_c: number, b: unknown) => { value = b; },
    } as never);
    assert.equal(handled, true);
    return value;
  };
  return { store, other, clock, call };
}

test("reflections/day: one note per local day, upsert, 280-char limit, foreign project, person activity", async () => {
  const h = reflectionHarness();
  assert.equal(h.store.lastActivityAt(), 0);
  const first = await h.call("POST", "/api/personal-coach/reflections/day", { text: "  A calm day  " });
  assert.deepEqual(first, { text: "A calm day", at: h.clock.t });
  assert.equal(h.store.lastActivityAt(), h.clock.t, "the line counts as person activity");
  h.clock.t += 3_600_000;
  const second = await h.call("POST", "/api/personal-coach/reflections/day", { text: "Better than I thought" });
  assert.equal(second.text, "Better than I thought");
  const notes = h.store.listReflections().filter((item) => item.kind === "note");
  assert.equal(notes.length, 1, "the same local day replaces, never adds");
  assert.equal(h.store.lastActivityAt(), h.clock.t, "an edit is activity too");
  const home = await h.call("GET", "/api/personal-coach/home");
  assert.deepEqual(home.today.reflection, { text: "Better than I thought", at: h.clock.t });
  // The next local day starts a new one and today's line is not shown on it.
  h.clock.t = Date.parse("2030-01-03T08:00:00Z");
  assert.equal((await h.call("GET", "/api/personal-coach/home")).today.reflection, undefined);
  await h.call("POST", "/api/personal-coach/reflections/day", { text: "Next day" });
  assert.equal(h.store.listReflections().filter((item) => item.kind === "note").length, 2);
  // Limits: 280 passes, 281 and empty do not.
  await h.call("POST", "/api/personal-coach/reflections/day", { text: "x".repeat(280) });
  await assert.rejects(() => h.call("POST", "/api/personal-coach/reflections/day", { text: "x".repeat(281) }), (c) => (c as { code?: string }).code === "invalid-input");
  await assert.rejects(() => h.call("POST", "/api/personal-coach/reflections/day", { text: "   " }), (c) => (c as { code?: string }).code === "invalid-input");
  // A foreign or unknown project answers not-found and writes nothing.
  await assert.rejects(() => h.call("POST", "/api/personal-coach/reflections/day", { text: "hi" }, "coach-unknown"), (c) => (c as { code?: string }).code === "not-found");
  assert.equal(h.other.listReflections().length, 0);
  h.store.close(); h.other.close();
});

test("the day line is per time zone: near midnight it lands on the person's local day", async () => {
  const h = reflectionHarness();
  h.store.updateProfile({ timeZone: "Pacific/Auckland" }); // UTC+13 in January
  h.clock.t = Date.parse("2030-01-02T12:00:00Z"); // 01:00 on the 3rd locally
  await h.call("POST", "/api/personal-coach/reflections/day", { text: "late" });
  assert.equal(h.store.dayReflection("2030-01-03")?.text, "late");
  assert.equal(h.store.dayReflection("2030-01-02"), undefined);
  h.store.close(); h.other.close();
});

// ---- 2. the conversations list leaves the thread out -------------------------------

test("conversations: the session stored as the person's thread is not listed", async () => {
  const dir = tempDir(join(tmpdir(), "polyth-coach-s6a-"));
  const store = createCoachStore(join(dir, "c.db"), { now: () => 1_000_000 });
  store.kvSet(threadKey("u"), "thread-1");
  const row = (id: string): SessionProjection => ({ id, projectId: "p", spaceId: "a", createdAt: 1, updatedAt: 2, status: "idle", title: "Coach" }) as SessionProjection;
  const list = createCoachConversations({
    store: async () => store,
    sessions: () => ({ list: async () => [row("thread-1"), row("chat-2")], events: async () => [] }),
    now: () => 1_000_000,
  });
  assert.deepEqual((await list(space, "p")).conversations.map((c) => c.sessionId), ["chat-2"]);
  // Another person's recorded thread does not hide this person's chat.
  assert.deepEqual((await list({ spaceId: "a", userId: "v" } as SpaceContext, "p")).conversations.map((c) => c.sessionId).sort(), ["chat-2", "thread-1"]);
  store.close();
});

// ---- 3. weekly discuss goes to the thread ------------------------------------------

test("discuss asks the thread: the hidden summary as text, a short displayText, only {sessionId} back", async () => {
  const dir = tempDir(join(tmpdir(), "polyth-coach-s6a-"));
  const store = createCoachStore(join(dir, "w.db"), { now: () => Date.parse("2030-01-13T10:00:00Z") });
  const week = store.createWeek({ weekKey: "2030-W02", payload: { from: "2030-01-07", to: "2030-01-13", cards: [] } }).week;
  const resolver = {
    coachProject: async () => ({ id: COACH_PROJECT }), forProject: async () => store, reviewForProject: async () => ({}),
  };
  const sends: Array<{ id: string; text: string; displayText?: string }> = [];
  const created: string[] = [];
  const flow = createCoachSessionFlow({
    store: async () => store, prepare: async () => {}, context: async () => {}, now: () => Date.parse("2030-01-13T10:00:00Z"),
    sessions: () => ({
      list: async () => [], create: async (input) => { created.push(input.title ?? ""); return { id: "thread-9" }; },
      send: async (id, input) => { sends.push({ id, text: input.text, ...(input.displayText ? { displayText: input.displayText } : {}) }); return { turnId: "t" }; },
    }),
  });
  const route = personalCoachWeekRoutes(resolver as never, flow, () => Date.parse("2030-01-13T10:00:00Z"));
  let value: any;
  const { url, body } = scoped(`/api/personal-coach/weeks/${week.id}/discuss`, "POST", {});
  assert.equal(await route({
    req: {} as never, res: {} as never, path: url.pathname, method: "POST", url,
    ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
    space, requireCapability: () => {}, body: async () => body, json: (_c: number, b: unknown) => { value = b; },
  } as never), true);
  assert.deepEqual(value, { sessionId: "thread-9" });
  assert.deepEqual(created, ["Coach"], "the thread session, not a day chat");
  assert.equal(store.kvGet(threadKey("u")), "thread-9");
  assert.equal(sends.length, 1);
  assert.equal(sends[0]!.displayText, "Let's talk about my week");
  assert.match(sends[0]!.text, /<coach-state/);
  assert.match(sends[0]!.text, /2030-W02/);
  assert.equal(store.daySessionId("2030-01-13"), undefined, "no day chat is made");
  store.close();
});

// ---- 4. the week strip with future days --------------------------------------------

const homeAt = (store: CoachStore, iso: string) => buildCoachHome(store, { now: Date.parse(iso) });

test("weekAhead: Monday first, future days marked, home.week unchanged (across a month boundary)", () => {
  const dir = tempDir(join(tmpdir(), "polyth-coach-s6a-"));
  const store = createCoachStore(join(dir, "k.db"), { now: () => Date.parse("2030-01-30T10:00:00Z") });
  store.updateProfile({ timeZone: "UTC" });
  store.createRoutine({ title: "Daily", cadence: { kind: "daily" }, minutes: 5, steps: [{ title: "Go", minutes: 5 }] });
  const home = homeAt(store, "2030-01-30T10:00:00Z"); // a Wednesday
  assert.deepEqual(home.weekAhead.map((d) => d.dateKey), ["2030-01-28", "2030-01-29", "2030-01-30", "2030-01-31", "2030-02-01", "2030-02-02", "2030-02-03"]);
  assert.deepEqual(home.weekAhead.map((d) => d.weekday), [1, 2, 3, 4, 5, 6, 0]);
  assert.deepEqual(home.weekAhead.map((d) => d.status), ["rest", "rest", "open", "future", "future", "future", "future"]);
  assert.equal(home.weekAhead[3]!.due, 1, "a future day shows what is due, never what is done");
  assert.equal(home.weekAhead[3]!.done, 0);
  assert.deepEqual(home.week.map((d) => d.dateKey), ["2030-01-24", "2030-01-25", "2030-01-26", "2030-01-27", "2030-01-28", "2030-01-29", "2030-01-30"]);
  assert.equal(home.week.some((d) => (d.status as string) === "future"), false);
  // Monday and Sunday are the two ends of the week.
  assert.equal(homeAt(store, "2030-01-28T09:00:00Z").weekAhead[0]!.dateKey, "2030-01-28");
  assert.equal(homeAt(store, "2030-01-28T09:00:00Z").weekAhead.filter((d) => d.status === "future").length, 6);
  const sunday = homeAt(store, "2030-02-03T09:00:00Z");
  assert.equal(sunday.weekAhead[0]!.dateKey, "2030-01-28");
  assert.equal(sunday.weekAhead[6]!.dateKey, "2030-02-03");
  assert.equal(sunday.weekAhead.some((d) => d.status === "future"), false);
  store.close();
});

test("weekAhead follows the person's time zone near midnight", () => {
  const dir = tempDir(join(tmpdir(), "polyth-coach-s6a-"));
  const store = createCoachStore(join(dir, "z.db"), { now: () => Date.parse("2030-01-27T23:30:00Z") });
  store.updateProfile({ timeZone: "Europe/Kyiv" });
  // Sunday 23:30 UTC is already Monday 01:30 in Kyiv: a new week there.
  const kyiv = homeAt(store, "2030-01-27T23:30:00Z");
  assert.equal(kyiv.date, "2030-01-28");
  assert.deepEqual([kyiv.weekAhead[0]!.dateKey, kyiv.weekAhead[0]!.status, kyiv.weekAhead[6]!.dateKey], ["2030-01-28", "rest", "2030-02-03"]);
  store.updateProfile({ timeZone: "America/Los_Angeles" });
  const la = homeAt(store, "2030-01-27T23:30:00Z"); // Sunday 15:30 in LA
  assert.deepEqual([la.date, la.weekAhead[0]!.dateKey, la.weekAhead[6]!.dateKey, la.weekAhead[6]!.status], ["2030-01-27", "2030-01-21", "2030-01-27", "rest"]);
  store.close();
});
