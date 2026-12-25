// Chat rows are kept parsed between reads. A read must still return exactly
// what is committed, and only to the Space it belongs to.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionProjection } from "@polyth/contracts";
import { createStore } from "../src/index.ts";
import { createProjectionRows } from "../src/projectionRows.ts";

const freshPath = () => join(mkdtempSync(join(tmpdir(), "polyth-rows-")), "s.db");

const proj = (id: string, over: Partial<SessionProjection> = {}): SessionProjection => ({
  id, projectId: "p", spaceId: "sp", title: id, status: "idle", createdAt: 1, updatedAt: 1,
  model: { providerID: "acme", modelID: "one" }, ...over,
});

const titles = (rows: readonly SessionProjection[]) => rows.map((row) => row.title);

test("a list parses a chat again only after that chat changed", async () => {
  const store = createStore(freshPath());
  try {
    await store.upsertProjection(proj("a"));
    await store.upsertProjection(proj("b"));
    const [a, b] = await store.projections("p");
    const [sameA, sameB] = await store.projections("p");
    assert.equal(sameA!.model, a!.model, "the parsed row is the one from before");
    assert.equal(sameB!.model, b!.model);

    await store.upsertProjection(proj("b", { title: "renamed" }));
    const [keptA, newB] = await store.projections("p");
    assert.equal(keptA!.model, a!.model);
    assert.equal(newB!.title, "renamed");
    assert.notEqual(newB!.model, b!.model);
  } finally { await store.close(); }
});

test("a list sees every committed change, also one another connection made", async () => {
  const path = freshPath();
  const store = createStore(path);
  const other = new DatabaseSync(path);
  const rewrite = (row: SessionProjection) =>
    other.prepare("UPDATE projections SET data = ? WHERE session_id = ?").run(JSON.stringify(row), row.id);
  try {
    await store.upsertProjection(proj("a"));
    assert.deepEqual(titles(await store.projections()), ["a"]);
    await store.upsertProjection(proj("b"));
    assert.deepEqual(titles(await store.projections()), ["a", "b"]);

    rewrite(proj("a", { title: "elsewhere" }));
    assert.deepEqual(titles(await store.projections()), ["elsewhere", "b"]);
    other.exec("BEGIN; UPDATE projections SET data = json_set(data, '$.title', 'undone')");
    assert.deepEqual(titles(await store.projections()), ["elsewhere", "b"], "not committed yet");
    other.exec("ROLLBACK");
    assert.deepEqual(titles(await store.projections()), ["elsewhere", "b"]);

    rewrite(proj("a", { spaceId: "moved" }));
    assert.deepEqual(titles(await store.projections("p", { spaceId: "sp" })), ["b"]);
    assert.deepEqual(titles(await store.projections("p", { spaceId: "moved" })), ["a"]);

    await store.deleteSession("b");
    assert.deepEqual(titles(await store.projections()), ["a"]);
  } finally { other.close(); await store.close(); }
});

test("a project and a Space get their own chats only", async () => {
  const store = createStore(freshPath());
  try {
    await store.upsertProjection(proj("ours"));
    await store.upsertProjection(proj("ours-elsewhere", { projectId: "q" }));
    await store.upsertProjection(proj("theirs", { spaceId: "other" }));
    const { spaceId: _none, ...unowned } = proj("unowned");
    await store.upsertProjection(unowned);
    assert.deepEqual(titles(await store.projections("p", { spaceId: "sp" })), ["ours"]);
    assert.deepEqual(titles(await store.projections(undefined, { spaceId: "sp" })), ["ours", "ours-elsewhere"]);
    assert.deepEqual(titles(await store.projections("p")), ["ours", "theirs", "unowned"]);
    assert.deepEqual(await store.projections("p", { spaceId: "" }), []);
    assert.deepEqual(await store.projections("nobody"), []);
  } finally { await store.close(); }
});

test("a caller's changes to a listed chat stay its own", async () => {
  const store = createStore(freshPath());
  try {
    await store.upsertProjection(proj("a"));
    const [mine] = await store.projections();
    mine!.title = "only here";
    assert.throws(() => { mine!.model!.modelID = "two"; }, TypeError, "nested values are shared, so frozen");
    assert.deepEqual(await store.projections(), [proj("a")]);
  } finally { await store.close(); }
});

test("rows read inside a transaction are not kept: it may be rolled back", () => {
  const stored = (title: string) => [{ id: "a", data: JSON.stringify(proj("a", { title })) }];
  let table = stored("uncommitted");
  let open = true;
  const rows = createProjectionRows({ inTransaction: () => open, revision: () => "1", read: () => table });
  assert.deepEqual(titles(rows.all()), ["uncommitted"]);
  assert.equal(rows.current(), undefined);
  // Rolled back: the revision is the one from before the transaction as well.
  open = false;
  table = stored("committed");
  assert.equal(rows.current(), undefined);
  assert.deepEqual(titles(rows.all()), ["committed"]);
  assert.deepEqual(titles(rows.current()!), ["committed"]);
  open = true;
  table = stored("uncommitted");
  assert.deepEqual(titles(rows.all()), ["uncommitted"]);
  assert.equal(rows.current(), undefined);
  open = false;
  assert.deepEqual(titles(rows.all()), ["committed"]);
});
