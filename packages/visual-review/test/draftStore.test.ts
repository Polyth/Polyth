import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { addMark, withSource } from "../src/shared.ts";
import {
  emptyReviewState,
  getReview,
  newMarkId,
  setReviewStorage,
  subscribeReview,
  targetKey,
  trackedIds,
  updateDraft,
  updateReview,
  type ReviewTarget,
} from "../widgets/draftStore.ts";

const DAY = 24 * 60 * 60 * 1000;

function memory() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); },
  };
}

let store = memory();
/** What a page reload does: memory is gone, the storage stays. */
const reload = () => setReviewStorage(store);

beforeEach(() => { store = memory(); reload(); });
afterEach(() => setReviewStorage(undefined));

const chat: ReviewTarget = { projectId: "p1", sessionId: "s1" };
const mark = (target: ReviewTarget, id: string) => updateDraft(target, (draft) => addMark(
  withSource(draft, { id: "img", kind: "image", name: "a.png", url: "/a" }),
  { id, sourceId: "img", comment: id, shape: { kind: "pin", x: 0.1, y: 0.2 } },
));
const ids = (target: ReviewTarget) => getReview(target).draft.marks.map((item) => item.id);
/** The one storage record of a chat, whatever its key looks like. */
const storedKey = (target: ReviewTarget) => [...store.items.keys()].find((key) => key.endsWith(`:${targetKey(target)}`));

test("each chat and each project's new chat has a review of its own", () => {
  const targets: ReviewTarget[] = [chat, { projectId: "p1", sessionId: "s2" }, { projectId: "p1", sessionId: null }, { projectId: "p2", sessionId: null }];
  assert.equal(targetKey(chat), targetKey({ projectId: "another", sessionId: "s1" }), "a chat is itself wherever it is shown");
  assert.equal(new Set(targets.map(targetKey)).size, targets.length);
  targets.forEach((target, index) => mark(target, `m${index}`));
  targets.forEach((target, index) => assert.deepEqual(ids(target), [`m${index}`]));
  reload();
  targets.forEach((target, index) => assert.deepEqual(ids(target), [`m${index}`]));
});

test("the snapshot is the same object until the review changes", () => {
  const empty = getReview(chat);
  assert.equal(getReview(chat), empty);
  assert.equal(updateDraft(chat, (draft) => draft), empty);
  assert.equal(store.items.size, 0, "nothing changed, nothing written");
  const next = mark(chat, "a");
  assert.notEqual(next, empty);
  assert.equal(getReview(chat), next);
  assert.equal(emptyReviewState().draft.marks.length, 0, "the shared empty state is never written into");
});

test("marks and their attachments survive a reload", () => {
  mark(chat, "a");
  const attached = { md: "att-1", mdHash: "abcd", images: { img: { id: "att-2", hash: "ffff", path: "_inbox/x.png" } } };
  updateReview(chat, (state) => ({ ...state, attached }));
  const before = getReview(chat);
  reload();
  assert.deepEqual(getReview(chat), before);
  assert.deepEqual(trackedIds(getReview(chat).attached), ["att-1", "att-2"]);
});

test("a review with attachments but no marks is remembered until they are settled", () => {
  updateReview(chat, (state) => ({ ...state, attached: { md: "att-1", images: {} } }));
  reload();
  assert.deepEqual(trackedIds(getReview(chat).attached), ["att-1"]);
  updateReview(chat, () => emptyReviewState());
  assert.equal(storedKey(chat), undefined, "an empty review leaves no record");
});

test("a review older than a week is dropped", () => {
  mark(chat, "a");
  const key = storedKey(chat)!;
  const record = JSON.parse(store.items.get(key)!) as { at: number };
  store.items.set(key, JSON.stringify({ ...record, at: Date.now() - 6 * DAY }));
  reload();
  assert.deepEqual(ids(chat), ["a"]);
  store.items.set(key, JSON.stringify({ ...record, at: Date.now() - 8 * DAY }));
  reload();
  assert.deepEqual(ids(chat), []);
  store.items.set(key, JSON.stringify({ ...record, at: undefined }));
  reload();
  assert.deepEqual(ids(chat), []);
});

test("corrupt records read as no review and never throw", () => {
  mark(chat, "a");
  const key = storedKey(chat)!;
  const good = JSON.parse(store.items.get(key)!) as Record<string, unknown>;
  for (const text of ["{", "null", "5", '"x"', "[]", JSON.stringify({ at: Date.now(), draft: 3 }), "x".repeat(500_000)]) {
    store.items.set(key, text);
    reload();
    assert.deepEqual(ids(chat), [], text.slice(0, 20));
  }
  store.items.set(key, JSON.stringify({ ...good, attached: { md: 5, mdHash: "a", images: { img: { id: "only" }, other: null, kept: { id: "k", hash: "h", path: 4 } } } }));
  reload();
  assert.deepEqual(ids(chat), ["a"], "damaged bookkeeping keeps the marks");
  assert.deepEqual(getReview(chat).attached, { images: { kept: { id: "k", hash: "h" } } });
  for (const key of [...store.items.keys()]) if (key.endsWith("index")) store.items.set(key, "{ not json");
  assert.doesNotThrow(() => mark(chat, "b"));
  reload();
  assert.deepEqual(ids(chat), ["a", "b"]);
});

test("a blocked or full storage costs only the reload", () => {
  const broken = () => { throw new Error("quota"); };
  setReviewStorage({ getItem: broken, setItem: broken, removeItem: broken });
  assert.doesNotThrow(() => mark(chat, "a"));
  assert.deepEqual(ids(chat), ["a"]);
  setReviewStorage(null);
  assert.deepEqual(ids(chat), []);
  mark(chat, "b");
  assert.deepEqual(ids(chat), ["b"]);
});

test("only the most recently changed chats are kept in storage", () => {
  const targets = Array.from({ length: 22 }, (_, index) => ({ projectId: "p", sessionId: `s${index}` }));
  targets.slice(0, 20).forEach((target) => mark(target, "a"));
  mark(targets[0]!, "again");
  targets.slice(20).forEach((target) => mark(target, "a"));
  reload();
  assert.deepEqual(ids(targets[0]!), ["a", "again"]);
  assert.deepEqual(ids(targets[1]!), []);
  assert.deepEqual(ids(targets[2]!), []);
  assert.deepEqual(ids(targets[3]!), ["a"]);
  assert.deepEqual(ids(targets[21]!), ["a"]);
});

test("subscribers hear changes of their chat until they leave", () => {
  let mine = 0;
  let theirs = 0;
  const off = subscribeReview(chat, () => { mine += 1; });
  subscribeReview({ projectId: "p1", sessionId: "s2" }, () => { theirs += 1; });
  mark(chat, "a");
  assert.equal(mine, 1);
  updateDraft(chat, (draft) => draft);
  assert.equal(mine, 1);
  off();
  mark(chat, "b");
  assert.equal(mine, 1);
  assert.equal(theirs, 0);
});

test("mark ids do not repeat and fit what a stored draft accepts", () => {
  const made = Array.from({ length: 500 }, () => newMarkId());
  assert.equal(new Set(made).size, made.length);
  assert.ok(made.every((id) => id.length <= 80));
});
