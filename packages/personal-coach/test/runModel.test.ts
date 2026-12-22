// The run's timer math and rules, pure: pause/resume/reload, rounds and steps, outcomes, persistence drops.
import test from "node:test";
import assert from "node:assert/strict";
import {
  activeElapsedMs, addThirty, begin, buildPlan, createRun, easyPlan, elapse, expire, fewer, formatNumber, isTrivial, leadLeftMs, loadRun, longer, markAllDone, move, nudge, outcomeOf,
  parseDecimal, pause, planFor, play, press, previous, putAside, remainingMs, repsOf, resultInput, runKey, saveRun, skip, stepElapsedMs, stepsDone, switchToEasy,
  tickPrimary, type RunPlan, type RunStorage,
} from "../widgets/runModel.ts";

const T0 = 1_000_000;
const SEC = 1000;
const memory = (): RunStorage & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } };
};

// Fitness, learning, career and interest shapes (spec §4).
const morning = buildPlan({
  kind: "routine", id: "r1", title: "Morning routine",
  steps: [{ title: "Neck", minutes: 4 }, { title: "Squats", sets: 3, reps: 12 }, { title: "Plank", minutes: 3 }],
  easy: { minutes: 8, summary: "Only the neck" },
});
const spanish = buildPlan({
  kind: "routine", id: "r2", title: "Spanish",
  steps: [{ title: "Flashcards", minutes: 10 }, { title: "Write sentences", reps: 5, unit: "sentences" }],
});
const jobs = buildPlan({
  kind: "routine", id: "r3", title: "Job search",
  steps: [{ title: "Review new openings" }, { title: "Apply", reps: 2, unit: "applications" }, { title: "Write to someone in the field" }],
});
const guitar = buildPlan({ kind: "routine", id: "r4", title: "Guitar", steps: [{ title: "Scales", minutes: 5 }, { title: "G–C changes", sets: 3, reps: 10, unit: "changes" }] });

test("a plan is built from steps, or from the practice's own minutes, or is empty", () => {
  assert.deepEqual(morning.steps.map((s) => [s.kind, s.rounds, s.seconds ?? s.reps ?? null]), [["timed", 1, 240], ["counted", 3, 12], ["timed", 1, 180]]);
  assert.deepEqual(jobs.steps.map((s) => s.kind), ["action", "counted", "action"]);
  const single = buildPlan({ kind: "commitment", id: "c1", title: "Read", minutes: 20 });
  assert.deepEqual(single.steps, [{ title: "Read", kind: "timed", seconds: 1200, rounds: 1 }]);
  assert.equal(buildPlan({ kind: "commitment", id: "c2", title: "Sleep by 23:00" }).steps.length, 0);
  assert.notEqual(buildPlan({ kind: "routine", id: "r1", title: "x", steps: [{ title: "a", minutes: 1 }] }).hash, buildPlan({ kind: "routine", id: "r1", title: "x", steps: [{ title: "a", minutes: 2 }] }).hash);
});

test("timestamps, not ticks: pause and resume fold the elapsed time", () => {
  let s = createRun(morning, "2026-12-16", T0);
  assert.equal(stepElapsedMs(s, T0 + 90 * SEC), 90 * SEC);
  s = pause(s, T0 + 100 * SEC);
  assert.equal(stepElapsedMs(s, T0 + 999 * SEC), 100 * SEC, "paused: nothing grows");
  s = play(s, T0 + 200 * SEC);
  assert.equal(stepElapsedMs(s, T0 + 230 * SEC), 130 * SEC);
  assert.equal(activeElapsedMs(s, T0 + 230 * SEC), 130 * SEC);
  assert.equal(remainingMs(morning, s, T0 + 230 * SEC), 110 * SEC);
});

test("+30 s adds to the round, a timed step ends at zero and the next one waits paused", () => {
  let s = createRun(morning, "2026-12-16", T0);
  s = addThirty(s);
  assert.equal(remainingMs(morning, s, T0), 270 * SEC);
  assert.equal(expire(morning, s, T0 + 269 * SEC).expired, false);
  const ended = expire(morning, s, T0 + 270 * SEC);
  assert.equal(ended.expired, true);
  assert.equal(ended.state.index, 1);
  assert.equal(ended.state.done[0], true);
  assert.equal(ended.state.bonusMs, 0);
  // The counted step that follows has no timer to wait for.
  assert.notEqual(ended.state.runningSince, null);
  const toTimed = expire(guitar, createRun(guitar, "d", T0), T0 + 300 * SEC);
  assert.equal(toTimed.state.index, 1);
  const spanishEnd = expire(spanish, createRun(spanish, "d", T0), T0 + 600 * SEC);
  assert.equal(spanishEnd.state.index, 1);
});

