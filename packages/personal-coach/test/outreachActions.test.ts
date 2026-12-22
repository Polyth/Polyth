import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { Project, RouteRequest, SpaceContext } from "@polyth/contracts";
import { SERVER_VOICE_NOTICES, serverServiceKey } from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";
import type { CoachStore } from "../src/index.ts";
import { createCoachActionHandler, parseNoticeKey, type CoachActionOutcome } from "../src/outreachActions.ts";
import { buildPlan, createRun, resultInput } from "../widgets/runModel.ts";
import { silenceCandidate } from "../src/outreach.ts";
import type { PersonalCoachService } from "../src/service.ts";
import { fakePeople } from "./fakePeople.ts";
import { coachRow } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";
import { addRoutine, at, plannedStore, HOUR, MIN } from "./outreachKit.ts";

const ACCOUNT = { userId: "alice", spaceId: "space-a" };
const iso = (ms: number): string => new Date(ms).toISOString();

/** A store on a clock at 2030-01-02 10:30 with one daily 09:00 routine (easy 5 min) and the handler over it. */
function setup(options: { quiet?: boolean } = {}) {
  const { store, clock } = plannedStore({ startMs: at(0, "06:00") });
  const routine = addRoutine(store, { minute: 9 * 60 });
  clock.t = at(1, "10:30");
  if (options.quiet) store.setReminderPrefs({ quietHours: { startMinute: 22 * 60, endMinute: 7 * 60 } });
  const handler = createCoachActionHandler({ storeFor: async () => store, now: () => clock.t });
  const press = (target: Parameters<typeof handler.handle>[0]["target"], actionId: string): Promise<CoachActionOutcome> =>
    handler.handle({ account: ACCOUNT, projectId: "p1", target, actionId });
  const sent = (kind: "after-skip" | "easy-later" | "silence", extra: Record<string, unknown> = {}) => store.createOutreach({
    kind, key: `${kind}:${Math.random()}`, ...(kind === "silence" ? {} : { routineId: routine.id }), dateKey: "2030-01-02",
    dueAt: at(1, "10:00"), status: "sent", sentAt: at(1, "10:00"), expiresAt: at(2, "00:00"),
    payload: kind === "after-skip" ? { minutes: 5, slotMinute: 780, slotAt: at(1, "13:00"), variant: "noon" } : kind === "easy-later" ? { minutes: 5, slotMinute: 780 } : { days: 3, minutes: 5 },
    ...extra,
  }).row;
  return { store, clock, routine, press, sent };
}

test("notice keys name their project and target; anything else is not ours", () => {
  assert.deepEqual(parseNoticeKey("personal-coach:outreach:p1:row-1"), { projectId: "p1", target: { type: "outreach", outreachId: "row-1" } });
  assert.deepEqual(parseNoticeKey("personal-coach:practice:p1:r1:2030-01-02"), { projectId: "p1", target: { type: "practice", routineId: "r1", dateKey: "2030-01-02" } });
  assert.deepEqual(parseNoticeKey("personal-coach:reminder:p1:c1:2030-01-02T10:00:00.000Z"), { projectId: "p1", target: { type: "task", commitmentId: "c1", at: "2030-01-02T10:00:00.000Z" } });
  for (const bad of ["other:outreach:p1:x", "personal-coach:outreach:p1", "personal-coach:practice:p1:r1:soon", "personal-coach:weird:p1:x", ""]) assert.equal(parseNoticeKey(bad), undefined, bad);
});

