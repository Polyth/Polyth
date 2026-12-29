import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { Project, SpaceContext } from "@polyth/contracts";
import { SERVER_VOICE_NOTICES, serverServiceKey } from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";
import { COACH_COMPANION } from "../src/companion.ts";
import type { PersonalCoachService } from "../src/service.ts";
import { fakePeople } from "./fakePeople.ts";
import { coachRow, ordinaryRow } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";
import { addRoutine } from "./outreachKit.ts";

// The package's store stamps real time, so the fake day is today's, at 10:30 UTC.
const DAY = 86_400_000;
const START = Math.floor(Date.now() / DAY) * DAY;
const NOW = START + 10.5 * 3_600_000;
const TODAY = new Date(NOW).toISOString().slice(0, 10);

interface Chat { id: string; projectId: string; spaceId: string; status: string; title: string }

function harness(options: { projects?: Array<Project & { owner: string }> } = {}) {
  const root = tempDir(join(tmpdir(), "polyth-coach-companion-"));
  const space = (userId: string): SpaceContext => ({
    spaceId: "space-a", spaceSlug: "space-a", userId, role: "member", deployment: "local-trusted", storageDir: root,
  });
  const rows = options.projects ?? [
    { ...coachRow("coach-alice", "space-a", "Alice Coach"), owner: "alice" },
    { ...coachRow("coach-bob", "space-a", "Bob Coach"), createdAt: 99, owner: "bob" },
  ];
  const chats: Chat[] = [];
  const sent: Array<{ sessionId: string; text: string; displayText?: string; clientOperationId?: string }> = [];
  const resolved: Array<{ key: string; actionId: string }> = [];
  const services = new Map<string, unknown>();
  services.set(serverServiceKey("harness.capabilities").id, createCapabilityContributionRegistry());
  services.set(SERVER_VOICE_NOTICES.id, {
    deliver: async () => {},
    resolve: async (_account: unknown, key: string, acted: { actionId: string }) => { resolved.push({ key, actionId: acted.actionId }); },
  });
  const visible = (userId: string) => rows.filter((row) => row.owner === userId);
  const host = {
    pluginId: "personal-coach",
    services: {
      provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); },
      get: (key: { id: string }) => services.get(key.id),
      require: (key: { id: string }) => services.get(key.id),
    },
    people: fakePeople(root),
    projects: { get: async (id: string) => rows.find((row) => row.id === id), list: async () => rows },
    forSpace: (ctx: SpaceContext) => ({
      projects: { get: async (id: string) => visible(ctx.userId).find((row) => row.id === id), list: async () => visible(ctx.userId) },
      sessions: {
        list: async (projectId: string) => chats.filter((chat) => chat.projectId === projectId),
        create: async ({ projectId, title }: { projectId: string; title: string }) => {
          const chat = { id: `chat-${chats.length + 1}`, projectId, spaceId: "space-a", status: "idle", title };
          chats.push(chat);
          return chat;
        },
        send: async (sessionId: string, message: { text: string }) => { sent.push({ sessionId, ...message }); },
      },
    }),
    personSpaceContext: (userId: string, spaceId: string) => spaceId === "space-a" ? space(userId) : undefined,
    events: { append: async () => ({ seq: 1 }) },
    projectTemplates: {
      register: () => () => undefined,
      projects: () => rows.map((row) => ({ id: row.id, spaceId: "space-a", ownerUserId: row.owner })),
    },
  };
  const pkg = registerPackage(host as unknown as Parameters<typeof registerPackage>[0], { now: () => NOW, setTimer: () => () => {} });
  const companion = services.get(COACH_COMPANION.id) as import("../src/companion.ts").CoachCompanion;
  const storeOf = async (userId: string, projectId: string) =>
    (services.get(serverServiceKey<PersonalCoachService>("personal-coach").id) as PersonalCoachService).forProject(space(userId), projectId);
  return { pkg, companion, space, storeOf, chats, sent, resolved };
}

async function ready() {
  const h = harness();
  await h.pkg.onEnable?.();
  const store = await h.storeOf("alice", "coach-alice");
  store.updateProfile({ timeZone: "UTC", onboardingState: "complete", rhythm: "active" });
  return { ...h, store, alice: h.space("alice") };
}

