import { test } from "node:test";
import assert from "node:assert/strict";
import { niceCeil, pickHeadline, pickOffer, stepAmount, type CoachReplyInput } from "../src/runReply.ts";
import { mergeIntake } from "../src/intake.ts";

const base = (extra: Partial<CoachReplyInput> = {}): CoachReplyInput => ({
  kind: "routine", title: "Practice", date: "2026-12-16", outcome: "done", first: false, ...extra,
});
const measure = (baseline: number, target: number, value: number, earlier: number[], unit?: string) =>
  ({ baseline, target, value, earlier, ...(unit ? { unit } : {}) });

test("headline: weight going down is better, direction-aware", () => {
  assert.deepEqual(pickHeadline(base({ measure: measure(92, 85, 86, [90, 88, 86.5], "kg") })), { kind: "best", value: 86, previous: 86.5, unit: "kg" });
  // 85.4 → 85.5 is worse when the target is lower: neither better nor best.
  assert.notEqual(pickHeadline(base({ measure: measure(92, 85, 85.5, [88, 85.4], "kg") })).kind, "better");
  // 86 → 85.5 is better; 85.4 → 85.5 is worse (target is lower).
  assert.equal(pickHeadline(base({ measure: measure(92, 85, 85.5, [86], "kg") })).kind, "best");
  assert.notEqual(pickHeadline(base({ measure: measure(92, 85, 85.5, [88, 85.4]), outcome: "done", first: false })).kind, "better");
  // Better than the previous but not than every earlier entry.
  assert.deepEqual(pickHeadline(base({ measure: measure(0, 100, 30, [20, 60, 25]) })), { kind: "better", value: 30, previous: 25 });
});

test("headline: maintenance target == baseline has no better/best/milestone", () => {
  const h = pickHeadline(base({ measure: measure(7, 7, 7.5, [6, 7]), activeSeconds: 120 }));
  assert.deepEqual(h, { kind: "logged", title: "Practice", minutes: 2 });
});

test("headline: milestones report the highest crossed; goal reached beats everything", () => {
  // The first entry (nothing earlier) can only cross a milestone: 300 → 1500, 900 is 50 %.
  assert.deepEqual(pickHeadline(base({ measure: measure(300, 1500, 900, []) })), { kind: "milestone", pct: 50, value: 900, target: 1500 });
  assert.equal((pickHeadline(base({ measure: measure(0, 4, 2, []) })) as { pct: number }).pct, 50);
  assert.equal(pickHeadline(base({ measure: measure(0, 4, 3.2, [2.1]) })).kind, "best");
  // A dip below the previous entry crosses nothing new: it falls through to the practice outcome.
  assert.equal(pickHeadline(base({ measure: measure(0, 4, 3.1, [3.5]) })).kind, "logged");
  assert.deepEqual(pickHeadline(base({ measure: measure(6, 7.5, 7.5, [7], "h") })), { kind: "goalReached", value: 7.5, target: 7.5, unit: "h" });
  // Already at the goal before: not "reached" again.
  assert.notEqual(pickHeadline(base({ measure: measure(6, 7.5, 7.6, [7.5]) })).kind, "goalReached");
});

test("headline order: comeback, partial, easy, week, first, logged", () => {
  const dueBefore = [{ date: "2026-12-15", resolved: "none" as const }];
  assert.deepEqual(pickHeadline(base({ dueBefore, hasEarlierDone: true, outcome: "partial", stepsDone: 1, stepsTotal: 3 })), { kind: "comeback" });
  assert.equal(pickHeadline(base({ dueBefore, hasEarlierDone: false })).kind, "logged");
  assert.equal(pickHeadline(base({ dueBefore: [{ date: "2026-12-15", resolved: "done" }], hasEarlierDone: true })).kind, "logged");
  assert.equal(pickHeadline(base({ kind: "commitment", dueBefore, hasEarlierDone: true })).kind, "logged");
  assert.deepEqual(pickHeadline(base({ outcome: "partial", stepsDone: 2, stepsTotal: 3 })), { kind: "partial", stepsDone: 2, stepsTotal: 3 });
  assert.deepEqual(pickHeadline(base({ outcome: "easy" })), { kind: "easy" });
  assert.deepEqual(pickHeadline(base({ week: { done: 3, due: 5 }, first: true })), { kind: "week", done: 3, due: 5 });
  assert.deepEqual(pickHeadline(base({ week: { done: 1, due: 5 }, first: true })), { kind: "first" });
  assert.deepEqual(pickHeadline(base({ activeSeconds: 20 })), { kind: "logged", title: "Practice" });
  assert.deepEqual(pickHeadline(base({ activeSeconds: 1500, title: "Read 20 pages" })), { kind: "logged", title: "Read 20 pages", minutes: 25 });
});

test("amount examples across domains", () => {
  const up = (reps: number) => (stepAmount({ reps }, "up") as { reps: number }).reps;
  assert.deepEqual(stepAmount({ reps: 12, sets: 3 }, "up"), { reps: 14, sets: 3 });
  assert.equal(up(20), 22);
  assert.equal(up(3), 4);
  assert.equal(up(300), 350);
  assert.equal(up(8000), 9000);
  assert.deepEqual(stepAmount({ reps: 20, unit: "pages" }, "up"), { reps: 22, unit: "pages" });
  assert.deepEqual(stepAmount({ minutes: 10 }, "up"), { minutes: 12 });
  assert.deepEqual(stepAmount({ minutes: 25 }, "up"), { minutes: 30 });
  assert.deepEqual(stepAmount({ reps: 14 }, "down"), { reps: 12 });
  assert.deepEqual(stepAmount({ reps: 2 }, "down"), { reps: 1 });
  assert.equal(stepAmount({ reps: 1 }, "down"), undefined);
  assert.equal(stepAmount({ reps: 10_000 }, "up"), undefined);
  assert.equal(stepAmount({ minutes: 240 }, "up"), undefined);
  assert.equal(stepAmount({ minutes: 1 }, "down"), undefined);
  assert.deepEqual(stepAmount({ minutes: 7 }, "down"), { minutes: 6 });
  assert.deepEqual([0.3, 1.2, 3, 30, 800].map(niceCeil), [1, 2, 5, 50, 1000]);
});

