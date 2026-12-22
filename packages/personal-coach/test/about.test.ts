import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionProjection, SessionService, SpaceContext } from "@polyth/contracts";
import { createCoachStore, COACH_ABOUT_TOPICS, type CoachStore } from "../src/index.ts";
import {
  COACH_ABOUT_GUARD_TOPICS,
  COACH_ABOUT_TOPIC_HINTS,
} from "../src/about.ts";
import { buildCoachContext, COACH_CONTEXT_MAX_CHARS } from "../src/context.ts";
import { COACH_STATE_MAX_CHARS, buildCoachStateBlock, sendToCoachThread } from "../src/thread.ts";
import { resetCoachData } from "../src/maintenance.ts";

const fresh = (now?: () => number): { store: CoachStore; file: string } => {
  const file = join(mkdtempSync(join(tmpdir(), "polyth-coach-about-")), "coach.db");
  return { store: createCoachStore(file, now ? { now } : {}), file };
};

const dumpTables = (file: string): Array<{ table: string; rows: unknown[] }> => {
  const db = new DatabaseSync(file);
  try {
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as unknown as Array<{ name: string }>)
      .map((row) => row.name);
    return names.map((table) => ({
      table,
      rows: db.prepare(`SELECT * FROM ${table}`).all() as unknown[],
    }));
  } finally {
    db.close();
  }
};

const versionOf = (file: string): number => {
  const db = new DatabaseSync(file);
  try {
    return Number((db.prepare("PRAGMA user_version").get() as unknown as { user_version: number }).user_version);
  } finally {
    db.close();
  }
};

test("migration v12 → v13 creates the about tables from a v12 file, keeps data and is idempotent", () => {
  const { file, store } = fresh();
  const goal = store.createGoal({ title: "Keep me" });
  store.close();
  const raw = new DatabaseSync(file);
  raw.exec(`
    DROP TABLE coach_about;
    DROP TABLE coach_about_topics;
    DROP TABLE coach_asks;
    PRAGMA user_version = 12;
  `);
  raw.close();
  assert.equal(versionOf(file), 12);

  const upgraded = createCoachStore(file);
  assert.equal(versionOf(file), 14);
  assert.deepEqual(upgraded.listAbout(), []);
  assert.equal(upgraded.aboutTopics().length, COACH_ABOUT_TOPICS.length);
  assert.deepEqual(upgraded.aboutTopics().map((view) => view.topic), [...COACH_ABOUT_TOPICS]);
  assert.equal(upgraded.getGoal(goal.id)?.title, "Keep me");
  assert.equal(upgraded.openAsk(), undefined);
  assert.deepEqual(upgraded.aboutTopics().filter((view) => view.guard).map((view) => view.topic), [...COACH_ABOUT_GUARD_TOPICS]);
  const fact = upgraded.rememberAbout({ topic: "conditions", text: "Asthma" });
  assert.equal(fact.topic, "conditions");
  const revision = upgraded.revision();
  upgraded.close();

  const again = createCoachStore(file);
  assert.equal(versionOf(file), 14);
  assert.equal(again.revision(), revision, "reopening at v13 is a no-op");
  assert.equal(again.getAbout(fact.id)?.text, "Asthma");
  again.close();
});