test("a timed step that ended while the page was hidden completes silently on return; time past the end is not active time", () => {
  const s = createRun(morning, "2026-12-16", T0);
  const back = expire(morning, s, T0 + 600 * SEC);
  assert.equal(back.expired, true);
  assert.equal(back.overshootMs, 360 * SEC, "the view stays silent for a late end");
  assert.equal(activeElapsedMs(back.state, T0 + 600 * SEC), 240 * SEC);
});

test("timed → timed loads the next step paused and waiting for play", () => {
  const plan = buildPlan({ kind: "routine", id: "x", title: "Focus", steps: [{ title: "A", minutes: 1 }, { title: "B", minutes: 1 }] });
  const ended = expire(plan, createRun(plan, "d", T0), T0 + 60 * SEC).state;
  assert.equal(ended.index, 1);
  assert.equal(ended.runningSince, null);
  assert.equal(stepElapsedMs(ended, T0 + 999 * SEC), 0);
});

test("rounds: the primary check completes a round, then the step; the last step finishes", () => {
  let s = createRun(guitar, "d", T0);
  s = expire(guitar, s, T0 + 300 * SEC).state;
  assert.equal(s.index, 1);
  s = tickPrimary(guitar, s, T0 + 310 * SEC);
  assert.deepEqual([s.index, s.round], [1, 1]);
  s = tickPrimary(guitar, s, T0 + 320 * SEC);
  assert.deepEqual([s.index, s.round], [1, 2]);
  s = tickPrimary(guitar, s, T0 + 330 * SEC);
  assert.equal(s.finished, true);
  assert.deepEqual(s.done, [true, true]);
  assert.equal(outcomeOf(guitar, s), "done");
});

test("timed rounds (4 × 25 min) go round by round, each waiting paused", () => {
  const plan = buildPlan({ kind: "routine", id: "f", title: "Focus", steps: [{ title: "Deep work", minutes: 25, sets: 4 }] });
  let s = createRun(plan, "d", T0);
  s = expire(plan, s, T0 + 1500 * SEC).state;
  assert.deepEqual([s.index, s.round, s.runningSince], [0, 1, null]);
  assert.equal(s.done[0], false);
});

test("previous resets the step before (not done); skip leaves a step not done; last-step skip finishes", () => {
  let s = createRun(jobs, "d", T0);
  s = tickPrimary(jobs, s, T0 + SEC);
  assert.deepEqual([s.index, s.done], [1, [true, false, false]]);
  s = previous(jobs, s, T0 + 2 * SEC);
  assert.deepEqual([s.index, s.done[0]], [0, false]);
  s = skip(jobs, s, T0 + 3 * SEC);
  s = skip(jobs, s, T0 + 4 * SEC);
  s = skip(jobs, s, T0 + 5 * SEC);
  assert.equal(s.finished, true);
  assert.equal(stepsDone(s), 0);
  assert.equal(outcomeOf(jobs, s), "partial");
});