test("practice reminder: Start and Easy open the run; a practiced, archived or easy-less routine is stale", async () => {
  const { store, routine, press } = setup();
  const target = { type: "practice" as const, routineId: routine.id, dateKey: "2030-01-02" };
  assert.deepEqual(await press(target, "start"), { status: "done", open: { projectId: "p1", intent: `run:${routine.id}:full` } });
  assert.deepEqual(await press(target, "easy"), { status: "done", open: { projectId: "p1", intent: `run:${routine.id}:easy` } });
  assert.equal((await press(target, "later")).status, "stale", "an action that is not a practice's");
  const plain = addRoutine(store, { title: "Plain", minute: 11 * 60, easy: null });
  assert.equal((await press({ ...target, routineId: plain.id }, "easy")).status, "stale", "no easy version");
  store.savePracticeResult({ kind: "routine", itemId: routine.id, date: "2030-01-02", outcome: "done" });
  const stale = await press(target, "start");
  assert.deepEqual(stale, { status: "stale", message: "That's no longer current", open: { projectId: "p1", intent: "today" } });
  store.deletePracticeResult(store.findPracticeResult("routine", routine.id, "2030-01-02")!.id);
  store.updateRoutine(routine.id, { status: "archived" });
  assert.equal((await press(target, "start")).status, "stale");
});

const DAY_KEY = "2030-01-02";
const results = (store: CoachStore) => store.listPracticeResults().filter(({ date }) => date === DAY_KEY);

test("Already done, from either card and from a notice: the record the ring writes, once", async () => {
  for (const from of ["after-skip", "easy-later", "practice"] as const) {
    const { store, clock, routine, press, sent } = setup();
    const row = from === "practice" ? undefined : sent(from);
    const target = row ? { type: "outreach" as const, outreachId: row.id } : { type: "practice" as const, routineId: routine.id, dateKey: DAY_KEY };
    assert.deepEqual(await press(target, "done"), { status: "done", message: "Marked done" }, from);
    const [saved, ...more] = results(store);
    assert.equal(more.length, 0);
    // What the page sends when the ring is pressed.
    const plan = buildPlan({ kind: "routine", id: routine.id, title: routine.title, steps: routine.steps!, ...(routine.minutes ? { minutes: routine.minutes } : {}) });
    const ring = resultInput(plan, { ...createRun(plan, DAY_KEY, clock.t), runningSince: null, done: plan.steps.map(() => true) }, clock.t, "done");
    assert.deepEqual([saved!.kind, saved!.itemId, saved!.date, saved!.outcome, saved!.stepsDone, saved!.stepsTotal, saved!.activeSeconds],
      [ring.kind, ring.id, ring.date, ring.outcome, ring.stepsDone, ring.stepsTotal, ring.activeSeconds]);
    assert.equal(store.getRoutineOccurrence(routine.id, DAY_KEY)!.status, "done");
    const revision = store.revision();
    assert.equal((await press(target, "done")).status, "answered");
    assert.equal(store.revision(), revision, "a second press writes nothing");
    if (row) assert.equal(store.getOutreach(row.id)!.action, "done");
  }
});

test("Already done after the practice was done, put off or declined elsewhere", async () => {
  const done = setup(); const row = done.sent("after-skip");
  const own = done.store.savePracticeResult({ kind: "routine", itemId: done.routine.id, date: DAY_KEY, outcome: "easy", activeSeconds: 300 });
  assert.deepEqual(await done.press({ type: "outreach", outreachId: row.id }, "done"), { status: "answered", actionId: "done", message: "Already done ✓" });
  assert.deepEqual(results(done.store), [own], "what was recorded stays as it was");

  const later = setup(); const asked = later.sent("after-skip");
  await later.press({ type: "outreach", outreachId: asked.id }, "later");
  assert.equal((await later.press({ type: "outreach", outreachId: asked.id }, "done")).actionId, "later", "a card is answered once");
  assert.equal(results(later.store).length, 0);
  const put = later.sent("easy-later");
  assert.equal((await later.press({ type: "outreach", outreachId: put.id }, "done")).status, "done", "the later reminder can still say it");
  assert.equal(results(later.store).length, 1);

  const declined = setup(); const card = declined.sent("easy-later");
  declined.store.setRoutineOccurrence({ routineId: declined.routine.id, dateKey: DAY_KEY, status: "skipped" });
  assert.equal((await declined.press({ type: "outreach", outreachId: card.id }, "done")).status, "done", "what was done after all counts");
  assert.equal(declined.store.getRoutineOccurrence(declined.routine.id, DAY_KEY)!.status, "done");
  assert.equal(results(declined.store).length, 1);
});

