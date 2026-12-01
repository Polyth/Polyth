import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { ConversationDraftAttachment } from "@polyth/web-sdk";
import { addMark, removeMark, setComment, withSource, type ReviewMark } from "../src/shared.ts";
import { getReview, setReviewStorage, trackedIds, updateDraft, type ReviewTarget } from "../widgets/draftStore.ts";
import { canSync, ensureWatch, isSyncing, marksHash, reviewContentHash, stopWatches, syncReview, watchReview, type ReviewHost, type SyncDeps } from "../widgets/sync.ts";

const target: ReviewTarget = { projectId: "p1", sessionId: "s1" };

beforeEach(() => setReviewStorage(null));
afterEach(() => { stopWatches(); setReviewStorage(undefined); });

/** Let queued promise callbacks run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function fakeHost() {
  let list: readonly ConversationDraftAttachment[] = [];
  const listeners = new Set<() => void>();
  const files = new Map<string, File>();
  const attached: string[] = [];
  const detached: string[] = [];
  const control = { refuse: null as null | ((name: string) => string | undefined), subscriptions: 0 };
  let counter = 0;
  const set = (next: readonly ConversationDraftAttachment[]) => {
    list = next;
    for (const listener of [...listeners]) listener();
  };
  const host: ReviewHost = {
    conversation: {
      async attachFile(_target, file) {
        await settle();
        const reason = control.refuse?.(file.name);
        if (reason) return { ok: false, reason };
        const id = `att-${++counter}`;
        const attachment = { id, name: file.name, mime: file.type, size: file.size, path: `_inbox/${id}/${file.name}` };
        files.set(id, file);
        attached.push(file.name);
        set([...list, attachment]);
        return { ok: true, attachment };
      },
      detachAttachment(_target, id) {
        const entry = list.find((item) => item.id === id);
        if (!entry) return;
        detached.push(entry.name);
        set(list.filter((item) => item.id !== id));
      },
      draftAttachments: () => list,
      subscribeDraftAttachments(_target, listener) {
        control.subscriptions += 1;
        listeners.add(listener);
        return () => { control.subscriptions -= 1; listeners.delete(listener); };
      },
    },
  };
  return {
    host, control, attached, detached, listeners,
    names: () => list.map((item) => item.name).sort(),
    list: () => list,
    remove: (...ids: string[]) => set(list.filter((item) => !ids.includes(item.id))),
    text: async (name: string) => files.get(list.find((item) => item.name === name)!.id)!.text(),
  };
}

function renderer() {
  const rendered: { name: string; numbers: number[] }[] = [];
  const deps: SyncDeps = {
    async render(source, marks, numberOf) {
      rendered.push({ name: source.name, numbers: marks.map(numberOf) });
      return new File([`png ${source.name}`], `review-${source.name}`, { type: "image/png" });
    },
  };
  return { deps, rendered };
}

const addPin = (sourceId: string, id: string, x = 0.5) => updateDraft(target, (draft) => addMark(
  withSource(draft, { id: sourceId, kind: "image", name: `${sourceId}.png`, url: `/${sourceId}` }),
  { id, sourceId, comment: `about ${id}`, shape: { kind: "pin", x, y: 0.5 } },
));
const addElement = (id: string) => updateDraft(target, (draft) => addMark(
  withSource(draft, { id: "page:1", kind: "page", name: "Pricing" }),
  { id, sourceId: "page:1", comment: `about ${id}`, element: { path: "#a", tag: "a" } },
));
const remove = (id: string) => updateDraft(target, (draft) => removeMark(draft, id));
const attachedState = () => getReview(target).attached;

test("a host needs both attach and detach to carry a review", async () => {
  const { host } = fakeHost();
  assert.equal(canSync(host), true);
  const without: ReviewHost = { conversation: { attachFile: host.conversation.attachFile } };
  assert.equal(canSync(without), false);
  addPin("a", "m1");
  const result = await syncReview(without, target, renderer().deps);
  assert.equal(result.ok, false);
});

test("the first sync attaches one picture per marked image and one review.md", async () => {
  const fake = fakeHost();
  const { deps, rendered } = renderer();
  addPin("a", "m1");
  addElement("m2");
  addPin("b", "m3");
  addPin("a", "m4", 0.9);
  const result = await syncReview(fake.host, target, { ...deps, chatTitle: () => "Landing" });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(fake.attached, ["review-a.png", "review-b.png", "review.md"]);
  assert.deepEqual(rendered, [{ name: "a.png", numbers: [1, 4] }, { name: "b.png", numbers: [3] }]);
  const md = await fake.text("review.md");
  for (const item of fake.list().filter((entry) => entry.name !== "review.md")) assert.ok(md.includes(item.path!), item.path);
  assert.ok(md.includes("Chat: Landing"));
  assert.ok(md.includes("2. about m2"));
  assert.deepEqual(trackedIds(attachedState()).sort(), fake.list().map((item) => item.id).sort());
});

test("a review of a page alone is only its review.md", async () => {
  const fake = fakeHost();
  const { deps, rendered } = renderer();
  addElement("m1");
  await syncReview(fake.host, target, deps);
  assert.deepEqual(fake.attached, ["review.md"]);
  assert.equal(rendered.length, 0);
});

test("nothing changed means nothing is made again", async () => {
  const fake = fakeHost();
  const { deps, rendered } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  await syncReview(fake.host, target, deps);
  assert.equal(rendered.length, 1);
  assert.deepEqual(fake.attached, ["review-a.png", "review.md"]);
  assert.deepEqual(fake.detached, []);
});

test("new words replace review.md and leave the picture alone", async () => {
  const fake = fakeHost();
  const { deps, rendered } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  const picture = attachedState().images.a!.id;
  updateDraft(target, (draft) => setComment(draft, "m1", "different"));
  await syncReview(fake.host, target, deps);
  assert.equal(rendered.length, 1);
  assert.equal(attachedState().images.a!.id, picture);
  assert.deepEqual(fake.detached, ["review.md"]);
  assert.deepEqual(fake.names(), ["review-a.png", "review.md"]);
  assert.ok((await fake.text("review.md")).includes("1. different"));
});

test("changed marks replace only the picture they are on", async () => {
  const fake = fakeHost();
  const { deps, rendered } = renderer();
  addPin("a", "m1");
  addPin("b", "m2");
  await syncReview(fake.host, target, deps);
  const before = attachedState().images;
  addPin("b", "m3", 0.2);
  await syncReview(fake.host, target, deps);
  assert.deepEqual(rendered.slice(2), [{ name: "b.png", numbers: [2, 3] }]);
  assert.equal(attachedState().images.a!.id, before.a!.id);
  assert.notEqual(attachedState().images.b!.id, before.b!.id);
  assert.equal(fake.list().some((item) => item.id === before.b!.id), false);
  assert.deepEqual(fake.names(), ["review-a.png", "review-b.png", "review.md"]);
});

test("a renumbered picture is made again even though its shapes did not move", async () => {
  const fake = fakeHost();
  const { deps, rendered } = renderer();
  addPin("a", "m1");
  addPin("b", "m2");
  await syncReview(fake.host, target, deps);
  remove("m1");
  await syncReview(fake.host, target, deps);
  assert.deepEqual(rendered.slice(2), [{ name: "b.png", numbers: [1] }]);
  assert.deepEqual(fake.names(), ["review-b.png", "review.md"], "the image with no marks left is detached");
  assert.deepEqual(Object.keys(attachedState().images), ["b"]);
});

test("the hash of a picture follows shapes and numbers, not words", () => {
  const draft = addPin("a", "m1").draft;
  const marks = (value: typeof draft): ReviewMark[] => [...value.marks];
  const reworded = setComment(draft, "m1", "other");
  assert.equal(marksHash(reworded, marks(reworded)), marksHash(draft, marks(draft)));
  const moved = { ...draft, marks: [{ ...draft.marks[0]!, shape: { kind: "pin" as const, x: 0.1, y: 0.5 } }] };
  assert.notEqual(marksHash(moved, marks(moved)), marksHash(draft, marks(draft)));
});

test("what the person removed from the draft is attached again by the next sync", async () => {
  const fake = fakeHost();
  const { deps } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  fake.remove(attachedState().images.a!.id);
  await syncReview(fake.host, target, deps);
  assert.deepEqual(fake.names(), ["review-a.png", "review.md"]);
});

test("an empty review detaches everything and nothing else", async () => {
  const fake = fakeHost();
  const { deps } = renderer();
  await fake.host.conversation.attachFile!(target, new File(["x"], "mine.txt"));
  addPin("a", "m1");
  addPin("b", "m2");
  await syncReview(fake.host, target, deps);
  remove("m1");
  remove("m2");
  assert.deepEqual(await syncReview(fake.host, target, deps), { ok: true });
  assert.deepEqual(fake.names(), ["mine.txt"]);
  assert.deepEqual(trackedIds(attachedState()), []);
});

test("a refused attach keeps what was there and says why", async () => {
  const fake = fakeHost();
  const { deps } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  const before = attachedState();
  const ids = fake.list().map((item) => item.id);
  fake.control.refuse = () => "Too many files.";
  addPin("a", "m2", 0.2);
  assert.deepEqual(await syncReview(fake.host, target, deps), { ok: false, reason: "Too many files." });
  assert.deepEqual(fake.list().map((item) => item.id), ids);
  assert.deepEqual(attachedState(), before);
  assert.equal(getReview(target).draft.marks.length, 2);
  fake.control.refuse = null;
  assert.deepEqual(await syncReview(fake.host, target, deps), { ok: true }, "the next sync catches up");
  assert.notEqual(attachedState().images.a!.id, before.images.a!.id);
  assert.notEqual(attachedState().md, before.md);
  assert.equal(fake.list().length, 2);
});

test("a picture that cannot be drawn is still described, with the reason returned", async () => {
  const fake = fakeHost();
  addPin("a", "m1");
  const result = await syncReview(fake.host, target, { render: async () => { throw new Error("The image could not be loaded."); } });
  assert.deepEqual(result, { ok: false, reason: "The image could not be loaded." });
  assert.deepEqual(fake.names(), ["review.md"]);
  assert.ok((await fake.text("review.md")).includes("where: pin"));
  assert.deepEqual(attachedState().images, {});
});

test("requests made during a run are served by exactly one more run", async () => {
  const fake = fakeHost();
  const { deps, rendered } = renderer();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slow: SyncDeps = { render: async (...args) => { const file = await deps.render(...args); await gate; return file; } };
  addPin("a", "m1");
  const first = syncReview(fake.host, target, slow);
  await settle();
  assert.equal(rendered.length, 1);
  assert.equal(isSyncing(target), true);
  addPin("a", "m2", 0.2);
  const second = syncReview(fake.host, target, slow);
  addPin("a", "m3", 0.8);
  const third = syncReview(fake.host, target, slow);
  assert.equal(second, third);
  assert.notEqual(first, second);
  await settle();
  assert.equal(rendered.length, 1, "one run at a time");
  release();
  await Promise.all([first, second, third]);
  await settle();
  assert.deepEqual(rendered.map((item) => item.numbers), [[1], [1, 2, 3]]);
  assert.deepEqual(fake.names(), ["review-a.png", "review.md"]);
  assert.ok((await fake.text("review.md")).includes("3. about m3"));
  assert.equal(getReview(target).draft.marks.length, 3);
  assert.equal(isSyncing(target), false);
});

test("a watched review is cleared once all its attachments have left the draft", async () => {
  const fake = fakeHost();
  const { deps } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  await settle();
  const off = watchReview(fake.host, target);
  const [first, ...rest] = trackedIds(attachedState());
  fake.remove(first!);
  await settle();
  assert.equal(getReview(target).draft.marks.length, 1, "part of it is still waiting to be sent");
  fake.remove(...rest);
  await settle();
  assert.equal(getReview(target).draft.marks.length, 0);
  assert.deepEqual(trackedIds(attachedState()), []);
  off();
  assert.equal(fake.listeners.size, 0);
});

test("a review that was never attached is kept", async () => {
  const fake = fakeHost();
  addPin("a", "m1");
  const off = watchReview(fake.host, target);
  await fake.host.conversation.attachFile!(target, new File(["x"], "mine.txt"));
  fake.remove(fake.list()[0]!.id);
  await settle();
  assert.equal(getReview(target).draft.marks.length, 1);
  off();
});

test("the first check settles a review that was sent before a reload", async () => {
  const fake = fakeHost();
  const { deps } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  await settle();
  fake.remove(...fake.list().map((item) => item.id));
  assert.equal(getReview(target).draft.marks.length, 1);
  watchReview(fake.host, target)();
  assert.equal(getReview(target).draft.marks.length, 0);
});

test("replacing attachments during a sync does not end the review", async () => {
  const fake = fakeHost();
  const { deps } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  ensureWatch(fake.host, target);
  // Both tracked files are swapped before the new ids are written down.
  addPin("a", "m2", 0.2);
  await syncReview(fake.host, target, deps);
  await settle();
  await settle();
  assert.equal(getReview(target).draft.marks.length, 2);
  assert.deepEqual(trackedIds(attachedState()).sort(), fake.list().map((item) => item.id).sort());
  fake.remove(...fake.list().map((item) => item.id));
  assert.equal(getReview(target).draft.marks.length, 0, "the watch still works afterwards");
});

test("a send during a run is noticed once the run is over", async () => {
  const fake = fakeHost();
  const { deps } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  ensureWatch(fake.host, target);
  await settle();
  addPin("a", "m2", 0.2);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const running = syncReview(fake.host, target, { render: async () => { await gate; throw new Error("offline"); } });
  fake.control.refuse = () => "offline";
  await settle();
  fake.remove(...fake.list().map((item) => item.id));
  assert.equal(getReview(target).draft.marks.length, 2, "not while the run may still replace them");
  release();
  await running;
  await settle();
  assert.equal(getReview(target).draft.marks.length, 2, "the second mark was in none of the files that left");
  assert.deepEqual(trackedIds(attachedState()), [], "and the review is no longer attached");
});

test("a run that waited behind a send does not attach the sent review again", async () => {
  const fake = fakeHost();
  const { deps, rendered } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  fake.remove(...fake.list().map((item) => item.id));
  assert.deepEqual(await syncReview(fake.host, target, deps), { ok: true });
  assert.deepEqual(fake.names(), [], "nothing goes into the next message");
  assert.equal(rendered.length, 1);
  assert.equal(getReview(target).draft.marks.length, 0, "the review is over");
  assert.deepEqual(trackedIds(attachedState()), []);
});

test("marks made after the files were attached stay when the files leave", async () => {
  const fake = fakeHost();
  const { deps } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  ensureWatch(fake.host, target);
  await settle();
  addPin("a", "m2", 0.2);
  fake.remove(...fake.list().map((item) => item.id));
  await settle();
  assert.equal(getReview(target).draft.marks.length, 2);
  assert.deepEqual(trackedIds(attachedState()), []);
  assert.deepEqual(await syncReview(fake.host, target, deps), { ok: true });
  assert.deepEqual(fake.names(), ["review-a.png", "review.md"], "the next sync attaches them as a new review");
  assert.ok((await fake.text("review.md")).includes("about m2"));
});

test("the same review reads as unchanged after a reload", async () => {
  const fake = fakeHost();
  const { deps } = renderer();
  const store = new Map<string, string>();
  setReviewStorage({ getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: (key) => { store.delete(key); } });
  addPin("a", "m1");
  addElement("m2");
  await syncReview(fake.host, target, deps);
  const hash = attachedState().draftHash;
  assert.equal(typeof hash, "string");
  setReviewStorage({ getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: (key) => { store.delete(key); } });
  assert.equal(attachedState().draftHash, hash, "kept with the tracking");
  assert.equal(reviewContentHash(getReview(target).draft), hash);
});

test("review.md does not name a marked copy that shows other numbers", async () => {
  const fake = fakeHost();
  const { deps } = renderer();
  addPin("a", "m1");
  await syncReview(fake.host, target, deps);
  assert.ok((await fake.text("review.md")).includes("Marked copy:"));
  addPin("a", "m2", 0.2);
  const result = await syncReview(fake.host, target, { render: async () => { throw new Error("offline"); } });
  assert.equal(result.ok, false);
  const text = await fake.text("review.md");
  assert.ok(text.includes("about m2"), "the words are current");
  assert.equal(text.includes("Marked copy:"), false, "the picture still in the draft shows one mark, not two");
});

test("a chat is watched once, and stopping releases it", () => {
  const fake = fakeHost();
  ensureWatch(fake.host, target);
  ensureWatch(fake.host, target);
  assert.equal(fake.control.subscriptions, 1);
  ensureWatch(fake.host, { projectId: "p1", sessionId: "s2" });
  assert.equal(fake.control.subscriptions, 2);
  stopWatches();
  assert.equal(fake.control.subscriptions, 0);
  ensureWatch(fake.host, target);
  assert.equal(fake.control.subscriptions, 1);
});

test("a host that cannot list a draft keeps the review", async () => {
  const fake = fakeHost();
  const { deps, rendered } = renderer();
  const blind: ReviewHost = { conversation: { attachFile: fake.host.conversation.attachFile, detachAttachment: fake.host.conversation.detachAttachment } };
  addPin("a", "m1");
  await syncReview(blind, target, deps);
  watchReview(blind, target)();
  await syncReview(blind, target, deps);
  assert.equal(getReview(target).draft.marks.length, 1);
  assert.equal(rendered.length, 1, "a tracked file is taken to be there");
});

test("two pictures with one name get marked copies with different names", async () => {
  const fake = fakeHost();
  const deps: SyncDeps = { render: async () => new File(["png"], "review-Acme-pricing.png", { type: "image/png" }) };
  for (const [sourceId, markId] of [["shot-1", "m1"], ["shot-2", "m2"]] as const) {
    updateDraft(target, (draft) => addMark(
      withSource(draft, { id: sourceId, kind: "image", name: "Acme pricing", url: `/${sourceId}` }),
      { id: markId, sourceId, comment: markId, shape: { kind: "pin", x: 0.5, y: 0.5 } },
    ));
  }
  assert.deepEqual(await syncReview(fake.host, target, deps), { ok: true });
  assert.deepEqual(fake.names(), ["review-Acme-pricing-2.png", "review-Acme-pricing.png", "review.md"]);
});
