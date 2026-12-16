import { test } from "node:test";
import assert from "node:assert/strict";
import { keepFound, parseSessionFind, sessionFoundLine, type SessionProjection } from "../src/index.ts";

const parse = (line: string, options: { self?: string; now?: number } = {}) => {
  const parsed = parseSessionFind(line, options);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
  return parsed.query;
};
const error = (line: string): string => {
  const parsed = parseSessionFind(line);
  assert.equal(parsed.ok, false, line);
  return parsed.ok ? "" : parsed.error;
};

test("a finder line splits into words and store filters", () => {
  assert.deepEqual(parse("auth  refresh"), { words: "auth refresh", find: {}, archived: false });
  assert.deepEqual(parse("is:failed is:top label:\"needs review\" label:bug fix").find, { errored: true, topLevel: true, labels: ["needs review", "bug"] });
  assert.deepEqual(parse("is:working -is:waiting").find, { statuses: ["working"], notStatuses: ["waiting"] });
  assert.deepEqual(parse("is:done").find, { statuses: ["idle", "finished"], errored: false });
  assert.deepEqual(parse("iso:Merge-Ready").find, { isolated: true, isolationStates: ["merge-ready"] });
  assert.deepEqual(parse("-is:isolated is:child").find, { isolated: false, topLevel: false });
  assert.deepEqual(parse("parent:me", { self: "s1" }).find, { parentId: "s1" });
  assert.deepEqual(parse("is:pinned").pinned, true);
  assert.deepEqual(parse("-is:pinned").find, { unpinned: true });
  assert.equal(parse("since:3d", { now: 10 * 86_400_000 }).fromTime, 7 * 86_400_000);
  assert.deepEqual(parse("before:123~abc-1").cursor, { updatedAt: 123, id: "abc-1" });
  assert.deepEqual(parse("text:\"rate limit\" text:429").find, { text: "rate limit 429" });
  // Archived chats: left out by default, asked for by is:archived, in:all or status:archived.
  assert.equal(parse("is:archived").archived, true);
  assert.equal("archived" in parse("in:all"), false);
  assert.equal("archived" in parse("status:archived"), false);
  assert.equal(parse("is:attention").attentionOnly, true);
});

test("a finder line refuses what it cannot answer, naming what it can", () => {
  assert.match(error("is:sleepy"), /is:working\|waiting/);
  assert.match(error("colour:red"), /unknown filter colour:/);
  assert.match(error("-label:bug"), /only is: and status: can be negated/);
  assert.match(error("parent:me"), /calling chat/);
  assert.match(error("since:soon"), /since:/);
  assert.match(error("marker:review"), /polyth_session_markers/);
  assert.match(error("status:sleeping"), /unknown status/);
  assert.match(error("id:x"), /leading characters/);
  assert.match(error("label:\"\""), /needs a value/);
});

test("a found row is one line with only the facts it has, and found facts follow kept rows", () => {
  const session = { id: "s1", projectId: "p", title: "Fix\n login", status: "idle", createdAt: 0, updatedAt: 0, parentId: "p1" } as SessionProjection;
  assert.equal(sessionFoundLine(session, { isolation: "conflict", labels: ["needs review"], error: "boom" }, { now: 3 * 3_600_000 }),
    "s1 · idle · 3h · Fix login · sub · iso:conflict · #needs-review · error: boom");
  assert.equal(sessionFoundLine({ ...session, parentId: undefined }, undefined, { now: 0 }), "s1 · idle · 0m · Fix login");
  assert.deepEqual(keepFound({ a: { error: "x" }, b: { isolation: "active" } }, [{ id: "b" }]), { found: { b: { isolation: "active" } } });
  assert.deepEqual(keepFound(undefined, [{ id: "b" }]), {});
});