const results = (...rows: Array<[string, "easy" | "ok" | "hard" | undefined, ("accepted" | "declined")?]>) =>
  rows.map(([date, feel, offerState], i) => ({ date, ...(feel ? { feel } : {}), ...(offerState ? { offerState } : {}), updatedAt: i }));
const offerInput = (rows: ReturnType<typeof results>, extra: Record<string, unknown> = {}) => ({
  date: "2026-12-16", outcome: "done" as const, feel: "easy" as const,
  routine: { title: "Reading", steps: [{ title: "Read", reps: 20, unit: "pages" }] }, results: rows, ...extra,
});

test("offers: easyTwice, okThrice, hardTwice, cooldown, no target", () => {
  const up = pickOffer(offerInput(results(["2026-12-15", "easy"], ["2026-12-16", "easy"])));
  assert.deepEqual(up, { direction: "up", reason: "easyTwice", stepIndex: 0, title: "Read", from: { reps: 20, unit: "pages" }, to: { reps: 22, unit: "pages" } });
  assert.equal(pickOffer(offerInput(results(["2026-12-15", "ok"], ["2026-12-16", "easy"]))), undefined);
  const ok = pickOffer(offerInput(results(["2026-12-12", "ok"], ["2026-12-14", "ok"], ["2026-12-16", "ok"]), { feel: "ok" }));
  assert.equal(ok?.reason, "okThrice");
  assert.equal(pickOffer(offerInput(results(["2026-12-12", "ok"], ["2026-12-14", "hard"], ["2026-12-15", "ok"], ["2026-12-16", "ok"]), { feel: "ok" })), undefined);
  assert.equal(pickOffer(offerInput(results(["2026-12-01", "ok"], ["2026-12-14", "ok"], ["2026-12-16", "ok"]), { feel: "ok" })), undefined, "an old ok is outside the 7 days");
  const down = pickOffer(offerInput(results(["2026-12-15", "hard"], ["2026-12-16", "hard"]), { feel: "hard", outcome: "partial" }));
  assert.deepEqual([down?.direction, down?.reason, (down?.to as { reps: number }).reps], ["down", "hardTwice", 18]);
  // Up needs a done outcome.
  assert.equal(pickOffer(offerInput(results(["2026-12-15", "easy"], ["2026-12-16", "easy"]), { outcome: "easy" })), undefined);
  // Cooldown: any answered offer in the last 7 days.
  assert.equal(pickOffer(offerInput(results(["2026-12-12", "easy", "declined"], ["2026-12-15", "easy"], ["2026-12-16", "easy"]))), undefined);
  assert.ok(pickOffer(offerInput(results(["2026-12-05", "easy", "accepted"], ["2026-12-15", "easy"], ["2026-12-16", "easy"]))));
  // No feel on this result: no offer. No steps, no minutes: none.
  assert.equal(pickOffer(offerInput(results(["2026-12-15", "easy"], ["2026-12-16", "easy"]), { feel: undefined })), undefined);
  assert.equal(pickOffer(offerInput(results(["2026-12-15", "easy"], ["2026-12-16", "easy"]), { routine: { title: "Sleep by 23:00" } })), undefined);
  assert.equal(pickOffer(offerInput(results(["2026-12-15", "easy"], ["2026-12-16", "easy"]), { routine: { title: "Plan", steps: [{ title: "Look at vacancies" }] } })), undefined);
});

test("offer target: counted step first, else the longest timed step, else the practice minutes", () => {
  const rows = results(["2026-12-15", "easy"], ["2026-12-16", "easy"]);
  const timed = pickOffer(offerInput(rows, { routine: { title: "Guitar", minutes: 20, steps: [{ title: "Scales", minutes: 5 }, { title: "Song", minutes: 10 }, { title: "Chords", sets: 3, reps: 10, unit: "changes" }] } }));
  assert.equal(timed?.stepIndex, 2);
  const longest = pickOffer(offerInput(rows, { routine: { title: "Spanish", minutes: 25, steps: [{ title: "Cards", minutes: 10 }, { title: "Aloud", minutes: 10 }] } }));
  assert.deepEqual([longest?.stepIndex, longest?.to], [0, { minutes: 12 }]);
  const own = pickOffer(offerInput(rows, { routine: { title: "Meditation", minutes: 10 } }));
  assert.deepEqual([own?.stepIndex, own?.title, own?.to], [undefined, "Meditation", { minutes: 12 }]);
});

test("intake area: valid value stored, null clears, unknown rejected", () => {
  const a = mergeIntake(null, { area: "learning" }, 1);
  assert.equal(a.area, "learning");
  assert.equal(mergeIntake(a, { goal: "Read" }, 2).area, "learning");
  assert.equal(mergeIntake(a, { area: null }, 2).area, undefined);
  for (const bad of ["sport", "", 3, []]) {
    assert.throws(() => mergeIntake(a, { area: bad }, 2), (e: { code?: string }) => e.code === "invalid-input");
  }
  for (const area of ["health", "fitness", "learning", "career", "interest", "habit"]) assert.equal(mergeIntake(null, { area }, 1).area, area);
  assert.equal(mergeIntake(null, { obstacles: ["unsure"] }, 1).obstacles?.[0], "unsure");
});