test("outcome rules: routine done only when every step is done, easy run → easy (a task's too), commitment otherwise done", () => {
  let s = createRun(spanish, "d", T0);
  s = expire(spanish, s, T0 + 600 * SEC).state;
  s = skip(spanish, s, T0 + 601 * SEC);
  assert.equal(outcomeOf(spanish, s), "partial");
  assert.deepEqual([stepsDone(s), resultInput(spanish, s, T0 + 602 * SEC)].slice(0, 1), [1]);
  const all = markAllDone(spanish, createRun(spanish, "d", T0), T0 + 5 * SEC);
  assert.equal(outcomeOf(spanish, all), "done");
  assert.deepEqual(resultInput(spanish, all, T0 + 5 * SEC), { kind: "routine", id: "r2", date: "d", outcome: "done", stepsDone: 2, stepsTotal: 2, activeSeconds: 5 });

  let easy = switchToEasy(morning, pause(createRun(morning, "d", T0), T0 + 40 * SEC), T0 + 40 * SEC);
  assert.equal(planFor(morning, easy).steps.length, 1);
  assert.equal(planFor(morning, easy).steps[0]!.seconds, 480);
  assert.equal(easy.activeMs, 40 * SEC, "time before the switch still counts");
  easy = markAllDone(easyPlan(morning), easy, T0 + 100 * SEC);
  assert.equal(outcomeOf(morning, easy), "easy");

  const task = buildPlan({ kind: "commitment", id: "c", title: "Call", steps: [{ title: "a", minutes: 1 }, { title: "b", minutes: 1 }] });
  assert.equal(outcomeOf(task, skip(task, createRun(task, "d", T0), T0)), "done");
  const easyTask = buildPlan({ kind: "commitment", id: "c3", title: "Portfolio", minutes: 45, easy: { minutes: 15, summary: "One case" } });
  assert.equal(outcomeOf(easyTask, markAllDone(easyPlan(easyTask), createRun(easyTask, "d", T0, "easy"), T0 + SEC)), "easy");
  const bare = buildPlan({ kind: "routine", id: "b", title: "Sleep by 23:00" });
  assert.deepEqual(resultInput(bare, createRun(bare, "d", T0), T0, "done"), { kind: "routine", id: "b", date: "d", outcome: "done", activeSeconds: 0 });
});

test("a run with nothing done under 30 s is trivial (leaving just discards it)", () => {
  const s = createRun(morning, "d", T0);
  assert.equal(isTrivial(s, T0 + 29 * SEC), true);
  assert.equal(isTrivial(s, T0 + 30 * SEC), false);
  assert.equal(isTrivial(tickPrimary(jobs, createRun(jobs, "d", T0), T0 + SEC), T0 + SEC), false);
});

test("persistence: a reload keeps the step and folds a running clock up to the last save", () => {
  const storage = memory();
  const open = (id: string): RunPlan | null => (id === "r1" ? morning : null);
  let s = createRun(morning, "2026-12-16", T0);
  s = expire(morning, s, T0 + 240 * SEC).state;
  // The counted step that follows has no timer: its clock runs from the moment it loads.
  assert.equal(s.runningSince, T0 + 240 * SEC);
  saveRun("p1", s, T0 + 270 * SEC, storage);
  const back = loadRun("p1", { today: "2026-12-16", plan: open }, storage)!;
  assert.equal(back.index, 1);
  assert.equal(back.runningSince, null, "loaded paused");
  assert.equal(activeElapsedMs(back, T0 + 99_999 * SEC), 240 * SEC + 30 * SEC, "up to the last save, not the whole time away");
});

test("persistence: a reload during a running timer keeps its start, and a step that ended meanwhile completes silently", () => {
  const storage = memory();
  const open = (id: string): RunPlan | null => (id === "r1" ? morning : null);
  saveRun("p1", createRun(morning, "2026-12-16", T0), T0 + 10 * SEC, storage);
  const back = loadRun("p1", { today: "2026-12-16", plan: open }, storage)!;
  assert.equal(back.runningSince, T0, "still running from its start");
  assert.equal(remainingMs(morning, back, T0 + 100 * SEC), 140 * SEC, "the true remaining time, not a restart");
  const late = expire(morning, back, T0 + 600 * SEC);
  assert.deepEqual([late.expired, late.state.index, late.state.done[0]], [true, 1, true]);
  assert.ok(late.overshootMs >= 2000, "too late for the signal");
  assert.equal(activeElapsedMs(late.state, T0 + 600 * SEC), 240 * SEC, "time past the end is not active time");
});

test("persistence drops: another day, an item no longer open, changed steps, garbage", () => {
  const storage = memory();
  const s = createRun(morning, "2026-12-16", T0);
  const keep = (id: string) => (id === "r1" ? morning : null);
  saveRun("p1", s, T0, storage);
  assert.equal(loadRun("p1", { today: "2026-12-17", plan: keep }, storage), null);
  assert.equal(storage.map.has(runKey("p1")), false, "dropped runs are removed");
  saveRun("p1", s, T0, storage);
  assert.equal(loadRun("p1", { today: "2026-12-16", plan: () => null }, storage), null);
  saveRun("p1", s, T0, storage);
  const changed = buildPlan({ kind: "routine", id: "r1", title: "Morning routine", steps: [{ title: "Neck", minutes: 5 }] });
  assert.equal(loadRun("p1", { today: "2026-12-16", plan: () => changed }, storage), null);
  storage.map.set(runKey("p1"), "{not json");
  assert.equal(loadRun("p1", { today: "2026-12-16", plan: keep }, storage), null);
  assert.equal(loadRun("p2", { today: "2026-12-16", plan: keep }, storage), null, "one key per project");
  assert.doesNotThrow(() => saveRun("p1", s, T0, { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } }));
});

