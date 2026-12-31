// Settings → Credential Vault mounted in happy-dom over a small stand-in for
// its server. Assert on strings and booleans only; never pass a DOM node to an
// assert.
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { SecureSafeEntryView, SecureSafePartition } from "@polyth/contracts";
import { isSecretValueTooShort } from "@polyth/contracts/secret-text";
import type { VaultAccess } from "../widgets/vaultApi.ts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

let touch = false;
dom.matchMedia = ((query: string) => ({
  matches: touch && query.includes("pointer: coarse"),
  media: query,
  addEventListener() {},
  removeEventListener() {},
})) as unknown as typeof dom.matchMedia;

/** What was brought into view, in order. */
export const shown: string[] = [];
dom.HTMLElement.prototype.scrollIntoView = function scrollIntoView(this: { className: string }) { shown.push(this.className); };

export type Entry = SecureSafeEntryView;
export const entry = (id: string, handle: string, label: string, over: Partial<Entry> = {}): Entry => ({
  id, handle, label, purpose: "", kind: "token", scope: "global", approval: "full", revision: 1, createdAt: 1, updatedAt: 1, ...over,
});

interface Write {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

interface Server {
  access: VaultAccess;
  personal: Entry[];
  space: Entry[];
  /** Every change asked for, as sent. */
  writes: Write[];
  /** The error code a change is refused with, if any. */
  refuse: (write: Write) => string | undefined;
  /** Holds the next reload of the lists until it resolves. */
  hold: Promise<void> | null;
}

export const OWNER: VaultAccess = { canManageSpace: true, personal: true, canMove: true };
export const MEMBER: VaultAccess = { canManageSpace: false, personal: true, canMove: false };

export const server: Server = { access: OWNER, personal: [], space: [], writes: [], refuse: () => undefined, hold: null };

/** The mark a value earns; without a new one the entry keeps what it had. */
const shortMark = (value = "", had?: true): Pick<Entry, "valueTooShort"> =>
  (value.trim() ? isSecretValueTooShort(value) : had) ? { valueTooShort: true } : {};

const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input), "http://localhost").pathname;
  const method = init?.method ?? "GET";
  if (path === "/api/secure-safe/access") return reply(server.access);
  const [, own, encoded] = path.match(/^\/api\/secure-safe(\/personal)?(?:\/([^/]+))?$/) ?? [];
  const at: SecureSafePartition = own ? "personal" : "space";
  if (method === "GET") {
    if (server.hold) await server.hold;
    return reply(server[at]);
  }
  const write = { method, path, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} };
  server.writes.push(write);
  const error = server.refuse(write);
  if (error) return reply({ error, message: "refused" }, error === "conflict" ? 409 : 500);
  const { value, partition: to = at, ...fields } = write.body as Partial<Entry> & { value?: string; partition?: SecureSafePartition };
  if (method === "POST") {
    const created = entry(`new-${server.writes.length}`, "", "", { ...fields, ...shortMark(value) });
    server[at] = [...server[at], created];
    return reply(created);
  }
  const id = decodeURIComponent(encoded!);
  const { valueTooShort, ...held } = server[at].find((item) => item.id === id)!;
  const saved: Entry = { ...held, ...shortMark(value, valueTooShort), ...fields };
  server[at] = to === at && method === "PATCH"
    ? server[at].map((item) => item.id === id ? saved : item)
    : server[at].filter((item) => item.id !== id);
  if (method === "DELETE") return reply({ ok: true });
  if (to !== at) server[to] = [...server[to], saved];
  return reply(saved);
}) as typeof fetch;

export const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resolveAlert, useAlert } = await import("../../../apps/web/src/alerts.ts");
const { default: CredentialVaultPage } = await import("../widgets/CredentialVaultPage.tsx");

/** The question the app is asking, if any. */
let asked: { title: string; message: string; confirmLabel: string } | null = null;
function Asked() {
  asked = useAlert();
  return null;
}

