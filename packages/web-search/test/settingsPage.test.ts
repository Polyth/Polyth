// The mounted settings page: every control autosaves the whole record with the
// revision it was based on, and only a Space admin can change it.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { WebPackageHost } from "@polyth/web-sdk";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const dom = new Window({ url: "https://polyth.test/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
const originalFetch = globalThis.fetch;
after(async () => { globalThis.fetch = originalFetch; await dom.happyDOM.close(); });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");

const puts: unknown[] = [];
let role = "admin";
let revision = 3;
let settings: Record<string, unknown> = { enabled: true, provider: "auto", region: "wt-wt", safeSearch: "moderate", maxResults: 8 };
const snapshot = () => ({ version: 1, revision, settings, providers: [], credentialHandles: [], vaultAvailable: true });
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const path = String(input);
  if (path === "/api/spaces") return Response.json({ activeSpaceId: "s1", spaces: [{ id: "s1", role }] });
  if (init?.method === "PUT") {
    const body = JSON.parse(String(init.body)) as { settings: Record<string, unknown>; expectedRevision: number };
    puts.push(body);
    settings = body.settings;
    revision += 1;
  }
  return Response.json(snapshot());
}) as typeof fetch;
const { default: Page, webSearchSettingsSpec } = await import("../widgets/WebSearchSettingsPage.tsx");

const host = {
  ui: {
    locale: { get: () => "en" },
    components: {
      Button: ({ children }: { children: unknown }) => createElement("button", { type: "button" }, children as string),
      Select: () => null,
    },
  },
  navigation: { openSettingsPage: () => {} },
} as unknown as WebPackageHost;

const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
let unmount: (() => Promise<void>) | undefined;
afterEach(async () => { await unmount?.(); unmount = undefined; resetSettingsAutosaveForTest(); });

async function mount() {
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => { root.render(createElement(Page, { host })); });
  await wait(20);
  unmount = async () => { await act(async () => root.unmount()); container.remove(); };
  return container;
}

test("a toggle saves the whole record with its revision, without a Save button", async () => {
  const page = await mount();
  const labels = [...page.querySelectorAll("button")].map((button) => button.textContent ?? "");
  assert.ok(!labels.some((label) => /save|discard/i.test(label)), labels.join("|"));
  await act(async () => { (page.querySelector('[role="switch"]') as unknown as HTMLElement).click(); });
  await wait(400);
  assert.deepEqual(puts, [{
    settings: { enabled: false, provider: "auto", region: "wt-wt", safeSearch: "moderate", maxResults: 8 },
    expectedRevision: 3,
  }]);
});

test("Tavily without a key never leaves the device", () => {
  const invalid = webSearchSettingsSpec.validate!({ enabled: true, provider: "tavily", region: "wt-wt", safeSearch: "off", maxResults: 5 });
  assert.match(String(invalid), /Tavily API key/);
});

test("a member sees the settings read-only", async () => {
  role = "member";
  puts.length = 0;
  const page = await mount();
  const toggle = page.querySelector('[role="switch"]') as unknown as HTMLButtonElement;
  assert.equal(toggle.disabled, true);
  assert.match(page.textContent ?? "", /Only Space admins/);
  await act(async () => { toggle.click(); });
  await wait(250);
  assert.deepEqual(puts, []);
});
