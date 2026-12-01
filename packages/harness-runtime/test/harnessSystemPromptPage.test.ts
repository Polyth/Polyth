import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { Window } from "happy-dom";
import type { WebPackageHost } from "@polyth/web-sdk";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement,
  requestAnimationFrame: (callback: FrameRequestCallback) => { callback(0); return 1; },
  cancelAnimationFrame: () => {},
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let stored = { systemPrompt: "Be brief.", revision: 3 };
const writes: Array<{ path: string; body: unknown }> = [];
globalThis.fetch = (async (input, init) => {
  const url = new URL(String(input), "http://localhost:3000");
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  if (url.pathname !== "/api/harnesses/claude/system-prompt") return json({ error: "not-found" }, 404);
  if ((init?.method ?? "GET") === "GET") return json(stored);
  const body = JSON.parse(String(init!.body)) as { systemPrompt: string; expectedRevision: number };
  writes.push({ path: url.pathname, body });
  if (body.expectedRevision !== stored.revision) return json({ error: "conflict" }, 409);
  stored = { systemPrompt: body.systemPrompt, revision: stored.revision + 1 };
  return json(stored);
}) as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: HarnessSystemPrompt } = await import("../widgets/HarnessSystemPrompt.tsx");

const host = { ui: { locale: { get: () => "en", translate: (key: string) => key } } } as unknown as WebPackageHost;
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

test("the system prompt autosaves with its revision when the field is left", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(HarnessSystemPrompt, { host, harnessId: "claude" })); });
    await wait(50);
    const field = container.querySelector("textarea")!;
    assert.equal(field.value, "Be brief.");
    const noSaveButton = () => {
      assert.equal(container.querySelector(".settings-save-bar"), null);
      assert.deepEqual([...container.querySelectorAll("button")].map((button) => button.textContent ?? "")
        .filter((text) => /^(save|discard|apply|update|revert)\b/i.test(text)), []);
    };
    noSaveButton();

    const type = (text: string) => act(async () => {
      field.focus();
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text);
      field.dispatchEvent(new (dom as unknown as { Event: typeof Event }).Event("input", { bubbles: true }));
    });
    await type("Answer in Ukrainian.");
    await wait(1_000);
    assert.equal(writes.length, 0, "a half-typed prompt never re-provisions a harness");
    await act(async () => { field.blur(); });
    await wait(250);
    assert.deepEqual(writes, [{
      path: "/api/harnesses/claude/system-prompt",
      body: { systemPrompt: "Answer in Ukrainian.", expectedRevision: 3 },
    }]);
    noSaveButton();

    // The same long text changed elsewhere is never replaced without asking.
    stored = { systemPrompt: "From the other device.", revision: stored.revision + 1 };
    await type("From this device.");
    await act(async () => { field.blur(); });
    await wait(250);
    assert.equal(stored.systemPrompt, "From the other device.");
    const keepMine = [...container.querySelectorAll<HTMLButtonElement>(".settings-conflict button")].at(-1);
    assert.ok(keepMine, "the page asks which text to keep");
    await act(async () => { keepMine.click(); });
    await wait(250);
    assert.deepEqual(writes.at(-1)!.body, { systemPrompt: "From this device.", expectedRevision: 5 });
    assert.equal(stored.systemPrompt, "From this device.");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    await dom.happyDOM.close();
  }
});