test("Already done is not taken for what rests for health, nor for another day", async () => {
  const { store, routine, press, sent } = setup(); const row = sent("easy-later");
  const practice = { type: "practice" as const, routineId: routine.id, dateKey: DAY_KEY };
  assert.equal((await press({ ...practice, dateKey: "2029-12-30" }, "done")).status, "stale");
  store.holdPractices({ itemIds: [routine.id], scope: "today", reason: "the knee hurts", dateKey: DAY_KEY });
  assert.equal((await press(practice, "done")).message, "It waits. The knee hurts.");
  store.holdPractices({ itemIds: [routine.id], scope: "until_better", reason: "waiting for a doctor’s word", dateKey: DAY_KEY, doctor: true });
  for (const target of [practice, { type: "outreach" as const, outreachId: row.id }]) assert.equal((await press(target, "done")).status, "stale");
  assert.equal(results(store).length, 0);
  assert.equal(store.getRoutineOccurrence(routine.id, DAY_KEY), undefined);
  assert.equal(store.getOutreach(row.id)!.action, undefined, "the card is not answered by it");
});

test("after-skip: Later makes one easy-later row at the slot, the second press is answered with the same line", async () => {
  const { store, routine, press, sent } = setup();
  const row = sent("after-skip");
  const first = await press({ type: "outreach", outreachId: row.id }, "later");
  assert.deepEqual(first, { status: "done", message: "I'll remind you at 13:00" });
  const later = store.findOutreachByKey(`easy-later:${routine.id}:2030-01-02`)!;
  assert.deepEqual([later.kind, later.status, later.dueAt], ["easy-later", "pending", at(1, "13:00")]);
  assert.equal(store.getOutreach(row.id)!.action, "later");
  assert.deepEqual(await press({ type: "outreach", outreachId: row.id }, "skip"), { status: "answered", actionId: "later", message: "I'll remind you at 13:00" }, "first answer wins");
  assert.equal(store.listOutreach({ kind: "easy-later" }).length, 1);
  assert.equal(store.getRoutineOccurrence(routine.id, "2030-01-02"), undefined, "the later skip did not run");
});

test("after-skip and easy-later: Not today skips the day once and names the next time; it drops a pending easy-later", async () => {
  const { store, routine, press, sent } = setup();
  const row = sent("after-skip");
  store.createOutreach({ kind: "easy-later", key: `easy-later:${routine.id}:2030-01-02`, routineId: routine.id, dateKey: "2030-01-02", dueAt: at(1, "13:00") });
  const done = await press({ type: "outreach", outreachId: row.id }, "skip");
  assert.deepEqual(done, { status: "done", message: "Okay, no rush. Next time: tomorrow at 09:00." });
  assert.equal(store.getRoutineOccurrence(routine.id, "2030-01-02")!.status, "skipped");
  assert.equal(store.findOutreachByKey(`easy-later:${routine.id}:2030-01-02`)!.status, "dropped");
  assert.equal((await press({ type: "outreach", outreachId: row.id }, "skip")).status, "answered");
  // The easy-later notice has the same button.
  const second = setup();
  const later = second.sent("easy-later");
  assert.equal((await second.press({ type: "outreach", outreachId: later.id }, "skip")).status, "done");
  assert.equal(second.store.getRoutineOccurrence(second.routine.id, "2030-01-02")!.status, "skipped");
});

