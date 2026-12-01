// Settings autosave engine: the failure matrix behind "a setting is never
// lost or silently overwritten" (docs/dev/ui.md §4.5).
import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window({ url: "https://polyth.test/" });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document,
  localStorage: dom.localStorage,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

const autosave = await import("../src/settings/autosave.ts");
const tracker = await import("../src/settings/saveTracker.ts");
const { setActiveBrowserAccount } = await import("../src/accountStorage.ts");

type Doc = { theme: string; size: number; prompt: string };

interface FakeServer {
  value: Doc;
  revision: number;
  saves: { value: Doc; expected: number | string | null }[];
  /** Next save outcomes, consumed in order: "ok" | "lost" (applied, answer lost) | "offline" | "forbidden". */
  plan: string[];
  holdNext?: boolean;
  release?: () => void;
}

function server(value: Doc): FakeServer {
  return { value: structuredClone(value), revision: 1, saves: [], plan: [] };
}

const error = (status: number, code?: string) => Object.assign(new Error(code ?? `HTTP ${status}`), { status, ...(code ? { code } : {}) });

let ids = 0;
function spec(s: FakeServer, extra: Partial<Parameters<typeof autosave.settingsDocument<Doc>>[0]> = {}) {
  return {
    id: `test.doc.${++ids}`,
    load: async () => ({ value: structuredClone(s.value), revision: s.revision }),
    save: async (value: Doc, expected: number | string | null) => {
      s.saves.push({ value: structuredClone(value), expected });
      if (s.holdNext) {
        s.holdNext = false;
        await new Promise<void>((resolve) => { s.release = resolve; });
      }
      const outcome = s.plan.shift() ?? "ok";
      if (outcome === "offline") throw Object.assign(new TypeError("Failed to fetch"), {});
      if (outcome === "forbidden") throw error(403, "forbidden");
      if (expected !== s.revision) throw error(409, "conflict");
      s.value = structuredClone(value);
      s.revision += 1;
      if (outcome === "lost") throw new TypeError("network connection was lost");
      return { value: structuredClone(s.value), revision: s.revision };
    },
    ...extra,
  };
}

const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test.beforeEach(() => {
  autosave.resetSettingsAutosaveForTest();
  tracker.resetSaveTrackerForTest();
  localStorage.clear();
  setActiveBrowserAccount("usr_a");
});

test("a change goes out once with the whole value and its revision, and only the answer makes it saved", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  const doc = autosave.settingsDocument(spec(s));
  await doc.open();
  doc.update({ theme: "dark" });
  assert.equal(tracker.getSaveSummary().state, "saving");
  t.mock.timers.tick(150);
  await settle();
  assert.deepEqual(s.saves, [{ value: { theme: "dark", size: 1, prompt: "" }, expected: 1 }]);
  assert.equal(tracker.getSaveSummary().state, "saved");
  assert.equal(doc.snapshot().unsaved, false);
});

test("rapid changes coalesce, and edits made while a request is on the wire follow it in order", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  const doc = autosave.settingsDocument(spec(s));
  await doc.open();
  doc.update({ size: 2 });
  doc.update({ size: 3 });
  s.holdNext = true;
  t.mock.timers.tick(150);
  await settle();
  assert.equal(s.saves.length, 1);
  doc.update({ size: 4 });
  t.mock.timers.tick(150);
  await settle();
  assert.equal(s.saves.length, 1, "never two requests on the wire");
  s.release?.();
  await settle();
  t.mock.timers.tick(150);
  await settle();
  assert.deepEqual(s.saves.map((x) => x.value.size), [3, 4]);
  assert.equal(s.value.size, 4);
  assert.equal(doc.snapshot().value?.size, 4);
});

test("a conflict merges by field: their other field lands, mine stays, then it saves", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  const doc = autosave.settingsDocument(spec(s));
  await doc.open();
  // Another device changes size meanwhile.
  s.value = { ...s.value, size: 9 };
  s.revision = 2;
  doc.update({ theme: "dark" });
  t.mock.timers.tick(150);
  await settle(10);
  assert.deepEqual(s.value, { theme: "dark", size: 9, prompt: "" });
  assert.deepEqual(doc.snapshot().value, { theme: "dark", size: 9, prompt: "" });
  assert.equal(tracker.getSaveSummary().state, "saved");
});

