// "What was said": shown-text paging, search and days over a set of chats.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SaidCursor, SessionProjection } from "@polyth/contracts";
import { createStore } from "../src/index.ts";
import { conversationMessages, isAside } from "../src/conversationText.ts";
import { closestWords } from "../src/searchText.ts";

const freshPath = () => join(mkdtempSync(join(tmpdir(), "polyth-said-")), "s.db");
const proj = (over: Partial<SessionProjection> & { id: string }): SessionProjection => ({
  projectId: "p1",
  spaceId: "space-a",
  title: over.id,
  status: "idle",
  createdAt: 1,
  updatedAt: 1,
  ...over,
});
const setTime = (path: string, sessionId: string, seq: number, time: number): void => {
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE events SET time = ? WHERE session_id = ? AND seq = ?").run(time, sessionId, seq);
  } finally { db.close(); }
};

test("Bug A: searchMessages ignores the model text hidden behind displayText", async () => {
  const store = createStore(freshPath());
  try {
    await store.upsertProjection(proj({ id: "s1" }));
    await store.append("s1", "user/message", {
      text: '<coach-state>{"secret":"cucumber"}</coach-state>\nI ate soup',
      displayText: "I ate soup",
    });
    assert.deepEqual(await store.searchMessages({ q: "cucumber", spaceId: "space-a" }), []);
    const hits = await store.searchMessages({ q: "soup", spaceId: "space-a" });
    assert.equal(hits.length, 1);
    assert.equal(JSON.stringify(hits[0]!.snippet).includes("coach-state"), false);
  } finally {
    await store.close();
  }
});

test("Bug B: conversationMessages reads the shown text", () => {
  const events = [{
    id: "e1", sessionId: "s1", seq: 1, time: 1, type: "user/message", v: 1 as const,
    data: {
      text: '<coach-state>{"secret":"cucumber"}</coach-state>\nI ate soup',
      displayText: "I ate soup",
    },
  }];
  const messages = conversationMessages(events);
  assert.deepEqual(messages.map((message) => message.text), ["I ate soup"]);
  const empty = [{
    id: "e2", sessionId: "s1", seq: 2, time: 2, type: "user/message", v: 1 as const,
    data: { text: "model only", displayText: "" },
  }];
  assert.deepEqual(conversationMessages(empty), []);
});

test("said merges chats by time without duplicates, pages with a cursor and honors the time range", async () => {
  const path = freshPath();
  const store = createStore(path);
  try {
    for (const id of ["s1", "s2", "s3", "foreign"]) {
      await store.upsertProjection(proj({ id, ...(id === "foreign" ? { spaceId: "space-b" } : {}) }));
    }
    const a1 = await store.append("s1", "user/message", { text: "s1-1" });
    const a2 = await store.append("s1", "assistant/message", { partId: "a2", text: "s1-2" });
    const b1 = await store.append("s2", "user/message", { text: "s2-1" });
    const b2 = await store.append("s2", "user/message", { text: "s2-2" });
    const c1 = await store.append("s3", "assistant/message", { partId: "c1", text: "s3-1" });
    const c2 = await store.append("s3", "user/message", { text: "s3-2" });
    await store.append("foreign", "user/message", { text: "foreign-1" });
    setTime(path, "s1", a1.seq, 100);
    setTime(path, "s1", a2.seq, 300);
    setTime(path, "s2", b1.seq, 100);
    setTime(path, "s2", b2.seq, 200);
    setTime(path, "s3", c1.seq, 100);
    setTime(path, "s3", c2.seq, 300);

    const seen: string[] = [];
    let before: SaidCursor | undefined;
    let pages = 0;
    do {
      const page = await store.said({
        spaceId: "space-a", sessionIds: ["s1", "s2", "s3", "foreign"], limit: 2,
        ...(before ? { before } : {}),
      });
      if (pages === 0) {
        assert.deepEqual(page.messages.map((m) => m.text), ["s1-2", "s3-2"]);
        assert.deepEqual(page.before, { time: 300, sessionId: "s1", seq: a2.seq });
      }
      seen.push(...page.messages.map((m) => m.text));
      before = page.before ?? undefined;
      pages += 1;
    } while (before && pages < 5);
    assert.equal(pages, 3);
    assert.deepEqual(seen, ["s1-2", "s3-2", "s3-1", "s2-2", "s1-1", "s2-1"]);
    assert.equal(new Set(seen).size, seen.length);

    const ranged = await store.said({ spaceId: "space-a", sessionIds: ["s1", "s2", "s3"], from: 100, to: 300 });
    assert.deepEqual(ranged.messages.map((m) => m.text).sort(), ["s1-1", "s2-1", "s2-2", "s3-1"]);
    const onlyForeign = await store.said({ spaceId: "space-a", sessionIds: ["foreign"] });
    assert.deepEqual(onlyForeign, { messages: [], before: null });
  } finally {
    await store.close();
  }
});

