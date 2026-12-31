// The mounted rule page autosaves: the switch at once, the rule text only when
// the person leaves the field, always the whole record with its revision.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { WebPackageHost } from "@polyth/web-sdk";

register("./tsxHooks.mjs", import.meta.url);
const dom = new Window({ url: "https://polyth.test/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

const puts: Array<{ settings: { enabled: boolean; text: string }; expectedRevision: number }> = [];
let revision = 2;
let settings = { enabled: false, text: "Keep a list." };
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
  if (init?.method === "PUT") {
    const body = JSON.parse(String(init.body)) as (typeof puts)[number];
    puts.push(body);
    settings = body.settings;
    revision += 1;
  }
  return Response.json({ revision, settings, active: true });
}) as typeof fetch;
after(async () => { globalThis.fetch = originalFetch; await dom.happyDOM.close(); });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");
const { default: Page } = await import("../widgets/TodoRuleSettingsPage.tsx");

const host = {
  ui: {
    locale: { get: () => "en" },
    components: {
      Button: ({ children, onClick, disabled }: { children: string; onClick(): void; disabled?: boolean }) =>
        createElement("button", { type: "button", onClick, disabled }, children),
      Textarea: (props: Record<string, unknown>) => createElement("textarea", props),
    },
  },
} as unknown as WebPackageHost;

const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

test("switch and rule text autosave the whole record, with no Save button", async () => {
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => { root.render(createElement(Page, { host })); });
  await wait(20);
  const labels = [...container.querySelectorAll("button")].map((button) => button.textContent ?? "");
  assert.ok(!labels.some((label) => /save|discard/i.test(label)), labels.join("|"));

  await act(async () => { (container.querySelector('[role="switch"]') as unknown as HTMLElement).click(); });
  await wait(300);
  assert.deepEqual(puts, [{ settings: { enabled: true, text: "Keep a list." }, expectedRevision: 2 }]);

  await act(async () => { (container.querySelector(".settings-fold-toggle") as unknown as HTMLButtonElement).click(); });
  const area = container.querySelector("textarea") as unknown as HTMLTextAreaElement;
  const setValue = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    area.focus();
    setValue.call(area, "Always plan first.");
    area.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  await wait(1200);
  assert.equal(puts.length, 1, "a half-typed rule never reaches agents");
  await act(async () => { area.blur(); });
  await wait(300);
  assert.deepEqual(puts[1], { settings: { enabled: true, text: "Always plan first." }, expectedRevision: 3 });

  await act(async () => root.unmount());
  resetSettingsAutosaveForTest();
});
