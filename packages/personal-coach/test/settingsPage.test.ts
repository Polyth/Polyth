// The coach's settings page, mounted for real: every change is sent as it is made, a refused one goes back, and starting over asks first.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { CoachApi, CoachProfileDto } from "../widgets/api.ts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, { window: dom, document: dom.document, HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event });
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: CoachSettingsPage } = await import("../widgets/CoachSettingsPage.tsx");

type Part = Record<string, any>;
const ui = {
  Button: ({ children, onClick }: Part) => h("button", { type: "button", onClick }, children),
  Select: ({ value, options, onChange }: Part) => h("div", { "data-value": value }, options.map((option: Part) => h("button", { key: option.value, type: "button", onClick: () => onChange(option.value) }, option.label))),
  Switch: ({ checked, onChange }: Part) => h("button", { type: "button", role: "switch", "aria-checked": checked, onClick: () => onChange(!checked) }),
  TextInput: (props: Part) => h("input", props),
  SettingsRow: ({ label, hint, children }: Part) => h("div", null, label, hint, children),
  SettingsSection: ({ title, action, itemId, children }: Part) => h("section", { "data-settings-item": itemId }, title, action, children),
};
const profile: CoachProfileDto = { tone: "balanced", initiative: "balanced", timeZone: "Europe/Kyiv", challengeAssumptions: false, onboardingState: "new", updatedAt: 1 };

async function mount({ refuse = false, agree = true } = {}) {
  const sent: object[] = [];
  const asked: string[] = [];
  let resets = 0;
  let stored = profile;
  const api = {
    settings: async () => ({ revision: 1, profile: stored }),
    updateSettings: async (patch: Partial<CoachProfileDto>) => {
      sent.push(patch);
      if (refuse) throw new Error("refused");
      return stored = { ...stored, ...patch };
    },
    resetState: async () => { resets += 1; return { profile: stored }; },
    rematch: async () => ({ devices: [] }),
  } as unknown as CoachApi;
  const at = dom.document.createElement("div") as unknown as HTMLElement;
  const root = createRoot(at);
  await act(async () => {
    root.render(h(CoachSettingsPage, {
      api, ui: ui as never, client: { refresh: async () => {} } as never,
      confirm: async (_message: string, options?: { title?: string }) => { asked.push(options?.title ?? ""); return agree; },
      friendlyError: (action: string, cause: unknown) => `${action}: ${(cause as Error).message}`,
    }));
  });
  const press = (label: string) => act(async () => { [...at.querySelectorAll("button")].find((one) => one.textContent === label)!.click(); });
  const field = () => at.querySelector("input")!;
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(field(), value);
    field().dispatchEvent(new dom.Event("input", { bubbles: true }) as never);
  });
  const leave = () => act(async () => { field().dispatchEvent(new dom.Event("focusout", { bubbles: true }) as never); });
  return { at, sent, asked, press, field, type, leave, resets: () => resets, unmount: () => act(async () => root.unmount()) };
}

test("a choice is sent as it is made, the time zone when its field is left, and there is no Save button", async () => {
  const page = await mount();
  assert.ok([...page.at.querySelectorAll("button")].every((one) => !/save/i.test(one.textContent ?? "")));
  await page.press("Direct");
  assert.equal(page.at.querySelector("[data-value]")!.getAttribute("data-value"), "direct");
  await act(async () => { page.at.querySelector<HTMLElement>('[role="switch"]')!.click(); });
  await page.type("Europe/Riga");
  assert.deepEqual(page.sent, [{ tone: "direct" }, { challengeAssumptions: true }]);
  await page.leave();
  assert.deepEqual(page.sent.slice(2), [{ timeZone: "Europe/Riga" }]);
  assert.equal(page.field().value, "Europe/Riga");
  await page.unmount();
});

test("a refused change goes back and says why", async () => {
  const page = await mount({ refuse: true });
  await page.type("Mars/Olympus");
  await page.leave();
  assert.equal(page.field().value, "Europe/Kyiv");
  assert.match(page.at.querySelector('[role="alert"]')!.textContent ?? "", /refused/);
  await page.unmount();
});

test("starting over asks first", async () => {
  const kept = await mount({ agree: false });
  await kept.press("Start over");
  assert.deepEqual([kept.asked.length, kept.resets()], [1, 0]);
  await kept.unmount();
  const erased = await mount();
  await erased.press("Start over");
  assert.equal(erased.resets(), 1);
  await erased.unmount();
});
