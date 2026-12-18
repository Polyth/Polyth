// Rings, bars and progress cells carry meaning, so they must survive the live
// "borderless" look, which makes `--border-soft` (and every border) transparent.
// They draw from `--borderless-edge` instead.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const file of ["plan.css", "intake.css", "day.css", "path.css", "week.css", "today.css"]) {
  test(`${file}: shapes do not draw from --border-soft`, () => {
    const css = readFileSync(new URL(`../widgets/${file}`, import.meta.url), "utf8");
    const bad = css.split("\n").filter((line) => /(box-shadow|background)[^;]*var\(--border-soft\)/.test(line));
    assert.deepEqual(bad, []);
  });
}

test("day.css: the day thread's connector lines draw from --borderless-edge, not --border", () => {
  const css = readFileSync(new URL("../widgets/day.css", import.meta.url), "utf8");
  const bad = css.split("\n").filter((line) => /(box-shadow|background)[^;]*var\(--border\)/.test(line));
  assert.deepEqual(bad, []);
});

test("sheets.css: the reminder rows, chips and notices keep their lines in borderless mode", () => {
  const css = readFileSync(new URL("../widgets/sheets.css", import.meta.url), "utf8");
  const bad = css.split("\n").filter((line) => /(box-shadow|background)[^;]*var\(--border(-soft)?\)/.test(line));
  assert.deepEqual(bad, []);
});

const read = (file: string) => readFileSync(new URL(`../widgets/${file}`, import.meta.url), "utf8");

test("today.css: the day line's underline and the evening marks are shadows from --borderless-edge, never a border", () => {
  const css = read("today.css");
  const rule = css.split("\n").find((line) => line.includes(".coach-dayline-input) {"))!;
  assert.match(rule, /box-shadow: inset 0 -1px 0 var\(--borderless-edge\)/);
  assert.doesNotMatch(rule, /border-(bottom|block-end)\s*:\s*[^0]/);
  const future = css.split("\n").find((line) => line.includes('data-status="future"'))!;
  assert.match(future, /var\(--borderless-edge\)/);
});

test("today.css: the floating composer is glass only under @supports and has an opaque fallback; blur uses the canonical token", () => {
  const css = read("today.css");
  const base = css.split("\n").find((line) => line.includes(".coach-float .coach-composer) { background:"))!;
  assert.match(base, /background: var\(--elevated/);
  const supports = css.slice(css.indexOf("@supports"));
  assert.match(supports, /backdrop-filter: blur\(var\(--material-glass-blur\)\)/);
  assert.match(supports, /--material-glass-strong/);
  assert.equal((css.slice(0, css.indexOf("@supports")).match(/backdrop-filter/g) ?? []).length, 0, "no blur outside @supports");
});

test("today.css: the celebrations use motion tokens and draw nothing under reduced motion, Reduce animations or Low resource", () => {
  const css = read("today.css");
  const lines = css.split("\n");
  const playing = lines.filter((line) => /animation: coach-(ring-done|ring-pop|mark-pulse|whisper-in)/.test(line));
  assert.ok(playing.length >= 4);
  for (const line of playing) assert.match(line, /var\(--motion-surface\)/);
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)", css.indexOf("coach-whisper-in")));
  assert.match(reduced, /coach-ring\[data-celebrate\][\s\S]*animation: none/);
  assert.match(css, /html\[data-reduce-animations="true"\], body\[data-desktop-low-resource="true"\]\) \.personal-coach-root :where\(\.coach-ring\[data-celebrate\]/);
  for (const selector of ["coach-goalbar u[data-celebrate]", "coach-mile[data-celebrate] .coach-mile-bead", "coach-whisper--celebrate"]) {
    assert.ok(reduced.includes(selector), selector);
  }
});

test("touch targets are 44px on coarse pointers; the story stays inside the page, not over the host", () => {
  const today = read("today.css");
  const coarse = today.slice(today.indexOf("@media (pointer: coarse)"));
  for (const cls of ["coach-mood-chip", "coach-day-inlinebtn", "coach-plan-link", "coach-story-x", "coach-next-more"]) assert.ok(coarse.includes(cls), cls);
  assert.match(coarse, /min-block-size: 44px/);
  const story = read("week.css").split("\n").find((line) => line.includes("position: absolute; inset: 0; z-index: 30;"));
  assert.ok(story, "the story is absolute inside the Coach page");
  assert.doesNotMatch(read("week.css"), /position: fixed/);
});

test("path.css: the Plan under the Path has no plates (no glass fill, no border)", () => {
  const css = read("path.css");
  const plan = css.split("\n").filter((line) => line.includes(".coach-path-plan"));
  assert.ok(plan.length >= 3);
  for (const line of plan) assert.doesNotMatch(line, /material-glass|var\(--border\)|border: 1px/);
});
