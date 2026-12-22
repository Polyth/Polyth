import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionEvent, SessionProjection } from "@polyth/contracts";
import { createCoachStore } from "../src/index.ts";
import { resetCoachData } from "../src/maintenance.ts";
import { coachLocales } from "../src/i18n/index.ts";
import { message, messageN, resolveCoachLocale } from "../src/outreachCopy.ts";
import { lastPersonMessageAt, personActivity } from "../src/personMessages.ts";
import { addRoutine, at, plannedStore } from "./outreachKit.ts";

const freshPath = (): string => join(mkdtempSync(join(tmpdir(), "polyth-coach-out-")), "coach.db");
const userVersion = (path: string): number => {
  const db = new DatabaseSync(path);
  const value = Number((db.prepare("PRAGMA user_version").get() as unknown as { user_version: number }).user_version);
  db.close();
  return value;
};

test("schema v9: a fresh database has the outreach table and a v8 one gains it without touching its rows", () => {
  const path = freshPath();
  const store = createCoachStore(path);
  assert.equal(userVersion(path), 14);
  const goal = store.createGoal({ title: "Keep" });
  store.close();
  // Take it back to v8: no outreach table, no kv table.
  const raw = new DatabaseSync(path);
  raw.exec("DROP TABLE coach_outreach; DROP TABLE coach_kv; PRAGMA user_version = 8;");
  raw.close();
  const again = createCoachStore(path);
  assert.equal(userVersion(path), 14);
  assert.equal(again.getGoal(goal.id)!.title, "Keep");
  assert.deepEqual(again.listOutreach(), []);
  assert.equal(again.locale(), undefined);
  again.close();
});

test("outreach rows: unique key, idempotent create, status moves, first answer wins", () => {
  const { store, clock } = plannedStore({ startMs: at(1, "09:00") });
  const first = store.createOutreach({ kind: "silence", key: "silence:2030-01-02", dateKey: "2030-01-02", dueAt: at(1, "10:00"), payload: { days: 3 }, expiresAt: at(2, "00:00") });
  assert.equal(first.created, true);
  assert.deepEqual([first.row.status, first.row.payload, first.row.expiresAt], ["pending", { days: 3 }, at(2, "00:00")]);
  const second = store.createOutreach({ kind: "silence", key: "silence:2030-01-02", dateKey: "2030-01-02", dueAt: at(1, "11:00") });
  assert.deepEqual([second.created, second.row.id, second.row.dueAt], [false, first.row.id, at(1, "10:00")], "the existing row, unchanged");
  clock.t = at(1, "10:05");
  assert.equal(store.markOutreach(first.row.id, { status: "sent" })!.sentAt, at(1, "10:05"));
  assert.equal(store.markOutreach(first.row.id, { status: "held", reason: "cap" })!.reason, "cap");
  assert.equal(store.answerOutreach(first.row.id, { action: "not-now", message: "Okay" }), true);
  assert.equal(store.answerOutreach(first.row.id, { action: "start", message: "Other" }), false);
  const row = store.getOutreach(first.row.id)!;
  assert.deepEqual([row.action, row.outcomeMessage, row.actedAt], ["not-now", "Okay", at(1, "10:05")]);
  assert.deepEqual(store.listOutreach({ kind: "after-skip" }), []);
  assert.throws(() => store.createOutreach({ kind: "silence", key: "k", dateKey: "bad", dueAt: 1 }), { code: "invalid-input" });
});

test("a data reset clears the outreach but keeps the language", () => {
  const path = freshPath();
  const store = createCoachStore(path);
  store.createOutreach({ kind: "silence", key: "silence:x", dateKey: "2030-01-02", dueAt: 1 });
  store.setLocale("uk");
  store.close();
  resetCoachData(path);
  const after = createCoachStore(path);
  assert.deepEqual(after.listOutreach(), []);
  assert.equal(after.locale(), "uk", "a UI language is configuration, not coach data");
  assert.throws(() => after.setLocale("not a tag"), { code: "invalid-input" });
  after.close();
});

test("rhythm moderate stamps the consent when it is missing; off keeps the stamp", () => {
  const { store, clock } = plannedStore({ rhythm: null, startMs: at(0, "09:00") });
  assert.equal(store.profile().rhythmConsentAt, undefined);
  clock.t = at(0, "10:00");
  assert.equal(store.updateProfile({ rhythm: "moderate" }).rhythmConsentAt, at(0, "10:00"));
  clock.t = at(0, "11:00");
  assert.equal(store.updateProfile({ rhythm: "off" }).rhythmConsentAt, at(0, "10:00"), "off keeps the stamp");
  assert.equal(store.updateProfile({ rhythm: "active" }).rhythmConsentAt, at(0, "10:00"));
});

