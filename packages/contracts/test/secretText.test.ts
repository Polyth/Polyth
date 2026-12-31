// The one rule every known-value redactor shares. Values are synthetic.
import assert from "node:assert/strict";
import test from "node:test";
import { isSecretValueTooShort, redactSecretValues } from "../src/secretText.ts";

const short = (text: string) => redactSecretValues(text, ["42"]);

test("a short value is replaced only where it stands alone", () => {
  for (const kept of ["1420 рядків", "x42", "42x", "42й", "є42", "٣42", "42\u0301", "é42".normalize("NFD"), "𝒜42", "42𝒜"]) {
    assert.equal(short(kept), kept);
  }
  assert.equal(short("код 42."), "код [redacted].");
  assert.equal(short("42"), "[redacted]");
  assert.equal(short("42 42,1420 PIN_42"), "[redacted] [redacted],1420 PIN_[redacted]");
});

test("an escape sequence before a short value is a boundary, not a letter", () => {
  for (const before of ["\\n", "\\t", "\\u000a", "\\x0a", "%20", "\x1b[31m", "\x1b[0;1m", "\x1b(B", "\\u001b[31m"]) {
    assert.equal(short(`${before}42 1420`), `${before}[redacted] 1420`, JSON.stringify(before));
  }
  assert.equal(short("\x1b[42m"), "\x1b[42m");
});

test("a value of 8 characters or more is replaced anywhere, longest first", () => {
  assert.equal(redactSecretValues("xlong-valuey", ["long-value"]), "x[redacted]y");
  assert.equal(redactSecretValues("x12345678y", ["12345678"]), "x[redacted]y");
  assert.equal(redactSecretValues("x1234567y 1234567", ["1234567"]), "x1234567y [redacted]");
  assert.equal(redactSecretValues("long-value-2 long-value", ["long-value", "long-value-2"]), "[redacted] [redacted]");
  // A short value next to a replaced one stands alone too.
  assert.equal(redactSecretValues("long-value42", ["42", "long-value"]), "[redacted][redacted]");
  assert.equal(redactSecretValues("text", ["", ""]), "text");
});

test("a value under 4 characters is too short to hide reliably, blanks around it aside", () => {
  assert.deepEqual(["42", " 42  ", "abc", "😀😀😀"].map(isSecretValueTooShort), [true, true, true, true]);
  assert.deepEqual(["4242", " 4242 ", "long-value"].map(isSecretValueTooShort), [false, false, false]);
});