test("store CRUD: cleaning, duplicate words, topic state, edit/clear, forgetting and revision", () => {
  let now = 1000;
  const { store, file } = fresh(() => ++now);
  const revision0 = store.revision();
  const created = store.rememberAbout({
    topic: "conditions",
    text: "  Болить\tправе\nколіно\u0007  ",
    avoid: "  без   стрибків ",
    since: " з\nвесни ",
    source: "talk",
    sessionId: "s1",
  });
  assert.equal(created.text, "Болить праве коліно");
  assert.equal(created.avoid, "без стрибків");
  assert.equal(created.since, "з весни");
  assert.equal(created.state, "asked", "a sensitive passing mention stays pending");
  assert.equal(created.source, "talk");
  assert.equal(created.sessionId, "s1");
  assert.equal(created.createdAt, created.updatedAt);
  assert.ok(store.revision() > revision0, "a new fact bumps the revision");
  assert.equal(store.aboutTopics().find((view) => view.topic === "conditions")?.state, "known");

  // Same words, ignoring case and spacing, update the existing fact instead of adding one.
  const updated = store.rememberAbout({
    topic: "conditions",
    text: "болить ПРАВЕ   коліно",
    avoid: "можна плавати",
    state: "past",
  });
  assert.equal(updated.id, created.id);
  assert.equal(updated.createdAt, created.createdAt);
  assert.ok(updated.updatedAt > created.updatedAt);
  assert.equal(updated.text, "болить ПРАВЕ коліно");
  assert.equal(updated.avoid, "можна плавати");
  assert.equal(updated.since, "з весни", "omitted fields stay");
  assert.equal(updated.state, "past");
  assert.equal(store.listAbout().length, 1);
  assert.deepEqual(store.listAbout({ state: "past" }).map((fact) => fact.id), [created.id]);
  assert.deepEqual(store.listAbout({ state: "now" }), []);

  // The same words in another topic are a different fact.
  store.rememberAbout({ topic: "limits", text: "болить праве коліно" });
  assert.equal(store.listAbout().length, 2);

  const cleared = store.editAbout(created.id, { avoid: null, since: null, state: "now", text: "Коліно в нормі" });
  assert.equal(cleared.avoid, undefined);
  assert.equal(cleared.since, undefined);
  assert.equal(cleared.state, "now");
  assert.equal(cleared.text, "Коліно в нормі");

  store.setAboutTopic("medicines", "nothing");
  assert.equal(store.aboutTopics().find((view) => view.topic === "medicines")?.state, "nothing");
  store.rememberAbout({ topic: "medicines", text: "Вітамін D" });
  assert.equal(store.aboutTopics().find((view) => view.topic === "medicines")?.state, "known", "a new fact makes its topic known");
  store.rememberAbout({ topic: "medicines", text: "Інший препарат" });
  store.setAboutTopic("medicines", "nothing");
  assert.equal(store.aboutTopics().find((view) => view.topic === "medicines")?.facts.length, 2, "nothing keeps the facts");
  store.setAboutTopic("medicines", "never");
  assert.equal(store.aboutTopics().find((view) => view.topic === "medicines")?.state, "never");
  store.setAboutTopic("medicines", "open");
  assert.equal(store.aboutTopics().find((view) => view.topic === "medicines")?.state, "known", "open with facts reads known");
  store.setAboutTopic("sleep", "nothing");
  store.setAboutTopic("sleep", "open");
  assert.equal(store.aboutTopics().find((view) => view.topic === "sleep")?.state, "open");

  const text = cleared.text;
  const beforeForget = store.revision();
  store.forgetAbout(created.id);
  assert.ok(store.revision() > beforeForget);
  assert.equal(store.getAbout(created.id), undefined);
  assert.throws(() => store.forgetAbout(created.id), (error: { code?: string }) => error.code === "not-found");
  // Nothing but the two appear in events, and after forgetting the words appear nowhere in the database.
  const events = JSON.stringify(store.listEvents());
  assert.ok(!events.includes("Коліно"));
  assert.ok(!events.includes("плавати"));
  assert.ok(!events.includes("стрибків"));
  const dump = JSON.stringify(dumpTables(file));
  assert.ok(!dump.includes(text), "forgotten text is gone from every table");
  assert.ok(!dump.includes("можна плавати"));
  assert.ok(!dump.includes("з весни"));
  store.close();
});

test("every event payload for about entities carries only the id and the topic", () => {
  const { store } = fresh();
  const fact = store.rememberAbout({ topic: "allergies", text: "Пилок берези", avoid: "без трави" });
  store.editAbout(fact.id, { text: "Пилок ліщини" });
  const ask = store.ask({ topic: "allergies", question: "Коли буває важче?", answers: ["вранці", "ввечері"] });
  store.closeAsk(ask.id, "answered");
  store.setAboutTopic("allergies", "never");
  store.forgetAbout(fact.id);
  for (const event of store.listEvents()) {
    if (!event.entityType.startsWith("about")) continue;
    assert.deepEqual(Object.keys(event.payload).sort(), ["id", "topic"], event.eventType);
    assert.ok(!JSON.stringify(event.payload).includes("Пилок"));
    assert.ok(!JSON.stringify(event.payload).includes("важче"));
  }
  store.close();
});

