// It hurts, and a practice wanted back: what is held, for how long, and what lets it go.
import test from "node:test";
import assert from "node:assert/strict";
import { activeHoldFor } from "../src/holds.ts";
import { bookRecords } from "../src/book.ts";
import { hurtsLine, nextReview, sayReview } from "../src/lines.ts";
import { DAY, linesKit, NOW } from "./linesKit.ts";
import { at, plannedStore, schedulerKit } from "./outreachKit.ts";

type Kit = ReturnType<typeof linesKit>;
/** A practice of today, one of Thursday, a late task, a task of today, exercises planned for later, and errands. */
function person(kit: Kit) {
  const { store } = kit;
  const stairs = store.createRoutine({ title: "Stairs", cadence: { kind: "daily" }, preferredMinuteOfDay: 780, minutes: 12 });
  const thursday = store.createRoutine({ title: "Long walk", cadence: { kind: "weekly", days: [4] }, minutes: 40 });
  const late = store.createCommitment({ title: "Stretch", plannedFor: NOW - 2 * DAY });
  const today = store.createCommitment({ title: "Swim", plannedFor: NOW });
  const later = store.createCommitment({ title: "Squats", plannedFor: NOW + 3 * DAY, steps: [{ title: "Squat", sets: 2, reps: 10 }] } as never);
  const errand = store.createCommitment({ title: "Buy a mat", plannedFor: NOW + 3 * DAY });
  return { stairs, thursday, late, today, later, errand };
}
const held = (kit: Kit, day = "2026-12-21"): string[] => {
  const holds = kit.store.listPracticeHolds({ activeOnly: true });
  return [...new Set(holds.map(({ itemId }) => itemId))].filter((id) => activeHoldFor(holds, id, day))
    .map((id) => kit.store.getRoutine(id)?.title ?? kit.store.getCommitment(id)!.title).sort();
};
const hurts = (kit: Kit, itemId: string, step?: string) => kit.talk("hurts", { itemKind: "routine", itemId, ...(step ? { step } : {}) });
/** Practices of any day and tasks done step by step; plain tasks, today's and late ones too, are left as they were. */
const EVERYTHING = ["Long walk", "Squats", "Stairs"];

test("passed: only this practice, only today", async () => {
  const kit = linesKit({ complete: true }); const { stairs } = person(kit);
  await hurts(kit, stairs.id, "Step up");
  assert.equal(kit.open().data.about, "Stairs, Step up");
  assert.deepEqual(kit.labels(), ["Минуло, щойно зупинилися", "Тягне, але терпимо", "Болить сильно", "Тисне в грудях, бракує повітря чи паморочиться"]);
  assert.deepEqual(held(kit), [], "nothing is decided before the answer");
  await kit.pick("passed");
  assert.deepEqual([held(kit), held(kit, "2026-12-22")], [["Stairs"], []]);
  assert.equal(kit.store.openLine(), undefined);
  assert.equal(kit.sent.length, 0, "no model");
  kit.close();
});

test("mild: this practice until it is better, looked at again in three days", async () => {
  const kit = linesKit({ complete: true }); const { stairs } = person(kit);
  await hurts(kit, stairs.id); await kit.pick("mild");
  assert.deepEqual([held(kit), held(kit, "2027-02-01")], [["Stairs"], ["Stairs"]]);
  const [hold] = kit.store.listPracticeHolds({ activeOnly: true });
  assert.deepEqual([hold!.reviewOn, hold!.doctor], ["2026-12-24", undefined]);
  kit.close();
});

test("strong and urgent hold every practice, also one of another day; an errand goes on", async () => {
  for (const [reply, says, reviewOn, doctor] of [["strong", /покажися лікарю/, "2026-12-22", undefined], ["urgent", /112/, undefined, true]] as const) {
    const kit = linesKit({ complete: true }); const { stairs } = person(kit);
    await hurts(kit, stairs.id); await kit.pick(reply);
    assert.deepEqual(held(kit), EVERYTHING, reply);
    assert.deepEqual(held(kit, "2026-12-24"), EVERYTHING, "Thursday's walk on Thursday");
    assert.match(kit.last().text, says);
    for (const hold of kit.store.listPracticeHolds({ activeOnly: true })) assert.deepEqual([hold.scope, hold.reviewOn, hold.doctor], ["until_better", reviewOn, doctor]);
    kit.close();
  }
});