test("no Coach project, an unfinished setup, a system principal and a disabled package have no day", async () => {
  const h = harness({ projects: [{ ...ordinaryRow("plain", "space-a"), owner: "alice" }] });
  await h.pkg.onEnable?.();
  const alice = h.space("alice");
  assert.equal(await h.companion.glance(alice), undefined);
  const notFound = { code: "not-found", message: "Coach project not found" };
  await assert.rejects(h.companion.say(alice, { text: "hi", clientId: "client-0001" }), notFound);
  await assert.rejects(h.companion.act(alice, { cardId: "c", actionId: "later" }), notFound);
  await assert.rejects(h.companion.mark(alice, { kind: "task", id: "t", done: true }), notFound);
  await h.pkg.onDisable?.();

  const other = harness();
  await other.pkg.onEnable?.();
  assert.equal(await other.companion.glance(other.space("alice")), undefined);
  assert.equal(await other.companion.glance(other.space("system:scheduler")), undefined);
  (await other.storeOf("alice", "coach-alice")).updateProfile({ timeZone: "UTC", onboardingState: "complete" });
  assert.ok(await other.companion.glance(other.space("alice")));
  await other.pkg.onDisable?.();
  assert.equal(await other.companion.glance(other.space("alice")), undefined);
});

test("only the person's own project shows, the newest of several", async () => {
  const h = harness({
    projects: [
      { ...coachRow("old", "space-a", "Old"), owner: "alice" },
      { ...coachRow("new", "space-a", "New"), createdAt: 5, owner: "alice" },
      { ...coachRow("coach-bob", "space-a", "Bob Coach"), createdAt: 99, owner: "bob" },
    ],
  });
  await h.pkg.onEnable?.();
  for (const [user, project] of [["alice", "old"], ["alice", "new"], ["bob", "coach-bob"]] as const) {
    const store = await h.storeOf(user, project);
    store.updateProfile({ timeZone: "UTC", onboardingState: "complete" });
    store.createCommitment({ title: `${project} task`, plannedFor: NOW });
  }
  const glance = (await h.companion.glance(h.space("alice")))!;
  assert.deepEqual([glance.projectId, glance.name, glance.today.map((item) => item.title)], ["new", "New", ["new task"]]);
  await h.pkg.onDisable?.();
});

test("the day: ring, order, times, details, held items, overdue and the thread", async () => {
  const h = await ready();
  const goal = h.store.createGoal({ title: "Get strong ".repeat(12) });
  h.store.createCommitment({ title: "Someday today", plannedFor: NOW, estimateMinutes: 15 });
  h.store.createCommitment({ title: "Call", plannedFor: NOW, dueAt: START + 17 * 3_600_000, goalId: goal.id });
  const finished = h.store.createCommitment({ title: "Done one", plannedFor: NOW });
  h.store.completeCommitment(finished.id);
  h.store.createCommitment({ title: "Late", plannedFor: NOW - 3 * DAY });
  const run = addRoutine(h.store, { title: "Run", minute: 9 * 60 });
  const squats = addRoutine(h.store, { title: "Squats", minute: 8 * 60 });
  h.store.holdPractices({ itemIds: [squats.id], scope: "today", reason: "knee", dateKey: TODAY });

  const glance = (await h.companion.glance(h.alice))!;
  assert.equal(glance.date, TODAY);
  assert.equal(glance.overdue, 1);
  assert.deepEqual(glance.ring, { done: 1, total: 4 });
  assert.deepEqual(glance.today.map((item) => item.title), ["Squats", "Run", "Call", "Someday today", "Done one"]);
  const [held, routine, call, someday, done] = glance.today;
  assert.deepEqual(held, { kind: "practice", id: squats.id, title: "Squats", done: false, held: true, minutes: 20, at: START + 8 * 3_600_000 });
  assert.equal(routine!.id, run.id);
  assert.equal(call!.at, START + 17 * 3_600_000);
  assert.equal(call!.detail!.length, 80);
  assert.deepEqual([someday!.detail, someday!.minutes, someday!.at], [undefined, 15, undefined]);
  assert.equal(done!.done, true);
  assert.equal(glance.sessionId, undefined);

  for (let index = 0; index < 30; index++) h.store.createCommitment({ title: `More ${index}`, plannedFor: NOW });
  assert.equal((await h.companion.glance(h.alice))!.today.length, 20);
  await h.pkg.onDisable?.();
});