test("Not today on a day already done is stale; on a weekly routine it names the next weekday", async () => {
  const { store, routine, press, sent } = setup();
  const row = sent("after-skip");
  store.setRoutineOccurrence({ routineId: routine.id, dateKey: "2030-01-02", status: "done" });
  assert.equal((await press({ type: "outreach", outreachId: row.id }, "skip")).status, "stale");
  const weekly = setup();
  const wr = weekly.store.createRoutine({ title: "Run", cadence: { kind: "weekly", days: [2, 5] }, preferredMinuteOfDay: 9 * 60, easy: { minutes: 5, summary: "x" } });
  const wrow = weekly.sent("after-skip", { routineId: wr.id, key: "after-skip:weekly", dateKey: "2030-01-02" });
  const out = await weekly.press({ type: "outreach", outreachId: wrow.id }, "skip");
  assert.equal(out.message, "Okay, no rush. Next time: Fri 09:00.");
});

test("Start on an easy-later or silence notice opens the easy run; silence without a routine opens Today", async () => {
  const a = setup();
  const later = a.sent("easy-later");
  assert.deepEqual(await a.press({ type: "outreach", outreachId: later.id }, "start"), { status: "done", open: { projectId: "p1", intent: `run:${a.routine.id}:easy` } });
  assert.equal(a.store.getOutreach(later.id)!.action, "start");
  const b = setup();
  const silence = b.sent("silence", { routineId: b.routine.id });
  assert.deepEqual(await b.press({ type: "outreach", outreachId: silence.id }, "start"), { status: "done", open: { projectId: "p1", intent: `run:${b.routine.id}:easy` } });
  const c = setup();
  const none = c.sent("silence");
  assert.deepEqual(await c.press({ type: "outreach", outreachId: none.id }, "start"), { status: "done", open: { projectId: "p1", intent: "today" } });
});

test("Not now snoozes silence for a week and is not activity", async () => {
  const { store, clock, press, sent } = setup();
  const row = sent("silence");
  const before = store.lastActivityAt();
  assert.deepEqual(await press({ type: "outreach", outreachId: row.id }, "not-now"), { status: "done", message: "Okay. I won't write for at least a week" });
  assert.equal(store.lastActivityAt(), before);
  const next = silenceCandidate(store, clock.t)!;
  assert.ok(next.atMs >= clock.t + 7 * 24 * HOUR - 24 * HOUR, "not within a week");
  assert.ok(next.atMs >= store.getOutreach(row.id)!.actedAt! + 7 * 24 * HOUR - 10 * HOUR);
});

test("an expired, unsent or foreign-kind outreach is stale; an unknown id too", async () => {
  const { press, sent, clock } = setup();
  const expired = sent("after-skip", { key: "after-skip:old", expiresAt: at(1, "10:15") });
  assert.equal((await press({ type: "outreach", outreachId: expired.id }, "later")).status, "stale");
  const pending = sent("after-skip", { key: "after-skip:pending", status: "pending", sentAt: undefined });
  assert.equal((await press({ type: "outreach", outreachId: pending.id }, "later")).status, "stale");
  const live = sent("silence", { key: "silence:live" });
  assert.equal((await press({ type: "outreach", outreachId: live.id }, "later")).status, "stale", "Later is not a silence button");
  assert.equal((await press({ type: "outreach", outreachId: "nope" }, "later")).status, "stale");
  assert.ok(clock.t > 0);
});

test("task Done completes once (already done is answered); a gone or cancelled task is stale", async () => {
  const { store, press } = setup();
  const task = store.createCommitment({ title: "Call" });
  const target = { type: "task" as const, commitmentId: task.id, at: iso(at(1, "10:00")) };
  assert.deepEqual(await press(target, "done"), { status: "done", message: "Marked done" });
  assert.equal(store.getCommitment(task.id)!.status, "done");
  assert.deepEqual(await press(target, "done"), { status: "answered", actionId: "done", message: "Already done ✓" });
  assert.equal((await press({ ...target, commitmentId: "gone" }, "done")).status, "stale");
  const cancelled = store.createCommitment({ title: "Never" });
  store.cancelCommitment(cancelled.id);
  assert.equal((await press({ ...target, commitmentId: cancelled.id }, "done")).status, "stale");
});

