// Шлях mounted for real: where the goal leads, what comes next, and everything that can be changed in place.
import { waitsText } from "../widgets/path/waits.ts";
import test from "node:test";
import assert from "node:assert/strict";
import type { CoachCommitmentDto, CoachGoalDto, CoachHomeDto, CoachPathDto, CoachProposalDto, CoachRoutineDto } from "../widgets/api.ts";
import type { CoachAboutDto } from "../widgets/aboutApi.ts";
import { asked, click, create, mount, named, press, settle, submit, text, write } from "./pagesFake.ts";

const { PathPage } = await import("../widgets/PathPage.tsx");
const { createCoachClient } = await import("../widgets/store.ts");
const { leadsTo, mainGoal, milestoneRows, nextDayOf, nextLines } = await import("../widgets/pathModel.ts");
const { patchOf } = await import("../widgets/path/GoalForm.tsx");

const TODAY = "2026-12-15"; // a Tuesday
const at = (day: string, time = "12:00"): number => Date.parse(`${day}T${time}:00Z`);
const measure = { label: "Longest walk", unit: "km", baseline: 4, target: 10, current: 6.5 };
const walk = { id: "g1", title: "Walk 10 km", why: "Summer in the hills", status: "active", priority: 3, targetAt: at("2027-03-14"), measure } as CoachGoalDto;
const sit = { id: "g2", title: "Sit less", status: "active", priority: 2, measure: { label: "Hours", unit: "h", baseline: 5, target: 2, current: 4 } } as CoachGoalDto;
const spanish = { id: "g3", title: "Spanish", status: "paused", priority: 1 } as CoachGoalDto;
const steps = { id: "r1", goalId: "g1", title: "Steps", cadence: { kind: "daily" }, preferredMinuteOfDay: 480, status: "active", minutes: 12, steps: [{ title: "Step up", sets: 3, reps: 10 }] } as CoachRoutineDto;
const flat = { id: "r2", goalId: "g1", title: "Flat walk", cadence: { kind: "weekly", days: [2, 4, 0] }, preferredMinuteOfDay: 690, status: "active", minutes: 40 } as CoachRoutineDto;
const band = { id: "c1", title: "Buy a band", status: "open", plannedFor: at("2026-12-17", "00:00") } as CoachCommitmentDto;
const calm = { keepSensitive: "ask", topics: [] } as CoachAboutDto;
const values = [4, 4.5, 5, 6.5];

interface World { goals: CoachGoalDto[]; routines: CoachRoutineDto[]; tasks: CoachCommitmentDto[]; proposals: CoachProposalDto[]; about: CoachAboutDto; values: number[]; held: boolean; fail: Set<string>; calls: Array<[string, ...unknown[]]> }
const pathOf = (world: World, id?: string): CoachPathDto => {
  const goal = world.goals.find((one) => one.id === id);
  return { goal: goal?.measure ? {
    id: goal.id, title: goal.title, measure: goal.measure, current: goal.measure.current ?? null, progressPct: 40,
    series: world.values.map((value, i) => { const day = new Date(at("2026-11-17") + i * 7 * 86_400_000).toISOString().slice(0, 10); return { at: at(day), dateKey: day, value }; }),
    milestones: [{ pct: 25, reachedAt: at("2026-12-05"), dateKey: "2026-12-05" }, { pct: 50, reachedAt: null, dateKey: null }, { pct: 100, reachedAt: null, dateKey: null }],
    projection: { at: at("2027-02-25"), dateKey: "2027-02-25", reason: null },
  } : null } as unknown as CoachPathDto;
};
async function open(over: Partial<World> = {}) {
  const world: World = { goals: [walk, sit, spanish], routines: [steps, flat], tasks: [band], proposals: [], about: calm, values, held: false, fail: new Set(), calls: [], ...over };
  const call = <T,>(name: string, run: (...args: never[]) => T) => async (...args: unknown[]): Promise<T> => {
    world.calls.push([name, ...args]);
    if (world.fail.has(name)) throw new Error("offline");
    return structuredClone(run(...args as never[]));
  };
  const patch = (id: string, change: object): void => { world.goals = world.goals.map((goal) => (goal.id === id ? { ...goal, ...change } as CoachGoalDto : goal)); };
  const api = {
    projectId: "p1",
    home: call("home", () => ({ revision: 1, date: TODAY, profile: { timeZone: "UTC" }, today: { actions: [], total: 0, routines: [{ routine: steps, dateKey: TODAY, }] }, held: world.held ? [{ id: "r1", title: steps.title, reason: "The knee pulls.", since: 1, scope: "until_better", reviewOn: "2099-01-05" }] : [], upcoming: { items: [], total: 0 }, attention: { overdue: [] }, activeGoals: [] }) as unknown as CoachHomeDto),
    goals: call("goals", () => world.goals), commitments: call("commitments", () => world.tasks), routines: call("routines", () => world.routines), proposals: call("proposals", () => world.proposals),
    path: call("path", (id: string) => pathOf(world, id)), about: { read: call("about", () => world.about) },
    updateGoal: call("updateGoal", (id: string, change: object) => patch(id, change)), logMeasure: call("logMeasure", (id: string, value: number) => patch(id, { measure: { ...measure, current: value } })),
    createGoal: call("createGoal", ({ title }: { title: string }) => { const goal = { id: "g9", title, status: "active", priority: 2 } as CoachGoalDto; world.goals = [...world.goals, goal]; return goal; }),
    setPrimaryGoal: call("setPrimaryGoal", () => undefined), clearPrimaryGoal: call("clearPrimaryGoal", () => undefined),
    createCommitment: call("createCommitment", (input: { title: string }) => { world.tasks = [...world.tasks, { id: "c9", status: "open", ...input } as CoachCommitmentDto]; }),
    completeCommitment: call("completeCommitment", (id: string) => { world.tasks = world.tasks.filter((task) => task.id !== id); }),
    skipCommitment: call("skipCommitment", (id: string) => { world.tasks = world.tasks.filter((task) => task.id !== id); }),
    reopenCommitment: call("reopenCommitment", () => { world.tasks = [band]; }), editCommitment: call("editCommitment", (id: string, change: object) => { world.tasks = world.tasks.map((task) => (task.id === id ? { ...task, ...change } : task)); }),
    rescheduleCommitment: call("rescheduleCommitment", (id: string, plannedFor: number) => { world.tasks = world.tasks.map((task) => (task.id === id ? { ...task, plannedFor } : task)); }),
    acceptProposal: call("acceptProposal", () => { world.proposals = []; }), rejectProposal: call("rejectProposal", () => { world.proposals = []; }),
  };
  const client = createCoachClient({ api: api as never, openSession: async () => undefined, friendlyError: (action: string) => action } as never);
  const { log, props } = asked();
  const view = await mount(create(PathPage, { ...props, api, client }));
  const made = (name: string): unknown[][] => world.calls.filter(([what]) => what === name).map(([, ...args]) => args);
  const line = (words: string): HTMLElement => named(view.root, new RegExp(words), "li");
  return { ...view, world, log, made, line, all: () => text(view.root), entry: (within: ParentNode, id: string) => click(within.querySelector(`[data-entry="${id}"]`)!) };
}

