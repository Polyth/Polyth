// The warm-runtime settings autosave the whole policy with the revision it was
// based on; there is no Save button.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const dom = new Window({ url: "https://polyth.test/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

const puts: unknown[] = [];
let revision = 4;
let settings: unknown = { mode: "default", idleTtlMinutes: 30, maxWarmWorkspaces: 4 };
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
  if (init?.method === "PUT") {
    const body = JSON.parse(String(init.body)) as { settings: unknown };
    puts.push(body);
    settings = body.settings;
    revision += 1;
  }
  return Response.json({ revision, settings });
}) as typeof fetch;
after(async () => { globalThis.fetch = originalFetch; await dom.happyDOM.close(); });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");
const { default: Page } = await import("../widgets/OpenCodeWarmSettings.tsx");
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

test("choosing a mode saves the whole policy with its revision, with no Save button", async () => {
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => { root.render(createElement(Page)); });
  await wait(30);
  const buttons = [...container.querySelectorAll("button")] as unknown as HTMLButtonElement[];
  const labels = buttons.map((button) => button.textContent ?? "");
  assert.ok(!labels.some((label) => /save|discard/i.test(label)), labels.join("|"));
  assert.equal(buttons.length, 3, "default, custom and off");
  await act(async () => { buttons[2]!.click(); });
  await wait(300);
  assert.deepEqual(puts, [{ settings: { mode: "off", idleTtlMinutes: 30, maxWarmWorkspaces: 4 }, expectedRevision: 4 }]);
  await act(async () => root.unmount());
  resetSettingsAutosaveForTest();
});