test("task In an hour re-arms at the notice time + 60 min, once per notice, and never inside quiet hours", async () => {
  const { store, clock, press } = setup({ quiet: true });
  const task = store.createCommitment({ title: "Call" });
  const noticeAt = iso(at(1, "10:00"));
  clock.t = at(1, "09:30");
  store.setReminder(task.id, noticeAt);
  clock.t = at(1, "10:00");
  store.markReminder(task.id, noticeAt, "delivered");
  clock.t = at(1, "10:05");
  const target = { type: "task" as const, commitmentId: task.id, at: noticeAt };
  assert.deepEqual(await press(target, "in-hour"), { status: "done", message: "I'll remind you at 11:00" });
  assert.deepEqual(store.getCommitment(task.id)!.reminder, { at: iso(at(1, "11:00")), state: "pending" });
  assert.deepEqual(await press(target, "in-hour"), { status: "answered", actionId: "in-hour", message: "I'll remind you at 11:00" }, "idempotent per notice");
  assert.equal(store.getCommitment(task.id)!.reminder!.at, iso(at(1, "11:00")));

  // A notice at 21:30 lands in quiet hours: shifted to their end.
  const late = store.createCommitment({ title: "Late" });
  const lateAt = iso(at(1, "21:30"));
  clock.t = at(1, "21:00");
  store.setReminder(late.id, lateAt);
  clock.t = at(1, "21:31");
  assert.deepEqual(await press({ type: "task", commitmentId: late.id, at: lateAt }, "in-hour"), { status: "done", message: "I'll remind you at 07:00" });
  assert.equal(store.getCommitment(late.id)!.reminder!.at, iso(at(2, "07:00")));
});

test("task In an hour on a notice delivered long ago counts from now", async () => {
  const { store, clock, press } = setup();
  const task = store.createCommitment({ title: "Call" });
  const noticeAt = iso(at(1, "07:00"));
  clock.t = at(1, "06:30");
  store.setReminder(task.id, noticeAt);
  clock.t = at(1, "10:30");
  assert.deepEqual(await press({ type: "task", commitmentId: task.id, at: noticeAt }, "in-hour"), { status: "done", message: "I'll remind you at 11:30" });
});

// ── through the package: registration, first answer across both surfaces, isolation ──

const space = (root: string, userId: string): SpaceContext => ({
  spaceId: "space-a", spaceSlug: "space-a", userId, role: "member", deployment: "local-trusted", storageDir: root,
});

type ActionHandler = (input: { account: { userId: string; spaceId: string }; notification: { id: string; key: string; projectId?: string }; actionId: string }) => Promise<CoachActionOutcome>;

