// How often the agent lost the exact older messages, from recorded events only.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEvent } from "@polyth/contracts";
import { createStore, memoryShortened } from "../src/index.ts";

type Entry = [type: string, data?: Record<string, unknown>];
const answer: Entry = ["assistant/message", { text: "ok" }];
const replaced = (reason: string, extra: Record<string, unknown> = {}): Entry =>
  ["runtime/epoch-replaced", { old: { authorityId: "a", epoch: 0 }, new: { authorityId: "b", epoch: 1 }, reason, ...extra }];
const switched = (from: string, to: string): Entry => ["harness/switched", { from, to }];
const requested = (reason: string): Entry => ["harness/switch-requested", { reason }];
const PRIVATE_ENDED = "private session ended with its process; restoring confirmed canonical history";

/** Reads a log the way the store does, and says what was asked for. */
function log(entries: Entry[]) {
  const events = entries.map(([type, data], index) => ({ id: `e${index}`, sessionId: "s", seq: index + 1, time: (index + 1) * 1_000, type, data: data ?? {}, v: 1 })) as SessionEvent[];
  const reads: Array<{ types: readonly string[]; limit: number | undefined }> = [];
  return {
    reads,
    latestSeq: async () => events.length,
    events: async () => { throw new Error("the whole history was loaded"); },
    async eventsOfTypes(_id: string, types: readonly string[], after: number, through: number, limit?: number) {
      reads.push({ types, limit });
      return events.filter((event) => types.includes(event.type) && event.seq > after && event.seq <= through).slice(0, limit ?? 500);
    },
  };
}
const count = (entries: Entry[]) => memoryShortened(log(entries), "s");

test("a chat that lost nothing says nothing", async () => {
  assert.deepEqual(await count([]), { count: 0 });
  assert.deepEqual(await count([["user/message"], answer, ["turn/stopped"]]), { count: 0 });
});

test("each compaction and each replacement counts once, the last one with its time", async () => {
  assert.deepEqual(await count([answer, ["session/compacted"], answer, replaced(PRIVATE_ENDED), answer]), { count: 2, last: { at: 4_000, reason: "process" } });
  assert.deepEqual(await count([answer, replaced(PRIVATE_ENDED), answer, ["session/compacted"]]), { count: 2, last: { at: 4_000, reason: "compacted" } });
});

test("a Polyth compaction is one event, not a replacement and a compaction", async () => {
  assert.deepEqual(await count([
    answer, requested("compaction requires a fresh runtime leg"), replaced("harness-switch"), switched("claude", "claude"),
    ["session/compacted", { source: "polyth", epochMarkerSeq: 3, summary: "## Goal" }],
  ]), { count: 1, last: { at: 5_000, reason: "compacted" } });
});

test("nothing was lost: a copied history, no answer yet, or a second replacement in a row", async () => {
  assert.deepEqual(await count([answer, replaced("harness-switch", { history: "copied" })]), { count: 0 });
  assert.deepEqual(await count([["user/message"], replaced(PRIVATE_ENDED)]), { count: 0 });
  assert.deepEqual(await count([answer, replaced(PRIVATE_ENDED), ["user/message"], replaced(PRIVATE_ENDED)]), { count: 1, last: { at: 2_000, reason: "process" } });
});

test("a copied history is still there to lose later", async () => {
  assert.deepEqual(await count([answer, replaced("harness-switch", { history: "copied" }), replaced(PRIVATE_ENDED)]), { count: 1, last: { at: 3_000, reason: "process" } });
});

test("the reason is one plain id", async () => {
  const reasonOf = async (...entries: Entry[]) => (await count([answer, ...entries])).last?.reason;
  assert.equal(await reasonOf(replaced("session workspace rebound; restoring confirmed canonical history")), "copy");
  assert.equal(await reasonOf(replaced("session moved to another project; restoring confirmed canonical history")), "project");
  assert.equal(await reasonOf(replaced("owned runtime authority changed; restoring confirmed canonical history")), "process");
  assert.equal(await reasonOf(replaced("something new")), "process");
  assert.equal(await reasonOf(replaced("harness-switch"), switched("claude", "codex")), "agent");
  assert.equal(await reasonOf(requested("rewind replacement requires a fresh runtime epoch"), replaced("harness-switch"), switched("claude", "claude")), "rewind");
  assert.equal(await reasonOf(requested("runtime-restart"), replaced("harness-switch"), switched("claude", "claude")), "process");
  assert.equal(
    await reasonOf(requested("runtime-restart"), replaced("harness-switch"), switched("claude", "claude"), answer, replaced(PRIVATE_ENDED), answer, replaced("harness-switch"), switched("claude", "pi")),
    "agent",
    "the route of an earlier replacement is not read for a later one",
  );
});

test("a long chat is asked for its few marks and one answer per replacement, never for its texts", async () => {
  const entries: Entry[] = Array.from({ length: 5_000 }, () => answer);
  entries.push(replaced(PRIVATE_ENDED), answer, ["session/compacted"]);
  const chat = log(entries);
  assert.equal((await memoryShortened(chat, "s")).count, 2);
  for (const read of chat.reads) {
    if (read.types.includes("assistant/message")) assert.equal(read.limit, 1);
  }
  assert.ok(chat.reads.length <= 4, `${chat.reads.length} reads`);
});

test("the real store answers it", async () => {
  const store = createStore(":memory:");
  try {
    await store.upsertProjection({ id: "s", projectId: "p", title: "t", status: "idle", createdAt: 1, updatedAt: 1 });
    await store.append("s", "assistant/message", { text: "ok" });
    await store.append("s", "session/compacted", {});
    const answered = await memoryShortened(store, "s");
    assert.equal(answered.count, 1);
    assert.equal(answered.last?.reason, "compacted");
  } finally {
    await store.close();
  }
});
