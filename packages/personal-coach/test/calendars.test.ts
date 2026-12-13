import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import type { CalendarEventSummary, CalendarSource, ServerCalendarSources } from "@polyth/plugins";
import { createCoachCalendars, personalCoachCalendarRoutes } from "../src/calendars.ts";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { buildCoachHome } from "../src/home.ts";
import { COACH_PROJECT, scoped } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";

const NOW = Date.parse("2030-03-09T10:00:00.000Z");

const person: SpaceContext = {
  spaceId: "space-a", spaceSlug: "space-a", userId: "alice", role: "owner",
  deployment: "local-trusted", storageDir: "/tmp/space-a",
};

const event = (id: string, start: string, end: string, extra: Partial<CalendarEventSummary> = {}): CalendarEventSummary => ({
  id, calendarId: "cal", title: id, start, end, allDay: false, status: "confirmed", busy: true, ...extra,
});

interface FakeOptions {
  id?: string;
  accounts?: Array<{ id: string; label: string }>;
  accountsFail?: boolean;
  events?: (accountId: string, input: { timeMin: string; timeMax: string; signal?: AbortSignal }) => Promise<{ events: CalendarEventSummary[]; complete: boolean }>;
}
function fakeSource(options: FakeOptions = {}) {
  const calls: Array<{ person: { userId: string; spaceId: string }; accountId: string; timeMin: string; timeMax: string }> = [];
  const source: CalendarSource = {
    id: options.id ?? "google",
    label: "Google",
    accounts: async () => {
      if (options.accountsFail) throw new Error("down");
      return options.accounts ?? [{ id: "a1", label: "me@example.com" }, { id: "a2", label: "work@example.com" }];
    },
    listEvents: async (who, input) => {
      calls.push({ person: who, accountId: input.accountId, timeMin: input.timeMin, timeMax: input.timeMax });
      return options.events ? options.events(input.accountId, input) : { events: [], complete: true };
    },
  };
  return { source, calls };
}
const registryOf = (...sources: CalendarSource[]): ServerCalendarSources => ({
  register: () => ({ dispose() {} }),
  list: () => sources,
  get: (id) => sources.find((s) => s.id === id),
});

