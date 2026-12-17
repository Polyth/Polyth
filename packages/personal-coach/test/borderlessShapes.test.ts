// Rings, bars and progress cells carry meaning, so they must survive the live
// "borderless" look, which makes `--border-soft` (and every border) transparent.
// They draw from `--borderless-edge` instead.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const file of ["plan.css", "intake.css", "day.css"]) {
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
