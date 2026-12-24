// Шлях mounted for real: where the goal leads, the other goals, and what the coach suggests. The week has its own file.
import test from "node:test";
import assert from "node:assert/strict";
import type { CoachGoalDto, CoachPathDto, CoachProposalDto } from "../widgets/api.ts";
import { click, named, press, settle, submit, text, write } from "./pagesFake.ts";
import { TODAY, calm, measure, open, pathOf, sit, spanish, steps, walk } from "./pathKit.ts";

const { leadsTo, mainGoal, milestoneRows } = await import("../widgets/pathModel.ts");
const { patchOf } = await import("../widgets/path/GoalForm.tsx");
const { liftText, waitsText } = await import("../widgets/path/waits.ts");

const values = [4, 4.5, 5, 6.5];

test("the goal, why it matters, where the pace leads, its chart, one week, the other goals; no percentages, no missed days", async () => {
  const page = await open();
  try {
    assert.equal(text(page.root.querySelector("h2.standing-big")), "Walk 10 km");
    assert.match(page.all(), /Summer in the hills/);
    assert.ok(page.root.querySelector(".coach-chart-ahead"));
    assert.match(page.all(), /10 km.*February 25/);
    assert.deepEqual([...page.root.querySelectorAll(".standing-topic-head h2")].map(text), ["This week", "Other goals"]);
    assert.doesNotMatch(page.all(), /%|ahead of|missed/i);
    assert.match(text(page.root.querySelector(".standing-kicker")), /Goal by March 14, 2027/);
    assert.deepEqual(["Sit less", "Spanish"].map((title) => text(page.line(title))), ["Sit lessNow 4, the goal is 2 h", "SpanishOn pause"]);
  } finally { await page.unmount(); }
});

test("no date is promised with few results, while a practice waits for health, or while a limit is known", async () => {
  const way = pathOf({ goals: [walk], values }, "g1").goal!;
  const none = new Map();
  assert.deepEqual(leadsTo(way, "g1", none, [steps], calm), { kind: "date", day: "2027-02-25" });
  assert.equal(leadsTo({ ...way, series: way.series.slice(0, 3) }, "g1", none, [steps], calm).kind, "few");
  assert.deepEqual(leadsTo(way, "g1", new Map([["r1", { reason: "The knee pulls." }]]) as never, [steps], calm), { kind: "held", reason: "The knee pulls." });
  assert.equal(leadsTo(way, "g1", none, [steps], { ...calm, topics: [{ topic: "injuries", guard: true, state: "known", facts: [{ state: "now" }] }] } as never).kind, "quiet");
  assert.equal(leadsTo(way, "g1", none, [steps], null).kind, "quiet", "unknown health is not good health");
  const page = await open({ held: true });
  try {
    assert.ok(!page.root.querySelector(".coach-chart-ahead"));
    assert.match(page.all(), /the knee pulls\. We will look at it again on .*January/);
    assert.doesNotMatch(page.all(), /February/);
    await click(named(page.root, "It is better now"));
    assert.deepEqual(page.log.filter(([what]) => what === "release"), [["release", "r1"]]);
  } finally { await page.unmount(); }
});

test("what waits for a doctor is asked back with the doctor's word, not with feeling better", () => {
  assert.deepEqual([liftText({ doctor: true }, "coach.path.practice.better"), liftText({}, "coach.path.practice.better")], ["The doctor said yes", "It is better now"]);
});

test("a result by hand is written, said, and told to the conversation; the field gives the focus back", async () => {
  const page = await open();
  try {
    await click(named(page.root, "Write down a result"));
    await write(page.root.querySelector(".coach-log input")!, "7"); await submit(page.root);
    assert.deepEqual(page.made("logMeasure"), [["g1", 7]]);
    assert.match(text(page.root.querySelector(".standing-record")), /7 km.*alf/);
    assert.ok(page.log.some(([what]) => what === "changed"));
    assert.equal(document.activeElement?.id, "coach-path-goal");
  } finally { await page.unmount(); }
});

test("a goal changes at once and goes back to what it was when the server refuses", async () => {
  const page = await open({ fail: new Set(["updateGoal"]) });
  const title = (): HTMLElement => page.root.querySelector(".coach-path-title")!;
  try {
    await page.entry(title(), "pause");
    assert.ok(page.root.querySelector(".standing-mishap"));
    assert.ok(title().querySelector('[data-entry="pause"]'), "still active");
    page.world.fail.clear();
    await page.entry(title(), "pause");
    assert.deepEqual(page.made("updateGoal").at(-1), ["g1", { status: "paused" }]);
    assert.equal(text(page.root.querySelector("h2.standing-big")), "Walk 10 km", "it does not give its place to another goal");
    assert.ok(title().querySelector('[data-entry="resume"]'));
  } finally { await page.unmount(); }
  const other = await open();
  const more = (id: string): Promise<void> => other.entry(other.root.querySelector(".coach-path-title")!, id);
  try {
    await more("main"); assert.equal(other.made("clearPrimaryGoal").length, 1);
    await more("discuss"); assert.match((other.log.at(-1)![1] as { text: string }).text, /Walk 10 km/);
    await more("complete"); assert.deepEqual(other.made("updateGoal").at(-1), ["g1", { status: "completed" }]);
  } finally { await other.unmount(); }
});