test("limits: at most 60 facts per topic and 200 in all", () => {
  const { store } = fresh();
  for (let i = 0; i < 60; i += 1) store.rememberAbout({ topic: "routine", text: `routine fact ${i}` });
  assert.throws(
    () => store.rememberAbout({ topic: "routine", text: "one too many" }),
    (error: { code?: string }) => error.code === "conflict",
  );
  // The same words still update the existing fact at the cap.
  assert.equal(store.rememberAbout({ topic: "routine", text: "ROUTINE  FACT 0", since: "давно" }).since, "давно");
  for (const [topic, count] of [["sleep", 47], ["food", 47], ["energy", 46]] as const) {
    for (let i = 0; i < count; i += 1) store.rememberAbout({ topic, text: `${topic} fact ${i}` });
  }
  const total = store.listAbout().length;
  assert.equal(total, 200);
  assert.throws(
    () => store.rememberAbout({ topic: "mind", text: "over the total" }),
    (error: { code?: string }) => error.code === "conflict",
  );
  store.close();
});

test("asks: one open at a time, answers validation, close states, topic never closes its ask", () => {
  const { store } = fresh();
  const ask = store.ask({ topic: "sleep", question: "  Коли   лягаєте? ", answers: [" о 22 ", "пізніше"], sessionId: "s" });
  assert.equal(ask.question, "Коли лягаєте?");
  assert.deepEqual(ask.answers, ["о 22", "пізніше"]);
  assert.equal(ask.state, "open");
  assert.equal(store.openAsk()?.id, ask.id);
  assert.throws(
    () => store.ask({ topic: "food", question: "Another?" }),
    (error: { code?: string }) => error.code === "conflict",
  );
  for (const bad of [["one"], ["a", "b", "c", "d", "e"], ["ok", "x".repeat(41)], [1, 2]]) {
    assert.throws(
      () => store.ask({ topic: "food", question: "Bad answers?", answers: bad }),
      (error: { code?: string }) => error.code === "invalid-input",
    );
  }
  store.closeAsk(ask.id, "answered");
  assert.equal(store.openAsk(), undefined);
  assert.equal(store.listAsks()[0]?.closedAt !== undefined, true);
  assert.throws(
    () => store.closeAsk(ask.id, "passed"),
    (error: { code?: string }) => error.code === "conflict",
  );
  assert.throws(() => store.closeAsk("missing", "answered"), (error: { code?: string }) => error.code === "not-found");

  const second = store.ask({ topic: "food", question: "Що їсте вранці?" });
  store.setAboutTopic("food", "never");
  assert.equal(store.openAsk(), undefined, "never closes the open ask of its topic");
  assert.equal(store.listAsks().find((item) => item.id === second.id)?.state, "never");
  assert.equal(store.listAsks().find((item) => item.id === second.id)?.closedAt !== undefined, true);
  assert.equal(store.aboutTopics().find((view) => view.topic === "food")?.askedAt, second.createdAt);

  const third = store.ask({ topic: "mind", question: "How is your mood?" });
  assert.equal(store.listAsks({ sinceMs: third.createdAt }).length, 1);
  assert.equal(store.listAsks({ sinceMs: third.createdAt + 1 }).length, 0);
  assert.equal(store.listAsks({ limit: 1 }).length, 1);
  store.close();
});

test("reset clears facts, topic overrides and asks", () => {
  const { store, file } = fresh();
  store.rememberAbout({ topic: "conditions", text: "Pressure" });
  store.setAboutTopic("sleep", "nothing");
  const ask = store.ask({ topic: "energy", question: "When are you most tired?" });
  store.closeAsk(ask.id, "answered");
  store.setAboutTopic("sleep", "never");
  resetCoachData(file);
  assert.deepEqual(store.listAbout(), []);
  assert.deepEqual(store.aboutTopics().filter((view) => view.state !== "open"), []);
  assert.deepEqual(store.listAsks(), []);
  assert.equal(store.openAsk(), undefined);
  store.close();
});