test("numbers: decimals with either separator, the stepper keeps decimals clean and goes down as well as up", () => {
  assert.equal(parseDecimal("85,5"), 85.5);
  assert.equal(parseDecimal(" 85.5 "), 85.5);
  assert.equal(parseDecimal("abc"), null);
  assert.equal(parseDecimal(""), null);
  assert.equal(nudge(85, -1), 84);
  assert.equal(nudge(85.5, 1), 85.6);
  assert.equal(nudge(7.3, -1), 7.2);
  assert.equal(nudge(0.3, 1), 0.4);
  assert.equal(formatNumber(7.5, "uk"), "7,5");
  assert.equal(formatNumber(7.5, "en"), "7.5");
  assert.equal(formatNumber(85.123456, "en"), "85.12");
});

test("time to get ready: ten seconds, then five; skipped by a press, never active time, none before an action", () => {
  const run = begin(morning, createRun(morning, "2026-12-15", T0), T0);
  assert.equal(leadLeftMs(run, T0), 10 * SEC);
  assert.equal(activeElapsedMs(run, T0 + 8 * SEC), 0);
  assert.equal(remainingMs(morning, run, T0 + 8 * SEC), 240 * SEC);
  const now = press(morning, run, T0 + 3 * SEC);
  assert.equal(leadLeftMs(now, T0 + 3 * SEC), 0);
  assert.equal(activeElapsedMs(now, T0 + 5 * SEC), 2 * SEC);
  const next = move(morning, now, 1, T0 + 5 * SEC);
  assert.equal(leadLeftMs(next, T0 + 5 * SEC), 5 * SEC);
  assert.equal(leadLeftMs(begin(jobs, createRun(jobs, "2026-12-15", T0), T0), T0), 0);
});

test("a phone in a pocket: ended steps follow from their real ends; long away, the next one waits", () => {
  const two = buildPlan({ kind: "routine", id: "r9", title: "Two", steps: [{ title: "A", minutes: 1 }, { title: "B", minutes: 2 }, { title: "C", minutes: 1 }] });
  const run = begin(two, createRun(two, "2026-12-15", T0), T0);
  const soon = elapse(two, run, T0 + 85 * SEC).state;
  assert.equal(soon.index, 1);
  assert.equal(remainingMs(two, soon, T0 + 85 * SEC), 110 * SEC, "10 s ready, 60 s, 5 s ready, 10 s of the second");
  const late = elapse(two, run, T0 + 3600 * SEC).state;
  assert.equal(late.index, 1);
  assert.equal(late.runningSince, null);
});

test("+30 s also lengthens the time to get ready; fewer is a fifth, at least one, never none", () => {
  const run = begin(morning, createRun(morning, "2026-12-15", T0), T0);
  assert.equal(leadLeftMs(longer(run, T0), T0), 40 * SEC);
  const counted = { ...run, index: 1 };
  assert.equal(repsOf(morning, fewer(morning, counted)), 10);
  assert.equal(repsOf(morning, fewer(morning, fewer(morning, counted))), 8);
  assert.equal(repsOf(morning, fewer(morning, { ...counted, reps: { 1: 1 } })), 1);
});

test("put aside and taken up again: the same place, with a short time to get ready", () => {
  const run = press(morning, begin(morning, createRun(morning, "2026-12-15", T0), T0), T0);
  const aside = putAside(run, T0 + 50 * SEC);
  assert.equal(aside.runningSince, null);
  const again = begin(morning, aside, T0 + 9000 * SEC);
  assert.equal(leadLeftMs(again, T0 + 9000 * SEC), 5 * SEC);
  assert.equal(remainingMs(morning, again, T0 + 9000 * SEC), 190 * SEC);
});
