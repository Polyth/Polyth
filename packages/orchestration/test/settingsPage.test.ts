// The mounted settings page autosaves the whole routing policy with the
// revision it was based on; there is no Save button.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { WebPackageHost } from "@polyth/web-sdk";
import { DEFAULT_POLICY, type OrchestrationState, type RoutingPolicy } from "../src/contracts.ts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const dom = new Window({ url: "https://polyth.test/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, CustomEvent: dom.CustomEvent,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  getComputedStyle: dom.getComputedStyle.bind(dom),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

const puts: Array<{ policy: RoutingPolicy; expectedRevision: string }> = [];
let policy: RoutingPolicy = DEFAULT_POLICY;
let revision = "r1";
const state = (): OrchestrationState => ({
  policy: { ...policy, revision },
  generatedAt: Date.now(),
  roles: [],
  routingAvailable: true,
  harnesses: [],
  shortlist: { agentRows: 0, rows: [], quotas: [], omitted: 0, unlisted: 0, excluded: 0, windowDays: 30 },
  agentText: "",
});
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  if (String(input).includes("/api/settings/behavior/subagents")) return Response.json({ enabled: true });
  if (init?.method === "PUT") {
    const body = JSON.parse(String(init.body)) as (typeof puts)[number];
    puts.push(body);
    policy = body.policy;
    revision = "r2";
  }
  return Response.json(state());
}) as typeof fetch;
after(async () => { globalThis.fetch = originalFetch; await dom.happyDOM.close(); });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resetSettingsAutosaveForTest } = await import("../../../apps/web/src/settings/autosave.ts");
const { policyOf } = await import("../widgets/helpers.ts");
const { default: Page, routingPolicySpec } = await import("../widgets/SettingsPage.tsx");

const host = {
  ui: { locale: { get: () => "en" } },
  errors: { friendly: (title: string) => title },
  navigation: { openSettingsPage: () => {} },
} as unknown as WebPackageHost;
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

test("choosing a mode saves the whole policy with its revision, with no Save button", async () => {
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => { root.render(createElement(Page, { host })); });
  await wait(30);
  const buttons = [...container.querySelectorAll("button")] as unknown as HTMLButtonElement[];
  const labels = buttons.map((button) => button.textContent ?? "");
  assert.ok(!labels.some((label) => /save|discard/i.test(label)), labels.join("|"));
  const other = policyOf(DEFAULT_POLICY).mode === "auto" ? "roles" : "auto";
  const choice = buttons.find((button) => (button.textContent ?? "").includes(`orchestration.mode.${other}`)
    || (button.textContent ?? "") === (other === "roles" ? "By role" : "Automatic"));
  assert.ok(choice, labels.join("|"));
  await act(async () => { choice.click(); });
  await wait(400);
  assert.deepEqual(puts, [{ policy: { ...policyOf(DEFAULT_POLICY), mode: other }, expectedRevision: "r1" }]);
  await act(async () => root.unmount());
  resetSettingsAutosaveForTest();
});

test("a custom role without a name and use never leaves the device", () => {
  const draft = policyOf(DEFAULT_POLICY);
  assert.equal(routingPolicySpec.validate!(draft), null);
  const roles = [...draft.roles, { id: "custom-new", label: "New role", when: "", enabled: true, models: [] }];
  assert.notEqual(routingPolicySpec.validate!({ ...draft, roles }), null);
  assert.equal(routingPolicySpec.validate!({ ...draft, roles: [...draft.roles, { ...roles.at(-1)!, when: "Translations" }] }), null);
});
