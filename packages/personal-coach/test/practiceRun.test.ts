// The practice that covers the page: time to get ready, the stage, the keys, what is heard, and every way out.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { click, create, mount, named, press, text, ui } from "./pagesFake.ts";
import { act } from "react";

const { PracticeRun } = await import("../widgets/PracticeRun.tsx");
const model = await import("../widgets/runModel.ts");

const plan = model.buildPlan({
  kind: "routine", id: "r1", title: "Steps and balance",
  steps: [{ title: "Balance", minutes: 0.5, cue: "Hold the wall" }, { title: "Step up", sets: 3, reps: 10, cue: "Slowly" }, { title: "Breathe", minutes: 1 }],
});
const spoken: string[] = [];
Object.assign(globalThis, {
  SpeechSynthesisUtterance: class { text: string; constructor(words: string) { this.text = words; } },
  speechSynthesis: { getVoices: () => [{ lang: "en-GB", localService: true }], speak: (words: { text: string }) => spoken.push(words.text), cancel() {} },
});

async function open(state?: ReturnType<typeof model.createRun>, keep = false) {
  if (!keep) localStorage.clear();
  spoken.length = 0;
  const out: Array<[string, unknown, unknown?]> = [];
  const view = await mount(create(PracticeRun, {
    ui, projectId: "p1", plan, start: state ?? model.createRun(plan, "2026-12-15", Date.now()),
    onLeave: (kept: unknown) => out.push(["leave", kept]), onFinish: (last: unknown, outcome: unknown) => out.push(["finish", last, outcome]), onHurts: (kept: unknown) => out.push(["hurts", kept]),
  }));
  return {
    ...view, out,
    pass: (seconds: number) => act(async () => { mock.timers.tick(seconds * 1000); }),
    title: () => text(view.root.querySelector("h2")), number: () => text(view.root.querySelector(".coach-run-number")), said: () => text(view.root.querySelector("[role=status]")),
    main: () => view.root.querySelector<HTMLElement>("[data-main]")!,
  };
}
const clock = (run: () => Promise<void>) => async (): Promise<void> => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.UTC(2026, 11, 15, 12) });
  try { await run(); } finally { mock.timers.reset(); }
};

test("ten seconds to get ready, five between steps; they are not active time and a tap skips them", clock(async () => {
  const run = await open();
  try {
    assert.equal(run.number(), "10");
    await run.pass(10.2);
    assert.equal(run.number(), "0:30");
    await run.pass(30);
    assert.equal(run.title(), "Step up");
    assert.equal(run.number(), "5");
    const kept = model.loadRun("p1", { today: "2026-12-15", plan: () => plan })!;
    assert.equal(Math.round(model.activeElapsedMs(kept, Date.now()) / 1000), 30, "only the step itself");
    await click(run.root.querySelector(".coach-run-tap")!);
    assert.equal(run.number(), "10", "ten repetitions, at once");
  } finally { await run.unmount(); }
}));

test("the whole stage pauses a timed step and is the tick of a counted one; fewer is kept for the sets that remain", clock(async () => {
  const run = await open();
  const tap = (): Promise<void> => click(run.root.querySelector(".coach-run-tap")!);
  try {
    await run.pass(12);
    await tap();
    const at = run.number();
    await run.pass(20);
    assert.equal(run.number(), at, "paused");
    assert.match(text(run.root.querySelector(".coach-run-kicker")), /Paused/);
    await click(named(run.root, "Next step"));
    await tap(); if (run.number() === "5") await tap();
    assert.equal(run.title(), "Step up");
    assert.equal(run.number(), "10");
    await click(named(run.root, /Fewer/i));
    assert.equal(run.number(), "8");
    await tap(); await run.pass(5.4);
    assert.equal(run.number(), "8", "the second set too");
  } finally { await run.unmount(); }
}));

test("told once to a screen reader, never the seconds; the step's name is a heading outside every button", clock(async () => {
  const run = await open();
  try {
    assert.match(run.said(), /1 of 3.*Balance/);
    const first = run.said();
    await run.pass(15);
    assert.equal(run.said(), first);
    await run.pass(26);
    assert.match(run.said(), /2 of 3.*Step up.*10/);
    assert.equal(run.root.querySelector("button h2"), null);
    assert.equal(run.root.querySelectorAll("[role=status]").length, 1);
  } finally { await run.unmount(); }
}));

test("heard: the step with its cue, and the half; muted it is silent, and that is remembered", clock(async () => {
  const run = await open();
  try {
    assert.match(spoken.join(" "), /Balance.*Hold the wall/s);
    await run.pass(10.2); await run.pass(15.2);
    assert.match(spoken.at(-1)!, /half/i);
    await click(named(run.root, /sounds off/));
    assert.equal(model.readSignal(), false);
    const before = spoken.length;
    await run.pass(20);
    assert.equal(run.title(), "Step up");
    assert.equal(spoken.length, before);
  } finally { await run.unmount(); }
  const again = await open(undefined, true);
  try { assert.equal(spoken.length, 0, "still muted next time"); } finally { await again.unmount(); }
}));

test("the keyboard: focus on the main key and kept inside; Escape is later, and nothing is kept of nothing", clock(async () => {
  const run = await open();
  try {
    assert.equal(document.activeElement, run.main());
    const stops = [...run.root.querySelectorAll<HTMLButtonElement>("button:not(:disabled):not([tabindex='-1'])")];
    stops.at(-1)!.focus(); await press("Tab");
    assert.equal(document.activeElement, stops[0]);
    await press("Escape");
    assert.deepEqual(run.out, [["leave", null]]);
    assert.equal(localStorage.getItem(model.runKey("p1")), null);
  } finally { await run.unmount(); }
  const later = await open();
  try {
    await later.pass(45);
    await press("Escape");
    assert.equal(later.out[0]![0], "leave");
    assert.equal((later.out[0]![1] as { index: number }).index, 1);
    assert.ok(localStorage.getItem(model.runKey("p1")), "kept until later today");
  } finally { await later.unmount(); }
}));

test("it hurts: stopped at once and kept, without a question here", clock(async () => {
  const run = await open();
  try {
    await run.pass(14);
    await click(named(run.root, "It hurts"));
    assert.equal(run.out.length, 1);
    assert.equal(run.out[0]![0], "hurts");
    assert.equal((run.out[0]![1] as { runningSince: unknown }).runningSince, null);
    assert.equal(run.root.querySelector("[role=alertdialog]"), null);
  } finally { await run.unmount(); }
}));

test("the last step done is the end, once, with its outcome and no screen of its own", clock(async () => {
  const run = await open();
  try {
    await run.pass(10.2); await run.pass(30.2);
    for (let set = 0; set < 3; set += 1) { await run.pass(5.2); await click(run.main()); }
    assert.equal(run.title(), "Breathe");
    await run.pass(5.2); await run.pass(60.4); await run.pass(5);
    assert.equal(run.out.length, 1);
    assert.equal(run.out[0]![0], "finish");
    assert.equal(run.out[0]![2], "done");
    assert.equal(localStorage.getItem(model.runKey("p1")), null);
  } finally { await run.unmount(); }
}));

test("a reload in the middle goes on from the same place", clock(async () => {
  const run = await open();
  await run.pass(22);
  const shown = run.number();
  await run.unmount();
  const again = await open(model.loadRun("p1", { today: "2026-12-15", plan: () => plan })!, true);
  try {
    assert.equal(again.title(), "Balance");
    assert.equal(again.number(), shown);
  } finally { await again.unmount(); }
}));