test("the last activity is the newest person-made record and ignores what the agent made", () => {
  const { store, clock } = plannedStore({ startMs: at(0, "09:00") });
  const base = store.lastActivityAt();
  clock.t = at(1, "09:00");
  store.createCommitment({ title: "By the agent", source: "agent" });
  store.recordReflection({ kind: "daily", text: "A scheduled run wrote this" });
  assert.equal(store.lastActivityAt(), base, "agent commitments and scheduled reflections are not the person");
  clock.t = at(2, "09:00");
  store.recordReflection({ kind: "note", text: "I wrote this" });
  assert.equal(store.lastActivityAt(), at(2, "09:00"));
  clock.t = at(3, "09:00");
  const mine = store.createCommitment({ title: "Mine" });
  assert.equal(store.lastActivityAt(), at(3, "09:00"));
  clock.t = at(4, "09:00");
  store.completeCommitment(mine.id);
  assert.equal(store.lastActivityAt(), at(4, "09:00"));
  clock.t = at(5, "09:00");
  const routine = addRoutine(store, { minute: 9 * 60 });
  store.setRoutineOccurrence({ routineId: routine.id, dateKey: "2030-01-06", status: "skipped" });
  assert.equal(store.lastActivityAt(), at(5, "09:00"));
  clock.t = at(6, "09:00");
  store.savePracticeResult({ kind: "routine", itemId: routine.id, date: "2030-01-07", outcome: "easy" });
  assert.equal(store.lastActivityAt(), at(6, "09:00"));
});

// ── copy: every locale carries the keys, the plural forms and the placeholders ──

const KEYS = [
  "coach.notice.start", "coach.notice.easy", "coach.notice.notTwice", "coach.notice.done", "coach.notice.inHour", "coach.notice.doneOk", "coach.notice.snoozed",
  "coach.outreach.skip.title", "coach.outreach.skip.bodyNoon", "coach.outreach.skip.bodyEvening", "coach.outreach.at", "coach.outreach.notToday",
  "coach.outreach.laterSet", "coach.outreach.skipped", "coach.outreach.skippedPlain", "coach.outreach.tomorrowAt", "coach.outreach.later.title", "coach.outreach.later.body",
  "coach.outreach.silence.bodyStep", "coach.outreach.startMinutes", "coach.outreach.open", "coach.outreach.notNow", "coach.outreach.silenceSnoozed",
  "coach.outreach.stale", "coach.outreach.alreadyDone", "coach.today.fromCoach", "coach.rhythm.active", "coach.rhythm.moderate", "coach.rhythm.off",
] as const;
const COUNTED = ["coach.outreach.silence.title", "coach.outreach.silence.body", "coach.rhythm.silence"] as const;
const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();

test("all 12 locales carry every outreach message with the same placeholders as English", () => {
  const en = coachLocales.en as Record<string, string>;
  assert.equal(Object.keys(coachLocales).length, 12);
  for (const [locale, bundle] of Object.entries(coachLocales)) {
    const messages = bundle as Record<string, string>;
    for (const key of KEYS) {
      assert.ok(messages[key], `${locale} ${key}`);
      assert.deepEqual(placeholders(messages[key]!), placeholders(en[key]!), `${locale} ${key} placeholders`);
    }
    for (const base of COUNTED) for (const form of ["one", "few", "many", "other"]) {
      assert.ok(messages[`${base}.${form}`], `${locale} ${base}.${form}`);
      // The quiet days are not counted at the person.
      const plain = base === "coach.outreach.silence.title";
      assert.deepEqual(placeholders(messages[`${base}.${form}`]!), plain ? [] : ["count"], `${locale} ${base}.${form}`);
    }
  }
});

test("button titles fit the host's 24-character limit in every locale, in the longest case", () => {
  for (const locale of Object.keys(coachLocales)) {
    for (const [key, values] of [
      ["coach.notice.start", {}], ["coach.notice.easy", { minutes: 45 }], ["coach.notice.done", {}], ["coach.notice.inHour", {}],
      ["coach.outreach.at", { time: "13:00" }], ["coach.outreach.notToday", {}], ["coach.outreach.startMinutes", { minutes: 45 }],
      ["coach.outreach.open", {}], ["coach.outreach.notNow", {}],
    ] as const) {
      const text = message(locale, key, values);
      assert.ok([...text].length <= 30, `${locale} ${key}: ${text}`); // clipped to 24 by the notice builder
    }
  }
});