test("the goal, why it matters, its chart, where the pace leads, and lines below; no percentages, no missed days", async () => {
  const page = await open();
  try {
    assert.equal(text(page.root.querySelector("h2.standing-big")), "Walk 10 km");
    assert.match(page.all(), /Summer in the hills/);
    assert.ok(page.root.querySelector(".coach-chart-ahead"));
    assert.match(page.all(), /10 km.*February 25/);
    assert.deepEqual([...page.root.querySelectorAll(".standing-topic-name")].map(text), ["What comes next", "Practices", "Milestones", "All goals"]);
    assert.doesNotMatch(page.all(), /%|ahead of|missed/i);
    assert.match(text(page.line("^Tuesday, Thursday, Sunday|Flat walkTuesday")), /Tuesday, Thursday, Sunday.*40 min/);
  } finally { await page.unmount(); }
});

test("no date is promised with few results, while a practice waits for health, or while a limit is known", async () => {
  const way = pathOf({ goals: [walk], values } as World, "g1").goal!;
  const none = new Map();
  assert.deepEqual(leadsTo(way, "g1", none, [steps], calm), { kind: "date", day: "2027-02-25" });
  assert.equal(leadsTo({ ...way, series: way.series.slice(0, 3) }, "g1", none, [steps], calm).kind, "few");
  assert.deepEqual(leadsTo(way, "g1", new Map([["r1", { reason: "The knee pulls." }]]) as never, [steps], calm), { kind: "held", reason: "The knee pulls." });
  assert.equal(leadsTo(way, "g1", none, [steps], { ...calm, topics: [{ topic: "injuries", guard: true, state: "known", facts: [{ state: "now" }] }] } as never).kind, "quiet");
  assert.equal(leadsTo(way, "g1", none, [steps], null).kind, "quiet", "unknown health is not good health");
  const page = await open({ held: true });
  try {
    assert.equal(page.root.querySelector(".coach-chart-ahead"), null);
    assert.match(page.all(), /the knee pulls\. We will look at it again on .*January/);
    assert.doesNotMatch(page.all(), /February/);
    await click(named(page.root, "It is better now"));
    assert.deepEqual(page.log.filter(([what]) => what === "release"), [["release", "r1"]]);
  } finally { await page.unmount(); }
});