test("said shows displayText and attachments, hides internal and rewound text, and marks asides", async () => {
  const path = freshPath();
  const store = createStore(path);
  try {
    await store.upsertProjection(proj({ id: "s1" }));
    const shown = await store.append("s1", "user/message", {
      text: '<coach-state>{"secret":"cucumber"}</coach-state>\nI ate soup',
      displayText: "I ate soup",
      attachments: [{ id: "a1", name: "trace.log", mime: "text/plain", size: 4, kind: "file", path: "trace.log" }],
    });
    await store.append("s1", "user/message", { text: "hidden", hiddenUserMessage: true });
    await store.append("s1", "user/message", { text: "resume", autoResume: true });
    await store.append("s1", "user/message", { text: "conflict", githubConflictResolution: true });
    await store.append("s1", "user/message", { text: "model only", displayText: "" });
    await store.append("s1", "user/message", {
      text: "<polyth-runtime-epoch-recovery>internal</polyth-runtime-epoch-recovery>\nvisible words",
    });
    await store.append("s1", "assistant/message", { partId: "as-1", text: "Let me look first" });
    await store.append("s1", "assistant/message", { partId: "as-2", text: "Here is the answer." });
    await store.append("s1", "user/message", { text: "next question" });
    await store.append("s1", "assistant/message", { partId: "as-3", text: "Paragraph one\n\nParagraph two" });
    await store.append("s1", "assistant/message", { partId: "as-4", text: "Last answer." });
    const cut = await store.append("s1", "user/message", { text: "rewound words" });
    const marker = await store.append("s1", "session/rewound", { atSeq: cut.seq });
    await store.append("s1", "assistant/message", { partId: "as-5", text: "hidden late answer" });
    await store.append("s1", "session/rewind-cleared", { rewindSeq: marker.seq, replaced: true });

    const page = await store.said({ spaceId: "space-a", sessionIds: ["s1"] });
    const texts = page.messages.map((m) => m.text);
    assert.equal(texts.includes("hidden"), false);
    assert.equal(texts.includes("resume"), false);
    assert.equal(texts.includes("conflict"), false);
    assert.equal(texts.includes("model only"), false);
    assert.equal(texts.includes("rewound words"), false);
    assert.equal(texts.includes("hidden late answer"), false);
    assert.equal(texts.some((text) => text.includes("internal")), false);
    const soup = page.messages.find((m) => m.text === "I ate soup")!;
    assert.equal(soup.id, shown.id);
    assert.equal(soup.clientOperationId, undefined);
    assert.equal(soup.attachments?.[0]?.name, "trace.log");
    assert.ok(page.messages.some((m) => m.text === "visible words"));
    const aside = page.messages.find((m) => m.id === "as-1")!;
    assert.equal(aside.aside, true);
    assert.equal(page.messages.find((m) => m.id === "as-2")?.aside, undefined);
    assert.equal(page.messages.find((m) => m.id === "as-3")?.aside, undefined);
    assert.equal(page.messages.find((m) => m.id === "as-4")?.aside, undefined);
    assert.ok(page.messages.indexOf(page.messages.find((m) => m.text === "I ate soup")!) > -1);
  } finally {
    await store.close();
  }
});