export const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0)); });

export async function mount(state: Partial<Server> & { touch?: boolean } = {}) {
  const { touch: onTouch = false, ...given } = state;
  touch = onTouch;
  shown.length = 0;
  Object.assign(server, {
    access: OWNER,
    personal: [entry("p1", "FIRST_KEY", "First key"), entry("p2", "SECOND_KEY", "Second key"), entry("p3", "THIRD_KEY", "Third key")],
    space: [entry("s1", "SHARED_KEY", "Shared key")],
    writes: [],
    refuse: () => undefined,
    hold: null,
  } satisfies Server, given);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  // As in the app: the Settings window around the page is a dialog, and its
  // Escape listener sits on that element, below React's root.
  let closes = 0;
  const settingsWindow = (element: HTMLElement | null) =>
    element?.addEventListener("keydown", (event) => { if (event.key === "Escape") closes += 1; });
  await act(async () => root.render(
    createElement("div", { role: "dialog", ref: settingsWindow }, createElement(CredentialVaultPage), createElement(Asked)),
  ));
  await settle();

  const form = () => host.querySelector("form.credential-vault-form");
  const row = (handle: string) => [...host.querySelectorAll(".settings-list-row")]
    .find((item) => item.querySelector(".credential-vault-handle")?.textContent === handle);
  const button = (text: string, scope: ParentNode = host) =>
    [...scope.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text || item.getAttribute("aria-label") === text);
  const click = async (target: Element | null | undefined, what: string) => {
    assert.ok(target, `${what} is offered`);
    await act(async () => { (target as HTMLElement).click(); });
    await settle();
  };
  const field = (label: string) => {
    const found = [...host.querySelectorAll<HTMLLabelElement>("form.credential-vault-form label")].find((item) => item.textContent?.startsWith(label));
    assert.ok(found, `the form has ${label}`);
    return document.getElementById(found.htmlFor) as HTMLInputElement;
  };

  return {
    host,
    form,
    row,
    field,
    /** The page in order: a form of its own, then every list as its heading
     *  and what stands in it. */
    outline: () => [...host.querySelectorAll(".pkg-credential-vault > .credential-vault-panel, section")].map((block) => [
      block.querySelector("h3")?.textContent ?? "",
      ...[...block.querySelectorAll(".settings-list > *")].map((child) =>
        child.querySelector(".credential-vault-handle")?.textContent ?? `form: ${child.querySelector("h4")?.textContent}`),
    ]),
    has: (text: string) => button(text) !== undefined,
    press: (text: string) => click(button(text), text),
    /** Press anywhere on an entry's row. */
    open: (handle: string) => click(row(handle)?.querySelector(".settings-list-hit"), handle),
    pick: (handle: string) => click(row(handle)?.querySelector(".settings-list-title"), handle),
    type: async (into: Element, text: string) => act(async () => {
      const kind = into.tagName === "TEXTAREA" ? dom.HTMLTextAreaElement : dom.HTMLInputElement;
      Object.getOwnPropertyDescriptor(kind.prototype, "value")!.set!.call(into, text);
      into.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    }),
    submit: async () => {
      await act(async () => {
        form()!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });
      await settle();
    },
    /** Press Escape where the focus is; true when it closes Settings. */
    escape: async (over: { isComposing?: boolean } = {}) => {
      const before = closes;
      await act(async () => {
        document.activeElement!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...over }) as unknown as Event);
      });
      await settle();
      return closes > before;
    },
    asked: () => asked,
    answer: async (value: boolean) => {
      assert.ok(asked, "the app asks first");
      await act(async () => { resolveAlert(value); });
      await settle();
    },
    /** The row that holds the focus. */
    focused: () => document.activeElement?.closest(".settings-list-row")?.querySelector(".credential-vault-handle")?.textContent,
    alerts: () => [...host.querySelectorAll("[role=alert]")].map((item) => item.textContent ?? ""),
    unmount: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}