test("mark does and undoes a task and a practice, and refuses held or unknown items", async () => {
  const h = await ready();
  const task = h.store.createCommitment({ title: "Call", plannedFor: NOW });
  const run = addRoutine(h.store, { title: "Run", minute: 9 * 60 });
  const squats = addRoutine(h.store, { title: "Squats", minute: 8 * 60 });
  h.store.holdPractices({ itemIds: [squats.id], scope: "today", reason: "knee", dateKey: TODAY });
  const doneOf = async (id: string) => (await h.companion.glance(h.alice))!.today.find((item) => item.id === id)!.done;

  for (const [kind, id] of [["task", task.id], ["practice", run.id]] as const) {
    await h.companion.mark(h.alice, { kind, id, done: true });
    await h.companion.mark(h.alice, { kind, id, done: true });
    assert.equal(await doneOf(id), true);
    await h.companion.mark(h.alice, { kind, id, done: false });
    assert.equal(await doneOf(id), false);
  }
  assert.equal(h.store.getCommitment(task.id)!.status, "open");
  assert.deepEqual(h.store.listOccurrencesForDay(TODAY), []);

  await assert.rejects(h.companion.mark(h.alice, { kind: "practice", id: squats.id, done: true }), { code: "conflict" });
  assert.deepEqual(h.store.listOccurrencesForDay(TODAY), []);
  await assert.rejects(h.companion.mark(h.alice, { kind: "task", id: "nobody", done: true }), { code: "not-found" });
  await assert.rejects(h.companion.mark(h.alice, { kind: "goal" as never, id: task.id, done: true }), { code: "invalid-input" });
  // Another person's item is not theirs to mark.
  await assert.rejects(h.companion.mark(h.space("bob"), { kind: "task", id: task.id, done: true }), { code: "not-found" });
  await h.pkg.onDisable?.();
});

test("cards, a press, the answered card and the settled notice", async () => {
  const h = await ready();
  const run = addRoutine(h.store, { title: "Run", minute: 9 * 60 });
  const row = h.store.createOutreach({
    kind: "after-skip", key: `after-skip:${run.id}:${TODAY}`, routineId: run.id, dateKey: TODAY, dueAt: START + 10 * 3_600_000,
    status: "sent", sentAt: START + 10 * 3_600_000, expiresAt: START + DAY, payload: { minutes: 5, slotMinute: 780, slotAt: START + 13 * 3_600_000, variant: "noon" },
  }).row;
  const [card] = (await h.companion.glance(h.alice))!.cards;
  assert.equal(card!.id, row.id);
  assert.equal(card!.answered, undefined);
  assert.ok(card!.actions.some((action) => action.id === "later"));
  assert.deepEqual(Object.keys(card!.actions[0]!).sort(), ["id", "title"]);

  assert.deepEqual(await h.companion.act(h.alice, { cardId: row.id, actionId: "later" }), { status: "done", message: "I'll remind you at 13:00" });
  assert.deepEqual(h.resolved, [{ key: `personal-coach:outreach:coach-alice:${row.id}`, actionId: "later" }]);
  const [answered] = (await h.companion.glance(h.alice))!.cards;
  assert.equal(answered!.answered, "I'll remind you at 13:00");
  assert.deepEqual(answered!.actions, []);

  assert.equal((await h.companion.act(h.alice, { cardId: "nobody", actionId: "later" })).status, "stale");
  assert.equal((await h.companion.act(h.space("bob"), { cardId: row.id, actionId: "later" })).status, "stale");
  assert.equal(h.resolved.length, 1);
  await assert.rejects(h.companion.act(h.alice, { cardId: "", actionId: "later" }), { code: "invalid-input" });
  await h.pkg.onDisable?.();
});

test("say opens the one thread, reuses it and sends a repeated clientId once", async () => {
  const h = await ready();
  const first = await h.companion.say(h.alice, { text: "Hello", clientId: "client-0001", timeZone: "UTC" });
  const second = await h.companion.say(h.alice, { text: "And again", clientId: "client-0002" });
  assert.deepEqual(await h.companion.say(h.alice, { text: "And again", clientId: "client-0002" }), second);
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(h.chats.length, 1);
  assert.deepEqual(h.sent.map((message) => [message.displayText, message.clientOperationId]), [["Hello", "client-0001"], ["And again", "client-0002"]]);
  assert.match(h.sent[0]!.text, /^<coach-state /);
  assert.equal((await h.companion.glance(h.alice))!.sessionId, first.sessionId);

  for (const input of [
    { text: " ", clientId: "client-0003" },
    { text: "x".repeat(4001), clientId: "client-0003" },
    { text: "hi", clientId: "short" },
    { text: "hi", clientId: "client 0003" },
    { text: "hi", clientId: "c".repeat(65) },
  ]) await assert.rejects(h.companion.say(h.alice, input), { code: "invalid-input" });
  assert.equal(h.sent.length, 2);
  await h.pkg.onDisable?.();
});