test("a lost answer is safe: the retry meets a conflict, re-reads its own value and reports saved", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  s.plan = ["lost"];
  const doc = autosave.settingsDocument(spec(s));
  await doc.open();
  doc.update({ theme: "dark" });
  t.mock.timers.tick(150);
  await settle();
  assert.equal(tracker.getSaveSummary().state, "waiting");
  t.mock.timers.tick(1000);
  await settle(10);
  assert.equal(s.saves.length, 2);
  assert.equal(s.value.theme, "dark");
  assert.equal(s.revision, 2, "applied exactly once");
  assert.equal(tracker.getSaveSummary().state, "saved");
  assert.equal(doc.snapshot().unsaved, false);
});

test("offline keeps the change and retries with backoff; the network returning sends it at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  s.plan = ["offline", "offline"];
  const doc = autosave.settingsDocument(spec(s));
  await doc.open();
  doc.update({ theme: "dark" });
  t.mock.timers.tick(150);
  await settle();
  assert.equal(tracker.getSaveSummary().state, "waiting");
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(s.saves.length, 2);
  autosave.retryWaitingSettingsDocuments();
  await settle();
  assert.equal(s.saves.length, 3);
  assert.equal(s.value.theme, "dark");
  assert.equal(tracker.getSaveSummary().state, "saved");
});

test("a refusal puts the rejected field back, says why, and is not retried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  s.plan = ["forbidden"];
  const doc = autosave.settingsDocument(spec(s));
  await doc.open();
  doc.update({ theme: "dark" });
  t.mock.timers.tick(150);
  await settle();
  assert.equal(doc.snapshot().value?.theme, "light");
  assert.ok(doc.snapshot().rejected);
  assert.equal(tracker.getSaveSummary().state, "error");
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(s.saves.length, 1);
});

test("an invalid draft never leaves the device; once valid it goes out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  const doc = autosave.settingsDocument(spec(s, { validate: (v: Doc) => v.size < 1 ? "size must be at least 1" : null }));
  await doc.open();
  doc.update({ size: 0 });
  t.mock.timers.tick(150);
  await settle();
  assert.equal(s.saves.length, 0);
  assert.equal(tracker.getSaveSummary().state, "invalid");
  assert.equal(doc.snapshot().invalid, "size must be at least 1");
  doc.update({ size: 5 });
  t.mock.timers.tick(150);
  await settle();
  assert.equal(s.value.size, 5);
});

test("a reload replays the outbox onto the current record; a value both sides changed is asked about", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  s.plan = ["offline"];
  const docSpec = spec(s);
  const doc = autosave.settingsDocument(docSpec);
  await doc.open();
  doc.update({ theme: "dark", size: 2 });
  t.mock.timers.tick(150);
  await settle();
  // The window closes before the retry; another device changes size and prompt.
  autosave.resetSettingsAutosaveForTest();
  tracker.resetSaveTrackerForTest();
  s.value = { theme: "light", size: 7, prompt: "hello" };
  s.revision = 5;
  const reopened = autosave.settingsDocument(docSpec);
  await reopened.open();
  const view = reopened.snapshot();
  assert.equal(view.value?.theme, "dark", "my untouched-elsewhere change is replayed");
  assert.equal(view.value?.prompt, "hello", "their unrelated change stays");
  assert.deepEqual(view.conflicts.map((c) => c.path), ["size"]);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(s.revision, 5, "nothing is sent while a conflict is open");
  reopened.resolve("size", "theirs");
  t.mock.timers.tick(10);
  await settle();
  assert.deepEqual(s.value, { theme: "dark", size: 7, prompt: "hello" });
  const outboxKeys = Object.keys(localStorage).filter((key) => key.startsWith("polyth.settings-outbox.v1"));
  assert.deepEqual(outboxKeys, [], "outbox cleared once confirmed");
});

test("long text changed on both sides is never resolved silently", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "base" });
  const doc = autosave.settingsDocument(spec(s, { longText: ["prompt"], labels: () => ({ prompt: "Instructions" }) }));
  await doc.open();
  s.value = { ...s.value, prompt: "theirs" };
  s.revision = 2;
  doc.update({ prompt: "mine" }, { typing: true });
  t.mock.timers.tick(800);
  await settle(10);
  const view = doc.snapshot();
  assert.equal(view.conflicts[0]?.path, "prompt");
  assert.equal(view.conflicts[0]?.label, "Instructions");
  assert.equal(s.value.prompt, "theirs");
  assert.equal(tracker.getSaveSummary().state, "conflict");
  doc.resolve("prompt", "mine");
  t.mock.timers.tick(10);
  await settle();
  assert.equal(s.value.prompt, "mine");
});

