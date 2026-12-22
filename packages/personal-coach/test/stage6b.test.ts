// Units and when a mark counts as crossed: rules without a page.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { unitFor, measureText } = await import("../widgets/units.ts");
const { crossedMark } = await import("../widgets/celebrate.ts");

test("units follow the plural rule of the language; unknown units stay as typed", () => {
  assert.equal(unitFor("сторінок", 1, "uk"), "сторінка");
  assert.equal(unitFor("сторінок", 2, "uk"), "сторінки");
  assert.equal(unitFor("сторінок", 5, "uk"), "сторінок");
  assert.equal(unitFor("сторінок", 21, "uk"), "сторінка");
  assert.equal(unitFor("pages", 1, "en"), "page");
  assert.equal(unitFor("pages", 14, "en"), "pages");
  assert.equal(unitFor("кг", 3, "uk"), "кг", "not guessed");
  assert.equal(unitFor("glass/glasses", 1, "en"), "glass");
  assert.equal(unitFor("склянка/склянки/склянок", 3, "uk"), "склянки");
  assert.equal(measureText(14, "сторінок", "uk"), "14 сторінок");
  assert.equal(measureText(2, "сторінок", "uk"), "2 сторінки");
  assert.equal(measureText(7), "7");
});

test("a mark is crossed going up only, and the highest one is told", () => {
  assert.equal(crossedMark(40, 55), 50);
  assert.equal(crossedMark(10, 80), 75, "the highest mark reached");
  assert.equal(crossedMark(55, 40), null);
  assert.equal(crossedMark(50, 50), null);
  assert.equal(crossedMark(90, 100), 100);
});
