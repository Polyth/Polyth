// Each person's own view of a shared session (v21): read cursor, draft, pin,
// who queued a message, and personal composer recall.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionProjection } from "@polyth/contracts";
import { createStore } from "../src/index.ts";

const tmpStore = () => createStore(join(mkdtempSync(join(tmpdir(), "polyth-person-")), "s.db"));

const proj = (id: string): SessionProjection => ({
  id, projectId: "p", spaceId: "sp", title: id, status: "idle", createdAt: 1, updatedAt: 1,
});

test("unread counts follow each person's own cursor, else the shared pre-upgrade one", async () => {
  const store = tmpStore();
  try {
    await store.upsertProjection(proj("s"));
    const first = await store.append("s", "assistant/message", { text: "one" });
    await store.append("s", "assistant/message", { text: "two" });
    const third = await store.append("s", "assistant/message", { text: "three" });

    // Nobody has a cursor yet: everything counts as read, as before v21.
    assert.deepEqual(store.unreadFor(["s"], "usr_ann"), {});
    // The shared pre-upgrade cursor applies to everyone without their own.
    await store.setReadCursor("s", first.seq);
    assert.deepEqual(store.unreadFor(["s"], "usr_ann"), { s: 2 });
    assert.deepEqual(store.unreadFor(["s"], "usr_bea"), { s: 2 });

    assert.equal(await store.setPersonReadCursor("s", "usr_ann", third.seq), true);
    assert.equal(await store.setPersonReadCursor("s", "usr_ann", first.seq), false, "cursors never move back");
    assert.deepEqual(store.unreadFor(["s"], "usr_ann"), {});
    assert.deepEqual(store.unreadFor(["s"], "usr_bea"), { s: 2 });
    assert.equal((await store.attentionFor(["s"], "usr_ann")).s?.unread, 0);
    assert.equal((await store.attentionFor(["s"], "usr_bea")).s?.unread, 2);

    // The navigator's "needs attention" filter reads the same per-person cursor.
    const attention = async (personId: string) =>
      (await store.summaries!({ spaceId: "sp", attentionOnly: true, personId })).sessions.map((row) => row.id);
    assert.deepEqual(await attention("usr_ann"), []);
    assert.deepEqual(await attention("usr_bea"), ["s"]);
  } finally { await store.close(); }
});

test("a conversation counts the messages of other people, whether its row is at hand or not", async () => {
  const store = tmpStore();
  try {
    await store.upsertProjection({ ...proj("talk"), purpose: "conversation" });
    await store.upsertProjection(proj("chat"));
    for (const id of ["talk", "chat"]) {
      for (const userId of ["usr_ann", "usr_bea", "usr_bea"]) await store.append(id, "person/message", { text: "hi", author: { userId } });
    }
    const unread = () => store.unreadFor(["talk", "chat"], "usr_ann");
    assert.deepEqual(unread(), { talk: 2 });
    await store.projections();
    assert.deepEqual(unread(), { talk: 2 });
    // The rows read above no longer tell what this chat is.
    await store.upsertProjection({ ...proj("chat"), purpose: "conversation" });
    assert.deepEqual(unread(), { talk: 2, chat: 2 });
    await store.projections();
    assert.deepEqual(unread(), { talk: 2, chat: 2 });
    assert.deepEqual(store.unreadFor(["chat"], "usr_ann"), { chat: 2 });
  } finally { await store.close(); }
});

// Left to choose, the planner of a newer SQLite started from every assistant
// message of the database, once for each chat.
test("unread counts read each chat's own range of messages", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "polyth-person-")), "s.db");
  const store = createStore(path);
  const used = new Set<string>();
  const { prepare } = DatabaseSync.prototype;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    used.add(sql);
    return prepare.call(this, sql);
  };
  try {
    store.unreadFor(["s"], "usr_ann");
    await store.attentionFor(["s"]);
    await store.attentionFor(["s"], "usr_ann");
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    await store.close();
  }
  const db = new DatabaseSync(path);
  try {
    const plans = [...used].filter((sql) => /\bevents e\b/.test(sql))
      .map((sql) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((row) => row.detail));
    assert.equal(plans.length, 3);
    for (const plan of plans) {
      const messages = plan.filter((line) => /^(SCAN|SEARCH) e\b/.test(line));
      assert.ok(messages.length > 0, plan.join("; "));
      for (const line of messages) assert.match(line, /^SEARCH e USING .*\(session_id=\? AND .*seq>\?\)$/, plan.join("; "));
    }
  } finally { db.close(); }
});

