import assert from "node:assert/strict";
import { test } from "node:test";

import type { SessionProjection, SessionSummaryPage, SessionSummaryQuery } from "@polyth/contracts";
import { CONTAINER_CHECK_PAGES, createContainerPager } from "../src/sessionContainerPages.ts";

const row = (id: string, updatedAt: number) => ({ id, updatedAt }) as SessionProjection;

/** A folder of `ids`, newest first, served in pages of `size`. */
function folder(ids: string[], size = 2) {
  const reads: SessionSummaryQuery[] = [];
  const rows = ids.map((id, index) => row(id, 1000 - index));
  const read = async (query: SessionSummaryQuery): Promise<SessionSummaryPage> => {
    reads.push(query);
    const start = query.cursor ? rows.findIndex((candidate) => candidate.id === query.cursor!.id) + 1 : 0;
    const page = rows.slice(start, start + size);
    const complete = start + size >= rows.length;
    const last = page.at(-1);
    return { sessions: page, complete, revision: 7, ...(!complete && last ? { next: { updatedAt: last.updatedAt, id: last.id } } : {}) };
  };
  return { read, reads };
}

function harness(ids: string[], shownIds: string[], size = 2) {
  const source = folder(ids, size);
  const shown = new Set(shownIds);
  const published: string[] = [];
  let changes = 0;
  const pager = createContainerPager(
    source.read,
    { projectId: "p", folderId: "f", archived: false, revision: 3 },
    (rows) => { for (const candidate of rows) { published.push(candidate.id); shown.add(candidate.id); } },
    () => (id) => shown.has(id),
    () => { changes++; },
  );
  return { pager, reads: source.reads, published, changes: () => changes };
}

test("a folder whose chats are all shown offers nothing, walking past shown pages", async () => {
  const { pager, reads } = harness(["a", "b", "c"], ["a", "b", "c"]);
  await pager.run(false);
  assert.deepEqual(pager.state(), { hidden: false, busy: false });
  assert.equal(reads.length, 2);
  // The container narrows the list's query; the walk ignores its revision.
  assert.equal(reads[0]?.folderId, "f");
  assert.equal(reads[0]?.revision, undefined);
  assert.deepEqual(reads[1]?.cursor, { updatedAt: 999, id: "b" });
});

test("a hidden chat offers Show older, which loads that page and checks on", async () => {
  const { pager, reads, published, changes } = harness(["a", "b", "c", "d", "e"], ["a", "b"]);
  await pager.run(false);
  assert.deepEqual(pager.state(), { hidden: true, busy: false });
  assert.equal(changes(), 1);
  // The check stopped on the page holding the hidden chat; the load reads it.
  await pager.run(true);
  assert.deepEqual(published, ["c", "d"]);
  assert.deepEqual(pager.state(), { hidden: true, busy: false });
  await pager.run(true);
  assert.deepEqual(published, ["c", "d", "e"]);
  assert.deepEqual(pager.state(), { hidden: false, busy: false });
  assert.ok(reads.every((query) => query.revision === undefined));
});

test("a long run of shown pages stops the walk and offers the rest", async () => {
  const ids = Array.from({ length: (CONTAINER_CHECK_PAGES + 1) * 2 }, (_, index) => `s${index}`);
  const { pager, reads } = harness(ids, ids);
  await pager.run(false);
  assert.equal(reads.length, CONTAINER_CHECK_PAGES);
  assert.deepEqual(pager.state(), { hidden: true, busy: false });
});

test("a failed check withdraws the offer; a failed load rejects and keeps it", async () => {
  let fail = false;
  const source = folder(["a", "b", "c"]);
  const pager = createContainerPager(
    async (query) => { if (fail) throw new Error("offline"); return source.read(query); },
    { folderId: "f" },
    () => {},
    () => (id) => id === "a",
    () => {},
  );
  await pager.run(false);
  assert.equal(pager.state().hidden, true);
  fail = true;
  await assert.rejects(pager.run(true), /offline/);
  assert.deepEqual(pager.state(), { hidden: true, busy: false });
  await pager.run(false);
  assert.deepEqual(pager.state(), { hidden: false, busy: false });
});

test("cancel drops a page that lands afterwards", async () => {
  let release: () => void = () => {};
  const source = folder(["a", "b"]);
  const published: string[] = [];
  const pager = createContainerPager(
    async (query) => { await new Promise<void>((resolve) => { release = resolve; }); return source.read(query); },
    { folderId: "f" },
    (rows) => { published.push(...rows.map((candidate) => candidate.id)); },
    () => () => false,
    () => {},
  );
  const running = pager.run(true);
  assert.equal(pager.state().busy, true);
  pager.cancel();
  release();
  await running;
  assert.deepEqual(published, []);
  assert.deepEqual(pager.state(), { hidden: false, busy: false });
});
