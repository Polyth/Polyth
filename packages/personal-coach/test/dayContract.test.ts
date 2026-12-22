// The day page reads three server answers. Here the REAL server code produces
// them (buildCoachHome, the conversations list, the reminders route), they go
// through JSON like on the wire, and the web side's own logic reads them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SessionEvent, SessionProjection, SpaceContext } from "@polyth/contracts";
import { createCoachStore } from "../src/index.ts";
import { buildCoachHome } from "../src/home.ts";
import { createCoachConversations } from "../src/conversations.ts";
import { personalCoachReminderRoutes } from "../src/reminderRoutes.ts";
import { createPersonalCoachService } from "../src/service.ts";
import type { CoachConversationsDto, CoachHomeDto, CoachRemindersDto } from "../widgets/api.ts";
import { buildDayFeed } from "../widgets/dayFeed.ts";
import { fakePeople } from "./fakePeople.ts";
import { tempDir } from "./tempDir.ts";
import { COACH_PROJECT, coachRow, fakeProjects, scoped } from "./projectHarness.ts";

const NOW = Date.parse("2026-12-12T12:10:00Z");
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function seeded() {
  const store = createCoachStore(join(tempDir(join(tmpdir(), "polyth-coach-contract-")), "coach.db"), { now: () => NOW });
  store.updateProfile({ timeZone: "UTC", onboardingState: "complete" });
  const goal = store.createGoal({ title: "Ship it", priority: 3 });
  store.createCommitment({ goalId: goal.id, title: "Write the checklist", plannedFor: NOW });
  store.createCommitment({ title: "Call mom", plannedFor: NOW });
  const done = store.createCommitment({ title: "Easy run", plannedFor: NOW });
  store.completeCommitment(done.id);
  return store;
}

test("home through JSON: the web builds its sections and the same X of Y the server counted", () => {
  const store = seeded();
  try {
    const server = buildCoachHome(store, { now: NOW }) satisfies CoachHomeDto;
    const home = wire<CoachHomeDto>(server);
    const feed = buildDayFeed({ home, now: NOW, events: [] });
    assert.deepEqual(feed.anytime.map((row) => row.title).sort(), ["Call mom", "Write the checklist"]);
    assert.deepEqual(feed.done.map((row) => row.title), ["Easy run"]);
    assert.equal(feed.firstRun, false);
    assert.deepEqual(home.today.count, { done: 1, total: 3 });
    assert.equal(feed.count.done, 1);
    assert.equal(feed.count.total, 3);
  } finally { store.close(); }
});

test("an empty store reads as a first run, not as an empty day", () => {
  const store = createCoachStore(join(tempDir(join(tmpdir(), "polyth-coach-contract-")), "coach.db"), { now: () => NOW });
  try {
    const home = wire<CoachHomeDto>(buildCoachHome(store, { now: NOW }) satisfies CoachHomeDto);
    assert.equal(buildDayFeed({ home, now: NOW, events: [] }).firstRun, true);
    store.createGoal({ title: "A goal alone" });
    const withGoal = wire<CoachHomeDto>(buildCoachHome(store, { now: NOW }));
    assert.equal(buildDayFeed({ home: withGoal, now: NOW, events: [] }).firstRun, false, "a goal makes it a day, even with no actions");
  } finally { store.close(); }
});

test("the conversations list satisfies the web type after JSON", async () => {
  const store = seeded();
  try {
    const row = (id: string, title: string): SessionProjection => ({ id, projectId: "p", spaceId: "a", createdAt: NOW - 1000, updatedAt: NOW - 10, status: "idle", title });
    const event: SessionEvent = { id: "e1", sessionId: "day", seq: 1, time: NOW - 5, type: "assistant/message", data: { text: "Want me to move reading?" }, v: 1 };
    store.setDaySessionId("2026-12-12", "day");
    const list = createCoachConversations({
      store: async () => store,
      now: () => NOW,
      sessions: () => ({ list: async () => [row("day", "Saturday, Dec 12")], events: async () => [event] }),
    });
    const out = await list({ spaceId: "a", userId: "u" } as SpaceContext, "p") satisfies CoachConversationsDto;
    const dto = wire<CoachConversationsDto>(out);
    assert.equal(dto.today, "2026-12-12");
    assert.equal(dto.conversations[0]!.kind, "day");
    assert.equal(dto.whisper?.text, "Want me to move reading?");
  } finally { store.close(); }
});

test("GET /reminders satisfies the web type after JSON, from the coach moments", async () => {
  const root = tempDir(join(tmpdir(), "polyth-coach-contract-"));
  const ctx = { spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner", deployment: "local-trusted", storageDir: root } as SpaceContext;
  const coach = createPersonalCoachService({
    projectsFor: fakeProjects({ user: [coachRow(COACH_PROJECT, ctx.spaceId, "Morning")] }),
    people: () => fakePeople(root),
  });
  (await coach.forProject(ctx, COACH_PROJECT)).updateProfile({ timeZone: "Europe/Kyiv", onboardingState: "complete" });
  const get = async (route: RouteHandler): Promise<CoachRemindersDto> => {
    let value: unknown;
    const { url, body } = scoped("/api/personal-coach/reminders", "GET", {}, COACH_PROJECT);
    await route({
      req: {} as never, res: {} as never, path: "/api/personal-coach/reminders", method: "GET", url,
      ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
      space: ctx, requireCapability: () => {}, body: async () => body, json: (_code, response) => { value = response; },
    });
    return wire(value as CoachRemindersDto);
  };
  const read = await get(personalCoachReminderRoutes({ coach, ensureCapabilities: async () => {} }));
  assert.deepEqual(read.prefs, { enabled: true, taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: { startMinute: 1320, endMinute: 480 } });
  assert.deepEqual(read.settings, {
    timeZone: "Europe/Kyiv",
    dailyCheckIn: { enabled: false, minuteOfDay: 480 },
    weeklyReview: { enabled: false, day: 0, minuteOfDay: 1080 },
    eveningWrapUp: { enabled: false, minuteOfDay: 1260 },
  });
});