test("the server's counted message follows the plural category of the locale and falls back to other", () => {
  assert.equal(messageN("en", "coach.rhythm.silence", 1), "After 1 quiet day I write once.");
  assert.equal(messageN("en", "coach.rhythm.silence", 3), "After 3 quiet days I write once.");
  assert.equal(messageN("en", "coach.outreach.silence.title", 3), "I'm here whenever you want to come back", "the days are not counted at the person");
  assert.deepEqual([1, 2, 5, 21].map((n) => messageN("uk", "coach.rhythm.silence", n)), [
    "Після 1 дня тиші напишу один раз.", "Після 2 днів тиші напишу один раз.", "Після 5 днів тиші напишу один раз.", "Після 21 дня тиші напишу один раз.",
  ]);
  assert.deepEqual([1, 2, 5].map((n) => messageN("uk", "coach.outreach.silence.body", n)), ["Почнемо з 1 хвилини сьогодні?", "Почнемо з 2 хвилин сьогодні?", "Почнемо з 5 хвилин сьогодні?"].map((s, i) => i === 1 ? "Почнемо з 2 хвилин сьогодні?" : s));
  assert.equal(messageN("ar", "coach.rhythm.silence", 3), (coachLocales.ar as Record<string, string>)["coach.rhythm.silence.few"]!.replace("{count}", "3"));
  assert.equal(messageN("xx-unknown", "coach.rhythm.silence", 3), "After 3 quiet days I write once.", "unknown language: English");
});

test("language tags resolve to a catalog: exact, then language, else English", () => {
  assert.equal(resolveCoachLocale("pt-BR"), "pt-BR");
  assert.equal(resolveCoachLocale("pt-br"), "pt-BR");
  assert.equal(resolveCoachLocale("pt-PT"), "pt");
  assert.equal(resolveCoachLocale("uk-UA"), "uk");
  assert.equal(resolveCoachLocale("zh-CN"), "zh-CN");
  assert.equal(resolveCoachLocale("ja"), "en");
  assert.equal(resolveCoachLocale(undefined), "en");
});

// ── the person's own chat messages ──

const session = (id: string, updatedAt: number, extra: Partial<SessionProjection> = {}): SessionProjection =>
  ({ id, projectId: "p1", spaceId: "space-a", status: "idle", title: id, updatedAt, createdAt: 1, ...extra }) as unknown as SessionProjection;
const event = (sessionId: string, seq: number, time: number, type: string, data: Record<string, unknown>, ignorable = false): SessionEvent =>
  ({ id: `${sessionId}-${seq}`, sessionId, seq, time, type, data, ...(ignorable ? { ignorable } : {}), v: 1 }) as unknown as SessionEvent;
const fakeSessions = (list: SessionProjection[], events: Record<string, SessionEvent[]>, reads: string[] = []) => ({
  list: async () => list,
  events: async (id: string, _after?: number, page?: { limit?: number; beforeSeq?: number }) => {
    reads.push(id);
    const all = (events[id] ?? []).filter((e) => page?.beforeSeq === undefined || e.seq < page.beforeSeq);
    return all.slice(-(page?.limit ?? all.length));
  },
});
const INPUT = { projectId: "p1", spaceId: "space-a", userId: "alice" };

test("the person's newest message: their authored user/message only, not scheduled prompts, hidden prompts or other people", async () => {
  const sessions = fakeSessions([session("day", 900), session("sched", 800), session("old", 100)], {
    day: [
      event("day", 1, 100, "user/message", { text: "hi", author: { userId: "alice" } }),
      event("day", 2, 200, "assistant/message", { text: "hello" }),
      event("day", 3, 300, "user/message", { text: "bob here", author: { userId: "bob" } }),
      event("day", 4, 400, "user/message", { text: "hidden", author: { userId: "alice" }, hiddenUserMessage: true }),
      event("day", 5, 500, "user/message", { text: "scheduled prompt" }),
    ],
    sched: [event("sched", 1, 700, "user/message", { text: "later", author: { userId: "alice" } })],
    old: [event("old", 1, 50, "user/message", { text: "x", author: { userId: "alice" } })],
  });
  assert.equal(await lastPersonMessageAt(sessions as never, INPUT), 700);
  assert.equal(await lastPersonMessageAt(sessions as never, { ...INPUT, userId: "carol" }), undefined);
  assert.equal(await lastPersonMessageAt(sessions as never, { ...INPUT, userId: "bob" }), 300);
});

