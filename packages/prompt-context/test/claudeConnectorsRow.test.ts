import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { Window } from "happy-dom";
import type { WebPackageHost } from "@polyth/web-sdk";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, { window: dom, document: dom.document, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage });
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The transport takes `fetch` when it is created, at import.
let respond: (path: string) => Response = () => new Response("[]");
globalThis.fetch = (async (input) => respond(String(input))) as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: ClaudeConnectorsRow } = await import("../widgets/ClaudeConnectorsRow.tsx");

async function mount(answer: Response, locale = "en") {
  const opened: unknown[][] = [];
  const paths: string[] = [];
  respond = (path) => { paths.push(path); return answer; };
  const host = {
    ui: {
      locale: { get: () => locale },
      components: { Button: ({ children, onClick }: { children: unknown; onClick(): void }) => createElement("button", { onClick }, children as string) },
    },
    navigation: { openSettingsPage: (...args: unknown[]) => { opened.push(args); } },
  } as unknown as WebPackageHost;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => { root.render(createElement(ClaudeConnectorsRow, { host })); });
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  return { container, opened, paths, unmount: () => act(async () => { root.unmount(); }) };
}

const rows = (installed: boolean) => new Response(JSON.stringify([{ identity: { id: "claude" }, availability: { installed } }]));

test("the connectors row leads to Claude Code's own settings when it is installed", async () => {
  const view = await mount(rows(true));
  assert.ok(view.paths[0]?.endsWith("/api/harnesses/snapshots?harnessId=claude"));
  assert.match(view.container.textContent ?? "", /turn them off in its settings/);
  await act(async () => { view.container.querySelector("button")!.click(); });
  assert.deepEqual(view.opened, [["harnesses", { itemId: "claude" }]]);
  await view.unmount();
  const uk = await mount(rows(true), "uk");
  assert.match(uk.container.textContent ?? "", /Вимкнути їх можна в його налаштуваннях/);
  await uk.unmount();
});

test("the connectors row stays away when Claude Code is missing or unknown", async () => {
  for (const answer of [rows(false), new Response(JSON.stringify([])), new Response(JSON.stringify({ message: "harness not found" }), { status: 404 })]) {
    const view = await mount(answer);
    assert.equal(view.container.textContent, "");
    await view.unmount();
  }
});