function packageHarness(options: { onAction?: boolean; resolve?: boolean } = {}) {
  const root = tempDir(join(tmpdir(), "polyth-coach-act-"));
  const clock = { t: at(1, "10:30") };
  const registry = createCapabilityContributionRegistry();
  const services = new Map<string, unknown>();
  services.set(serverServiceKey("harness.capabilities").id, registry);
  const registered: Array<{ namespace: string; handler: ActionHandler; disposed: boolean }> = [];
  const resolved: Array<{ account: { userId: string; spaceId: string }; key: string; acted: { actionId: string; message?: string } }> = [];
  services.set(SERVER_VOICE_NOTICES.id, {
    deliver: async () => {},
    ...(options.resolve === false ? {} : { resolve: async (account: { userId: string; spaceId: string }, key: string, acted: { actionId: string; message?: string }) => { resolved.push({ account, key, acted }); } }),
    ...(options.onAction === false ? {} : {
      onAction: (namespace: string, handler: ActionHandler) => {
        const entry = { namespace, handler, disposed: false };
        registered.push(entry);
        return () => { entry.disposed = true; };
      },
    }),
  });
  const projects: Project[] = [coachRow("coach-alice", "space-a", "Alice Coach"), coachRow("coach-bob", "space-a", "Bob Coach")];
  const owners: Record<string, string> = { "coach-alice": "alice", "coach-bob": "bob" };
  const host = {
    pluginId: "personal-coach",
    services: {
      provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); },
      get: (key: { id: string }) => services.get(key.id),
      require: (key: { id: string }) => services.get(key.id),
    },
    people: fakePeople(root),
    projects: { get: async (id: string) => projects.find((project) => project.id === id), list: async () => projects },
    forSpace: (ctx: SpaceContext) => ({ projects: { get: async (id: string) => projects.find((project) => project.id === id && owners[id] === ctx.userId) }, sessions: {} }),
    personSpaceContext: (userId: string, spaceId: string) => spaceId === "space-a" ? space(root, userId) : undefined,
    events: { append: async () => ({ seq: 1 }) },
    projectTemplates: {
      register: () => () => undefined,
      projects: () => projects.map((project) => ({ id: project.id, spaceId: "space-a", ownerUserId: owners[project.id]! })),
    },
  };
  const pkg = registerPackage(host as unknown as Parameters<typeof registerPackage>[0], { now: () => clock.t, setTimer: () => () => {} });
  const call = async (userId: string, path: string, method: string, body: Record<string, unknown>): Promise<unknown> => {
    let answer: unknown;
    const url = new URL(`http://local${path}`);
    if (method === "GET") url.searchParams.set("projectId", String(body.projectId ?? ""));
    const request = {
      req: {} as never, res: {} as never, path, method, url,
      ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
      space: space(root, userId), requireCapability: () => {}, body: async () => body,
      json: (_code: number, value: unknown) => { answer = value; },
    } as unknown as RouteRequest;
    assert.equal(await pkg.routes!(request), true);
    return answer;
  };
  const storeOf = async (userId: string, projectId: string): Promise<CoachStore> =>
    (services.get(serverServiceKey<PersonalCoachService>("personal-coach").id) as PersonalCoachService).forProject(space(root, userId), projectId);
  return { clock, pkg, call, storeOf, registered, resolved };
}

test("the package registers one handler for its namespace on enable and disposes it on disable", async () => {
  const h = packageHarness();
  await h.pkg.onEnable?.();
  assert.deepEqual(h.registered.map((entry) => entry.namespace), ["personal-coach"]);
  assert.equal(h.registered[0]!.disposed, false);
  await h.pkg.onDisable?.();
  assert.equal(h.registered[0]!.disposed, true);
  // A host with no onAction still enables.
  const old = packageHarness({ onAction: false });
  await old.pkg.onEnable?.();
  assert.deepEqual(old.registered, []);
  await old.pkg.onDisable?.();
});

