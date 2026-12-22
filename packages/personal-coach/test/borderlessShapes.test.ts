// Rings, bars and progress cells carry meaning, so they must survive the live
// "borderless" look, which makes `--border-soft` (and every border) transparent.
// They draw from `--borderless-edge` instead.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const file of ["path.css", "coach.css"]) {
  test(`${file}: shapes do not draw from --border-soft`, () => {
    const css = readFileSync(new URL(`../widgets/${file}`, import.meta.url), "utf8");
    const bad = css.split("\n").filter((line) => /(box-shadow|background)[^;]*var\(--border-soft\)/.test(line));
    assert.deepEqual(bad, []);
  });
}

test("sheets.css: the reminder rows, chips and notices keep their lines in borderless mode", () => {
  const css = readFileSync(new URL("../widgets/sheets.css", import.meta.url), "utf8");
  const bad = css.split("\n").filter((line) => /(box-shadow|background)[^;]*var\(--border(-soft)?\)/.test(line));
  assert.deepEqual(bad, []);
});

const read = (file: string) => readFileSync(new URL(`../widgets/${file}`, import.meta.url), "utf8");

test("coach.css: only the coach's own, low in weight, in tokens; lines keep their colour in borderless mode", () => {
  const css = read("coach.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /!important|position: fixed|#[0-9a-f]{3,8}\b|rgba?\(/i);
  assert.doesNotMatch(css, /border(-[a-z-]+)?\s*:\s*[^;]*var\(--border/, "a line is a background of --borderless-edge");
  for (const [, selector] of css.matchAll(/(?:^|[{}])\s*([^{}@]+)\{/g)) {
    // `:where()` weighs nothing; what is left may hold two classes at most.
    let bare = selector!;
    for (let before = ""; before !== bare;) { before = bare; bare = bare.replace(/:where\((?:[^()]|\([^()]*\))*\)/g, ""); }
    // `:is()` weighs as its heaviest part, and all of these are alike.
    bare = bare.replace(/:is\(([^,()]*)[^()]*(?:\([^()]*\)[^()]*)*\)/g, "$1");
    for (const one of bare.split(/,(?![^(]*\))/)) {
      assert.doesNotMatch(one, /#/, one);
      assert.ok((one.match(/\.[\w-]+|\[[^\]]+\]|:(?!:|is\b|not\b|has\b)[a-z-]+/g) ?? []).length <= 2, `${one.trim()} is too heavy`);
    }
  }
});

test("coach.css: hover only where there is one, and nothing plays when motion is reduced", () => {
  const css = read("coach.css");
  const hover = css.split(/@media \(hover: hover\)/)[0]!;
  assert.doesNotMatch(hover, /:hover/);
  if (/animation:|@keyframes/.test(css)) assert.match(css, /prefers-reduced-motion: reduce/);
});

test("path.css: the Path is lines, it has no plates (no glass fill, no border)", () => {
  const rules = read("path.css").split("\n").filter((line) => line.includes(".coach-path-") || line.includes(".coach-form"));
  assert.ok(rules.length >= 3);
  for (const line of rules) assert.doesNotMatch(line, /material-glass|var\(--border\)|border: 1px|box-shadow/);
});
