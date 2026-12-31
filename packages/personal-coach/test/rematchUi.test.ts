// The REMATCH row of the settings page, mounted for real (React in happy-dom).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { CoachApi, CoachRematchDto } from "../widgets/api.ts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, { window: dom, document: dom.document, HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event });
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { RematchConnect } = await import("../widgets/RematchConnect.tsx");
const { qrModules } = await import("../widgets/qr.ts");

const Button = ({ children, onClick, disabled }: { children: string; onClick(): void; disabled?: boolean }) => h("button", { onClick, disabled }, children);
type Part = { label?: string; title?: string; action?: unknown; children?: unknown };
const ui = {
  Button,
  SettingsRow: ({ label, children }: Part) => h("div", null, label as never, children as never),
  SettingsSection: ({ title, action, children }: Part) => h("section", null, title as never, action as never, children as never),
} as never;
const phone = { id: "d_1", name: "iPhone", platform: "ios", appVersion: "1.4.0", createdAt: 1, lastSeenAt: 1 };
const LINK = "rematch://coach?v=1&u=https%3A%2F%2Fpolyth.example&c=0123456789abcdefghijkl";

test("Connect shows a code, the phone that used it takes its place, and Disconnect removes it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let devices: CoachRematchDto["devices"] = [];
  const api = {
    rematch: async () => ({ devices }),
    rematchCode: async () => ({ link: LINK, expiresAt: Date.now() + 600_000 }),
    rematchDisconnect: async () => ({ devices: devices = [] }),
  } as unknown as CoachApi;
  const at = dom.document.createElement("div");
  const root = createRoot(at as never);
  await act(async () => { root.render(h(RematchConnect, { api, ui, friendlyError: (_action: string, cause: unknown) => String(cause) })); });
  const press = (label: string) => act(async () => { [...at.querySelectorAll("button")].find((one) => one.textContent === label)!.click(); });
  await press("Connect");
  assert.ok(at.querySelector("svg.coach-rematch-qr path")?.getAttribute("d"));
  assert.equal(at.querySelector("a")?.getAttribute("href"), LINK);
  devices = [phone];
  await act(async () => { t.mock.timers.tick(3_000); });
  assert.equal(at.querySelector("svg"), null);
  assert.match(at.textContent, /iPhone/);
  await press("Disconnect");
  assert.doesNotMatch(at.textContent, /iPhone/);
  await act(async () => root.unmount());
});

test("the QR code is the standard one: this matrix was checked against an independent encoder", () => {
  const grid = qrModules("rematch://coach?v", 0)!;
  assert.equal(grid.length, 21);
  assert.equal(grid.map((row) => row.map(Number).join("")).join("/"), "111111100101001111111/100000100011001000001/101110101110101011101/101110100011101011101/101110100110001011101/100000100110001000001/111111101010101111111/000000001100100000000/111011111010111000100/110110011011111010011/100010100011100011111/101000011100010100011/011111100100100000001/000000001011101110101/111111101011110111111/100000101000110010000/101110101101000010001/101110100011101111000/101110101111110111101/100000101110100100010/111111101110100111011");
  assert.equal(qrModules(LINK)!.length, 33);
  assert.equal(qrModules("x".repeat(107)), null, "too long: the link stands alone");
});
