// One week on the Path: what each row's days say, and changing, taking out and moving things where they stand.
import test from "node:test";
import assert from "node:assert/strict";
import type { CoachCommitmentDto, CoachHeldDto, CoachRoutineDto } from "../widgets/api.ts";
import { click, focus, named, press, settle, submit, text, write } from "./pagesFake.ts";
import { TODAY, WEEK, at, band, flat, open, pathOf, sit, spanish, steps, walk } from "./pathKit.ts";

const { nextOf, weekPlan } = await import("../widgets/weekModel.ts");
const { practicePatchOf } = await import("../widgets/path/PracticeForm.tsx");
const { dayLetters, whenText } = await import("../widgets/path/when.ts");
const { lengthFromSteps } = await import("../widgets/practiceText.ts");
const { setCoachTranslator } = await import("../widgets/strings.ts");
const { en } = await import("../src/i18n/en.ts");
const { uk } = await import("../src/i18n/uk.ts");

const marks = (row: Element): string => [...row.querySelectorAll<HTMLElement>("[data-mark]")].map(({ dataset }) => ({ done: "●", ahead: "○", open: "·", rest: " " })[dataset.mark!]).join("");
const field = (root: ParentNode, label: string): HTMLInputElement => {
  const name = [...root.querySelectorAll("label")].find((one) => text(one).startsWith(label));
  return root.querySelector<HTMLInputElement>(`[id="${name?.getAttribute("for")}"]`)!;
};
const source = (over: object = {}) => {
  const world = { goals: [walk, sit, spanish], routines: [steps, flat], tasks: [band] as CoachCommitmentDto[], held: new Map<string, CoachHeldDto>(), done: ["r1|2026-12-14"], values: [], ...over };
  return { ...world, week: pathOf({ ...world, held: world.held.size > 0 } as never), today: TODAY, timeZone: "UTC" };
};

test("a week holds everything done for the goal: practices by their hour, then steps by their day; a day gone by is no debt", () => {
  const late = { id: "c2", title: "Old", goalId: "g1", status: "open", dueAt: at("2026-12-01") } as CoachCommitmentDto;
  const far = { ...band, id: "c3", title: "Far", plannedFor: at("2027-01-20") };
  const { rows, done, all } = weekPlan(source({ routines: [flat, steps], tasks: [late, far, band] }), walk);
  assert.deepEqual(rows.map(({ title, day }) => [title, day]), [["Steps", TODAY], ["Flat walk", TODAY], ["Buy a band", "2026-12-17"], ["Far", "2027-01-20"], ["Old", null]]);
  assert.deepEqual(rows.map((row) => row.marks.map((mark) => mark[0]).join("")), ["daaaaaa", "rararra", "rrrarrr", "rrrrrrr", "rrrrrrr"], "done, ahead, rest");
  assert.deepEqual([done, all], [1, 11], "seven days of steps, three walks, one band");
});

test("what is finished stays in the count, and each goal counts its own; what names no goal under way stands under the main one", () => {
  const own = { ...flat, id: "r9", goalId: "g2" };
  const lost = { ...flat, id: "r8", goalId: "gone" };
  const all = source({ routines: [steps, own, lost], tasks: [], finished: [{ id: "c1", goalId: "g1", dateKey: TODAY }, { id: "c7", dateKey: TODAY }, { id: "c8", goalId: "g2", dateKey: TODAY }] });
  const keys = (goal?: typeof walk): string[] => weekPlan(all, goal).rows.map(({ key }) => key);
  assert.deepEqual([keys(walk), keys(sit), keys(spanish), keys()], [["r1", "r8"], ["r9"], [], ["r1", "r9", "r8"]]);
  assert.deepEqual([weekPlan(all, walk).done, weekPlan(all, sit).done], [3, 1]);
});

test("a practice that waits for health has no day ahead, and what was done before stays; next is never an hour gone by", () => {
  const held = new Map([["r1", { reason: "The knee pulls.", since: 1, scope: "until_better" } as CoachHeldDto]]);
  const [first, second] = weekPlan(source({ held, tasks: [] }), walk).rows;
  assert.deepEqual([first!.marks, first!.day, first!.held?.reason], [["done", "rest", "rest", "rest", "rest", "rest", "rest"], null, "The knee pulls."]);
  assert.equal(second!.day, TODAY);
  const { rows } = weekPlan(source({ tasks: [] }), walk);
  assert.deepEqual(nextOf(rows, TODAY, 400), { day: TODAY, minute: 480 });
  assert.deepEqual(nextOf(rows, TODAY, 500), { day: TODAY, minute: 690 }, "the hour still ahead is told first");
  assert.deepEqual(nextOf(rows, TODAY, 1200), { day: TODAY }, "today can still be done, its hour is not told");
  assert.equal(nextOf([], TODAY, 0), null);
});