test("drafts and pins are stored per person and only once chosen", async () => {
  const store = tmpStore();
  try {
    await store.upsertProjection(proj("s"));
    assert.deepEqual(store.personStates(["s"], "usr_ann"), {});
    await store.savePersonDraft("s", "usr_ann", "Ann's idea", 10);
    await store.setPersonPin("s", "usr_bea", { position: 4 });
    assert.deepEqual(store.personStates(["s"], "usr_ann"), { s: { draft: "Ann's idea", draftUpdatedAt: 10 } });
    assert.deepEqual(store.personStates(["s"], "usr_bea"), { s: { pinned: { position: 4 } } });

    // A clear keeps its stamp (the ordering witness); an unpin is recorded.
    await store.savePersonDraft("s", "usr_ann", "", 11);
    await store.setPersonPin("s", "usr_bea", null);
    assert.deepEqual(store.personStates(["s"], "usr_ann"), { s: { draftUpdatedAt: 11 } });
    assert.deepEqual(store.personStates(["s"], "usr_bea"), { s: { pinned: null } });

    await store.deleteSession("s");
    assert.deepEqual(store.personStates(["s"], "usr_ann"), {});
  } finally { await store.close(); }
});

test("anyone's pin is visible to cleanup that decides for a whole Space", async () => {
  const store = tmpStore();
  try {
    await store.upsertProjection(proj("pinned"));
    await store.upsertProjection(proj("unpinned"));
    assert.deepEqual([...store.pinnedSessionIds(["pinned", "unpinned"])], []);
    await store.setPersonPin("pinned", "usr_bea", { position: 2 });
    // An explicit unpin is a choice, not a pin.
    await store.setPersonPin("unpinned", "usr_ann", { position: 0 });
    await store.setPersonPin("unpinned", "usr_ann", null);
    assert.deepEqual([...store.pinnedSessionIds(["pinned", "unpinned"])], ["pinned"]);
    assert.deepEqual([...store.pinnedSessionIds([])], []);
  } finally { await store.close(); }
});

test("mention and mute state is per person, monotonic, and released with the session", async () => {
  const store = tmpStore();
  try {
    await store.upsertProjection(proj("s"));
    assert.deepEqual(store.personStates(["s"], "usr_bea"), {});
    await store.setPersonMentionSeq("s", "usr_bea", 5);
    // A slower retry can never move the mention cursor backwards.
    await store.setPersonMentionSeq("s", "usr_bea", 3);
    await store.setPersonMute("s", "usr_bea", true);
    assert.deepEqual(store.personStates(["s"], "usr_bea"), { s: { lastMentionSeq: 5, muted: true } });
    await store.setPersonMute("s", "usr_bea", false);
    assert.deepEqual(store.personStates(["s"], "usr_bea"), { s: { lastMentionSeq: 5, muted: false } });
    await store.setPersonReadCursor("s", "usr_bea", 5);
    assert.deepEqual(store.personStates(["s"], "usr_bea").s?.readSeq, 5);
    await store.deleteSession("s");
    assert.deepEqual(store.personStates(["s"], "usr_bea"), {});
  } finally { await store.close(); }
});

test("the pinned catalog filter returns each person's pins, however old, past the recency page", async () => {
  const store = tmpStore();
  try {
    // Sixty newer chats push the two pinned ones far past a 50-row page.
    await store.upsertProjection({ ...proj("own-pin"), updatedAt: 1 });
    await store.upsertProjection({ ...proj("legacy-pin"), updatedAt: 2, pinned: { position: 0 } });
    for (let i = 0; i < 60; i++) await store.upsertProjection({ ...proj(`new-${i}`), updatedAt: 100 + i });
    await store.setPersonPin("own-pin", "usr_ann", { position: 1 });
    await store.setPersonPin("legacy-pin", "usr_bea", null);

    const recent = await store.summaries!({ spaceId: "sp", projectId: "p", limit: 50 });
    assert.equal(recent.sessions.some((row) => row.id === "own-pin" || row.id === "legacy-pin"), false);

    const pinned = async (personId?: string) =>
      (await store.summaries!({ spaceId: "sp", projectId: "p", pinned: true, ...(personId ? { personId } : {}) }))
        .sessions.map((row) => row.id).sort();
    // Ann's own pin plus the shared pre-v21 pin she never changed.
    assert.deepEqual(await pinned("usr_ann"), ["legacy-pin", "own-pin"]);
    // Bea explicitly unpinned the shared one.
    assert.deepEqual(await pinned("usr_bea"), []);
    // Without a person only the shared pin counts.
    assert.deepEqual(await pinned(), ["legacy-pin"]);
  } finally { await store.close(); }
});

test("a queued message remembers who queued it; malformed authors are dropped", async () => {
  const store = tmpStore();
  try {
    await store.upsertProjection(proj("s"));
    const queued = await store.enqueue("s", "later", "queue", undefined, undefined, undefined, undefined, undefined,
      { userId: "usr_bea", name: "Bea", extra: "dropped" } as never);
    assert.deepEqual(queued.item.author, { userId: "usr_bea", name: "Bea" });
    const forged = await store.enqueue("s", "odd", "queue", undefined, undefined, undefined, undefined, undefined,
      { name: "no id" } as never);
    assert.equal(forged.item.author, undefined);
    assert.deepEqual((await store.queueList("s")).map((item) => item.author?.userId), ["usr_bea", undefined]);
  } finally { await store.close(); }
});