test("editing a goal: words, why and number; what was not saved waits in the form, also after leaving the page", async () => {
  const page = await open({ fail: new Set(["updateGoal"]) });
  try {
    await page.entry(page.root.querySelector(".coach-path-title")!, "edit");
    const field = page.root.querySelector<HTMLInputElement>('[data-field="title"] input')!;
    assert.ok(document.activeElement === field);
    await write(field, "Walk 12 km"); await submit(page.root);
    assert.equal(page.root.querySelector<HTMLInputElement>('[data-field="title"] input')!.value, "Walk 12 km");
  } finally { await page.unmount(); }
  const again = await open();
  try {
    assert.equal(again.root.querySelector<HTMLInputElement>('[data-field="title"] input')!.value, "Walk 12 km");
    await submit(again.root);
    assert.equal(text(again.root.querySelector("h2.standing-big")), "Walk 12 km");
  } finally { await again.unmount(); }
  const draft = { title: "A", why: "", outcome: "", measure: "Km", from: "4,5", to: "10", unit: "km" };
  assert.deepEqual(patchOf(draft, true)?.measure, { label: "Km", baseline: 4.5, target: 10, unit: "km" });
  assert.equal(patchOf({ ...draft, to: "4.5" }, true), null, "two different numbers");
  assert.equal(patchOf({ ...draft, measure: "", from: "", to: "", unit: "" }, true)?.measure, null, "emptied, it is taken away");
  assert.equal("measure" in patchOf({ ...draft, measure: "", from: "", to: "", unit: "" }, false)!, false);
});

test("a suggestion is answered once and keeps its place with what came of it", async () => {
  const offer = { id: "p1", type: "routine", status: "pending", reason: "Tired calves", payload: { title: "Calves", cadence: { kind: "daily" }, minutes: 5 } } as unknown as CoachProposalDto;
  const page = await open({ proposals: [offer] });
  try {
    assert.match(text(page.root.querySelector(".standing-offer")), /Calves.*Tired calves.*5 min/);
    await click(named(page.root, "Talk it over"));
    assert.equal(page.log.some(([what]) => what === "write"), true);
    await click(named(page.root, "Accept"));
    assert.deepEqual(page.made("acceptProposal"), [["p1"]]);
    assert.match(text(page.root.querySelector(".standing-offer")), /Calves.*Accepted/);
    assert.ok(!page.root.querySelector(".standing-offer button"));
  } finally { await page.unmount(); }
});

test("a suggestion about a practice says what will be different and what was; one that ends it says what stays", async () => {
  const offer = (id: string, payload: object): CoachProposalDto => ({ id, type: "routine-change", status: "pending", payload } as unknown as CoachProposalDto);
  const page = await open({ proposals: [
    offer("p1", {
      routineId: "r1", title: "Steps", change: { title: "Stairs", cadence: { kind: "weekly", days: [1, 3, 5] }, preferredMinuteOfDay: null, minutes: 15, steps: [{ title: "Step up", sets: 4, reps: 10 }] },
      was: { title: "Steps", cadence: { kind: "daily" }, preferredMinuteOfDay: 480, minutes: 12, steps: null }, insteadOf: [{ id: "r2", title: "Flat walk" }],
    }),
    offer("p2", { routineId: "r2", title: "Flat walk", end: true }),
  ] });
  try {
    const [change, end] = [...page.root.querySelectorAll(".standing-offer")] as HTMLElement[];
    assert.match(text(change), /^A suggestionSteps/);
    assert.deepEqual([...change!.querySelectorAll(".coach-changes li")].map(text), [
      "Name: Stairs", "Days: Monday, Wednesday, Friday (was: Every day)", "Time: none (was: 08:00)", "Length: 15 min (was: 12 min)", "Steps: Step up 4 × 10", "In place of: Flat walk",
    ]);
    assert.deepEqual([...end!.querySelectorAll(".coach-changes li")].map(text), ["It leaves the plan. What you have done stays."]);
    await click(named(change!, "Accept"));
    assert.deepEqual(page.made("acceptProposal"), [["p1"]]);
    assert.ok(!page.root.querySelector(".coach-changes"), "answered, it no longer lists what it would change");
  } finally { await page.unmount(); }
});

test("the next mark opens all of them, a reached one leads to its day. Goals: another one or a new one comes to the top", async () => {
  const page = await open();
  try {
    assert.doesNotMatch(page.all(), /December 5/);
    await click(named(page.root, "Next mark: 7 km, 0.5 to go"));
    await click(named(page.root, /December 5/));
    assert.deepEqual(page.log.at(-1), ["open", { day: "2026-12-05" }]);
    await click(named(page.root, /Sit less/));
    assert.equal(text(page.root.querySelector("h2.standing-big")), "Sit less");
    assert.ok(page.root.querySelector(".coach-chart"), "its own results are read");
    assert.match(text(page.line("Walk 10 km")), /Now 6\.5, the goal is 10 km/, "the one it was gives its place");
    await click(named(page.root, "New goal"));
    await write(page.root.querySelector(".standing-edit textarea")!, "Swim"); await press("Enter", page.root.querySelector(".standing-edit textarea")!); await settle();
    assert.deepEqual(page.made("createGoal"), [[{ title: "Swim" }]]);
    assert.equal(text(page.root.querySelector("h2.standing-big")), "Swim");
    assert.match(page.all(), /Add a number/);
  } finally { await page.unmount(); }
  assert.equal(mainGoal([spanish, sit, walk])?.id, "g1");
  assert.equal(mainGoal([spanish])?.id, "g3");
});

