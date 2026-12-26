import { after, test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("./tsxHooks.mjs", import.meta.url);
const dom = new Window({ url: "http://127.0.0.1/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, Element: dom.Element, Node: dom.Node,
  Event: dom.Event, MouseEvent: dom.MouseEvent, CustomEvent: dom.CustomEvent,
});
// An iPhone browser: touch first, no vibration API, WebKit's native switch.
Object.defineProperty(globalThis, "navigator", { value: { userAgent: "test" }, configurable: true });
Object.defineProperty(globalThis, "matchMedia", { value: () => ({ matches: true }), configurable: true });
Object.defineProperty(dom.HTMLInputElement.prototype, "switch", { value: false, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Button, IconButton, AddIcon } = await import("../src/components/ui/index.ts");
const { setHapticsMode } = await import("../src/haptics.ts");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
after(() => dom.happyDOM.abort());

const container = document.createElement("div");
document.body.append(container);
const root = createRoot(container);
const label = () => container.querySelector<HTMLLabelElement>(".tap-haptic");
const click = (node: Element) => node.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }) as unknown as Event);

test("a felt control carries the native switch and still acts once per tap", async () => {
  const presses: boolean[] = [];
  // The switch must have toggled before the action, which may unmount it.
  const onClick = () => presses.push(container.querySelector<HTMLInputElement>(".tap-haptic > input")!.checked);
  await act(async () => root.render(createElement(Button, { haptic: true, onClick }, "Done")));
  assert.equal(label()!.getAttribute("aria-hidden"), "true");
  assert.equal(label()!.parentElement!.lastElementChild, label());
  const input = label()!.querySelector("input")!;
  assert.equal(input.hasAttribute("switch"), true);
  assert.equal(input.tabIndex, -1);

  await act(async () => { click(label()!); await sleep(80); });
  assert.deepEqual(presses, [true]);

  // An engine that never toggles the switch does not cost the tap.
  const stuck = (event: Event) => { if (event.target === label()) event.preventDefault(); };
  container.addEventListener("click", stuck, true);
  await act(async () => { click(label()!); await sleep(80); });
  container.removeEventListener("click", stuck, true);
  assert.equal(presses.length, 2);

  // A keyboard or assistive press goes to the button itself.
  await act(async () => container.querySelector("button")!.click());
  assert.equal(presses.length, 3);
});

test("the switch is left out where it has nothing to do", async () => {
  await act(async () => root.render(createElement(Button, null, "Plain")));
  assert.equal(label(), null, "a control that did not ask");
  await act(async () => root.render(createElement(IconButton, { icon: AddIcon, label: "Undo", haptic: true, disabled: true })));
  assert.equal(label(), null, "a disabled control");
  await act(async () => root.render(createElement(IconButton, { icon: AddIcon, label: "Undo", haptic: true })));
  assert.ok(label());
  await act(async () => setHapticsMode("off"));
  assert.equal(label(), null, "vibration switched off on this device");
  await act(async () => { setHapticsMode("all"); root.unmount(); });
});