test("composer recall returns only the person's own prompts and older unauthored ones", async () => {
  const store = tmpStore();
  try {
    await store.upsertProjection(proj("s"));
    await store.append("s", "user/message", { text: "from before authorship" });
    await store.append("s", "user/message", { text: "Ann asks", author: { userId: "usr_ann" } });
    await store.append("s", "user/message", { text: "Bea asks", author: { userId: "usr_bea" } });
    const recall = async (personId?: string) =>
      (await store.listPromptHistory({ spaceId: "sp", limit: 20, ...(personId ? { personId } : {}) }))
        .map((entry) => entry.text);
    assert.deepEqual(await recall("usr_ann"), ["from before authorship", "Ann asks"]);
    assert.deepEqual(await recall("usr_bea"), ["from before authorship", "Bea asks"]);
    assert.deepEqual(await recall(), ["from before authorship", "Ann asks", "Bea asks"]);
  } finally { await store.close(); }
});

test("composer recall skips prompts from chats the reader cannot open", async () => {
  const store = tmpStore();
  try {
    await store.upsertProjection(proj("open"));
    await store.upsertProjection(proj("closed"));
    await store.append("open", "user/message", { text: "shared old prompt" });
    await store.append("closed", "user/message", { text: "private old prompt" });
    const checked: string[] = [];
    const entries = await store.listPromptHistory({
      spaceId: "sp",
      limit: 20,
      personId: "usr_ann",
      visible: (sessionId) => { checked.push(sessionId); return sessionId === "open"; },
    });
    assert.deepEqual(entries.map((entry) => entry.text), ["shared old prompt"]);
    assert.deepEqual(checked.sort(), ["closed", "open"], "each chat is checked once");
  } finally { await store.close(); }
});

test("the rail query returns every active chat and each project's newest truly unread ones", async () => {
  const store = tmpStore();
  try {
    const row = (id: string, projectId: string, updatedAt: number, extra: Partial<SessionProjection> = {}): SessionProjection =>
      ({ ...proj(id), projectId, updatedAt, ...extra });
    // A reply past the person's read cursor.
    const unread = async (id: string) => {
      const seen = await store.append(id, "assistant/message", { text: "seen" });
      await store.setPersonReadCursor(id, "usr_ann", seen.seq);
      await store.append(id, "assistant/message", { text: "new" });
    };
    // 12 unread chats in "a" (only the newest 10 are needed to show "9+"),
    // one working chat far older than all of them, and one chat that never had
    // a cursor: attentionOnly counts it, `unreadFor` does not.
    for (let i = 0; i < 12; i += 1) {
      await store.upsertProjection(row(`a${i}`, "a", 100 + i));
      await unread(`a${i}`);
    }
    await store.upsertProjection(row("busy", "b", 1, { status: "working" }));
    await store.upsertProjection(row("nocursor", "b", 50));
    await store.append("nocursor", "assistant/message", { text: "x" });
    await store.upsertProjection(row("sub", "b", 60, { parentId: "nocursor" }));
    await unread("sub");
    await store.upsertProjection(row("quiet", "b", 70));
    await unread("quiet");
    await store.setPersonMute("quiet", "usr_ann", true);
    await store.upsertProjection(row("read", "b", 80));
    const last = await store.append("read", "assistant/message", { text: "x" });
    await store.setPersonReadCursor("read", "usr_ann", last.seq);

    const rail = async (personId: string) =>
      (await store.summaries!({ spaceId: "sp", railStatus: true, archived: false, limit: 1000, personId })).sessions.map((r) => r.id).sort();
    const ann = await rail("usr_ann");
    assert.deepEqual(ann.filter((id) => id.startsWith("a")), Array.from({ length: 10 }, (_, i) => `a${i + 2}`).sort(),
      "the ten newest unread chats of a project");
    for (const id of ["busy"]) assert.ok(ann.includes(id), "a working chat is returned however old");
    for (const id of ["nocursor", "sub", "quiet", "read"]) assert.equal(ann.includes(id), false, `${id} is not an unread result`);
    // Someone with no cursor anywhere has nothing unread, only the working chat.
    assert.deepEqual(await rail("usr_bea"), ["busy"]);
  } finally { await store.close(); }
});