test("first answer wins across the notification and the Today card, in either order", async () => {
  const h = packageHarness();
  await h.pkg.onEnable?.();
  const store = await h.storeOf("alice", "coach-alice");
  store.updateProfile({ timeZone: "UTC", onboardingState: "complete", rhythm: "active" });
  const routine = addRoutine(store, { minute: 9 * 60 });
  const row = store.createOutreach({
    kind: "after-skip", key: `after-skip:${routine.id}:2030-01-02`, routineId: routine.id, dateKey: "2030-01-02", dueAt: at(1, "10:00"),
    status: "sent", sentAt: at(1, "10:00"), expiresAt: at(2, "00:00"), payload: { minutes: 5, slotMinute: 780, slotAt: at(1, "13:00"), variant: "noon" },
  }).row;
  const notify = (actionId: string, userId = "alice", projectId = "coach-alice") => h.registered[0]!.handler({
    account: { userId, spaceId: "space-a" },
    notification: { id: "n1", key: `personal-coach:outreach:${projectId}:${row.id}`, projectId },
    actionId,
  });
  // The card first.
  const card = await h.call("alice", `/api/personal-coach/outreach/${row.id}/action`, "POST", { projectId: "coach-alice", actionId: "later" });
  assert.deepEqual(card, { actionId: "later", status: "done", message: "I'll remind you at 13:00" });
  assert.deepEqual(await notify("skip"), { status: "answered", actionId: "later", message: "I'll remind you at 13:00" });
  // The home shows the answered card with its outcome line.
  const home = await h.call("alice", "/api/personal-coach/home", "GET", { projectId: "coach-alice" }) as { fromCoach: Array<{ answered?: { actionId: string; message: string }; actions: unknown[] }> };
  assert.equal(home.fromCoach.length, 1);
  assert.deepEqual(home.fromCoach[0]!.answered, { actionId: "later", message: "I'll remind you at 13:00" });
  assert.deepEqual(home.fromCoach[0]!.actions, []);

  // The notification first on another row.
  const second = store.createOutreach({
    kind: "silence", key: "silence:2030-01-02", dateKey: "2030-01-02", dueAt: at(1, "10:00"), status: "sent", sentAt: at(1, "10:00"),
    expiresAt: at(2, "00:00"), payload: { days: 3 },
  }).row;
  const viaNotice = await h.registered[0]!.handler({ account: ACCOUNT, notification: { id: "n2", key: `personal-coach:outreach:coach-alice:${second.id}`, projectId: "coach-alice" }, actionId: "not-now" });
  assert.equal(viaNotice.status, "done");
  assert.deepEqual(await h.call("alice", `/api/personal-coach/outreach/${second.id}/action`, "POST", { projectId: "coach-alice", actionId: "start" }), {
    actionId: "start", status: "answered", message: "Okay. I won't write for at least a week",
    // A press that wanted to open something is led to the message that holds the answer.
    open: { projectId: "coach-alice", intent: `moment:2030-01-02:${second.id}` },
  });
  await h.pkg.onDisable?.();
});

test("a foreign Space or user's project, a missing one and a mismatched key all answer stale the same way", async () => {
  const h = packageHarness();
  await h.pkg.onEnable?.();
  const store = await h.storeOf("alice", "coach-alice");
  store.updateProfile({ timeZone: "UTC", onboardingState: "complete", rhythm: "active" });
  const routine = addRoutine(store, { minute: 9 * 60 });
  const row = store.createOutreach({ kind: "easy-later", key: `easy-later:${routine.id}:2030-01-02`, routineId: routine.id, dateKey: "2030-01-02", dueAt: at(1, "13:00"), status: "sent", sentAt: at(1, "13:00"), expiresAt: at(2, "00:00"), payload: { minutes: 5 } }).row;
  const press = (account: { userId: string; spaceId: string }, key: string, projectId?: string) =>
    h.registered[0]!.handler({ account, notification: { id: "n", key, ...(projectId ? { projectId } : {}) }, actionId: "skip" });
  const key = (projectId: string) => `personal-coach:outreach:${projectId}:${row.id}`;
  const answers = [
    await press({ userId: "bob", spaceId: "space-a" }, key("coach-alice"), "coach-alice"),
    await press({ userId: "alice", spaceId: "space-foreign" }, key("coach-alice"), "coach-alice"),
    await press({ userId: "bob", spaceId: "space-a" }, key("coach-bob"), "coach-bob"),
  ];
  for (const answer of answers) assert.equal(answer.status, "stale");
  assert.equal(await press({ userId: "alice", spaceId: "space-a" }, key("coach-alice"), "coach-bob").then((a) => a.status), "stale", "key and notification disagree");
  assert.equal(await press({ userId: "alice", spaceId: "space-a" }, "personal-coach:outreach:coach-alice", "coach-alice").then((a) => a.status), "stale", "an unparsable key");
  // Bob's answer on his own project for someone else's row id is the same stale; nothing of alice's changed.
  assert.equal(store.getOutreach(row.id)!.action, undefined);
  assert.equal(store.getRoutineOccurrence(routine.id, "2030-01-02"), undefined);
  assert.ok(MIN > 0);
  await h.pkg.onDisable?.();
});

