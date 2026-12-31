// Files settings autosave: no Save button; prompts and outside-file lists leave with their field.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The page's transport keeps the fetch it was built with: tests swap `respond`.
const notFound = async () => new Response("{}", { status: 404 });
let respond: typeof fetch = notFound;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => respond(input, init)) as typeof fetch;

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("@polyth/session/web-api");
const { default: FilesSettings } = await import("../widgets/FilesSettings.tsx");

const typeInto = (control: HTMLTextAreaElement, value: string): void => {
  control.focus();
  Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")?.set?.call(control, value);
  control.dispatchEvent(new Event("input", { bubbles: true }));
};
const openAdvanced = (container: HTMLElement) => act(async () => {
  container.querySelector<HTMLButtonElement>(".settings-fold.is-section .settings-fold-toggle")!.click();
});
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

test("inline AI prompts autosave on blur with the whole record and its revision; a refusal reverts", async () => {
  const originals = { get: api.filesInlineAiSettingsGet, put: api.filesInlineAiSettingsPut };
  const sent: unknown[] = [];
  let refuse = false;
  let stored = { explainPrompt: "Explain {code}", fixPrompt: "Fix {code}", revision: 4 };
  api.filesInlineAiSettingsGet = async () => stored;
  api.filesInlineAiSettingsPut = (async (settings: { explainPrompt: string; fixPrompt: string }) => {
    sent.push(settings);
    if (refuse) throw Object.assign(new Error("disk full"), { status: 400 });
    stored = { explainPrompt: settings.explainPrompt, fixPrompt: settings.fixPrompt, revision: stored.revision + 1 };
    return stored;
  }) as typeof api.filesInlineAiSettingsPut;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(FilesSettings)); });
    await wait(50);
    await openAdvanced(container);
    await wait(50);
    const section = container;
    const explain = container.querySelector<HTMLTextAreaElement>("#files-settings-explain")!;
    const labels = () => [...section.querySelectorAll("button")].map((button) => button.textContent ?? "");
    assert.deepEqual(labels().filter((text) => /^(save|discard|apply|update|revert)\b/i.test(text)), []);
    assert.equal(section.querySelector(".files-settings-status"), null, "no page-local saved text");

    await act(async () => { typeInto(explain, "Explain {code} briefly"); });
    await wait(1_000);
    assert.equal(sent.length, 0, "a half-typed prompt never leaves the field");
    await act(async () => { explain.blur(); });
    await wait(250);
    assert.deepEqual(sent, [{
      explainPrompt: "Explain {code} briefly", fixPrompt: "Fix {code}", modelOverride: "", expectedRevision: 4,
    }]);
    assert.equal(explain.disabled, false, "the field stays editable");

    refuse = true;
    await act(async () => { typeInto(explain, "Refused"); });
    await act(async () => { explain.blur(); });
    await wait(250);
    assert.equal((sent.at(-1) as { expectedRevision: number }).expectedRevision, 5);
    assert.equal(explain.value, "Explain {code} briefly", "a refused change goes back to what is stored");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    api.filesInlineAiSettingsGet = originals.get;
    api.filesInlineAiSettingsPut = originals.put;
  }
});

test("outside-file reads autosave on blur with their revision; an entry the server would refuse stays here", async () => {
  const puts: Array<Record<string, unknown>> = [];
  let stored = { folders: ["/tmp"], extensions: ["png"], revision: 2 };
  respond = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/api/files/external-reads")) return new Response("{}", { status: 404 });
    if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "PUT") {
      const body = JSON.parse(String(init?.body)) as { folders: string[]; extensions: string[] };
      puts.push(body);
      stored = { folders: body.folders, extensions: body.extensions, revision: stored.revision + 1 };
    }
    return new Response(JSON.stringify({ ...stored, defaults: { folders: ["/tmp"], extensions: ["png"] }, editable: true }),
      { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(FilesSettings)); });
    await wait(50);
    await openAdvanced(container);
    await wait(50);
    const section = container.querySelector("#files-settings-external-folders")!.closest("section")!;
    const folders = section.querySelector<HTMLTextAreaElement>("#files-settings-external-folders")!;
    assert.equal(folders.value, "/tmp");
    const labels = [...section.querySelectorAll("button")].map((button) => button.textContent ?? "");
    assert.deepEqual(labels.filter((text) => /^(save|discard|apply|update|revert)\b/i.test(text)), []);

    await act(async () => { typeInto(folders, "/tmp\nrelative/shots"); });
    await act(async () => { folders.blur(); });
    await wait(250);
    assert.equal(puts.length, 0, "a relative folder is held back, not sent and put back");
    assert.ok(section.querySelector('[role="alert"]'), "and marked as not saved");
    assert.equal(folders.value, "/tmp\nrelative/shots", "the typed list stays to be fixed");

    await act(async () => { typeInto(folders, "/tmp\n/srv/shots"); });
    await wait(1_000);
    assert.equal(puts.length, 0, "a half-typed list never leaves the field");
    await act(async () => { folders.blur(); });
    await wait(250);
    assert.deepEqual(puts, [{ folders: ["/tmp", "/srv/shots"], extensions: ["png"], expectedRevision: 2 }]);
    assert.equal(section.querySelector('[role="alert"]'), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    respond = notFound;
  }
});