test("days are told in their natural case, and one letter is enough only where it tells the days apart", () => {
  const date = (day: string): string => `<${day}>`;
  const said = (): string[] => [TODAY, "2026-12-16", "2026-12-17", "2026-12-22"].map((day) => whenText(day, day === "2026-12-22" ? undefined : 480, TODAY, date));
  assert.deepEqual(said(), ["today at 08:00", "tomorrow at 08:00", "Thursday at 08:00", "<2026-12-22>"]);
  assert.deepEqual(dayLetters(), ["M", "T", "W", "T", "F", "S", "S"]);
  try {
    let locale = "uk";
    setCoachTranslator((key, values) => (uk[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name])), () => locale);
    assert.deepEqual(said().slice(0, 3), ["сьогодні о 08:00", "завтра о 08:00", "четвер о 08:00"]);
    assert.deepEqual(dayLetters(), ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Нд"]);
    locale = "zh-CN";
    assert.deepEqual(dayLetters(), ["一", "二", "三", "四", "五", "六", "日"]);
  } finally { setCoachTranslator((key, values) => (en[key] ?? key).replace(/\{(\w+)\}/g, (whole, name: string) => (values?.[name] === undefined ? whole : String(values[name]))), () => "en"); }
});

test("the week on the page: a count, the letters once, a mark for each day, in words too", async () => {
  const page = await open();
  try {
    const week = named(page.root, /This week/, ".coach-week");
    assert.match(text(week.querySelector(".standing-topic-head p")), /^1 of 11 done\. Next: today/);
    assert.equal(text(week.querySelector(".standing-topic-head .coach-week-days")), "MTWTFSS");
    assert.deepEqual([...week.querySelectorAll(".standing-folds > li")].slice(0, 3).map(marks), ["●○○○○○○", " ○ ○  ○", "   ○   "]);
    const [mine] = week.querySelectorAll('[role="img"]');
    assert.equal(mine!.getAttribute("aria-label"), "Done: Monday. Ahead: Tuesday, Wednesday, Thursday, Friday, Saturday, Sunday");
    assert.equal(text(page.line("Flat walk").querySelector(".coach-week-cell > span")), "Tuesday, Thursday, Sunday at 11:30, 40 min");
    assert.equal(text(page.line("Buy a band").querySelector(".coach-week-cell > span")), "Thursday");
  } finally { await page.unmount(); }
  const fresh = await open({ done: [], tasks: [], routines: [] });
  try {
    assert.equal(text(fresh.root.querySelector(".coach-week .standing-topic-head p")), "Nothing is planned yet.");
    assert.ok(!fresh.root.querySelector(".coach-week-days"));
    assert.ok(named(fresh.root, "Add a step") && named(fresh.root, "Change the practices"));
  } finally { await fresh.unmount(); }
  const none = await open({ done: [], tasks: [], goals: [], routines: [steps] });
  try {
    assert.match(none.all(), /There is no goal yet/);
    assert.match(text(none.line("Steps")), /Every day at 08:00, 12 min/, "a practice without a goal is not out of sight");
    assert.doesNotMatch(none.all(), /0 of|Add a step/);
  } finally { await none.unmount(); }
});

test("a practice is changed in its own row: only what is different is sent, and the row is open again under the finger", async () => {
  const page = await open();
  try {
    await click(named(page.root, /^Flat walk/));
    await click(named(page.line("Flat walk"), "Edit"));
    const form = page.root.querySelector<HTMLFormElement>(".coach-practice-form")!;
    assert.ok(document.activeElement === field(form, "Name"));
    assert.deepEqual(["Name", "Time", "Length"].map((name) => field(form, name).value), ["Flat walk", "11:30", "40"]);
    const pressed = (): string[] => [...form.querySelectorAll('[aria-pressed="true"]')].map((day) => day.getAttribute("aria-label") ?? text(day));
    assert.deepEqual(pressed(), ["Tuesday", "Thursday", "Sunday"]);
    for (const day of ["Tuesday", "Thursday", "Sunday"]) await click(named(form, day));
    assert.match(text(form), /Choose at least one day\./);
    assert.equal((named(form, "Save") as HTMLButtonElement).disabled, true);
    await click(named(form, "Saturday")); await click(named(form, "Monday"));
    await write(field(form, "Name"), "Walk by the river"); await write(field(form, "Time"), "");
    page.world.fail.add("updateRoutine");
    await submit(form.parentElement!);
    assert.match(text(form), /could not be saved/);
    assert.equal(field(form, "Name").value, "Walk by the river", "nothing written is lost");
    page.world.fail.clear();
    await submit(form.parentElement!);
    assert.deepEqual(page.made("updateRoutine").at(-1), ["r2", { title: "Walk by the river", cadence: { kind: "weekly", days: [1, 6] }, preferredMinuteOfDay: null }]);
    const row = page.line("Walk by the river");
    assert.match(text(row.querySelector(".coach-week-cell > span")), /^Monday, Saturday, 40 min$/);
    assert.ok(document.activeElement === row.querySelector("button"));
    assert.equal(row.querySelector("button")!.getAttribute("aria-expanded"), "true");
    assert.ok(page.log.some(([what]) => what === "changed"), "the conversation reads it again");
  } finally { await page.unmount(); }
});

