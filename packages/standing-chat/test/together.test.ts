import test from "node:test";
import assert from "node:assert/strict";
import { together } from "../src/together.ts";

test("a sum and its sign, the groups of a number and a count stay on one line; other spaces do not change", () => {
  const seen = (text: string) => together(text).replaceAll("\u00a0", "_");
  assert.equal(seen("Разом: 10 200 ₴, було 1 250 000 грн"), "Разом: 10_200_₴, було 1_250_000_грн");
  assert.equal(seen("Рушники × 15 по $ 12"), "Рушники ×_15 по $_12");
  assert.equal(seen("Привезуть 29 грудня о 10, 25 горнят і 3 грнчики"), "Привезуть 29 грудня о 10, 25 горнят і 3 грнчики");
  assert.equal(seen("20 1234 речі, 15 % знижки"), "20 1234 речі, 15_% знижки");
});