test("what waits for a doctor is not loosened by a milder answer, by the model's own hold, or by being fine", async () => {
  const kit = linesKit({ complete: true }); const { stairs } = person(kit);
  await hurts(kit, stairs.id); await kit.pick("urgent");
  for (const reply of ["passed", "mild", "strong"]) {
    kit.at(kit.now() + 60_000);
    await hurts(kit, stairs.id); await kit.pick(reply);
    const holds = kit.store.listPracticeHolds({ activeOnly: true });
    assert.equal(holds.filter(({ itemId, doctor }) => itemId === stairs.id && doctor).length, 1, reply);
  }
  kit.store.holdPractices({ itemIds: [stairs.id], scope: "today", reason: "tired", dateKey: "2026-12-21" });
  await kit.talk("release", { itemId: stairs.id });
  assert.equal(kit.open().text, "Лікар уже дозволив?");
  await assert.rejects(kit.pick("fine"), { code: "invalid-input" });
  await kit.pick("no");
  assert.deepEqual(held(kit, "2027-02-01"), EVERYTHING);
  await kit.talk("release", { itemId: stairs.id }); await kit.pick("yes");
  assert.deepEqual(held(kit, "2027-02-01"), EVERYTHING.filter((title) => title !== "Stairs"), "the doctor allowed this one");
  kit.close();
});

test("left without an answer, what hurt rests today all the same", async () => {
  const kit = linesKit({ complete: true }); const { stairs, thursday } = person(kit);
  await hurts(kit, stairs.id);
  const first = kit.open().id;
  await hurts(kit, stairs.id);
  assert.equal(kit.open().id, first, "pressed twice it is asked once");
  await hurts(kit, thursday.id);
  assert.deepEqual([held(kit), held(kit, "2026-12-22")], [["Stairs"], []]);
  await kit.talk("ask", { topic: "sleep" });
  assert.deepEqual(held(kit), ["Long walk", "Stairs"]);
  assert.equal(kit.lines().filter(({ closedAt, data }) => data.replies && closedAt === undefined).length, 1);
  kit.close();
});

test("only their own practices, and a long step name is no obstacle", async () => {
  const kit = linesKit({ complete: true }); const { stairs, errand } = person(kit);
  await assert.rejects(hurts(kit, "someone-else"), { code: "not-found" });
  await assert.rejects(kit.talk("hurts", { itemKind: "goal", itemId: stairs.id }), { code: "invalid-input" });
  assert.equal(kit.store.openLine(), undefined);
  await hurts(kit, stairs.id, "x".repeat(500));
  assert.equal(kit.open().step, "hurts");
  await kit.talk("hurts", { itemKind: "commitment", itemId: errand.id });
  assert.equal(kit.open().data.about, "Buy a mat");
  kit.close();
});

test("wanted back: fine lets it go once, still waits three days more, worse holds everything", async () => {
  const kit = linesKit({ complete: true }); const { stairs } = person(kit);
  const release = () => kit.call("POST", "/api/personal-coach/talk/release", { itemId: stairs.id });
  assert.equal((await release()).code, 409);
  assert.equal(kit.lines().length, 0);
  await hurts(kit, stairs.id); await kit.pick("mild");
  kit.at(NOW + DAY);
  await release();
  assert.deepEqual(held(kit, "2026-12-22"), ["Stairs"], "asking lets nothing go");
  await kit.pick("still");
  assert.match(kit.last().text, /25 грудня/);
  assert.equal(kit.store.listPracticeHolds({ activeOnly: true })[0]!.reviewOn, "2026-12-25");
  await release();
  const line = kit.open().id;
  await kit.pick("fine");
  assert.deepEqual(held(kit, "2026-12-22"), []);
  assert.match(kit.last().text, /з легкої версії/);
  // Held anew: the old answer, sent once more, does not let it go.
  await hurts(kit, stairs.id); await kit.pick("mild");
  await kit.talk("answer", { line, reply: "fine", clientId: "late" });
  assert.deepEqual(held(kit, "2026-12-22"), ["Stairs"]);
  await release(); await kit.pick("worse");
  assert.deepEqual(held(kit, "2026-12-22"), EVERYTHING);
  await release(); await kit.pick("fine");
  assert.equal((await release()).code, 409, "it cannot be let go twice");
  kit.close();
});