test("said names the browser's own id of a submission, sent at once or from the queue", async () => {
  const store = createStore(freshPath());
  try {
    await store.upsertProjection(proj({ id: "s1" }));
    await store.append("s1", "user/message", { text: "from another device" });
    await store.prepareOperation({
      sessionId: "s1", mutationKind: "turn-submit", clientOperationId: "send-1",
      intentEvent: { type: "user/message", data: { text: "<state/>\nsent at once", displayText: "sent at once" } },
    });
    await store.append("s1", "user/message", { text: "sent while busy", queueId: "send-2" });
    const { messages } = await store.said({ spaceId: "space-a", sessionIds: ["s1"] });
    assert.deepEqual(messages.map((message) => [message.text, message.clientOperationId]), [
      ["from another device", undefined], ["sent at once", "send-1"], ["sent while busy", "send-2"],
    ]);
  } finally {
    await store.close();
  }
});

test("an aside is one short paragraph its writer followed with more", () => {
  assert.equal(isAside("Let me look first", "assistant"), true);
  assert.equal(isAside("Let me look first", "user"), false);
  assert.equal(isAside("Let me look first", undefined), false);
  assert.equal(isAside("One.\n\nTwo.", "assistant"), false);
  assert.equal(isAside("x".repeat(241), "assistant"), false);
  assert.equal(isAside("  ", "assistant"), false);
});

test("saidDays groups by Europe/Kyiv days across midnight and the DST change", async () => {
  const path = freshPath();
  const store = createStore(path);
  try {
    await store.upsertProjection(proj({ id: "s1" }));
    const d4 = await store.append("s1", "user/message", { text: "late evening" });
    const d1 = await store.append("s1", "user/message", { text: "# Hello **world**\nline" });
    const d2 = await store.append("s1", "assistant/message", { partId: "p", text: "reply" });
    const d3 = await store.append("s1", "user/message", { text: "after midnight" });
    setTime(path, "s1", d4.seq, Date.UTC(2024, 2, 30, 21, 30)); // 2024-03-30 23:30 Kyiv
    setTime(path, "s1", d1.seq, Date.UTC(2024, 2, 30, 22, 30)); // 2024-03-31 00:30 Kyiv
    setTime(path, "s1", d2.seq, Date.UTC(2024, 2, 31, 0, 30));  // 2024-03-31 03:30 Kyiv after jump
    setTime(path, "s1", d3.seq, Date.UTC(2024, 2, 31, 21, 30)); // 2024-04-01 00:30 Kyiv (UTC+3)
    const days = await store.saidDays({ spaceId: "space-a", sessionIds: ["s1"], timeZone: "Europe/Kyiv" });
    assert.deepEqual(days, [
      { day: "2024-03-30", from: Date.UTC(2024, 2, 30, 21, 30), to: Date.UTC(2024, 2, 30, 21, 30), user: 1, assistant: 0, gist: "late evening" },
      { day: "2024-03-31", from: Date.UTC(2024, 2, 30, 22, 30), to: Date.UTC(2024, 2, 31, 0, 30), user: 1, assistant: 1, gist: "Hello world line" },
      { day: "2024-04-01", from: Date.UTC(2024, 2, 31, 21, 30), to: Date.UTC(2024, 2, 31, 21, 30), user: 1, assistant: 0, gist: "after midnight" },
    ]);
    const ranged = await store.saidDays({
      spaceId: "space-a", sessionIds: ["s1"], timeZone: "Europe/Kyiv",
      from: Date.UTC(2024, 2, 30, 22, 30), to: Date.UTC(2024, 2, 31, 21, 30),
    });
    assert.deepEqual(ranged.map((day) => day.day), ["2024-03-31"]);
    assert.deepEqual(await store.saidDays({ spaceId: "space-a", sessionIds: ["s1"], timeZone: "Europe/Kyiv", from: 1, to: 2 }), []);
  } finally {
    await store.close();
  }
});

