// Non-sensitive settings toggles reflect at once; a rejection restores the
// previous state, reports, and is not resent.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  location: dom.location,
  history: dom.history,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.fetch = async () => new Response("{}", { status: 404 });

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("@polyth/session/web-api");
const store = await import("../src/store.ts");
const { BehaviorPage } = await import("../src/components/settings/pages.tsx");
const { HarnessMcpServers } = await import("../src/components/settings/HarnessMcpServers.tsx");

type Server = Awaited<ReturnType<typeof api.mcpList>>[number];

function deferred(): { promise: Promise<never>; reject: (error: Error) => void } {
  let reject!: (error: Error) => void;
  const promise = new Promise<never>((_ok, fail) => { reject = fail; });
  return { promise, reject };
}

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function mount(element: ReturnType<typeof createElement>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await flush();
  return {
    container,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const server = (id: string, name: string): Server => ({
  id, name, enabled: true, status: "ready", revision: 1,
  transport: { kind: "stdio", command: name, args: [], envKeys: [] },
} as unknown as Server);

test("a harness's own details list its MCP servers and lead to the MCP page to change them", async () => {
  const original = api.mcpList;
  api.mcpList = (async () => [server("a", "alpha"), { ...server("b", "beta"), enabled: false }]) as typeof api.mcpList;
  const view = await mount(createElement(HarnessMcpServers));
  try {
    const rows = [...view.container.querySelectorAll<HTMLElement>('[role="listitem"]')];
    assert.deepEqual(rows.map((row) => row.querySelector("strong")?.textContent), ["alpha", "beta"]);
    assert.equal(view.container.querySelector('[role="switch"]'), null, "a server is changed in one place");
    const header = view.container.querySelector<HTMLButtonElement>(".settings-section-head button")!;
    for (const open of [rows[1]!.querySelector("button")!, header]) {
      store.consumePendingSettingsPage();
      await act(async () => { open.click(); });
      assert.equal(store.consumePendingSettingsPage(), "mcp");
    }
  } finally {
    await view.unmount();
    api.mcpList = original;
  }
});

test("a behavior policy toggle flips at once and restores its value when the server refuses", async () => {
  const originals = {
    subagentPolicyGet: api.subagentPolicyGet,
    subagentPolicyPut: api.subagentPolicyPut,
    workspaceInstructionsPolicyGet: api.workspaceInstructionsPolicyGet,
    behaviorGet: api.behaviorGet,
  };
  const put = deferred();
  let puts = 0;
  api.subagentPolicyGet = (async () => ({ enabled: true })) as unknown as typeof api.subagentPolicyGet;
  api.workspaceInstructionsPolicyGet = (async () => ({ enabled: false })) as unknown as typeof api.workspaceInstructionsPolicyGet;
  api.behaviorGet = (async () => ({ text: "", revision: "1", pathLabel: "AGENTS.md" })) as unknown as typeof api.behaviorGet;
  api.subagentPolicyPut = (() => { puts += 1; return put.promise; }) as typeof api.subagentPolicyPut;
  const view = await mount(createElement(BehaviorPage));
  await act(async () => { view.container.querySelector<HTMLButtonElement>(".settings-fold-toggle")!.click(); });
  const row = () => view.container.querySelector('[data-settings-item="behavior.favoriteSubagents"]')!;
  const control = () => row().querySelector<HTMLElement>('[role="switch"]')!;
  const isOn = () => control().getAttribute("aria-checked") === "true";
  try {
    assert.equal(isOn(), true);
    await act(async () => { control().click(); });
    assert.equal(isOn(), false, "the toggle flips before the server answers");
    await act(async () => { put.reject(new Error("policy refused")); });
    await flush();
    assert.equal(puts, 1);
    assert.equal(isOn(), true);
    assert.match(store.getState().uiError ?? "", /policy refused/);
  } finally {
    await view.unmount();
    Object.assign(api, originals);
  }
});
