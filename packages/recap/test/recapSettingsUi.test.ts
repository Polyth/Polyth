// Session Assist settings autosave: no Save button, the whole record leaves with
// its revision, quiet time only on blur, and the browser cache holds confirmed
// values only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";
import type { WebPackageHost } from "@polyth/web-sdk";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
// The package transport binds fetch when the module loads.
let respond: typeof fetch = async () => new Response("{}", { status: 404 });
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => respond(input, init)) as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createRecapSettings } = await import("../src/recap.ts");
const { recapRoutes } = await import("../src/serverEntry.ts");
const { default: RecapSettings } = await import("../widgets/RecapSettings.tsx");
const { assistSettings, rememberAssistSettings } = await import("../widgets/assistSettings.ts");

const wait = (ms: number) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });

test("settings autosave with a revision, merge a 409 and cache confirmed values only", async () => {
  const scratch = resolve(import.meta.dirname, "../../../.scratch/session-assist");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "settings-ui-"));
  const store = createRecapSettings({ file: join(dir, "assist.json") });
  const routes = recapRoutes({ settings: store, projection: async () => undefined, latestConversationSeq: async () => 0 });
  const sent: Array<Record<string, unknown>> = [];
  const statuses: number[] = [];
  let refuse = false;
  let gate: Promise<void> | null = null;
  respond = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    let status = 404;
    let payload: unknown = {};
    if (method === "PUT") sent.push(body);
    if (method === "PUT" && gate) await gate;
    try {
      if (method === "PUT" && refuse) throw Object.assign(new Error("no"), { code: "forbidden" });
      await routes({ path: String(input), method, body: async () => body, json: (code: number, value: unknown) => { status = code; payload = value; } } as never);
    } catch (error) {
      const code = (error as { code?: string }).code;
      status = code === "conflict" ? 409 : code === "forbidden" ? 403 : 400;
      payload = { error: code, message: (error as Error).message };
    }
    if (method === "PUT") statuses.push(status);
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const host = { ui: { locale: { translate: (key: string) => key } } } as unknown as WebPackageHost;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const toggle = async (label: string) => {
    await act(async () => { container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click(); });
    await wait(400);
  };
  const whole = (change: Record<string, unknown>, expectedRevision: number) => ({
    idleSeconds: 120, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: false,
    showRecap: true, recapLength: "medium", ...change, expectedRevision,
  });
  try {
    await act(async () => { root.render(createElement(RecapSettings, { host })); });
    await wait(50);
    assert.deepEqual(
      [...container.querySelectorAll("button")].filter((button) => /^(save|apply|discard)/i.test(button.textContent ?? "")),
      [],
    );
    assert.equal(container.querySelectorAll(".recap-setting-row").length, 0);
    assert.ok(container.querySelectorAll(".settings-row").length > 0);

    let open!: () => void;
    gate = new Promise<void>((done) => { open = done; });
    await toggle("callouts.title");
    assert.deepEqual(sent, [whole({ showCallouts: true }, 0)]);
    assert.equal(assistSettings()?.showCallouts, false, "an unconfirmed value stays out of the cache");
    gate = null;
    open();
    await wait(50);
    assert.equal(assistSettings()?.showCallouts, true);
    rememberAssistSettings({ idleSeconds: 120, showCallouts: false, revision: 0 });
    assert.equal(assistSettings()?.showCallouts, true, "an overtaken read is ignored");

    // Quiet time leaves with the field, and only as a number.
    sent.length = 0;
    await act(async () => { container.querySelector<HTMLButtonElement>(".settings-fold-toggle")!.click(); });
    const seconds = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    const type = async (value: string) => act(async () => {
      seconds.focus();
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set?.call(seconds, value);
      seconds.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type("");
    await act(async () => { seconds.blur(); });
    await wait(300);
    await type("45");
    await wait(1_000);
    assert.deepEqual(sent, [], "a half-typed number stays in the field");
    await act(async () => { seconds.blur(); });
    await wait(300);
    assert.deepEqual(sent, [whole({ showCallouts: true, idleSeconds: 45 }, 1)]);

    // Another device changed a different field: 409, re-read, merged.
    store.put({ recapLength: "short" });
    sent.length = 0;
    statuses.length = 0;
    await toggle("settings.pages.suggestNextPrompt");
    assert.deepEqual(statuses, [409, 200]);
    assert.deepEqual(sent[1], whole({ showCallouts: true, idleSeconds: 45, recapLength: "short", suggestNextPrompt: false }, 3));
    assert.equal(store.get().recapLength, "short");
    assert.equal(store.get().suggestNextPrompt, false);

    // A refused change is put back and never reaches the cache.
    refuse = true;
    await toggle("callouts.title");
    assert.equal(container.querySelector('[aria-label="callouts.title"]')?.getAttribute("aria-checked"), "true");
    assert.equal(assistSettings()?.showCallouts, true);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    rmSync(dir, { recursive: true, force: true });
  }
});