test("said rejects invalid input", async () => {
  const store = createStore(freshPath());
  try {
    await store.upsertProjection(proj({ id: "s1" }));
    const bad = async (run: Promise<unknown>) => assert.rejects(run, { code: "invalid-input" });
    await bad(store.said({ spaceId: "space-a", sessionIds: [] }));
    await bad(store.said({ spaceId: "space-a", sessionIds: Array.from({ length: 401 }, (_, i) => `s${i}`) }));
    await bad(store.said({ spaceId: "space-a", sessionIds: ["s1"], limit: 0 }));
    await bad(store.said({ spaceId: "space-a", sessionIds: ["s1"], limit: 501 }));
    await bad(store.said({ spaceId: "space-a", sessionIds: ["s1"], before: { time: 1, sessionId: "s1", seq: 0 } }));
    await bad(store.saidDays({ spaceId: "space-a", sessionIds: ["s1"], timeZone: "Not/AZone" }));
    await bad(store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q: "x", role: "tool" as never }));
  } finally {
    await store.close();
  }
});

test("searchSaid finds Ukrainian inflections, quoted phrases, exact totals, paging and role filters", async () => {
  const path = freshPath();
  const store = createStore(path);
  try {
    await store.upsertProjection(proj({ id: "s1" }));
    await store.upsertProjection(proj({ id: "s2" }));
    const inflected = await store.append("s1", "user/message", { text: "Ранкова пробіжка в парку" });
    await store.append("s1", "user/message", { text: "we deploy the server then roll back" });
    await store.append("s1", "user/message", { text: "we deploy server quickly" });
    const needles = [];
    for (let i = 0; i < 5; i += 1) {
      needles.push(await store.append("s2", i % 2 === 0 ? "user/message" : "assistant/message", {
        ...(i % 2 === 0 ? {} : { partId: `p${i}` }),
        text: `needle ${i}`,
      }));
    }
    for (let i = 0; i < 5; i += 1) setTime(path, "s2", needles[i]!.seq, 1000 + i);
    await store.append("s2", "person/message", { text: "needle from a person" });

    const uk = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q: "пробіжку" });
    assert.equal(uk.total, 1);
    assert.equal(uk.hits[0]?.id, inflected.id);
    assert.match(uk.hits[0]!.snippet, /пробіжка/);
    assert.deepEqual(uk.hits[0]?.ranges.map(([a, b]) => uk.hits[0]!.snippet.slice(a, b)), ["пробіжка"]);

    const phrase = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q: '"deploy the server"' });
    assert.equal(phrase.total, 1);
    assert.match(phrase.hits[0]!.snippet, /deploy the server/);

    const first = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s2"], q: "needle", limit: 2 });
    assert.equal(first.total, 6);
    assert.deepEqual(first.hits.map((h) => h.snippet), ["needle from a person", "needle 4"]);
    assert.ok(first.before);
    const second = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s2"], q: "needle", limit: 2, before: first.before! });
    assert.equal(second.total, 6);
    assert.deepEqual(second.hits.map((h) => h.snippet), ["needle 3", "needle 2"]);
    assert.ok(second.before);
    const third = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s2"], q: "needle", limit: 2, before: second.before! });
    assert.deepEqual(third.hits.map((h) => h.snippet), ["needle 1", "needle 0"]);
    assert.equal(third.before, null);

    const users = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s2"], q: "needle", role: "user" });
    assert.equal(users.total, 4);
    assert.ok(users.hits.every((hit) => hit.role === "user"));
    const assistants = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s2"], q: "needle", role: "assistant" });
    assert.equal(assistants.total, 2);
    assert.ok(assistants.hits.every((hit) => hit.role === "assistant"));
  } finally {
    await store.close();
  }
});