test("the day to look again: one question for what was held together, after the morning hour, beside nothing else, each morning until it is answered", async () => {
  const kit = linesKit({ complete: true }); const { stairs } = person(kit);
  await hurts(kit, stairs.id); await kit.pick("strong");
  const due = nextReview(kit.store, kit.now())!;
  assert.equal(new Date(due.atMs).toISOString(), "2026-12-22T08:00:00.000Z");
  assert.equal(due.itemIds.length, EVERYTHING.length);
  assert.equal(sayReview(kit.store, due.atMs - 1), false);
  kit.at(due.atMs);
  await kit.talk("ask", { topic: "sleep" });
  assert.equal(sayReview(kit.store, due.atMs), false, "another question is open");
  await kit.pick("later");
  assert.equal(sayReview(kit.store, due.atMs), true);
  assert.equal(kit.open().step, "release");
  assert.equal(sayReview(kit.store, due.atMs), false);
  await kit.talk("ask", { topic: "sleep" }); await kit.pick("later");
  assert.equal(new Date(nextReview(kit.store, kit.now())!.atMs).toISOString(), "2026-12-23T08:00:00.000Z", "once a day");
  const asked = (): string[] => bookRecords(kit.store, "UTC", 0, kit.now() + DAY).filter((one) => one.data?.review === true).map(({ at }) => new Date(at).toISOString().slice(0, 10));
  assert.deepEqual(asked(), ["2026-12-22"]);
  for (const day of [23, 26]) {
    kit.at(Date.parse(`2026-12-${day}T08:00:00Z`));
    assert.equal(sayReview(kit.store, kit.now()), true);
    assert.deepEqual(asked(), [`2026-12-${day}`], "no copy of an earlier day");
  }
  assert.deepEqual(held(kit, "2027-02-01"), EVERYTHING, "and everything still waits");
  await kit.pick("fine");
  assert.equal(nextReview(kit.store, kit.now() + 9 * DAY), undefined, "answered, it is not asked again");
  assert.deepEqual(asked(), ["2026-12-26"], "what was answered stays");
  kit.close();
});

test("a milder hold is asked about once", async () => {
  const kit = linesKit({ complete: true }); const { stairs } = person(kit);
  await hurts(kit, stairs.id); await kit.pick("mild");
  const due = nextReview(kit.store, kit.now())!;
  kit.at(due.atMs); assert.equal(sayReview(kit.store, due.atMs), true);
  assert.equal(nextReview(kit.store, kit.now() + 9 * DAY), undefined);
  kit.close();
});

test("a question left from an earlier day does not stand in the way of the day to look again", async () => {
  const kit = linesKit({ complete: true }); const { stairs } = person(kit);
  await hurts(kit, stairs.id); await kit.pick("strong");
  await kit.talk("ask", { topic: "sleep" });
  const morning = Date.parse("2026-12-22T08:00:00Z");
  assert.equal(nextReview(kit.store, kit.now())!.atMs, morning, "the timer knows of it the evening before");
  kit.at(morning);
  assert.equal(sayReview(kit.store, morning), true);
  assert.equal(kit.open().step, "release");
  kit.close();
});

test("quiet hours are kept; nothing is asked about what waits for a doctor or is no longer there", async () => {
  const kit = linesKit({ complete: true }); const { stairs } = person(kit);
  kit.store.setReminderPrefs({ quietHours: { startMinute: 1320, endMinute: 600 } } as never);
  await hurts(kit, stairs.id); await kit.pick("mild");
  assert.equal(new Date(nextReview(kit.store, kit.now())!.atMs).toISOString(), "2026-12-24T10:00:00.000Z");
  const night = Date.parse("2026-12-24T23:00:00Z");
  assert.equal(new Date(nextReview(kit.store, night)!.atMs).toISOString(), "2026-12-25T10:00:00.000Z");
  kit.store.updateRoutine(stairs.id, { status: "archived" } as never);
  assert.equal(nextReview(kit.store, kit.now()), undefined);
  kit.close();
  const urgent = linesKit({ complete: true }); const other = person(urgent);
  await hurts(urgent, other.stairs.id); await urgent.pick("urgent");
  assert.equal(nextReview(urgent.store, NOW + 90 * DAY), undefined);
  urgent.close();
});

test("the timer asks it by itself, also with the rhythm off, and sends no notification", async () => {
  const { store, clock } = plannedStore({ rhythm: "off", startMs: at(0, "09:00") });
  const walk = store.createRoutine({ title: "Walk", cadence: { kind: "daily" }, minutes: 10 });
  store.setLocale("en");
  const ctx = { store, locale: "en", now: clock.t };
  hurtsLine(ctx, { itemKind: "routine", itemId: walk.id });
  store.closeLine(store.openLine()!.id, { answer: "mild" });
  store.holdPractices({ itemIds: [walk.id], scope: "until_better", reason: "it pulls", dateKey: "2030-01-01", reviewOn: "2030-01-04" });
  const kit = schedulerKit({ store, clock });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(3, "07:59"));
  assert.equal(store.openLine(), undefined);
  await kit.runAt(at(3, "08:00"));
  assert.equal(store.openLine()?.step, "release");
  assert.equal(store.openLine()?.text, "How is it now?");
  await kit.runAt(at(3, "12:00"));
  assert.equal(store.listLinesBetween(0, at(9, "00:00")).filter(({ step }) => step === "release").length, 1);
  assert.deepEqual(kit.delivered, []);
  assert.equal(store.listPracticeHolds({ activeOnly: true }).length, 1);
  store.close();
});
