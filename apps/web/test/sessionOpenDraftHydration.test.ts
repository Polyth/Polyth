// A cross-project open switches project and chat in ONE publish
// (activateProjectSession) before the composer draft hydrates. A slow draft
// read must neither undo that switch nor beat a newer navigation: the
// post-hydration claim guard defers to whatever the person did while it was
// in flight.
import test, { afterEach } from "node:test";
import { setImmediate as settleLocalHydration } from "node:timers/promises";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: dom.sessionStorage, configurable: true });
Object.defineProperty(globalThis, "location", { value: dom.location, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", {
  value: (dom as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement,
  configurable: true,
});

(globalThis as { fetch?: unknown }).fetch = async (url: string, init?: RequestInit) => {
  const u = new URL(String(url), "http://localhost:3000");
  const session = /^\/api\/sessions\/([^/]+)$/.exec(u.pathname);
  const forward = /^\/api\/sessions\/([^/]+)\/events\/forward$/.test(u.pathname);
  const events = !forward && /^\/api\/sessions\/([^/]+)\/events/.test(u.pathname);
  const body: unknown = u.pathname === "/api/sessions/summaries"
    ? { sessions: [], revision: 0, complete: true }
    : session
      ? { id: session[1], projectId: session[1] === "x" ? "p2" : "p1", title: "T", status: "idle", createdAt: 1, updatedAt: 1 }
      : forward
        ? { events: [], cursor: 0, highWater: 0, complete: true }
        : events
          ? []
          : init?.method === "POST"
            ? { id: "created" }
            : [];
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
};

const store = await import("../src/store.ts");
const { openSession } = await import("../src/init.ts");
const split = await import("../src/sessionSplit.ts");
const { setClientPersistenceBackend } = await import("../src/clientPersistence.ts");

/** An app-owned store whose draft-record reads wait until the test releases
 *  them, so the open's post-hydration claim guard is observed mid-flight. */
function gatedDraftStore(): { store: { get(k: string): Promise<string | null>; set(k: string, v: string): Promise<void>; remove(k: string): Promise<void> }; release(): void; reads(): number } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  return {
    store: {
      async get(key: string) {
        if (!key.includes("draft-record")) return null;
        reads += 1;
        await gate;
        return null;
      },
      async set() { /* preference writes are irrelevant here */ },
      async remove() { /* nothing staged */ },
    },
    release: () => release(),
    reads: () => reads,
  };
}

afterEach(async () => {
  setClientPersistenceBackend(null);
  await settleLocalHydration();
});

/** First open caches the chat (the fetch path); later opens reuse that cached
 *  view and go through the draft-hydration seam under test. */
async function primeCrossProjectChat(): Promise<void> {
  store.activateProject("p1");
  store.activateSession("a");
  split.closeSessionSplit();
  await openSession("x");
  assert.equal(store.getState().activeProjectId, "p2", "the priming open switched project");
  // Back to p1/a with x as the companion pane: the reported split shape.
  store.activateProject("p1");
  store.activateSession("a");
  assert.equal(split.openSessionInSplit("x"), true);
  assert.deepEqual(split.getSessionSplit()?.panes, ["a", "x"]);
}

test("a slow draft hydration does not undo the atomic cross-project open", async () => {
  await primeCrossProjectChat();
  const gated = gatedDraftStore();
  setClientPersistenceBackend(gated.store);

  const opening = openSession("x");
  await settleLocalHydration();
  assert.equal(gated.reads(), 1, "the draft read is in flight");
  // The switch is already complete and visible; nothing waits on the draft.
  assert.equal(store.getState().activeProjectId, "p2");
  assert.equal(store.getState().activeSessionId, "x");
  assert.deepEqual(split.getSessionSplit()?.panes, ["a", "x"], "both panes survived the switch");
  assert.equal(split.getSessionSplit()?.focused, 1, "the opened chat took focus");

  gated.release();
  await opening;
  const after = store.getState();
  assert.equal(after.activeProjectId, "p2", "hydration did not revert the project");
  assert.equal(after.activeSessionId, "x", "hydration did not revert the chat");
  assert.equal(after.openingSessionId, null, "the open released its loading claim");
  assert.deepEqual(split.getSessionSplit()?.panes, ["a", "x"], "the split is still the pair");
  assert.equal(split.getSessionSplit()?.focused, 1);
});

test("a newer navigation during draft hydration wins over the open", async () => {
  await primeCrossProjectChat();
  const gated = gatedDraftStore();
  setClientPersistenceBackend(gated.store);

  const opening = openSession("x");
  await settleLocalHydration();
  assert.equal(gated.reads(), 1);
  // The person moves to another project's fresh chat while the draft reads.
  store.activateProject("p3");
  assert.equal(store.getState().activeSessionId, null);

  gated.release();
  await opening;
  const after = store.getState();
  assert.equal(after.activeProjectId, "p3", "the newer project navigation is kept");
  assert.equal(after.activeSessionId, null, "the superseded open never steals the chat back");
  assert.deepEqual(split.getSessionSplit()?.panes, ["a", null], "the split followed the newer navigation, not the open");
});