test("what waits for a doctor is asked back with the doctor's word, not with feeling better", async () => {
  const { liftText } = await import("../widgets/path/waits.ts");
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
    assert.equal(document.activeElement, field);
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

test("a task: done and back, skipped with a reason, moved, a day by hand, other words", async () => {
  const page = await open();
  try {
    await page.entry(page.line("Buy a band"), "done");
    assert.deepEqual(page.made("completeCommitment"), [["c1"]]);
    await click(named(page.line("Buy a band"), "Bring back"));
    assert.deepEqual(page.made("reopenCommitment"), [["c1"]]);
    await page.entry(page.line("Buy a band"), "tomorrow");
    assert.equal(new Date(page.made("rescheduleCommitment")[0]![1] as number).toISOString().slice(0, 10), new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
    await page.entry(page.line("Buy a band"), "day"); await settle();
    const day = page.root.querySelector<HTMLInputElement>('input[type="date"]')!;
    assert.equal(document.activeElement, day, "the menu does not keep the focus");
    await write(day, "2026-12-14"); await press("Enter", day); await settle();
    assert.equal(page.made("rescheduleCommitment").length, 1, "a day that has gone by is not taken");
    await write(day, "2026-12-20"); await press("Enter", day); await settle();
    assert.equal(new Date(page.made("rescheduleCommitment")[1]![1] as number).toISOString().slice(0, 10), "2026-12-20");
    await page.entry(page.line("Buy a band"), "words");
    await write(page.root.querySelector(".standing-edit textarea")!, "Buy two bands"); await press("Enter", page.root.querySelector(".standing-edit textarea")!); await settle();
    assert.deepEqual(page.made("editCommitment"), [["c1", { title: "Buy two bands" }]]);
    await page.entry(page.line("Buy two bands"), "large");
    assert.equal(page.made("skipCommitment")[0]![0], "c1");
    assert.equal(typeof page.made("skipCommitment")[0]![1], "string");
  } finally { await page.unmount(); }
});

test("what comes next: by day, held practices left out, a day gone by is no debt", () => {
  assert.equal(nextDayOf({ kind: "weekly", days: [2, 4, 0] } as never, TODAY), "2026-12-17");
  assert.equal(nextDayOf({ kind: "interval", everyDays: 3 } as never, TODAY), null);
  const late = { id: "c2", title: "Old", status: "open", dueAt: at("2026-12-01") } as CoachCommitmentDto;
  const lines = nextLines({ tasks: [late, band], routines: [steps, flat], home: undefined, held: new Map(), today: TODAY, timeZone: "UTC" });
  assert.deepEqual(lines.map(({ title, day }) => [title, day]), [["Flat walk", "2026-12-17"], ["Buy a band", "2026-12-17"], ["Old", null]]);
  assert.ok(!nextLines({ tasks: [], routines: [flat], home: undefined, held: new Map([["r2", { scope: "until_better" } as never]]), today: TODAY, timeZone: "UTC" }).length);
  assert.equal(nextLines({ tasks: [], routines: [flat], home: undefined, held: new Map([["r2", { scope: "today" } as never]]), today: TODAY, timeZone: "UTC" }).length, 1, "a rest for today leaves its next day standing");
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
    assert.equal(page.root.querySelector(".standing-offer button"), null);
  } finally { await page.unmount(); }
});

test("milestones: a reached one leads to its day. Goals: another one or a new one comes to the top", async () => {
  const page = await open();
  try {
    await click(named(page.root, /December 5/));
    assert.deepEqual(page.log.at(-1), ["open", { day: "2026-12-05" }]);
    await click(named(page.root, /Sit less/));
    assert.equal(text(page.root.querySelector("h2.standing-big")), "Sit less");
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
    assert.equal(empty.root.querySelector(".coach-path-goal"), null);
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
  const way = { ...pathOf({ goals: [walk], values } as World, "g1").goal!, milestones: marks } as NonNullable<CoachPathDto["goal"]>;
  const rows = (baseline: number, target: number) => milestoneRows({ ...way, measure: { ...measure, baseline, target } }).map(({ value, reached, next }) => [value, reached, next]);
  assert.deepEqual(rows(8, 20), [[11, true, false], [14, false, true], [17, false, false], [20, false, false]]);
  assert.deepEqual(rows(90, 80).map(([value]) => value), [87.5, 85, 82.5, 80]);
  const page = await open();
  try { assert.match(page.all(), /7 km.*0\.5 km/, "what is left to the next one"); } finally { await page.unmount(); }
});

test("a day that ends in a period of its own does not end the sentence twice", () => {
  const held = { reason: "the knee pulls.", since: 0, scope: "until_better", reviewOn: "2027-01-04" } as const;
  assert.equal(waitsText(held, TODAY, () => "4 січня 2027 р."), "It waits. The knee pulls. We will look at it again on 4 січня 2027 р.");
  assert.equal(waitsText(held, "2027-01-04", () => "4 січня"), "It waits. The knee pulls.", "a day that has come is not promised again");
});
