// Strong pain and a warning sign: nothing easier either, the words say it whole, and the coach's model reads it first.
import test from "node:test";
import assert from "node:assert/strict";
import { buildCoachContext } from "../src/context.ts";
import { activeHoldFor, allowsEasier, heldView } from "../src/holds.ts";
import { buildCoachHome } from "../src/home.ts";
import { answerLine, hurtsLine } from "../src/lines.ts";
import { coachMatterPrompt } from "../src/matters.ts";
import { createCoachActionHandler } from "../src/outreachActions.ts";
import { buildCoachStateBlock, COACH_STATE_MAX_CHARS } from "../src/thread.ts";
import { DAY, linesKit, NOW } from "./linesKit.ts";
import { addRoutine, at, plannedStore, schedulerKit } from "./outreachKit.ts";

type Kit = ReturnType<typeof linesKit>;
const EASY = { minutes: 5, summary: "Sitting down" };
const stairsOf = (kit: Kit) => kit.store.createRoutine({ title: "Stairs", cadence: { kind: "daily" }, preferredMinuteOfDay: 780, minutes: 12, easy: EASY });
const say = async (kit: Kit, itemId: string, reply: string) => { await kit.talk("hurts", { itemKind: "routine", itemId }); await kit.pick(reply); };
const easierOn = (kit: Kit, itemId: string, now: number) => allowsEasier(buildCoachHome(kit.store, { now }).today.routines.find(({ routine }) => routine.id === itemId)?.held);

test("strong pain rests the easier version too, of every practice, until it is answered", async () => {
  const kit = linesKit({ complete: true });
  const stairs = stairsOf(kit);
  const balance = kit.store.createRoutine({ title: "Balance", cadence: { kind: "daily" }, easy: EASY });
  await say(kit, stairs.id, "strong");
  for (const { id } of [stairs, balance]) assert.deepEqual([easierOn(kit, id, NOW), easierOn(kit, id, NOW + DAY)], [false, false]);
  // A milder word about the one practice, or the model's own hold, does not loosen it, on no day.
  await say(kit, stairs.id, "mild");
  kit.store.holdPractices({ itemIds: [stairs.id], scope: "until_better", reason: "rest", dateKey: "2026-12-21" });
  assert.equal(easierOn(kit, stairs.id, NOW), false);
  kit.at(NOW + 3 * DAY);
  kit.store.holdPractices({ itemIds: [stairs.id], scope: "until_better", reason: "rest", dateKey: "2026-12-24" });
  assert.equal(easierOn(kit, stairs.id, kit.now()), false);
  // Asked how it is now and answered: a milder hold takes its place.
  await kit.talk("release", { itemId: stairs.id }); await kit.pick("still");
  assert.deepEqual([easierOn(kit, stairs.id, kit.now()), easierOn(kit, balance.id, kit.now())], [true, false]);
  assert.ok(buildCoachHome(kit.store, { now: kit.now() }).held.some(({ id }) => id === stairs.id), "and it still waits");
  kit.close();
});