test("searchSaid ignores hidden model text and finds words inside longer words", async () => {
  const store = createStore(freshPath());
  try {
    await store.upsertProjection(proj({ id: "s1" }));
    await store.append("s1", "user/message", {
      text: '<coach-state>{"secret":"cucumber"}</coach-state>\nI ate soup',
      displayText: "I ate soup",
    });
    await store.append("s1", "user/message", { text: "hidden cucumber", hiddenUserMessage: true });
    assert.deepEqual(await store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q: "cucumber" }), {
      hits: [], total: 0, before: null,
    });
    const soup = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q: "soup" });
    assert.equal(soup.total, 1);
    assert.equal(soup.hits[0]!.snippet.includes("coach-state"), false);

    await store.append("s1", "assistant/message", { partId: "p", text: "Updated SessionSearch.tsx today" });
    const inside = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q: "search" });
    assert.equal(inside.total, 1);
    assert.match(inside.hits[0]!.snippet, /SessionSearch/);
  } finally {
    await store.close();
  }
});

test("searchSaid offers close words when nothing matches, and never corrects numbers", async () => {
  const store = createStore(freshPath());
  try {
    await store.upsertProjection(proj({ id: "s1" }));
    await store.append("s1", "user/message", { text: "Я порахував калорії на обід" });
    assert.deepEqual(closestWords(["Я порахував калорії на обід"], ["калоріі"], 3), ["калорії"]);
    const near = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q: "капорії" });
    assert.deepEqual(near.close, { words: ["калорії"] });
    assert.equal(near.total, 1);
    assert.ok(near.hits.length >= 1);
    const numeric = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q: "12345" });
    assert.deepEqual(numeric, { hits: [], total: 0, before: null });
    assert.equal((numeric as { close?: unknown }).close, undefined);
  } finally {
    await store.close();
  }
});

test("a misspelled word gives way to its nearest ones while the right words stay", async () => {
  const written = ["Праве коліно болить на сходах", "Ліве коліно в нормі", "Сон був добрий"];
  const store = createStore(freshPath());
  try {
    await store.upsertProjection(proj({ id: "s1" }));
    for (const text of written) await store.append("s1", "user/message", { text });
    const page = await store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q: "каліно сходах" });
    assert.deepEqual(page.close, { words: ["коліно"] });
    assert.equal(page.total, 1);
    assert.match(page.hits[0]!.snippet, /Праве коліно/);
    assert.equal(page.hits[0]!.ranges.length, 2);
    for (const q of ["велосипед сон", "велосипед"]) {
      assert.equal((await store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q })).total, 0, "nothing is near the first word");
    }
  } finally {
    await store.close();
  }
});

