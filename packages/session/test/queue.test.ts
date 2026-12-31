// Durable delivery queue + forward-only migration behavior.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createStore, maySayNothing } from "@polyth/session";

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), "polyth-queue-"));
}

test("enqueue keeps FIFO order and dispatch pops in order", async () => {
  const store = createStore(join(freshDir(), "q.db"));
  try {
    await store.enqueue("s1", "first", "queue");
    await store.enqueue("s1", "second", "queue");
    await store.enqueue("s1", "third", "steer");
    const list = await store.queueList("s1");
    assert.deepEqual(list.map((i) => i.text), ["first", "second", "third"]);
    assert.equal(list[2]!.delivery, "steer");

    const reserved = await store.reserveQueueHead({ sessionId: "s1" });
    assert.equal(reserved.kind, "reserved");
    if (reserved.kind !== "reserved") return;
    const { operationId } = reserved.reservation.operation;
    await store.claimOperation(operationId);
    const a = await store.confirmQueueReservation(operationId);
    assert.equal(a.text, "first");
    const rest = await store.queueList("s1");
    assert.deepEqual(rest.map((i) => i.text), ["second", "third"]);
  } finally {
    await store.close();
  }
});

test("client queue admission returns its atomic created result", async () => {
  const store = createStore(join(freshDir(), "q.db"));
  try {
    const token = "d2719d26-743e-4f7f-8cb0-55c3e5ad5d7b";
    const first = await store.enqueue("s1", "once", "queue", undefined, token);
    const duplicate = await store.enqueue("s1", "once", "queue", undefined, token);
    assert.equal(first.created, true);
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.item.id, first.item.id);
    assert.equal((await store.queueList("s1")).length, 1);
  } finally {
    await store.close();
  }
});

test("queued memory narrowing survives persistence and restart", async () => {
  const dir = freshDir();
  const dbPath = join(dir, "q.db");
  const memory = { read: "off" as const, remember: "inherit" as const };
  {
    const store = createStore(dbPath);
    const queued = await store.enqueue("s1", "narrowed", "queue", undefined, undefined, undefined, false, memory);
    assert.deepEqual(queued.item.memory, memory);
    await store.close();
  }
  const store = createStore(dbPath);
  try {
    assert.deepEqual((await store.queueList("s1"))[0]!.memory, memory);
  } finally {
    await store.close();
  }
});

test("queue order survives store reopen (restart)", async () => {
  const dir = freshDir();
  const dbPath = join(dir, "q.db");
  {
    const store = createStore(dbPath);
    await store.enqueue("s1", "a", "queue");
    await store.enqueue("s1", "b", "queue");
    await store.close();
  }
  const store = createStore(dbPath);
  try {
    const list = await store.queueList("s1");
    assert.deepEqual(list.map((i) => i.text), ["a", "b"]);
  } finally {
    await store.close();
  }
});

test("native command identity survives queue restart and editing clears it", async () => {
  const dbPath = join(freshDir(), "q.db");
  const command = { id: "native:opencode:review", args: "src" };
  {
    const store = createStore(dbPath);
    await store.enqueue("s1", "/review src", "queue", undefined, undefined, command);
    await store.close();
  }
  const store = createStore(dbPath);
  try {
    const [queued] = await store.queueList("s1");
    assert.deepEqual(queued?.command, command);
    const edited = await store.queueEdit("s1", queued!.id, "ordinary text");
    assert.equal(edited?.command, undefined);
  } finally {
    await store.close();
  }
});

test("queueReorder validates an exact permutation", async () => {
  const store = createStore(join(freshDir(), "q.db"));
  try {
    const a = (await store.enqueue("s1", "a", "queue")).item;
    const b = (await store.enqueue("s1", "b", "queue")).item;
    const c = (await store.enqueue("s1", "c", "queue")).item;

    // wrong count
    await assert.rejects(() => store.queueReorder("s1", [a.id, b.id]), /permutation/);
    // foreign id
    await assert.rejects(() => store.queueReorder("s1", [a.id, b.id, "nope"]), /permutation/);
    // duplicate id
    await assert.rejects(() => store.queueReorder("s1", [a.id, b.id, b.id]), /permutation/);
    // cross-session ids stay isolated
    await store.enqueue("s2", "x", "queue");
    await assert.rejects(() => store.queueReorder("s2", [a.id]), /permutation/);

    const reordered = await store.queueReorder("s1", [c.id, a.id, b.id]);
    assert.deepEqual(reordered.map((i) => i.text), ["c", "a", "b"]);
    // failed reorder above must not have corrupted order
    const list = await store.queueList("s1");
    assert.deepEqual(list.map((i) => i.text), ["c", "a", "b"]);
  } finally {
    await store.close();
  }
});