test("leaving a practice as it is sends nothing; a rhythm of every few days and a length made of steps are kept", async () => {
  const water = { ...flat, id: "r3", title: "Water the plants", cadence: { kind: "interval", everyDays: 3 } } as CoachRoutineDto;
  const long = { ...steps, id: "r4", title: "Warm up", steps: [{ title: "Neck", minutes: 4 }, { title: "Back", minutes: 8 }] } as CoachRoutineDto;
  const page = await open({ routines: [water, long] });
  try {
    await click(named(page.root, /^Water the plants/)); await click(named(page.line("Water the plants"), "Edit"));
    const chip = (): HTMLElement => named(page.root, "Every 3 days", "[aria-pressed]");
    assert.equal(chip().getAttribute("aria-pressed"), "true");
    await click(named(page.root, "Friday")); assert.equal(chip().getAttribute("aria-pressed"), "false");
    await click(chip()); assert.equal(named(page.root, "Friday").getAttribute("aria-pressed"), "false");
    await submit(page.root);
    assert.deepEqual(page.made("updateRoutine"), []);
    assert.ok(!page.root.querySelector("form"));
    await click(named(page.root, /^Warm up/)); await click(named(page.line("Warm up"), "Edit"));
    assert.ok(!field(page.root, "Length"));
    assert.match(text(page.root.querySelector("form")), /Its length comes from its steps/);
    await press("Escape", field(page.root, "Name")); await settle();
    assert.ok(!page.root.querySelector("form"));
    assert.deepEqual(page.made("updateRoutine"), []);
  } finally { await page.unmount(); }
  assert.deepEqual([long, steps, { steps: [{ title: "Read", minutes: 20 }] }, {}].map((one) => lengthFromSteps(one)), [true, false, false, false]);
  const draft = { title: " Flat walk ", days: [0, 1, 2, 3, 4, 5, 6], every: null, time: "06:05", minutes: "" };
  assert.deepEqual(practicePatchOf(draft, flat), { cadence: { kind: "daily" }, preferredMinuteOfDay: 365, minutes: null });
});

test("a practice taken out keeps its place with the way back; what cannot be done is said where it was asked", async () => {
  // Agreed together and for the same hour: nothing but the order they came in tells them apart.
  const together = { preferredMinuteOfDay: 480, createdAt: 5 };
  const page = await open({ routines: [{ ...steps, ...together }, { ...flat, ...together }], fail: new Set(["updateRoutine"]) });
  const rows = (): string[] => [...page.root.querySelector(".coach-week")!.querySelectorAll(".coach-week-cell > b")].map(text);
  try {
    await click(named(page.root, /^Steps/));
    await click(named(page.line("^Steps"), "Remove"));
    assert.match(text(page.line("^Steps")), /could not be changed/);
    assert.equal(marks(page.line("^Steps")), "●○○○○○○");
    page.world.fail.clear();
    await click(named(page.line("^Steps"), "Remove"));
    assert.deepEqual(page.made("updateRoutine").at(-1), ["r1", { status: "archived" }]);
    assert.match(text(page.line("^Steps")), /Removed\. What you have done stays\./);
    assert.equal(marks(page.line("^Steps")), "", "it has no days any more");
    assert.deepEqual(rows(), ["Steps", "Flat walk", "Buy a band"]);
    assert.match(text(page.root.querySelector(".coach-week .standing-topic-head p")), /Next: today/);
    const back = named(page.line("^Steps"), "Bring back");
    assert.ok(document.activeElement === back);
    await click(back);
    assert.deepEqual(page.made("updateRoutine").at(-1), ["r1", { status: "active" }]);
    assert.equal(marks(page.line("^Steps")), "●○○○○○○");
    assert.ok(document.activeElement === page.line("^Steps").querySelector("button"));
  } finally { await page.unmount(); }
});

