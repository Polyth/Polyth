import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { CalendarEventSummary, CalendarSource, ServerCalendarSources } from "@polyth/plugins";
import { createCoachCalendars } from "../src/calendars.ts";
import { registerCoachCapabilities } from "../src/capabilities.ts";
import { createCoachStore } from "../src/index.ts";
import { tempDir } from "./tempDir.ts";

const MIN = 60_000;
const person = { userId: "alice", spaceId: "space-a" };
const ev = (id: string, start: string, end = start, extra: Partial<CalendarEventSummary> = {}): CalendarEventSummary => ({
  id, calendarId: "cal-secret", title: `T-${id}`, start, end, allDay: false, status: "confirmed", busy: true, ...extra,
});

function rig(opts: { timeZone?: string; t?: number; events?: CalendarSource["listEvents"]; accounts?: string[]; eventsTimeoutMs?: number } = {}) {
  const clock = { t: opts.t ?? Date.parse("2030-03-09T10:00:00Z") };
  const store = createCoachStore(join(tempDir(join(tmpdir(), "polyth-coach-cal2-")), "coach.db"), { now: () => clock.t });
  if (opts.timeZone) store.updateProfile({ timeZone: opts.timeZone });
  const calls: Array<{ accountId: string; timeMin: string; timeMax: string; signal?: AbortSignal }> = [];
  const source: CalendarSource = {
    id: "google", label: "Google",
    accounts: async () => (opts.accounts ?? ["a1"]).map((id) => ({ id, label: `${id}@secret.example` })),
    listEvents: async (who, input) => {
      calls.push({ accountId: input.accountId, timeMin: input.timeMin, timeMax: input.timeMax, ...(input.signal ? { signal: input.signal } : {}) });
      return opts.events ? opts.events(who, input) : { events: [], complete: true };
    },
  };
  const registry: ServerCalendarSources = { register: () => ({ dispose() {} }), list: () => [source], get: (id) => id === "google" ? source : undefined };
  const calendars = createCoachCalendars({ registry: () => registry, now: () => clock.t, accountsTimeoutMs: 30, eventsTimeoutMs: opts.eventsTimeoutMs ?? 30 });
  return { clock, store, calls, calendars };
}

test("the day window is the local day, across a DST change", async () => {
  // Europe/Berlin springs forward on 2030-03-31: that day is 23 hours long.
  const r = rig({ timeZone: "Europe/Berlin", t: Date.parse("2030-03-30T12:00:00Z") });
  r.store.setCalendars([{ sourceId: "google", accountId: "a1" }]);
  const normal = await r.calendars.events(person, "p", r.store, "2030-03-30");
  const dst = await r.calendars.events(person, "p", r.store, "2030-03-31");
  assert.equal(normal.timeZone, "Europe/Berlin");
  assert.deepEqual([r.calls[0]!.timeMin, r.calls[0]!.timeMax], ["2030-03-29T23:00:00.000Z", "2030-03-30T23:00:00.000Z"]);
  assert.deepEqual([r.calls[1]!.timeMin, r.calls[1]!.timeMax], ["2030-03-30T23:00:00.000Z", "2030-03-31T22:00:00.000Z"]);
  assert.equal(dst.day, "2030-03-31");
  // "Today" defaults to the profile zone's day, not UTC's: 23:30Z is already tomorrow in Berlin.
  r.clock.t = Date.parse("2030-03-30T23:30:00Z");
  assert.equal((await r.calendars.events(person, "p", r.store)).day, "2030-03-31");
});

test("a failing, timing-out or missing source puts only that account in unavailable", async () => {
  const r = rig({
    accounts: ["ok", "boom", "slow", "gone"],
    events: async (_p, input) => {
      if (input.accountId === "boom") throw Object.assign(new Error("x"), { code: "unavailable" });
      if (input.accountId === "gone") throw Object.assign(new Error("x"), { code: "not-found" });
      if (input.accountId === "slow") return new Promise(() => {});
      return { events: [ev("e1", "2030-03-09T09:00:00Z")], complete: true };
    },
  });
  r.store.setCalendars(["ok", "boom", "slow", "gone"].map((accountId) => ({ sourceId: "google", accountId })));
  const day = await r.calendars.events(person, "p", r.store, "2030-03-09");
  assert.deepEqual(day.events.map((e) => e.id), ["e1"]);
  assert.deepEqual(day.unavailable.map((u) => u.accountId), ["boom", "slow", "gone"]);
  assert.equal(day.complete, false);
  assert.equal(r.calls.find((c) => c.accountId === "slow")!.signal!.aborted, true, "the timed-out read was aborted");
  // A day with a failure is remembered for a minute only: a source that is
  // down costs one wait a minute, and recovery shows soon after.
  await r.calendars.events(person, "p", r.store, "2030-03-09");
  assert.equal(r.calls.filter((c) => c.accountId === "ok").length, 1);
  r.clock.t += MIN + 1;
  await r.calendars.events(person, "p", r.store, "2030-03-09");
  assert.equal(r.calls.filter((c) => c.accountId === "ok").length, 2);

  const missing = rig();
  missing.store.setCalendars([{ sourceId: "removed", accountId: "a1" }]);
  const gone = await missing.calendars.events(person, "p", missing.store, "2030-03-09");
  assert.deepEqual(gone.unavailable, [{ sourceId: "removed", accountId: "a1" }]);
});