test("context carries about: guards, bounded known, closed topics and askedInLast20h", () => {
  let now = Date.parse("2030-01-01T12:00:00Z");
  const { store } = fresh(() => now);
  const guard = store.rememberAbout({ topic: "conditions", text: "Астма", avoid: "без холодного повітря", since: "з дитинства" });
  const knee = store.rememberAbout({ topic: "injuries", text: "Коліно", avoid: "без стрибків" });
  for (let i = 0; i < 30; i += 1) {
    now += 1000;
    store.rememberAbout({ topic: "routine", text: `Звичка ${i}` });
  }
  store.setAboutTopic("sleep", "nothing");
  store.setAboutTopic("food", "never");
  const ctx = JSON.parse(buildCoachContext(store, { now })) as { about: Record<string, any> };
  assert.equal(ctx.about.guards.length, 2);
  assert.deepEqual(ctx.about.guards.map((item: any) => item.id).sort(), [guard.id, knee.id].sort());
  assert.deepEqual(ctx.about.guards.find((item: any) => item.id === guard.id), {
    id: guard.id, topic: "conditions", text: "Астма", avoid: "без холодного повітря", since: "з дитинства",
  });
  assert.equal(ctx.about.known.length, 25, "at most 25 non-guard facts");
  assert.equal(ctx.about.known[0].text, "Звичка 29", "newest first");
  assert.equal(ctx.about.notTalkedAbout.includes("sleep"), false);
  assert.ok(ctx.about.nothing.includes("sleep"));
  assert.ok(ctx.about.neverAsk.includes("food"));
  assert.equal(ctx.about.askedInLast20h, false);
  store.ask({ topic: "energy", question: "Коли найбільше сил?" });
  const asked = JSON.parse(buildCoachContext(store, { now })) as { about: Record<string, any> };
  assert.equal(asked.about.askedInLast20h, true);
  store.close();
});

test("guards survive every context reduction step, including the smallest with texts clipped to 120", () => {
  const { store } = fresh();
  const long = "Дуже довгий опис обмеження ".repeat(15).slice(0, 300);
  const guard = store.rememberAbout({ topic: "limits", text: long, avoid: "Дуже довга вказівка ".repeat(15).slice(0, 200) });
  // Trigger the first reduction and the minimal snapshot with a lot of state.
  for (let i = 0; i < 10; i += 1) store.recordReflection({ text: `r${i} ${"x".repeat(7000)}` });
  const reduced = JSON.parse(buildCoachContext(store, { maxChars: 2000 + 4000 })) as { about?: { guards?: Array<{ id: string; text: string }> } };
  assert.ok(reduced.about?.guards?.some((item) => item.id === guard.id));
  const minimal = JSON.parse(buildCoachContext(store, { maxChars: COACH_CONTEXT_MAX_CHARS })) as { about?: { guards?: Array<{ id: string; text: string }> } };
  assert.ok(minimal.about?.guards?.some((item) => item.id === guard.id));
  // Force the very last fallback: today alone exceeds the budget.
  for (let i = 0; i < 120; i += 1) {
    store.createCommitment({ title: `Одна дуже довга стара справа ${i} ${"y".repeat(200)}`, plannedFor: Date.now() });
  }
  const tiny = buildCoachContext(store, { maxChars: 2000 });
  assert.ok(tiny.length <= COACH_CONTEXT_MAX_CHARS);
  const parsed = JSON.parse(tiny) as { omitted?: boolean; about?: { guards?: Array<{ id: string; text: string; avoid?: string }> } };
  assert.equal(parsed.omitted, true);
  const found = parsed.about?.guards?.find((item) => item.id === guard.id);
  assert.ok(found, "guard survives the smallest snapshot");
  assert.ok(found!.text.length <= 120, "text is clipped to 120 characters there");
  assert.ok((found!.avoid ?? "").length <= 120);
  store.close();
});

test("state block carries limits from active guards in every attempt, at most 6 items of 110 characters", () => {
  const { store } = fresh();
  store.updateProfile({ timeZone: "UTC", onboardingState: "complete" });
  for (let i = 0; i < 7; i += 1) {
    store.rememberAbout({
      topic: i % 2 === 0 ? "conditions" : "injuries",
      text: `Обмеження ${i}`,
      avoid: `Уникати ${i} ${"a".repeat(120)}`,
    });
  }
  // Past and non-guard facts never enter limits.
  store.rememberAbout({ topic: "conditions", text: "Минуле", state: "past" });
  store.rememberAbout({ topic: "routine", text: "Ранкова зарядка" });
  store.createGoal({ title: "Run", priority: 3 });
  const block = buildCoachStateBlock(store, Date.now());
  assert.ok(block.length <= COACH_STATE_MAX_CHARS);
  const match = /<coach-state[^>]*>(.*)<\/coach-state>/s.exec(block)!;
  const body = JSON.parse(match[1]!) as { limits: string[]; results: unknown[]; outreach: unknown[] };
  assert.equal(body.limits.length, 6);
  assert.ok(body.limits.every((item) => item.length <= 110));
  assert.ok(body.limits.some((item) => item.includes("; Уникати")));
  assert.ok(body.limits.every((item) => !item.includes("Ранкова") && !item.includes("Минуле")));
  assert.ok(block.includes('"limits"'));
  store.close();
});