test("a change is never sent under another account than the one it was made in", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  const doc = autosave.settingsDocument(spec(s));
  await doc.open();
  doc.update({ theme: "dark" });
  setActiveBrowserAccount("usr_b");
  t.mock.timers.tick(150);
  await settle();
  assert.equal(s.saves.length, 0);
  setActiveBrowserAccount("usr_a");
  doc.flush();
  doc.update({ size: 2 });
  t.mock.timers.tick(150);
  await settle();
  assert.deepEqual(s.value, { theme: "dark", size: 2, prompt: "" });
});

test("a remote change waits while its text field has focus, then merges", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "a" });
  const doc = autosave.settingsDocument(spec(s));
  await doc.open();
  doc.hold("prompt");
  doc.applyRemote({ value: { theme: "dark", size: 1, prompt: "remote" }, revision: 2 });
  assert.equal(doc.snapshot().value?.prompt, "a");
  doc.release("prompt");
  assert.deepEqual(doc.snapshot().value, { theme: "dark", size: 1, prompt: "remote" });
  assert.equal(doc.snapshot().unsaved, false);
});

test("undo puts back exactly the fields of the last save", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  const doc = autosave.settingsDocument(spec(s));
  await doc.open();
  doc.update({ theme: "dark" });
  t.mock.timers.tick(150);
  await settle();
  const undo = tracker.getSaveSummary().undo;
  assert.ok(undo);
  undo!();
  t.mock.timers.tick(150);
  await settle();
  assert.equal(s.value.theme, "light");
  assert.equal(tracker.getSaveSummary().state, "reverted");
  assert.equal(tracker.getSaveSummary().undo, undefined);
});

test("text an agent consumes waits for blur: nothing is sent or shown as saving while typing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  const doc = autosave.settingsDocument(spec(s, { textCommit: "blur" }));
  await doc.open();
  doc.hold("prompt");
  doc.update({ prompt: "Always answer in" }, { typing: true });
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(s.saves.length, 0);
  assert.equal(tracker.getSaveSummary().state, "none");
  assert.equal(doc.snapshot().unsaved, true);
  doc.update({ prompt: "Always answer in Ukrainian." }, { typing: true });
  doc.release("prompt");
  await settle();
  assert.deepEqual(s.saves.map((x) => x.value.prompt), ["Always answer in Ukrainian."]);
  assert.equal(tracker.getSaveSummary().state, "saved");
});

test("secret keys never reach the local outbox", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = server({ theme: "light", size: 1, prompt: "" });
  s.plan = ["offline"];
  const doc = autosave.settingsDocument(spec(s, { secretKeys: ["prompt"] }));
  await doc.open();
  doc.update({ theme: "dark", prompt: "sk-test-not-a-real-key" });
  t.mock.timers.tick(150);
  await settle();
  const stored = Object.keys(localStorage)
    .filter((key) => key.startsWith("polyth.settings-outbox.v1"))
    .map((key) => localStorage.getItem(key) ?? "");
  assert.equal(stored.length, 1);
  assert.ok(stored[0]!.includes("dark"));
  assert.ok(!stored[0]!.includes("sk-test-not-a-real-key"));
});

test("refresh re-reads an open record: a newer one is taken, an older or failed read changes nothing", async () => {
  const s = server({ theme: "light", size: 1, prompt: "" });
  let failNext = false;
  const base = spec(s);
  const doc = autosave.settingsDocument({
    ...base,
    load: async () => {
      if (failNext) { failNext = false; throw new TypeError("Failed to fetch"); }
      return base.load();
    },
  });
  await doc.refresh();
  assert.equal(doc.snapshot().phase, "ready", "the first refresh opens the record");
  // Changed elsewhere: the next visit's refresh shows it.
  s.value = { theme: "dark", size: 2, prompt: "" };
  s.revision = 2;
  await doc.refresh();
  assert.deepEqual(doc.snapshot().value, { theme: "dark", size: 2, prompt: "" });
  failNext = true;
  await doc.refresh();
  assert.equal(doc.snapshot().phase, "ready");
  assert.deepEqual(doc.snapshot().value, { theme: "dark", size: 2, prompt: "" });
  assert.equal(doc.snapshot().unsaved, false);
});
