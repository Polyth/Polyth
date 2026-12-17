// A large paste with "Ask" open answers with its default (attach as a file)
// when the person sends or pastes again instead of choosing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");

function body(start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `missing ${start}`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `missing ${end} after ${start}`);
  return source.slice(from, to);
}

test("Send attaches a waiting large paste as a file, then sends", () => {
  const send = body("const send = useCallback((", "// A parked draft is text, never a shell command");
  assert.match(send, /if \(pendingLargePasteRef\.current\) \{[\s\S]*?resolveLargePaste\("attach"\)[\s\S]*?sendRef\.current\?\.\(override, deliveryOverride, hiddenUserMessage, parkAsDraft\)/);
  // A failed attach or a chat switch keeps the draft unsent.
  assert.match(send, /if \(!attached \|\| sessionIdRef\.current !== target\) return;/);
});

test("A new paste keeps the waiting large paste as an attachment", () => {
  const onPaste = body("const onPaste = useCallback(", "const files = Array.from(e.clipboardData");
  assert.match(onPaste, /if \(pendingLargePasteRef\.current\) void resolveLargePaste\("attach"\);/);
});

test("Send stays enabled while only a large paste waits", () => {
  assert.match(source, /const nothingToSend = [^\n]*&& !pendingLargePaste\)/);
});
