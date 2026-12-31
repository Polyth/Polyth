// Values are synthetic test strings, never real credentials.
import assert from "node:assert/strict";
import test from "node:test";
import { secretRunOutput } from "../src/secretRunOutput.ts";

const run = (raw: string, value: string, truncated = false) =>
  secretRunOutput(raw, { POLYTH_SAFE_X: value }, (text) => text, truncated);

test("a run's own short value is redacted only where it stands alone", () => {
  assert.equal(run("1420 рядків", "42"), "1420 рядків");
  assert.equal(run("код 42.", "42"), "код [redacted].");
  assert.equal(run("код \x1b[31m42\x1b[0m.", "42"), "код [redacted].");
});

test("a run's own long value is redacted inside a word", () => {
  assert.equal(run("xlong-valuey", "long-value"), "x[redacted]y");
  assert.equal(run("xlong\x1b[0m-valuey", "long-value"), "x[redacted]y");
});