test("queueEdit persists text while preserving queue metadata", async () => {
  const dir = freshDir();
  const dbPath = join(dir, "q.db");
  const attachment = { id: "a1", name: "notes.txt", mime: "text/plain", size: 12, path: "notes.txt" };
  let queueId = "";
  {
    const store = createStore(dbPath);
    const item = (await store.enqueue("s1", "before", "steer", [attachment])).item;
    queueId = item.id;
    const edited = await store.queueEdit("s1", item.id, "after");
    assert.deepEqual(edited, { ...item, text: "after" });
    assert.equal(await store.queueEdit("other-session", item.id, "wrong"), undefined);
    await store.close();
  }
  const store = createStore(dbPath);
  try {
    const [persisted] = await store.queueList("s1");
    assert.equal(persisted?.id, queueId);
    assert.equal(persisted?.text, "after");
    assert.equal(persisted?.delivery, "steer");
    assert.equal(persisted?.position, 0);
    assert.deepEqual(persisted?.attachments, [attachment]);
  } finally {
    await store.close();
  }
});

test("queueRemove removes only the owning session's item", async () => {
  const store = createStore(join(freshDir(), "q.db"));
  try {
    const a = (await store.enqueue("s1", "a", "queue")).item;
    assert.equal(await store.queueRemove("other-session", a.id), false);
    assert.equal(await store.queueRemove("s1", a.id), true);
    assert.equal(await store.queueRemove("s1", a.id), false);
    assert.deepEqual(await store.queueList("s1"), []);
  } finally {
    await store.close();
  }
});