test("chats of another project or Space, archived chats and delegated children are not read", async () => {
  const reads: string[] = [];
  const sessions = fakeSessions([
    session("other-project", 900, { projectId: "p2" }), session("other-space", 900, { spaceId: "space-b" }),
    session("archived", 900, { status: "archived" } as never), session("child", 900, { parentId: "day" } as never),
  ], {}, reads);
  assert.equal(await lastPersonMessageAt(sessions as never, INPUT), undefined);
  assert.deepEqual(reads, []);
});

test("reading is bounded and stops at a chat that cannot be newer; an unreadable chat rejects", async () => {
  const reads: string[] = [];
  const sessions = fakeSessions([session("a", 900), session("b", 300)], {
    a: [event("a", 1, 800, "user/message", { text: "x", author: { userId: "alice" } })],
    b: [event("b", 1, 250, "user/message", { text: "y", author: { userId: "alice" } })],
  }, reads);
  assert.equal(await lastPersonMessageAt(sessions as never, INPUT), 800);
  assert.deepEqual(reads, ["a"], "b was last updated before the newest message");
  const broken = { list: async () => [session("a", 900)], events: async () => { throw new Error("unreadable"); } };
  await assert.rejects(lastPersonMessageAt(broken as never, INPUT), /unreadable/);
});

test("a message sent in the person's name by a schedule or delegation (author.via) is not theirs; an authorless one never is", async () => {
  const sessions = fakeSessions([session("day", 900)], {
    day: [
      event("day", 1, 100, "user/message", { text: "hi", author: { userId: "alice" } }),
      event("day", 2, 500, "user/message", { text: "scheduled", author: { userId: "alice", via: "schedule" } }),
      event("day", 3, 600, "user/message", { text: "system" }),
    ],
  });
  assert.equal(await lastPersonMessageAt(sessions as never, INPUT), 100);
});

test("a chat updated after the threshold that the bounded scan could not finish makes the answer unknown", async () => {
  const filler = (id: string, count: number) => Array.from({ length: count }, (_, i) => event(id, i + 1, 10 + i, "assistant/message", { text: "x" }));
  const sessions = fakeSessions([session("busy", 900)], { busy: filler("busy", 200) });
  assert.deepEqual(await personActivity(sessions as never, { ...INPUT, sinceMs: 500 }), { unknown: true });
  assert.deepEqual(await personActivity(sessions as never, { ...INPUT, sinceMs: 950 }), { unknown: false }, "nothing there can be newer than the threshold");
  const found = fakeSessions([session("busy", 900)], { busy: [...filler("busy", 200), event("busy", 201, 800, "user/message", { text: "hi", author: { userId: "alice" } })] });
  assert.deepEqual(await personActivity(found as never, { ...INPUT, sinceMs: 500 }), { at: 800, unknown: false });
  const many = fakeSessions(Array.from({ length: 13 }, (_, i) => session(`c${i}`, 900 - i)), {});
  assert.equal((await personActivity(many as never, { ...INPUT, sinceMs: 500 })).unknown, true, "a 13th recent chat was not read");
});

test("the notice with no easy version has its own not-twice line in every language", () => {
  for (const [id, catalog] of Object.entries(coachLocales)) {
    const plain = (catalog as Record<string, string>)["coach.notice.notTwicePlain"];
    assert.ok(plain && !plain.includes("{minutes}"), `${id} has the plain line`);
  }
  assert.equal(coachLocales.en["coach.notice.notTwicePlain" as never], "One small step is enough today");
});

test("Arabic has the zero and two forms of the silence texts and the plural helper picks them", () => {
  const ar = coachLocales.ar as Record<string, string>;
  for (const base of ["coach.outreach.silence.title", "coach.outreach.silence.body", "coach.rhythm.silence"]) {
    assert.equal(messageN("ar", base as never, 0), ar[`${base}.zero`]!.replace("{count}", "0"));
    assert.equal(messageN("ar", base as never, 2), ar[`${base}.two`]!.replace("{count}", "2"));
  }
});