test("draft pills are stored beside the text, per person, and a clear drops them", async () => {
  const store = tmpStore();
  try {
    await store.upsertProjection(proj("s"));
    const pill = { id: "a1", name: "photo.png", mime: "image/png", size: 5, kind: "image" as const, path: "_inbox/photo.png" };
    await store.savePersonDraft("s", "usr_ann", "look", 10, [pill]);
    assert.deepEqual(store.personStates(["s"], "usr_ann"), { s: { draft: "look", draftUpdatedAt: 10, draftAttachments: [pill] } });
    assert.deepEqual(store.personStates(["s"], "usr_bea"), {});
    // Pills only (no text) still round-trip.
    await store.savePersonDraft("s", "usr_ann", "", 11, [pill]);
    assert.deepEqual(store.personStates(["s"], "usr_ann").s?.draftAttachments, [pill]);
    // Default and [] both clear them; no empty array is reported.
    await store.savePersonDraft("s", "usr_ann", "look", 12, []);
    assert.equal("draftAttachments" in store.personStates(["s"], "usr_ann").s!, false);
    await store.savePersonDraft("s", "usr_ann", "x", 13, [pill]);
    await store.savePersonDraft("s", "usr_ann", "x", 14);
    assert.equal(store.personStates(["s"], "usr_ann").s?.draftAttachments, undefined);
  } finally { await store.close(); }
});

test("session_person_state has the draft_attachments column (v26)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-person-"));
  const store = createStore(join(dir, "s.db"));
  await store.close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "s.db"));
  try {
    const cols = (db.prepare("PRAGMA table_info(session_person_state)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("draft_attachments"));
  } finally { db.close(); }
});

test("a person archives a chat for themselves alone (v27), and only a real change reports one", async () => {
  const store = tmpStore();
  try {
    await store.upsertProjection(proj("shared"));
    await store.upsertProjection(proj("other"));
    assert.equal(await store.setPersonArchived("shared", "usr_bea", null), false, "restoring what was never archived writes nothing");
    assert.deepEqual(store.personStates(["shared"], "usr_bea"), {});
    assert.equal(await store.setPersonArchived("shared", "usr_bea", 1234), true);
    assert.equal(await store.setPersonArchived("shared", "usr_bea", 5678), false, "already archived");
    assert.deepEqual(store.personStates(["shared"], "usr_bea"), { shared: { archivedAt: 1234 } });
    assert.deepEqual(store.personStates(["shared"], "usr_ann"), {});
    await assert.rejects(store.setPersonArchived("shared", "usr_bea", 0), /invalid archive owner/);

    // The chat's own status never changes; each reader's archive filter does.
    assert.equal((await store.projection("shared"))?.status, "idle");
    const archived = async (personId: string | undefined, value: boolean) =>
      (await store.summaries!({ spaceId: "sp", archived: value, ...(personId ? { personId } : {}) })).sessions.map((row) => row.id).sort();
    assert.deepEqual(await archived("usr_bea", true), ["shared"]);
    assert.deepEqual(await archived("usr_bea", false), ["other"]);
    assert.deepEqual(await archived("usr_ann", true), []);
    assert.deepEqual(await archived("usr_ann", false), ["other", "shared"]);
    assert.deepEqual(await archived(undefined, true), [], "without a reader only the chat's own status counts");

    assert.equal(await store.setPersonArchived("shared", "usr_bea", null), true);
    assert.equal(store.personStates(["shared"], "usr_bea").shared?.archivedAt, undefined);
    assert.deepEqual(await archived("usr_bea", false), ["other", "shared"]);
  } finally { await store.close(); }
});

test("what asks for attention leaves out a chat the reader archived for themselves", async () => {
  const store = tmpStore();
  try {
    for (const id of ["kept", "put-away"]) {
      await store.upsertProjection({ ...proj(id), status: "working" });
      const seen = await store.append(id, "assistant/message", { text: "seen" });
      await store.setPersonReadCursor(id, "usr_ann", seen.seq);
      await store.append(id, "assistant/message", { text: "new" });
    }
    await store.setPersonArchived("put-away", "usr_ann", 99);
    const ids = async (query: { attentionOnly?: true; railStatus?: true }, personId: string) =>
      (await store.summaries!({ spaceId: "sp", limit: 100, personId, ...query })).sessions.map((row) => row.id).sort();
    assert.deepEqual(await ids({ attentionOnly: true }, "usr_ann"), ["kept"]);
    assert.deepEqual(await ids({ railStatus: true }, "usr_ann"), ["kept"]);
    // Bea still sees both working chats.
    assert.deepEqual(await ids({ railStatus: true }, "usr_bea"), ["kept", "put-away"]);
  } finally { await store.close(); }
});

test("session_person_state has the archived_at column (v27)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-person-"));
  const store = createStore(join(dir, "s.db"));
  await store.close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "s.db"));
  try {
    const cols = (db.prepare("PRAGMA table_info(session_person_state)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("archived_at"));
  } finally { db.close(); }
});
