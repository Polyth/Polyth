import test from "node:test";
import assert from "node:assert/strict";
import { redactData, redactMessage, redactStack, redactText, redactUrl } from "../src/clientDiagnostics/redact.ts";

test("redactUrl keeps origin and path, drops query and fragment", () => {
  assert.equal(redactUrl("wss://h.example/ws?token=abc#x"), "wss://h.example/ws");
  assert.equal(redactUrl("/api/sessions/1?x=1"), "/api/sessions/1");
  assert.equal(redactUrl("/api/a#frag"), "/api/a");
  assert.equal(redactUrl("https://h.example/p/a.js:10:5"), "https://h.example/p/a.js:10:5");
});

test("redactText replaces home directories with ~", () => {
  assert.equal(redactText("/home/serhii/p/a.ts"), "~/p/a.ts");
  assert.equal(redactText("at /Users/ann/a"), "at ~/a");
  assert.equal(redactText("C:\\Users\\Ann\\a"), "~\\a");
});

test("redactText replaces token-like strings and keeps UUIDs", () => {
  assert.equal(redactText("Authorization: Bearer abc.def.ghi"), "Authorization: Bearer [redacted]");
  assert.equal(redactText(`key pwc_${"a1".repeat(12)} end`), "key [redacted] end");
  assert.equal(
    redactText("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl ok"),
    "jwt [redacted] ok",
  );
  assert.equal(redactText(`h ${"ab12".repeat(8)}`), "h [redacted]");
  assert.equal(redactText(`b ${"QUJ1".repeat(10)}+/=`), "b [redacted]");
  assert.equal(
    redactText("/api/sessions/70a98a54-37b5-426b-abd7-2a75b3723b42/events"),
    "/api/sessions/70a98a54-37b5-426b-abd7-2a75b3723b42/events",
  );
  assert.equal(redactText("session-70a98a54-37b5-426b-abd7-2a75b3723b42"), "session-70a98a54-37b5-426b-abd7-2a75b3723b42");
  assert.equal(redactText("close code=1006"), "close code=1006");
  const uuid = "70a98a54-37b5-426b-abd7-2a75b3723b42";
  assert.equal(redactText(`session ${uuid}`), `session ${uuid}`);
  assert.equal(redactText("token=s3cr3tvalue&x=1"), "token=[redacted]&x=1");
});

test("redactText caps length", () => {
  const out = redactText("x ".repeat(1000));
  assert.ok(out.length <= 1024, `length ${out.length}`);
  assert.ok(out.endsWith("…[cut]"));
  assert.equal(redactText("short"), "short");
});

test("redactStack keeps at most 20 frames", () => {
  const stack = Array.from({ length: 50 }, (_, i) => `    at f${i} (/home/u/a.js:${i}:1)`).join("\n");
  const out = redactStack(stack).split("\n");
  assert.equal(out.length, 20);
  assert.equal(out[0], "    at f0 (~/a.js:0:1)");
});

test("redactMessage hides long quoted text and keeps short quotes", () => {
  const long = redactMessage('Unexpected token "<!DOCTYPE html><html lang=en><head><title>x</title>" is not valid JSON');
  assert.ok(long.includes('"[text]"'), long);
  assert.ok(!long.includes("DOCTYPE"));
  assert.equal(redactMessage("Unexpected token '<' at 1"), "Unexpected token '<' at 1");
  assert.ok(redactMessage("y".repeat(1000)).length <= 300);
});

test("redactData keeps primitives only and redacts strings", () => {
  const out = redactData({ a: "Bearer xyz", n: 3, b: true, z: null, o: { x: 1 }, f: () => 1, u: undefined, big: 10n });
  assert.deepEqual(out, { a: "Bearer [redacted]", n: 3, b: true, z: null });
  assert.deepEqual(redactData({ nan: Number.NaN }), { nan: null });
});