test("midnight passes and nobody answers: the page, the notices and the model still hold it; the answer lifts it", async () => {
  const { store, clock } = plannedStore({ startMs: at(0, "08:00"), rhythm: "active" });
  const run = addRoutine(store, { minute: 9 * 60 });
  const line = { store, locale: "en" as const };
  const answer = (reply: string, now: number) => answerLine({ ...line, now }, { line: store.openLine()!.id, reply, clientId: `c${now}` });
  hurtsLine({ ...line, now: clock.t }, { itemKind: "routine", itemId: run.id }); answer("strong", clock.t);
  const kit = schedulerKit({ store, clock });
  const stands = (now: number) => {
    const { held } = buildCoachHome(store, { now }).today.routines.find(({ routine }) => routine.id === run.id)!;
    return [held?.whole, allowsEasier(held), /"noLoadUntil":"the person has answered/.test(buildCoachContext(store, { now })), /"noLoadUntil"/.test(buildCoachStateBlock(store, now))];
  };
  const HELD = [true, false, true, true];
  await kit.scheduler.refresh("p1");
  for (const [day, time] of [[0, "23:59"], [1, "00:01"], [1, "09:00"], [1, "20:00"], [5, "13:00"]] as const) {
    await kit.runAt(at(day, time));
    assert.deepEqual(stands(at(day, time)), HELD, `${day} ${time}`);
  }
  assert.deepEqual(kit.delivered.map(({ title }) => title), [], "no practice is called for");
  assert.equal(store.openLine()?.step, "release", "it has been asked");
  // Not from a reminder of yesterday either.
  const press = createCoachActionHandler({ storeFor: async () => store, now: () => clock.t });
  store.createOutreach({ kind: "after-skip", key: "after-skip:x", routineId: run.id, dateKey: "2030-01-06", dueAt: clock.t, payload: { minutes: 5 }, expiresAt: at(6, "00:00") });
  const row = store.listOutreach({ kind: "after-skip" })[0]!;
  store.markOutreach(row.id, { status: "sent", sentAt: clock.t });
  const pressed = await press.handle({ account: { userId: "u", spaceId: "s" }, projectId: "p1", target: { type: "outreach", outreachId: row.id }, actionId: "later" });
  assert.equal(pressed.status, "stale");
  answer("fine", clock.t);
  assert.deepEqual(stands(clock.t), [undefined, true, false, false]);
  store.close();
});

test("the strictest hold of a day speaks, not the newest", () => {
  const kit = linesKit({ complete: true }); const { id } = stairsOf(kit);
  kit.store.holdPractices({ itemIds: [id], scope: "until_better", reason: "a doctor", dateKey: "2026-12-21", doctor: true });
  kit.at(NOW + 1000);
  kit.store.holdPractices({ itemIds: [id], scope: "today", reason: "tired", dateKey: "2026-12-21" });
  assert.equal(heldView(activeHoldFor(kit.store.listPracticeHolds({ activeOnly: true }), id, "2026-12-21")!).doctor, true);
  assert.throws(() => kit.store.holdPractices({ itemIds: [id], scope: "today", reason: "x", dateKey: "2026-12-21", whole: true }), { code: "invalid-input" });
  kit.close();
});

test("the set words after strong pain and a warning sign ask to put off other load of the day", async () => {
  for (const [locale, words] of [["uk", /Усе інше з навантаженням на сьогодні теж відклади\./], ["en", /Put off anything else physical today too\./]] as const) {
    for (const reply of ["strong", "urgent", "mild"]) {
      const kit = linesKit({ complete: true, locale });
      await say(kit, stairsOf(kit).id, reply);
      const { text } = kit.last();
      assert.equal(words.test(text), reply !== "mild", `${locale} ${reply}`);
      assert.doesNotMatch(text, /[–—]/);
      if (reply === "strong") assert.match(text, /\?$/, "its question stays last");
      kit.close();
    }
  }
});

test("everything the coach's model reads names the hold first, in every size, and covers a plain task", async () => {
  for (const [reply, until] of [["urgent", "a doctor has said they may go on"], ["strong", "the person has answered how it is now \\(asked on 2026-12-22\\); the day alone changes nothing"]] as const) {
    const kit = linesKit({ complete: true });
    const stairs = stairsOf(kit);
    kit.store.createCommitment({ title: "Плавання", plannedFor: NOW });
    const facts = () => ({
      context: buildCoachContext(kit.store, { now: kit.now() }), small: buildCoachContext(kit.store, { now: kit.now(), maxChars: 2000 }),
      state: buildCoachStateBlock(kit.store, kit.now()), matter: coachMatterPrompt(kit.store, { title: "t", text: "t", byPerson: true, now: kit.now() }),
    });
    for (const text of Object.values(facts())) assert.doesNotMatch(text, /noLoadUntil/);
    await say(kit, stairs.id, reply);
    // Much else to tell: the hold is not what gives way.
    for (let i = 0; i < 6; i += 1) kit.store.rememberAbout({ topic: "injuries", text: `${i} ${"x".repeat(200)}`, avoid: "y".repeat(200) });
    for (const [name, text] of Object.entries(facts())) {
      assert.match(text, new RegExp(`(^|>)\\{"noLoadUntil":"${until}","rule":"[^"]*not even an easier version[^"]*plain task may be load too \\(swimming`), `${reply} ${name}`);
    }
    assert.ok(facts().state.length <= COACH_STATE_MAX_CHARS);
    kit.close();
  }
  const mild = linesKit({ complete: true });
  await say(mild, stairsOf(mild).id, "mild");
  assert.doesNotMatch(buildCoachContext(mild.store, { now: NOW }), /noLoadUntil/, "a sore practice alone does not stop the rest");
  mild.close();
});

test("reminders under a doctor's hold: a plain task still comes, without a start; what is done step by step keeps silent", async () => {
  const { store, clock } = plannedStore({ startMs: at(0, "08:00"), rhythm: "active" });
  const run = addRoutine(store, { minute: 9 * 60 });
  const swim = store.createCommitment({ title: "Swim", plannedFor: at(0, "10:00") });
  const squats = store.createCommitment({ title: "Squats", plannedFor: at(0, "10:00"), steps: [{ title: "Squat", minutes: 2 }] } as never);
  for (const { id } of [swim, squats]) store.setReminder(id, new Date(at(0, "10:00")).toISOString());
  store.createOutreach({ kind: "easy-later", key: `easy-later:${run.id}:2030-01-01`, routineId: run.id, dateKey: "2030-01-01", dueAt: at(0, "10:00"), payload: { minutes: 5 }, expiresAt: at(1, "00:00") });
  store.holdPractices({ itemIds: [run.id, squats.id], scope: "until_better", reason: "waiting for a doctor’s word", dateKey: "2030-01-01", doctor: true });
  const kit = schedulerKit({ store, clock });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(0, "10:00"));
  await kit.runAt(at(0, "13:30"));
  assert.deepEqual(kit.delivered.map(({ title, actions }) => [title, (actions as Array<{ id: string }>).map(({ id }) => id)]), [["Swim", ["done", "in-hour"]]]);
  store.close();
});