test("v27 displayText rows are reindexed by key and a second open changes nothing", async () => {
  const path = freshPath();
  const seed = createStore(path);
  await seed.upsertProjection(proj({ id: "s1" }));
  await seed.close();
  const raw = new DatabaseSync(path);
  raw.exec(`
    DROP TRIGGER trg_events_fts_insert;
    CREATE TRIGGER trg_events_fts_insert AFTER INSERT ON events
    WHEN NEW.type IN ('user/message', 'assistant/message', 'person/message')
      AND json_valid(NEW.data)
      AND json_type(NEW.data, '$.text') = 'text'
      AND json_extract(NEW.data, '$.hiddenUserMessage') IS NOT 1
      AND json_extract(NEW.data, '$.autoResume') IS NOT 1
      AND json_extract(NEW.data, '$.githubConflictResolution') IS NOT 1
    BEGIN
      INSERT INTO events_fts (text, session_id, seq, role)
      VALUES (json_extract(NEW.data, '$.text'), NEW.session_id, NEW.seq,
        CASE NEW.type WHEN 'assistant/message' THEN 'assistant' ELSE 'user' END);
      INSERT OR REPLACE INTO events_fts_keys (session_id, seq, fts_rowid)
      VALUES (NEW.session_id, NEW.seq, last_insert_rowid());
    END;
    UPDATE schema_meta SET value = '27' WHERE key = 'version';
  `);
  const insert = raw.prepare("INSERT INTO events (session_id, seq, id, time, type, data, ignorable, v) VALUES (?, ?, ?, ?, ?, ?, 0, 1)");
  insert.run("s1", 1, "e1", 10, "user/message", JSON.stringify({ text: "oldmodel cucumber", displayText: "shown soup" }));
  insert.run("s1", 2, "e2", 11, "user/message", JSON.stringify({ text: "emptymodel words", displayText: "" }));
  insert.run("s1", 3, "e3", 12, "user/message", JSON.stringify({ text: "plain ancient words" }));
  insert.run("s1", 4, "e4", 13, "assistant/message", JSON.stringify({ partId: "p", text: "assistant untouched" }));
  raw.close();

  const store = createStore(path);
  assert.deepEqual((await store.searchMessages({ q: "cucumber", spaceId: "space-a" })).map((h) => h.sessionId), []);
  assert.deepEqual((await store.searchMessages({ q: "soup", spaceId: "space-a" })).map((h) => h.sessionId), ["s1"]);
  assert.deepEqual((await store.searchMessages({ q: "emptymodel", spaceId: "space-a" })).map((h) => h.sessionId), []);
  assert.deepEqual((await store.searchMessages({ q: "ancient", spaceId: "space-a" })).map((h) => h.sessionId), ["s1"]);
  assert.deepEqual((await store.searchMessages({ q: "untouched", spaceId: "space-a" })).map((h) => h.sessionId), ["s1"]);
  await store.close();

  const snapshot = new DatabaseSync(path);
  const beforeRows = snapshot.prepare("SELECT text, session_id, seq, role FROM events_fts ORDER BY session_id, seq").all();
  const beforeKeys = snapshot.prepare("SELECT session_id, seq, fts_rowid FROM events_fts_keys ORDER BY session_id, seq").all();
  snapshot.close();
  const second = createStore(path);
  await second.close();
  const after = new DatabaseSync(path);
  assert.deepEqual(after.prepare("SELECT text, session_id, seq, role FROM events_fts ORDER BY session_id, seq").all(), beforeRows);
  assert.deepEqual(after.prepare("SELECT session_id, seq, fts_rowid FROM events_fts_keys ORDER BY session_id, seq").all(), beforeKeys);
  after.close();
});

test("reading, searching and counting days never walk the whole events table", async () => {
  const path = freshPath();
  const store = createStore(path);
  await store.upsertProjection(proj({ id: "s1" }));
  await store.append("s1", "user/message", { text: "plan needle" });
  await store.append("s1", "assistant/message", { partId: "p", text: "plan answer" });
  const used = new Set<string>();
  const { prepare } = DatabaseSync.prototype;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    used.add(sql);
    return prepare.call(this, sql);
  };
  try {
    await store.said({ spaceId: "space-a", sessionIds: ["s1"] });
    await store.searchSaid({ spaceId: "space-a", sessionIds: ["s1"], q: "needle" });
    await store.saidDays({ spaceId: "space-a", sessionIds: ["s1"], timeZone: "UTC" });
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }
  await store.close();
  const db = new DatabaseSync(path);
  try {
    const plans = [...used].filter((sql) => /\bevents(_fts_keys)?\b/.test(sql))
      .map((sql) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((row) => row.detail));
    assert.ok(plans.length >= 3, `${plans.length} queries were seen`);
    for (const plan of plans) {
      assert.ok(plan.every((line) => !line.startsWith("SCAN")), plan.join("; "));
      // Ordered by an index, not by sorting what was found.
      assert.ok(plan.every((line) => !line.includes("TEMP B-TREE")), plan.join("; "));
    }
  } finally {
    db.close();
  }
});
