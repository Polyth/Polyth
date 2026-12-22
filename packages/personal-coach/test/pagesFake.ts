// A page of the coach mounted for real (React in happy-dom) with an API that keeps what is changed.
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, Element: dom.Element, Node: dom.Node,
  Event: dom.Event, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent,
  getComputedStyle: (element: never) => dom.getComputedStyle(element), getSelection: () => dom.getSelection(),
  requestAnimationFrame: (run: (at: number) => void) => setTimeout(() => run(0), 0), cancelAnimationFrame: (id: never) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");

type Props = Record<string, unknown> & { children?: ReactNode };
interface Entry { id: string; label: string; onSelect(): void; entries?: Entry[] }
const entry = (item: Entry | "separator"): ReactNode => item !== "separator" && h("div", { key: item.id }, h("button", { type: "button", role: "menuitem", "data-entry": item.id, onClick: item.onSelect }, item.label), (item.entries ?? []).map(entry));
/** A menu's entries always stand open, beside its button. */
export const ui = {
  Button: ({ children, busy: _b, variant: _v, size: _s, iconStart: _i, ...rest }: Props) => h("button", { type: "button", ...rest }, children),
  IconButton: ({ label, icon: _i, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", "aria-label": label, ...rest }),
  TextInput: (props: Props) => h("input", props),
  Textarea: ({ autoGrow: _a, minRows: _n, maxRows: _m, ...rest }: Props) => h("textarea", rest),
  Menu: ({ children, entries, label }: Props) => h("div", { "data-menu": label }, (children as unknown as (trigger: object) => ReactNode)({}), (entries as Entry[]).map(entry)),
};

export const settle = async (): Promise<void> => { for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise((done) => setTimeout(done, 3)); }); };
export async function mount(element: unknown): Promise<{ root: HTMLElement; render(element: unknown): Promise<void>; unmount(): Promise<void> }> {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const react = createRoot(root);
  const render = (next: unknown): Promise<void> => act(async () => { react.render(next as ReactNode); });
  await render(element);
  await settle();
  return { root, render, unmount: () => act(async () => { react.unmount(); root.remove(); }) };
}
export const create = h as unknown as (type: unknown, props: object) => unknown;
export const text = (element: ParentNode | null | undefined): string => ((element as HTMLElement | null)?.textContent ?? "").replace(/\u00a0/g, " ");
export const named = (root: ParentNode, name: string | RegExp, tag = "button"): HTMLElement => {
  const found = [...root.querySelectorAll<HTMLElement>(tag)].find((element) => [element.getAttribute("aria-label"), text(element)].some((said) => said !== null && (typeof name === "string" ? said === name : name.test(said))));
  if (!found) throw new Error(`no ${tag} named ${name} in: ${text(root).slice(0, 400)}`);
  return found;
};
export const click = async (element: Element): Promise<void> => { await act(async () => { (element as HTMLElement).click(); }); await settle(); };
export const press = (key: string, target: EventTarget = document.activeElement ?? document.body): Promise<void> =>
  act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
export const submit = async (root: ParentNode): Promise<void> => {
  await act(async () => { root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await settle();
};
export const focus = (element: HTMLElement): Promise<void> => act(async () => { element.focus(); });
export const write = (field: Element, value: string): Promise<void> => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

/** What a page asks of the conversation, written down. */
export function asked(): { log: Array<[string, unknown?]>; props: object } {
  const log: Array<[string, unknown?]> = [];
  const note = (what: string) => (value?: unknown): void => { log.push([what, value]); };
  return { log, props: { ui, friendlyError: (action: string) => action, open: note("open"), ask: note("ask"), release: note("release"), write: note("write"), changed: note("changed") } };
}
