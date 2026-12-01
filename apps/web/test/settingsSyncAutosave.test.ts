// The synced account blob in the Settings window: a change made there is
// "saving" until the server confirms it, a transient failure is retried with
// backoff (not left until the next edit or reconnect), and Undo restores
// exactly the fields of the last save (docs/dev/ui.md §4.5).
import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

test("account blob: waiting on failure, retried, confirmed, and undoable", async () => {
  const dom = new Window({ url: "http://127.0.0.1:4400/" });
  Object.assign(globalThis, {
    window: dom as unknown as Window & typeof globalThis,
    document: dom.document as unknown as Document,
    localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    getComputedStyle: dom.getComputedStyle.bind(dom),
  });
  Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

  const { api } = await import("@polyth/session/web-api");
  const sync = await import("../src/settingsSync.ts");
  const store = await import("../src/store.ts");
  const tracker = await import("../src/settings/saveTracker.ts");

  let revision = 0;
  let serverSettings: Record<string, unknown> = {};
  let failNext = 0;
  let saves = 0;
  api.clientSettings = async () => ({ revision, updatedAt: revision, settings: structuredClone(serverSettings) });
  api.clientSettingsSave = async (settings, opts) => {
    saves += 1;
    if (failNext > 0) {
      failNext -= 1;
      throw new TypeError("Failed to fetch");
    }
    if (opts?.expectedRevision !== revision) throw Object.assign(new Error("stale"), { code: "conflict" });
    serverSettings = structuredClone(settings);
    revision += 1;
    return { revision, updatedAt: revision, settings };
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  sync.initSettingsSync();
  await tick();
  sync.flushSettingsSync();
  await tick();
  const before = store.getState().settings.productName;

  // A change made in the Settings window (a row interaction just happened).
  const row = dom.document.createElement("div");
  row.className = "settings-row";
  dom.document.body.appendChild(row);
  tracker.noteSettingsInteraction(row as unknown as EventTarget);
  failNext = 1;
  store.updateSettings({ productName: "Edited in Settings" });
  assert.equal(tracker.getSaveSummary().state, "saving");
  sync.flushSettingsSync();
  await tick();
  await tick();
  assert.equal(tracker.getSaveSummary().state, "waiting", "a failed push is waiting, not saved");
  assert.equal(tracker.getRowMark(row as unknown as Element)?.state, "waiting");

  // The network returns: sent at once, confirmed by a higher revision.
  const savesBefore = saves;
  sync.retryClientSettingsNow();
  await tick();
  await tick();
  assert.equal(saves, savesBefore + 1);
  assert.equal((serverSettings.product as Record<string, unknown>).productName, "Edited in Settings");
  assert.equal(tracker.getSaveSummary().state, "saved");
  assert.equal(tracker.getRowMark(row as unknown as Element)?.state, "saved");

  // Undo restores the previous value and saves that too.
  const undo = tracker.getSaveSummary().undo;
  assert.ok(undo, "the last confirmed save can be undone");
  undo!();
  assert.equal(store.getState().settings.productName, before);
  sync.flushSettingsSync();
  await tick();
  await tick();
  assert.equal((serverSettings.product as Record<string, unknown>).productName, before);
  assert.equal(tracker.getSaveSummary().state, "reverted");
});