test("pre-migration database reopens unchanged and gains queue support", async () => {
  const dir = freshDir();
  const dbPath = join(dir, "old.db");
  // simulate an M1-era database: events + projections only, no schema_meta
  {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL,
        time INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
        ignorable INTEGER NOT NULL DEFAULT 0, surface_op TEXT,
        source_seqs TEXT, producer TEXT, v INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (session_id, seq)
      )
    `);
    db.exec("CREATE TABLE projections (session_id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    db.prepare(
      "INSERT INTO events (session_id, seq, id, time, type, data) VALUES ('s1', 1, 'e1', 1, 'user/message', '{\"text\":\"old\"}')",
    ).run();
    db.prepare("INSERT INTO projections (session_id, data) VALUES ('s1', ?)").run(
      JSON.stringify({ id: "s1", projectId: "p1", title: "Old", status: "idle", createdAt: 1, updatedAt: 1 }),
    );
    db.close();
  }
  const store = createStore(dbPath);
  try {
    // old rows intact
    const events = await store.events("s1");
    assert.equal(events.length, 1);
    assert.equal((events[0]!.data as { text: string }).text, "old");
    const proj = await store.projection("s1");
    assert.equal(proj?.title, "Old");
    // new capability works after migration
    await store.enqueue("s1", "/review src", "queue", undefined, undefined, { id: "native:opencode:review", args: "src" });
    assert.deepEqual((await store.queueList("s1"))[0]?.command, { id: "native:opencode:review", args: "src" });
  } finally {
    await store.close();
  }
});

test("projection decoder tolerates new optional metadata fields", async () => {
  const store = createStore(join(freshDir(), "p.db"));
  try {
    await store.upsertProjection({
      id: "s1", projectId: "p1", title: "T", status: "idle", createdAt: 1, updatedAt: 1,
      attention: { questions: 2, permissions: 1, unread: 3 },
      labelIds: ["l1"], folderId: "f1", branch: "main", worktreeState: "ready",
    });
    const p = await store.projection("s1");
    assert.equal(p?.attention?.questions, 2);
    assert.deepEqual(p?.labelIds, ["l1"]);
    // old-shaped projection (no new fields) still round-trips
    await store.upsertProjection({ id: "s2", projectId: "p1", title: "Old", status: "idle", createdAt: 1, updatedAt: 1 });
    const old = await store.projection("s2");
    assert.equal(old?.attention, undefined);
  } finally {
    await store.close();
  }
});

test("waiting notices join the running turn once, as one text, and leave people's messages queued", async () => {
  const store = createStore(join(freshDir(), "q.db"));
  try {
    const first = await store.enqueue("s1", "A finished.", "notice", undefined, undefined, undefined, true);
    await store.enqueue("s1", "typed by a person", "queue");
    const second = await store.enqueue("s1", "B finished.", "notice", undefined, undefined, undefined, true);
    assert.equal((await store.queueList("s1"))[0]?.delivery, "notice");

    const text = await store.takeNotices("s1");
    assert.match(text ?? "", /^\[polyth\] This arrived while you were working\. .+\n\nA finished\.\n\nB finished\.$/);
    assert.deepEqual((await store.queueList("s1")).map((item) => item.text), ["typed by a person"]);
    assert.equal(await store.takeNotices("s1"), undefined, "a notice is told once");

    const events = await store.events("s1");
    assert.deepEqual(events.filter((event) => event.type === "queue/removed").map((event) => event.data.queueId), [first.item.id, second.item.id]);
    const joined = events.filter((event) => event.type === "delivery/steered");
    assert.deepEqual(joined.map((event) => event.data), [{ text, hiddenUserMessage: true, queueIds: [first.item.id, second.item.id] }]);
  } finally {
    await store.close();
  }
});

test("notices beyond what one step can take join the next, and one too long for any waits for its own turn", async () => {
  const store = createStore(join(freshDir(), "q.db"));
  try {
    const log = `CI failed. ${"x".repeat(12_000)}`;
    for (const text of [`A ${"a".repeat(6_000)}`, log, `B ${"b".repeat(6_000)}`, "C finished."]) {
      await store.enqueue("s1", text, "notice", undefined, undefined, undefined, true);
    }
    assert.match(await store.takeNotices("s1") ?? "", /\.\n\nA a+\n\nC finished\.$/);
    assert.match(await store.takeNotices("s1") ?? "", /\.\n\nB b+$/);
    assert.equal(await store.takeNotices("s1"), undefined);
    assert.deepEqual((await store.queueList("s1")).map((item) => item.text), [log]);
  } finally {
    await store.close();
  }
});

test("a notice queued for one person neither joins nor shares a turn that acts for another", async () => {
  const store = createStore(join(freshDir(), "q.db"));
  const notice = (text: string, userId?: string) =>
    store.enqueue("s1", text, "notice", undefined, undefined, undefined, true, undefined, userId ? { userId } : undefined);
  try {
    await notice("nobody's");
    await notice("Ann's", "ann");
    await notice("Ben's", "ben");
    await notice("Ann's second", "ann");
    await store.foldNotices("s1");
    const [head, rest, ...none] = await store.queueList("s1");
    assert.deepEqual(none, []);
    assert.match(head!.text, /^\[polyth\] 3 notices waited .+oldest first.+\n\n1\. Arrived at \d\d:\d\d:\d\d UTC\nnobody's\n\n2\. .+\nAnn's\n\n3\. .+\nAnn's second\n\n/);
    assert.deepEqual(head!.author, { userId: "ann" });
    assert.equal(rest!.text, "Ben's");

    assert.equal(await store.takeNotices("s1", "ann"), undefined);
    assert.match(await store.takeNotices("s1", "ben") ?? "", /Ben's$/);
  } finally {
    await store.close();
  }
});

test("only notices at the queue head are folded, and folded words are final", async () => {
  const store = createStore(join(freshDir(), "q.db"));
  const texts = async () => (await store.queueList("s1")).map((item) => item.text);
  try {
    const typed = await store.enqueue("s1", "typed", "queue");
    await store.enqueue("s1", "late", "notice", undefined, undefined, undefined, true);
    await store.foldNotices("s1");
    assert.deepEqual(await texts(), ["typed", "late"], "a person's message goes first as it is");

    await store.queueRemove("s1", typed.item.id);
    await store.foldNotices("s1");
    const [folded] = await texts();
    assert.match(folded!, /^late\n\nThis arrived at \d\d:\d\d:\d\d UTC and waited for your previous turn to end\./);
    assert.equal(maySayNothing(folded!), true);
    assert.equal(maySayNothing("late"), false);
    await store.foldNotices("s1");
    assert.deepEqual(await texts(), [folded]);
    assert.equal(await store.takeNotices("s1"), undefined, "its own turn is what it waits for now");
  } finally {
    await store.close();
  }
});

test("a message waits to run until its turn is accepted, and one held for review does not", async () => {
  const store = createStore(join(freshDir(), "q.db"));
  try {
    assert.equal(await store.queueWaiting("s1"), false);
    await store.enqueue("s1", "next", "queue");
    assert.equal(await store.queueWaiting("s1"), true);
    assert.equal(await store.queueWaiting("s2"), false);
    const sending = await store.reserveQueueHead({ sessionId: "s1" });
    assert.equal(sending.kind, "reserved");
    assert.equal(await store.queueWaiting("s1"), true, "one being sent may still come back");
    const { operationId } = sending.reservation.operation;
    await store.claimOperation(operationId);
    await store.confirmQueueReservation(operationId);
    assert.equal(await store.queueWaiting("s1"), false);
  } finally {
    await store.close();
  }
});