test("a step: done and back, skipped with a reason, moved, a day by hand, other words", async () => {
  const page = await open();
  const row = (title = "Buy a band"): HTMLElement => page.line(title);
  try {
    await page.entry(row(), "done");
    assert.deepEqual(page.made("completeCommitment"), [["c1"]]);
    assert.match(text(row()), /Buy a bandDone/);
    assert.equal(marks(row()), " ●     ", "done today, whatever day it was for");
    assert.ok(document.activeElement === named(row(), "Bring back"));
    assert.match(text(page.root.querySelector(".coach-week .standing-topic-head p")), /^2 of 11 done/, "and it still counts");
    await click(named(row(), "Bring back"));
    assert.deepEqual(page.made("reopenCommitment"), [["c1"]]);
    await page.entry(row(), "tomorrow");
    assert.equal(new Date(page.made("rescheduleCommitment")[0]![1] as number).toISOString().slice(0, 10), new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
    await page.entry(row(), "day"); await settle();
    const day = page.root.querySelector<HTMLInputElement>('input[type="date"]')!;
    assert.ok(document.activeElement === day, "the menu does not keep the focus");
    await write(day, "2026-12-14"); await press("Enter", day); await settle();
    assert.equal(page.made("rescheduleCommitment").length, 1, "a day that has gone by is not taken");
    await write(day, "2026-12-20"); await press("Enter", day); await settle();
    assert.equal(new Date(page.made("rescheduleCommitment")[1]![1] as number).toISOString().slice(0, 10), "2026-12-20");
    assert.match(text(row()), /Buy a bandSunday/);
    await page.entry(row(), "words");
    const words = page.root.querySelector(".standing-edit textarea")!;
    await write(words, "Buy two bands"); await press("Enter", words); await settle();
    assert.deepEqual(page.made("editCommitment"), [["c1", { title: "Buy two bands" }]]);
    assert.ok(row("Buy two bands").contains(document.activeElement));
    await page.entry(row("Buy two bands"), "large");
    assert.equal(page.made("skipCommitment")[0]![0], "c1");
    assert.equal(typeof page.made("skipCommitment")[0]![1], "string");
    assert.match(text(row("Buy two bands")), /Skipped$/);
    assert.ok(document.activeElement === row("Buy two bands"), "nothing is left to press, and reading goes on from here");
  } finally { await page.unmount(); }
});

test("many steps: five of them first, the rest on asking; a new one is not hidden among the rest, a finished one keeps its place", async () => {
  const many = Array.from({ length: 7 }, (_, index) => ({ ...band, id: `c${index + 10}`, title: `Step no ${index + 1}` }));
  const page = await open({ tasks: many });
  try {
    assert.equal(page.all().match(/Step no/g)?.length, 5);
    await page.entry(page.line("Step no 2"), "done");
    assert.deepEqual([...page.root.querySelectorAll(".coach-week-step b")].slice(0, 3).map(text), ["Step no 1", "Step no 2", "Step no 3"]);
    await click(named(page.root, "Add a step"));
    const words = page.root.querySelector(".standing-edit textarea")!;
    assert.ok(document.activeElement === words);
    await write(words, "Stretch"); await press("Enter", words); await settle();
    assert.deepEqual(page.made("createCommitment"), [[{ title: "Stretch", goalId: "g1" }]]);
    assert.match(text(page.line("Stretch")), /StretchNo date/);
    assert.equal(page.all().match(/Step no/g)?.length, 7);
  } finally { await page.unmount(); }
});

test("a practice that waits says why and asks to go on, closed as well as open; it can be talked over", async () => {
  const page = await open({ held: true });
  try {
    const row = (): HTMLElement => page.line("^Steps");
    assert.match(text(row().querySelector(".coach-week-cell > span")), /^It waits\. The knee pulls\./);
    assert.equal(marks(row()), "●      ");
    await focus(row().querySelector("button")!);
    await click(row().querySelector("button")!);
    assert.match(text(row()), /Every day at 08:00, 12 min/);
    assert.equal(row().querySelectorAll("button").length, 5, "asked for once, beside the rest");
    await click(named(row(), "It is better now"));
    assert.deepEqual(page.log.filter(([what]) => what === "release"), [["release", "r1"]]);
    await click(named(row(), "Talk it over"));
    assert.match((page.log.at(-1)![1] as { text: string }).text, /About the practice “Steps”/);
  } finally { await page.unmount(); }
});

test("the week is the one the server counts, and an older answer without it leaves the last seven days", () => {
  const plain = source({ tasks: [] });
  const older = { ...plain, week: { practices: plain.week.practices.map(({ routineId, title }) => ({ routineId, title, days: [{ dateKey: WEEK[0]!, due: true, done: true, skipped: false }, { dateKey: TODAY, due: true, done: false, skipped: true }] })) } };
  const [row] = weekPlan(older, walk).rows;
  assert.deepEqual([row!.marks.slice(0, 3), row!.day], [["done", "open", "rest"], null]);
});