test("cache: hit within 5 minutes, miss after, dropped on selection change and on drop(); bounded", async () => {
  const r = rig({ accounts: ["a1", "a2"] });
  r.store.setCalendars([{ sourceId: "google", accountId: "a1" }]);
  const read = () => r.calendars.events(person, "p", r.store, "2030-03-09");
  await read(); await read();
  assert.equal(r.calls.length, 1);
  r.clock.t += 5 * MIN - 1; await read();
  assert.equal(r.calls.length, 1);
  r.clock.t += 2; await read();
  assert.equal(r.calls.length, 2);

  await r.calendars.select(person, "p", r.store, [{ sourceId: "google", accountId: "a2" }]);
  await read();
  assert.equal(r.calls.length, 3, "a new selection reads again");
  assert.equal(r.calls[2]!.accountId, "a2");
  r.calendars.drop("p"); await read();
  assert.equal(r.calls.length, 4);
  await r.calendars.events(person, "other-project", r.store, "2030-03-09");
  r.calendars.drop("p");
  await r.calendars.events(person, "other-project", r.store, "2030-03-09");
  assert.equal(r.calls.length, 5, "dropping a project leaves the others cached");

  const before = r.calls.length;
  for (let i = 0; i < 70; i++) await r.calendars.events(person, `proj-${i}`, r.store, "2030-03-09");
  await r.calendars.events(person, "proj-0", r.store, "2030-03-09"); // evicted: read again
  await r.calendars.events(person, "proj-69", r.store, "2030-03-09"); // still cached
  assert.equal(r.calls.length - before, 71);
});

test("nothing but the selection is written to the store", async () => {
  const r = rig();
  r.store.setCalendars([{ sourceId: "google", accountId: "a1" }]);
  const revision = r.store.revision();
  const events = r.store.listEvents().length;
  const day = await r.calendars.events(person, "p", r.store, "2030-03-09");
  assert.equal(day.events.length, 0);
  assert.equal(r.store.revision(), revision);
  assert.equal(r.store.listEvents().length, events);
});

test("an old (schema 3) store opens with nothing selected", () => {
  const path = join(tempDir(join(tmpdir(), "polyth-coach-cal3-")), "coach.db");
  createCoachStore(path).close();
  const db = new DatabaseSync(path);
  db.exec("DROP TABLE coach_calendar_selection; PRAGMA user_version = 3;");
  db.close();
  const store = createCoachStore(path);
  assert.deepEqual(store.calendars(), []);
  store.setCalendars([{ sourceId: "google", accountId: "a1" }]);
  store.close();
  const again = createCoachStore(path);
  assert.deepEqual(again.calendars(), [{ sourceId: "google", accountId: "a1" }]);
  again.close();
});

const projectId = "__polyth_pkg_0123456789abcdef0123456789abcdef";
const ctx = { spaceId: "space-a", projectId, cwd: "/tmp/x", sessionId: "s1" };

async function readContext(r: ReturnType<typeof rig>, seen: Array<unknown> = []) {
  const registry = createCapabilityContributionRegistry();
  registerCoachCapabilities({
    registry, space: { spaceId: "space-a" }, projectId, storeFor: async () => r.store,
    calendarContext: (store) => { seen.push(1); return r.calendars.agentContext(person, "p", store); },
  });
  const read = registry.resolve(ctx).find((i) => i.kind === "tool" && i.name === "coach_read_context")!;
  const behavior = registry.resolve(ctx).find((i) => i.kind === "instruction") as unknown as { text: string };
  return { out: JSON.parse((await registry.executor(read.id)!({}, ctx)).output), behavior };
}

test("agent context: only when selected, today and tomorrow, capped at 40, no ids or labels", async () => {
  const r = rig({
    accounts: ["a1"],
    events: async (_p, input) => ({
      events: Array.from({ length: 30 }, (_, i) => ev(`${input.timeMin.slice(8, 10)}-${i}`, new Date(Date.parse(input.timeMin) + i * MIN).toISOString())),
      complete: true,
    }),
  });
  const off = await readContext(r);
  assert.equal("calendar" in off.out, false);
  assert.match(off.behavior.text, /Coach cannot create or change calendar events/);

  r.store.setCalendars([{ sourceId: "google", accountId: "a1" }]);
  const { out } = await readContext(r);
  assert.equal(out.calendar.timeZone, "UTC");
  assert.deepEqual(out.calendar.days.map((d: any) => d.day), ["2030-03-09", "2030-03-10"]);
  assert.deepEqual(out.calendar.days.map((d: any) => d.events.length), [30, 10]);
  assert.equal(out.calendar.complete, false);
  assert.equal(out.calendar.unavailable, 0);
  assert.deepEqual(Object.keys(out.calendar.days[0].events[0]).sort(), ["allDay", "busy", "end", "start", "status", "title"]);
  const text = JSON.stringify(out.calendar);
  for (const secret of ["a1", "secret.example", "cal-secret", "google", "Google"]) assert.equal(text.includes(secret), false, secret);
});

test("agent context counts unavailable accounts without naming them", async () => {
  const r = rig({ events: async () => { throw new Error("down"); } });
  r.store.setCalendars([{ sourceId: "google", accountId: "a1" }]);
  const { out } = await readContext(r);
  assert.deepEqual([out.calendar.unavailable, out.calendar.complete], [1, false]);
});