function setup(sources: CalendarSource[] | undefined, over: { clock?: { t: number }; timeZone?: string } = {}) {
  const clock = over.clock ?? { t: NOW };
  const store = createCoachStore(join(tempDir(join(tmpdir(), "polyth-coach-cal-")), "coach.db"), { now: () => clock.t });
  if (over.timeZone) store.updateProfile({ timeZone: over.timeZone });
  const calendars = createCoachCalendars({
    registry: () => (sources ? registryOf(...sources) : undefined),
    now: () => clock.t, accountsTimeoutMs: 30, eventsTimeoutMs: 30,
  });
  const resolver = {
    coachProject: async (_s: SpaceContext, id: unknown) => {
      if (id !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return { id: COACH_PROJECT };
    },
    forProject: async (_s: SpaceContext, id: unknown) => {
      if (id !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return store;
    },
  };
  const route = personalCoachCalendarRoutes(resolver, calendars);
  return { clock, store, calendars, route };
}

async function call(route: RouteHandler, target: string, method: string, input: Record<string, unknown> = {}, projectId: string | null = COACH_PROJECT) {
  let status = 0;
  let value: unknown;
  const { url, body } = scoped(target, method, input, projectId);
  const handled = await route({
    req: {} as never, res: {} as never, path: url.pathname, method, url,
    ingress: { kind: "internal", serviceId: "test" },
    principal: { kind: "internal-service", serviceId: "test" },
    space: person, requireCapability: () => {}, body: async () => body,
    json: (code, v) => { status = code; value = v; },
  });
  assert.equal(handled, true);
  return { status, value: value as any };
}
const code = (p: Promise<unknown>) => p.then(() => undefined, (c: { code?: string }) => c.code);

const stored = (store: CoachStore) => ({ revision: store.revision(), events: store.listEvents().length });

test("no source registered: nothing offered, nothing breaks, selection kept as missing", async () => {
  const { route, store } = setup(undefined);
  const first = await call(route, "/api/personal-coach/calendars", "GET");
  assert.deepEqual(first.value, { available: [], selected: [] });
  assert.equal((await call(route, "/api/personal-coach/calendars", "PUT", { selected: [{ sourceId: "google", accountId: "a1" }] }).catch((c) => c)).code, "invalid-input");
  store.setCalendars([{ sourceId: "google", accountId: "a1" }]);
  assert.deepEqual((await call(route, "/api/personal-coach/calendars", "GET")).value.selected, [{ sourceId: "google", accountId: "a1", missing: true }]);
  const day = (await call(route, "/api/personal-coach/calendar-events", "GET")).value;
  assert.deepEqual([day.events, day.unavailable, day.complete], [[], [{ sourceId: "google", accountId: "a1" }], false]);
  assert.equal(buildCoachHome(store).calendar.enabled, true);
});

test("available, selected and missing; PUT validates ownership, duplicates and the cap", async () => {
  const { source } = fakeSource();
  const down = fakeSource({ id: "outlook", accountsFail: true });
  const { route, store } = setup([source, down.source]);
  const got = (await call(route, "/api/personal-coach/calendars", "GET")).value;
  assert.deepEqual(got.available, [
    { sourceId: "google", label: "Google", accounts: [{ id: "a1", label: "me@example.com" }, { id: "a2", label: "work@example.com" }] },
    { sourceId: "outlook", label: "Google", accounts: [], unavailable: true },
  ]);
  assert.deepEqual(got.selected, []);
  assert.equal(buildCoachHome(store).calendar.enabled, false);

  const put = (selected: unknown) => call(route, "/api/personal-coach/calendars", "PUT", { selected });
  const ok = await put([{ sourceId: "google", accountId: "a2" }]);
  assert.deepEqual(ok.value.selected, [{ sourceId: "google", accountId: "a2" }]);
  assert.equal(buildCoachHome(store).calendar.enabled, true);

  for (const bad of [
    [{ sourceId: "google", accountId: "someone-elses" }],
    [{ sourceId: "nope", accountId: "a1" }],
    [{ sourceId: "outlook", accountId: "a1" }],
    [{ sourceId: "google", accountId: "a1" }, { sourceId: "google", accountId: "a1" }],
    "x", [{ sourceId: "google" }],
    Array.from({ length: 5 }, (_, i) => ({ sourceId: "google", accountId: `a${i}` })),
  ]) assert.equal(await code(put(bad)), "invalid-input", JSON.stringify(bad));
  assert.deepEqual(store.calendars(), [{ sourceId: "google", accountId: "a2" }], "failed PUTs change nothing");

  // The grant goes away: kept, marked missing.
  const gone = setup([fakeSource({ accounts: [{ id: "a1", label: "x" }] }).source]);
  gone.store.setCalendars([{ sourceId: "google", accountId: "a2" }, { sourceId: "google", accountId: "a1" }]);
  assert.deepEqual((await call(gone.route, "/api/personal-coach/calendars", "GET")).value.selected, [
    { sourceId: "google", accountId: "a2", missing: true }, { sourceId: "google", accountId: "a1" },
  ]);
  // A source that could not answer does not mark its accounts missing.
  const flaky = setup([down.source]);
  flaky.store.setCalendars([{ sourceId: "outlook", accountId: "a1" }]);
  assert.deepEqual((await call(flaky.route, "/api/personal-coach/calendars", "GET")).value.selected, [{ sourceId: "outlook", accountId: "a1" }]);

  assert.deepEqual((await put([])).value.selected, []);
});

test("an accounts() call that hangs is cut off and listed unavailable", async () => {
  const hang: CalendarSource = { id: "slow", label: "Slow", accounts: () => new Promise(() => {}), listEvents: () => new Promise(() => {}) };
  const { route } = setup([hang]);
  assert.deepEqual((await call(route, "/api/personal-coach/calendars", "GET")).value.available, [
    { sourceId: "slow", label: "Slow", accounts: [], unavailable: true },
  ]);
});

test("events: nothing selected calls no source; merge puts all-day first then by start; person is the caller", async () => {
  const fake = fakeSource({
    events: async (account) => account === "a1"
      ? { events: [event("late", "2030-03-09T15:00:00Z", "2030-03-09T16:00:00Z"), event("hol", "2030-03-09", "2030-03-10", { allDay: true })], complete: true }
      : { events: [event("early", "2030-03-09T08:00:00Z", "2030-03-09T09:00:00Z")], complete: true },
  });
  const { route, store } = setup([fake.source]);
  const empty = (await call(route, "/api/personal-coach/calendar-events", "GET")).value;
  assert.deepEqual(empty, { day: "2030-03-09", timeZone: "UTC", events: [], unavailable: [], complete: true });
  assert.equal(fake.calls.length, 0);

  await call(route, "/api/personal-coach/calendars", "PUT", { selected: [{ sourceId: "google", accountId: "a1" }, { sourceId: "google", accountId: "a2" }] });
  const day = (await call(route, "/api/personal-coach/calendar-events", "GET")).value;
  assert.deepEqual(day.events.map((e: any) => e.id), ["hol", "early", "late"]);
  assert.deepEqual(day.events.map((e: any) => [e.sourceId, e.accountId]), [["google", "a1"], ["google", "a2"], ["google", "a1"]]);
  assert.equal(day.complete, true);
  assert.deepEqual(fake.calls.map((c) => c.person), [{ userId: "alice", spaceId: "space-a" }, { userId: "alice", spaceId: "space-a" }]);
  assert.equal(store.listEvents().length, 0, "events are never written to the store");
});

test("events: validation and range", async () => {
  const { route, store } = setup([fakeSource().source]);
  store.setCalendars([{ sourceId: "google", accountId: "a1" }]);
  const get = (day: string) => call(route, `/api/personal-coach/calendar-events?day=${day}`, "GET");
  for (const bad of ["2030-3-9", "tomorrow", "2030-02-30", "2030-13-01", "2030-01-01T00:00", "2030-02-05", "2031-03-11"]) {
    assert.equal(await code(get(bad)), "invalid-input", bad);
  }
  assert.equal((await get("2030-02-06")).value.day, "2030-02-06"); // 31 days back
  assert.equal((await get("2031-03-10")).value.day, "2031-03-10"); // 366 ahead
});

test("a foreign or non-coach project gets the common not-found on all three routes; the store is untouched", async () => {
  const { route, store } = setup([fakeSource().source]);
  const before = stored(store);
  for (const projectId of ["foreign-valid-project", "coach-2", null]) {
    for (const [target, method, input] of [
      ["/api/personal-coach/calendars", "GET", {}],
      ["/api/personal-coach/calendars", "PUT", { selected: [] }],
      ["/api/personal-coach/calendar-events", "GET", {}],
    ] as const) {
      const failure = await call(route, target, method, { ...input }, projectId).then(() => undefined, (c: Error & { code?: string }) => c);
      assert.deepEqual([failure?.code, failure?.message], ["not-found", "Coach project not found"], `${method} ${target} ${projectId}`);
    }
  }
  assert.deepEqual(stored(store), before);
});
