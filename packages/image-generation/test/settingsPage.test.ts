// The mounted settings page: toggle and model picker autosave the whole record
// with the revision they were based on; only a Space admin can change it.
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

const gemini = { harnessId: "opencode", providerID: "google", modelID: "img-1", name: "Imagen One", providerName: "Google" };
const gpt = { harnessId: "codex", providerID: "openai", modelID: "gpt-img", name: "GPT Image" };
const puts: any[] = [];
let canEdit = true;
// The page keeps the newest answer by revision, so each test starts higher.
let base = 3;
let revision = base;
let models: unknown[] = [gemini, gpt];
let settings: Record<string, unknown> = { enabled: false };
let modelUnavailable = false;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const path = String(input);
  if (!path.includes("/api/image-generation/settings")) return Response.json({ error: "nope" }, { status: 404 });
  if (init?.method === "PUT") {
    const body = JSON.parse(String(init.body));
    puts.push(body);
    settings = body.settings;
    revision += 1;
  }
  return Response.json({ revision, settings, models, canEdit, ...(modelUnavailable ? { modelUnavailable: true } : {}) });
}) as typeof fetch;
const { default: Page } = await import("../widgets/ImageSettingsPage.tsx");

let selectProps: any;
let opened: unknown[] = [];
const host = {
  ui: {
    locale: { get: () => "en" },
    components: {
      Button: ({ children }: { children: unknown }) => createElement("button", { type: "button" }, children as string),
      Select: (props: any) => {
        selectProps = props;
        return createElement("div", { "data-select": "1", "data-disabled": String(Boolean(props.disabled)) }, props.options.map((option: any) => createElement("span", { key: option.value, className: "opt" }, option.label)));
      },
    },
  },
  navigation: { openSettingsPage: (...args: unknown[]) => { opened = args; } },
} as unknown as WebPackageHost;

const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.(); unmount = undefined; resetSettingsAutosaveForTest();
  puts.length = 0; canEdit = true; base += 100; revision = base; models = [gemini, gpt]; settings = { enabled: false }; modelUnavailable = false; selectProps = undefined; opened = [];
});

async function mount() {
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => { root.render(createElement(Page, { host })); });
  await wait(20);
  unmount = async () => { await act(async () => root.unmount()); container.remove(); };
  return container;
}

test("toggle and select render; options are the eligible models only; the toggle saves with its revision", async () => {
  const page = await mount();
  assert.equal(page.querySelectorAll('[role="switch"]').length, 1);
  assert.equal(page.querySelectorAll('[data-select="1"]').length, 1);
  assert.deepEqual(selectProps.options.map((option: any) => option.label), ["Google · Imagen One", "openai · GPT Image"]);
  assert.equal(selectProps.disabled, true, "select is off while the toggle is off");
  assert.equal(selectProps.placeholder, "Choose a model");
  await act(async () => { (page.querySelector('[role="switch"]') as unknown as HTMLElement).click(); });
  await wait(400);
  assert.deepEqual(puts, [{ settings: { enabled: true }, expectedRevision: base }]);
  assert.match(page.textContent ?? "", /Choose a model to finish turning this on\./);
});

test("choosing a model saves the whole record", async () => {
  settings = { enabled: true };
  const page = await mount();
  assert.equal(selectProps.disabled, false);
  const value = selectProps.options[1].value as string;
  await act(async () => { selectProps.onChange(value); });
  await wait(400);
  assert.deepEqual(puts, [{ settings: { enabled: true, model: { harnessId: "codex", providerID: "openai", modelID: "gpt-img" } }, expectedRevision: base }]);
  assert.ok(!/finish turning this on/.test(page.textContent ?? ""));
});

test("no eligible model: guidance and a button to Providers & Models, no select", async () => {
  models = [];
  const page = await mount();
  assert.equal(page.querySelectorAll('[data-select="1"]').length, 0);
  assert.match(page.textContent ?? "", /No connected model can generate images/);
  assert.match(page.textContent ?? "", /Connect Google Gemini, OpenAI with an API key, or OpenRouter in Providers & Models/);
  const button = [...page.querySelectorAll("button")].find((item) => /Open Providers & Models/.test(item.textContent ?? ""));
  assert.ok(button);
  await act(async () => { (button as unknown as HTMLElement).click(); });
  assert.deepEqual(opened, ["harnesses", { itemId: "opencode", sectionId: "providers-models" }]);
});

test("a saved model that is gone is flagged and kept out of the options", async () => {
  settings = { enabled: true, model: { harnessId: "opencode", providerID: "google", modelID: "retired" } };
  modelUnavailable = true;
  const page = await mount();
  assert.match(page.textContent ?? "", /google · retired is not available right now\. Choose another model\./);
  assert.equal(selectProps.value, "");
  assert.equal(selectProps.options.length, 2);
});

test("a member sees the settings read-only", async () => {
  canEdit = false;
  const page = await mount();
  const toggle = page.querySelector('[role="switch"]') as unknown as HTMLButtonElement;
  assert.equal(toggle.disabled, true);
  assert.equal(selectProps.disabled, true);
  assert.match(page.textContent ?? "", /Only Space admins/);
  await act(async () => { toggle.click(); });
  await wait(250);
  assert.deepEqual(puts, []);
});