test("sendToCoachThread marks an open ask passed, unless the client already answered it", async () => {
  const { store } = fresh();
  const ctx: SpaceContext = {
    spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner",
    deployment: "local-trusted", storageDir: "/tmp/space-a",
  };
  const rows: SessionProjection[] = [];
  const sessions = {
    list: async () => rows,
    create: async (input: { projectId: string }) => {
      rows.push({ id: "t1", projectId: input.projectId, spaceId: ctx.spaceId, createdAt: 1, updatedAt: 1, status: "idle", title: "Coach" } as SessionProjection);
      return { id: "t1" };
    },
    send: async () => ({ turnId: "x" }),
  } as unknown as SessionService;
  const first = store.ask({ topic: "sleep", question: "Коли лягаєте?" });
  await sendToCoachThread(store, sessions, { space: ctx, projectId: "coach-1", text: "привіт" });
  assert.equal(store.listAsks().find((ask) => ask.id === first.id)?.state, "passed");
  const second = store.ask({ topic: "food", question: "Що їсте вранці?" });
  store.closeAsk(second.id, "answered");
  await sendToCoachThread(store, sessions, { space: ctx, projectId: "coach-1", text: "ще одне" });
  assert.equal(store.listAsks().find((ask) => ask.id === second.id)?.state, "answered");
  store.close();
});

test("health words stay out of outreach, moments, notifications, other tables and events", () => {
  const { store, file } = fresh();
  const words = "УнікальнийБільКолінаЦьогоТижня";
  const avoid = "УнікальнаЗаборонаСтрибків";
  const fact = store.rememberAbout({ topic: "injuries", text: words, avoid });
  store.createGoal({ title: "Погуляти", priority: 3 });
  store.createRoutine({ title: "Прогулянка", cadence: { kind: "daily" }, preferredMinuteOfDay: 360 });
  store.setMoment({ kind: "morning", enabled: true, minuteOfDay: 480 });
  store.setMoment({ kind: "evening", enabled: true, minuteOfDay: 1260 });
  store.createOutreach({ kind: "morning", key: "morning:2030-01-01", dateKey: "2030-01-01", dueAt: Date.parse("2030-01-01T08:00:00Z"), status: "sent", sentAt: Date.parse("2030-01-01T08:00:00Z"), payload: {} });
  store.recordCheckIn({ mood: 2 });
  store.recordReflection({ text: "Звичайний день" });
  // Only the about table holds the words; no outreach/moment payload, event or other table does.
  const tables = dumpTables(file);
  for (const { table, rows } of tables) {
    const text = JSON.stringify(rows);
    if (table === "coach_about") {
      assert.ok(text.includes(words));
      continue;
    }
    assert.ok(!text.includes(words), `${table} must not contain the fact text`);
    assert.ok(!text.includes(avoid), `${table} must not contain the fact avoid text`);
  }
  assert.ok(!JSON.stringify(store.listOutreach()).includes(words));
  assert.ok(!JSON.stringify(store.listEvents()).includes(words));
  assert.equal(store.getAbout(fact.id)?.text, words);
  store.close();
});

test("the prompt and topic hints mention the new rules and tools", async () => {
  const { BEHAVIOR } = await import("../src/capabilities.ts");
  const { PLAN_BUILDING } = await import("../src/onboarding.ts");
  for (const needle of ["coach_remember_about", "coach_ask_about", "about.guards", "limits", "neverAsk", "heart or breathing problems", "Not a doctor", "chest", "emergency"]) {
    assert.ok(BEHAVIOR.toLowerCase().includes(needle.toLowerCase()), needle);
  }
  assert.ok(PLAN_BUILDING.includes("about first"));
  assert.ok(PLAN_BUILDING.includes("about.guards"));
  assert.ok(PLAN_BUILDING.includes("do not ask again about what is already recorded in about"));
  for (const topic of COACH_ABOUT_TOPICS) {
    assert.ok(COACH_ABOUT_TOPIC_HINTS[topic].length > 0);
  }
});
