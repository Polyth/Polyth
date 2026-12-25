import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPSULE_LIMIT, capsuleFromRuns, cellExchanges, needsModelDigest, newestReport, runsBySession } from "../src/agentCapsule.ts";
import type { ScheduleRunRecord } from "../src/index.ts";

const T = Date.UTC(2026, 11, 24, 10, 15);
const MIN = 60_000;
const run = (n: number, extra: Partial<ScheduleRunRecord> = {}): ScheduleRunRecord =>
  ({ runId: `r${n}`, sessionId: "s1", startedAt: T + n * MIN, status: "ok", headline: `Report ${n}`, ...extra });

test("a capsule lists the cell's exchanges oldest first with the person's words", () => {
  const newer = run(1, { input: "and  the\nflights?", summary: "Booked." });
  assert.equal(capsuleFromRuns([newer, run(0)]), [
    "- 2026-12-24 10:15 · Report 0",
    "- 2026-12-24 10:16 · person: “and the flights?” · Report 1 — Booked.",
  ].join("\n"));
});

test("a capsule clips the person's words to 200 characters and uses the given zone", () => {
  const text = capsuleFromRuns([run(0, { input: "x".repeat(500) })], "Europe/Kyiv")!;
  assert.ok(text.startsWith("- 2026-12-24 12:15 · "));
  assert.ok(text.includes(`“${"x".repeat(199)}…”`));
});

test("quiet, skipped and running runs leave no capsule", () => {
  const silent = [run(0, { signal: "quiet" }), run(1, { status: "skipped" }), run(2, { status: "running" })];
  assert.equal(capsuleFromRuns(silent), undefined);
  assert.equal(capsuleFromRuns([]), undefined);
});

test("a long cell keeps its newest exchanges and says how many earlier ones it dropped", () => {
  const runs = Array.from({ length: 30 }, (_, n) => run(n, { summary: "word ".repeat(30) }));
  const text = capsuleFromRuns(runs)!;
  assert.ok(text.length <= CAPSULE_LIMIT);
  const [first, ...lines] = text.split("\n");
  assert.equal(first, `… (${30 - lines.length} earlier exchanges)`);
  assert.ok(lines.at(-1)!.includes("Report 29"));
});

test("a capsule never exceeds its limit, even when one exchange does", () => {
  assert.equal(capsuleFromRuns([run(0, { summary: "y".repeat(900) })], undefined, 100)!.length, 100);
});

test("the newest report gets the room the other lines leave, the older ones their usual bound", () => {
  const report = `${"word ".repeat(130)}item 8 is here ${"word ".repeat(50)}`.trim();
  const alone = capsuleFromRuns([run(0, { summary: report })])!;
  assert.ok(alone.includes(`Report 0 — ${report}`), "whole when it fits");
  const older = run(0, { summary: "z".repeat(900) });
  const needs = [{ text: "Approve the budget" }];
  const both = capsuleFromRuns([older, run(1, { summary: "y".repeat(3_000), needs })])!;
  assert.equal(both.length, CAPSULE_LIMIT);
  assert.equal(both.match(/z+/)![0].length, 400 - "Report 0 — ".length - 1);
  assert.ok(both.endsWith("…\nStill open: Approve the budget"), "the needs keep their place");
});

test("a report quoted elsewhere leaves only its exchange's line", () => {
  const runs = [run(0, { summary: "Earlier." }), run(1, { input: "and now?", summary: "The body." })];
  assert.equal(capsuleFromRuns(runs, undefined, CAPSULE_LIMIT, "r1"), [
    "- 2026-12-24 10:15 · Report 0 — Earlier.",
    "- 2026-12-24 10:16 · person: “and now?” · Report 1 (report quoted below)",
  ].join("\n"));
});

test("the newest report is that of the last exchange that has one, line by line", () => {
  const runs = [
    run(0, { summary: "Old." }),
    run(1, { headline: "Brief", summary: "One\nTwo" }),
    run(2, { status: "failed", headline: undefined, input: "hello?" }),
    run(3, { signal: "quiet" }),
  ];
  assert.deepEqual(newestReport(runs), { runId: "r1", text: "Brief\nOne\nTwo" });
  assert.equal(newestReport([run(0, { headline: "One", summary: "One\nTwo" })])!.text, "One\nTwo", "a headline is not said twice");
  assert.equal(newestReport([run(0, { signal: "quiet" })]), undefined);
});

test("open needs close the capsule", () => {
  const asked = run(0, { needs: [{ text: "Approve the\nbudget" }, { text: "Pick a date" }] });
  const settled = run(1, { needs: [{ text: "Pick a date", done: { at: T, by: "user" } }] });
  const lines = capsuleFromRuns([asked, settled])!.split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines.at(-1), "Still open: Approve the budget");
});

test("a single scheduled run needs no model digest; a reply from the person does", () => {
  assert.equal(needsModelDigest([run(0)]), false);
  assert.equal(needsModelDigest([run(0), run(1, { signal: "quiet" })]), false);
  assert.equal(needsModelDigest([run(0), run(1)]), true);
  assert.equal(needsModelDigest([run(0, { input: "why?" })]), true);
});

test("history is grouped by session, leaving out runs without one", () => {
  const groups = runsBySession([run(0), run(1, { sessionId: "s2" }), run(2), run(3, { sessionId: undefined })]);
  assert.deepEqual([...groups].map(([id, runs]) => [id, runs.map((r) => r.runId)]), [["s1", ["r0", "r2"]], ["s2", ["r1"]]]);
});

test("a failed run keeps the person's words and says there was no answer", () => {
  const failed = run(0, { status: "failed", headline: undefined, input: "still there?" });
  assert.equal(capsuleFromRuns([failed]), "- 2026-12-24 10:15 · person: “still there?” · no answer (failed)");
});

test("a cell's exchanges are the runs with the person's words or a report, oldest first", () => {
  const runs = [
    run(5, { headline: undefined, input: "hm" }),
    run(4, { headline: undefined, input: "  " }),
    run(3, { status: "skipped", input: "skip" }),
    run(2, { status: "running", input: "run" }),
    run(1, { signal: "quiet" }),
    run(0),
  ];
  assert.deepEqual(cellExchanges(runs).map((r) => r.runId), ["r0", "r5"]);
  assert.equal(needsModelDigest([run(0, { signal: "quiet", input: "ok" })]), true);
});

test("long needs are clipped, at most three, and leave room for the newest exchange", () => {
  const needs = ["a", "b", "c", "d"].map((letter) => ({ text: letter.repeat(600) }));
  const runs = Array.from({ length: 10 }, (_, n) => run(n, { summary: "word ".repeat(60), ...(n === 9 ? { needs } : {}) }));
  const text = capsuleFromRuns(runs)!;
  const open = text.split("\n").filter((line) => line.startsWith("Still open: "));
  assert.equal(open.length, 3);
  assert.equal(open[0], `Still open: ${"a".repeat(159)}…`);
  assert.ok(text.includes("Report 9"));
  assert.ok(text.length <= CAPSULE_LIMIT);
  assert.ok(text.endsWith(open[2]!));
});
