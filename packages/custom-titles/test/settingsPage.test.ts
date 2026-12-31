// Settings → Custom titles against the real settings store: every change
// autosaves with the whole record and its revision, a rule typed for the title
// model leaves only with its field, and the page has no Save button.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { createCustomTitleSettingsStore } = await import("../src/settingsStore.ts");

type SpaceArgument = Parameters<ReturnType<typeof createCustomTitleSettingsStore>["read"]>[0];

test("custom title settings autosave the whole record; typed rules leave on blur", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-custom-titles-page-"));
  const store = createCustomTitleSettingsStore(() => (
    { path: (relative: string) => join(dir, relative) }) as never);
  const space = { id: "space" } as unknown as SpaceArgument;
  const writes: Array<{ settings: Record<string, unknown>; expectedRevision: number }> = [];

  const dom = new Window({ url: "http://polyth.test/" });
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://polyth.test");
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname !== "/api/custom-titles/settings") return reply(200, []);
    if ((init?.method ?? "GET") === "GET") return reply(200, store.read(space));
    const body = JSON.parse(String(init!.body)) as (typeof writes)[number];
    writes.push(body);
    try {
      return reply(200, store.save(space, body.settings, body.expectedRevision));
    } catch (error) {
      return reply((error as { code?: string }).code === "conflict" ? 409 : 400, { error: (error as { code?: string }).code });
    }
  }) as typeof fetch;

  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { default: Page } = await import("../widgets/CustomTitlesSettingsPage.tsx");
  const host = {
    ui: {
      locale: { get: () => "en" },
      Slot: () => null,
      components: {
        Select: ({ options, onChange, label }: {
          options: Array<{ value: string; label: string }>;
          onChange: (value: string) => void;
          label: string;
        }) => createElement("span", { "data-select": label }, options.map((option) => createElement(
          "button", { key: option.value, type: "button", "data-value": option.value, onClick: () => onChange(option.value) }, option.label,
        ))),
        TextInput: (props: Record<string, unknown>) => createElement("input", props),
        Textarea: (props: Record<string, unknown>) => createElement("textarea", props),
      },
    },
    store: { subscribe: () => () => {}, getSnapshot: () => ({ activeProjectId: null }) },
  };
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
  try {
    await act(async () => { root.render(createElement(Page, { host: host as never })); });
    await wait(50);

    const buttons = () => [...container.querySelectorAll("button")] as unknown as HTMLButtonElement[];
    assert.equal(container.querySelector(".settings-save-bar"), null);
    assert.deepEqual(buttons().map((button) => button.textContent ?? "")
      .filter((text) => /^(save|discard|apply|update|revert)\b/i.test(text)), []);

    await act(async () => { buttons().find((button) => button.getAttribute("data-value") === "always")!.click(); });
    await wait(250);
    assert.equal(writes.length, 1);
    assert.equal(writes[0]!.expectedRevision, 0);
    assert.deepEqual(Object.keys(writes[0]!.settings).sort(),
      ["draftTitles", "generator", "language", "mode", "projectRules", "rules", "style"]);
    assert.equal(writes[0]!.settings.mode, "always");

    await act(async () => { (container.querySelector(".settings-fold-toggle") as unknown as HTMLButtonElement).click(); });
    const rules = container.querySelector("textarea") as unknown as HTMLTextAreaElement;
    await act(async () => {
      rules.focus();
      Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(rules, "Start with a verb");
      rules.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    });
    await wait(1_000);
    assert.equal(writes.length, 1, "a half-typed rule never reaches the title model");
    await act(async () => { rules.blur(); });
    await wait(250);
    assert.equal(writes.length, 2);
    assert.equal(writes[1]!.expectedRevision, 1);
    assert.equal(writes[1]!.settings.rules, "Start with a verb");
    assert.equal(writes[1]!.settings.mode, "always");
    assert.equal(store.read(space).settings.rules, "Start with a verb");
  } finally {
    await act(async () => { root.unmount(); });
    globalThis.fetch = originalFetch;
    await dom.happyDOM.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