test("the Today card's route refuses a foreign project like every other route and stores the locale once", async () => {
  const h = packageHarness();
  await h.pkg.onEnable?.();
  const refused = await h.call("bob", "/api/personal-coach/outreach/x/action", "POST", { projectId: "coach-alice", actionId: "skip" }).then(() => "answered", (cause: { code?: string }) => cause.code);
  assert.equal(refused, "not-found");
  const answerOf = (id: string) => h.call("alice", `/api/personal-coach/outreach/${id}/action`, "POST", { projectId: "coach-alice", actionId: "skip" })
    .then((value) => value, (cause: { code?: string }) => `rejected:${cause.code}`);
  assert.deepEqual(await answerOf("%E0%A4%A"), await answerOf("unknown-id"), "a malformed percent-encoding is an unknown id, not a 500");
  assert.deepEqual(await h.call("alice", "/api/personal-coach/locale", "PUT", { projectId: "coach-alice", locale: "pt-BR" }), { locale: "pt-BR" });
  assert.equal((await h.storeOf("alice", "coach-alice")).locale(), "pt-BR");
  const bad = await h.call("alice", "/api/personal-coach/locale", "PUT", { projectId: "coach-alice", locale: "not a tag!" }).then(() => "ok", (cause: { code?: string }) => cause.code);
  assert.equal(bad, "invalid-input");
  await h.pkg.onDisable?.();
});

test("answering on the Today card settles the host notice with the notice key and the deciding action", async () => {
  const h = packageHarness();
  await h.pkg.onEnable?.();
  const store = await h.storeOf("alice", "coach-alice");
  store.updateProfile({ timeZone: "UTC", onboardingState: "complete", rhythm: "active" });
  const routine = addRoutine(store, { minute: 9 * 60 });
  const row = store.createOutreach({
    kind: "after-skip", key: `after-skip:${routine.id}:2030-01-02`, routineId: routine.id, dateKey: "2030-01-02", dueAt: at(1, "10:00"),
    status: "sent", sentAt: at(1, "10:00"), expiresAt: at(2, "00:00"), payload: { minutes: 5, slotMinute: 780, slotAt: at(1, "13:00"), variant: "noon" },
  }).row;
  const key = `personal-coach:outreach:coach-alice:${row.id}`;
  const press = (actionId: string) => h.call("alice", `/api/personal-coach/outreach/${row.id}/action`, "POST", { projectId: "coach-alice", actionId });
  assert.deepEqual(await press("later"), { actionId: "later", status: "done", message: "I'll remind you at 13:00" });
  assert.deepEqual(h.resolved, [{ account: { userId: "alice", spaceId: "space-a" }, key, acted: { actionId: "later", message: "I'll remind you at 13:00" } }]);
  // A second press is answered; the earlier action is what the host is told.
  assert.deepEqual(await press("skip"), { actionId: "skip", status: "answered", message: "I'll remind you at 13:00" });
  assert.equal(h.resolved.at(-1)!.acted.actionId, "later");
  // An unknown row is stale and settles nothing.
  const before = h.resolved.length;
  assert.equal(((await h.call("alice", "/api/personal-coach/outreach/nope/action", "POST", { projectId: "coach-alice", actionId: "later" })) as { status: string }).status, "stale");
  assert.equal(h.resolved.length, before);
  await h.pkg.onDisable?.();
  // A host without `resolve` still answers.
  const old = packageHarness({ resolve: false });
  await old.pkg.onEnable?.();
  const oldRow = (await old.storeOf("alice", "coach-alice")).createOutreach({
    kind: "silence", key: "silence:2030-01-02", dateKey: "2030-01-02", dueAt: at(1, "10:00"), status: "sent", sentAt: at(1, "10:00"), expiresAt: at(2, "00:00"), payload: { days: 3 },
  }).row;
  assert.equal(((await old.call("alice", `/api/personal-coach/outreach/${oldRow.id}/action`, "POST", { projectId: "coach-alice", actionId: "not-now" })) as { status: string }).status, "done");
  await old.pkg.onDisable?.();
});