test("no goals, and what could not be read: one sentence each, with a way on", async () => {
  const empty = await open({ goals: [], routines: [], tasks: [] });
  try {
    assert.ok(!empty.root.querySelector(".coach-path-goal"));
    await click(named(empty.root, "Choose together"));
    assert.equal(empty.log.at(-1)![0], "write");
  } finally { await empty.unmount(); }
  const broken = await open({ fail: new Set(["goals"]) });
  try {
    assert.ok(broken.root.querySelector(".standing-mishap"));
    broken.world.fail.clear();
    await click(named(broken.root, "Try again"));
    assert.equal(text(broken.root.querySelector("h2.standing-big")), "Walk 10 km");
  } finally { await broken.unmount(); }
});

test("a new goal the server refuses is not told as made: its words wait in the field, and it was sent once", async () => {
  const page = await open({ fail: new Set(["createGoal"]) });
  const field = (): HTMLTextAreaElement | null => page.root.querySelector(".standing-edit textarea");
  try {
    await click(named(page.root, "New goal"));
    await write(field()!, "Learn Spanish"); await press("Enter", field()!); await settle();
    assert.equal(field()?.value, "Learn Spanish");
    assert.equal(page.made("createGoal").length, 1, "not sent again by itself");
    assert.equal(text(page.root.querySelector("h2.standing-big")), "Walk 10 km");
    assert.ok(page.root.querySelector('.standing-mishap, [role="alert"], [role="status"]'), "and it is said");
    page.world.fail.clear();
    await press("Enter", field()!); await settle();
    assert.equal(text(page.root.querySelector("h2.standing-big")), "Learn Spanish");
  } finally { await page.unmount(); }
});

test("the marks of a way: their values, what is reached, the next one; the same for a number that goes down", async () => {
  const marks = [{ pct: 25, reachedAt: 5, dateKey: "2026-12-09" }, ...[50, 75, 100].map((pct) => ({ pct, reachedAt: null, dateKey: null }))];
  const way = { ...pathOf({ goals: [walk], values }, "g1").goal!, milestones: marks } as NonNullable<CoachPathDto["goal"]>;
  const rows = (baseline: number, target: number) => milestoneRows({ ...way, measure: { ...measure, baseline, target } }).map(({ value, reached, next }) => [value, reached, next]);
  assert.deepEqual(rows(8, 20), [[11, true, false], [14, false, true], [17, false, false], [20, false, false]]);
  assert.deepEqual(rows(90, 80).map(([value]) => value), [87.5, 85, 82.5, 80]);
});

test("after a fresh start the goal that was shown is gone, and the page says so instead of keeping it", async () => {
  const page = await open();
  try {
    Object.assign(page.world, { goals: [], routines: [], tasks: [] });
    await click(page.root.querySelector('[data-entry="main"]')!);
    assert.ok(!page.root.querySelector(".coach-path-goal"));
    assert.match(page.all(), /There is no goal yet/);
  } finally { await page.unmount(); }
});

test("the archive stays closed, and a goal from it comes to the top; with no other goal there is nothing to list", async () => {
  const page = await open({ goals: [walk, { ...spanish, status: "cancelled" }] });
  try {
    assert.equal(page.all().includes("Spanish"), false);
    await click(named(page.root, "Archive", ".standing-fold"));
    await click(named(page.root, /Spanish/));
    assert.equal(text(page.root.querySelector("h2.standing-big")), "Spanish");
    assert.match(text(page.root.querySelector(".standing-kicker")), /Archived/);
  } finally { await page.unmount(); }
  const alone = await open({ goals: [{ ...walk, targetAt: undefined }] as CoachGoalDto[] });
  try {
    assert.deepEqual([...alone.root.querySelectorAll(".standing-topic-head h2")].map(text), ["This week"]);
    assert.ok(named(alone.root, "New goal"));
    assert.ok(!alone.root.querySelector(".coach-path-title .standing-kicker"), "the only goal need not say it is the main one");
  } finally { await alone.unmount(); }
});

test("a day that ends in a period of its own does not end the sentence twice", () => {
  const held = { reason: "the knee pulls.", since: 0, scope: "until_better", reviewOn: "2027-01-04" } as const;
  assert.equal(waitsText(held, TODAY, () => "4 січня 2027 р."), "It waits. The knee pulls. We will look at it again on 4 січня 2027 р.");
  assert.equal(waitsText(held, "2027-01-04", () => "4 січня"), "It waits. The knee pulls.", "a day that has come is not promised again");
});
