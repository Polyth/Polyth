import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

// The phone app's shell origin storage starts empty on every launch. The
// "Sync appearance" OFF choice must survive that through the app-owned store,
// or the restarted app turns sync back ON and takes the other device's look.
test("appearance sync OFF survives a native relaunch with empty origin storage", async () => {
  const dom = new Window({ url: "http://127.0.0.1:4401/" });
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

  const persistence = await import("../src/clientPersistence.ts");
  const native = new Map<string, string>();
  const store = {
    async get(key: string) { return native.get(key) ?? null; },
    async set(key: string, value: string) { native.set(key, value); },
    async remove(key: string) { native.delete(key); },
  };
  persistence.setClientPersistenceBackend(store);
  const hasStoredOff = () => [...native.keys()].some((key) => key.startsWith("p3.appearance-sync-v1."));
  const settle = async (done: () => boolean) => {
    for (let i = 0; i < 50 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  };

  const first = await import("../src/settingsSync.ts");
  assert.equal(first.isAppearanceSyncEnabled(), true, "defaults ON");
  first.setAppearanceSyncEnabled(false);
  await settle(hasStoredOff);
  const stored = [...native.entries()].filter(([key]) => key.startsWith("p3.appearance-sync-v1."));
  assert.equal(stored.length, 1, "OFF is written to the app-owned store");
  assert.equal(stored[0]![1], "0");

  // Relaunch: origin storage is empty, the store is re-installed, and a fresh
  // module instance reads the flag from localStorage first (ON by default).
  localStorage.clear();
  persistence.setClientPersistenceBackend(store);
  // A query string gives a fresh module instance with its launch-time state.
  const relaunched = new URL("../src/settingsSync.ts?relaunch=1", import.meta.url).href;
  const second = await import(relaunched) as typeof first;
  assert.equal(second.isAppearanceSyncEnabled(), true, "empty origin storage alone reads as ON");
  await second.restoreRememberedLook();
  assert.equal(second.isAppearanceSyncEnabled(), false, "the stored OFF is back before sync starts");
  assert.equal(localStorage.getItem("polyth.appearanceSync.v1"), "0");

  // Turning it back ON clears the stored choice, so the next launch is ON.
  second.setAppearanceSyncEnabled(true);
  await settle(() => !hasStoredOff());
  assert.equal(hasStoredOff(), false);

  persistence.setClientPersistenceBackend(null);
});
