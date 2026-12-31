// Settings → Credential Vault: Edit opens the form where its row stands. It
// used to fill the form at the end of the page, so with a few keys saved the
// button looked dead on a phone. Assert on strings and booleans only; never
// pass a DOM node to an assert.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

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
const shown: string[] = [];
dom.HTMLElement.prototype.scrollIntoView = function scrollIntoView(this: { className: string }) { shown.push(this.className); };

type Entry = Record<string, unknown> & { id: string; handle: string; label: string };
const entry = (id: string, handle: string, label: string): Entry => ({
  id, handle, label, purpose: "", kind: "token", scope: "global", approval: "full", revision: 1, createdAt: 1, updatedAt: 1,
});
let own: Entry[] = [];
let space: Entry[] = [];
let patchFails = false;
/** Holds the next reload of the lists until released. */
let hold: Promise<void> | null = null;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input), "http://localhost").pathname;
  const method = init?.method ?? "GET";
  const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  if (path === "/api/secure-safe/access") return reply({ canManageSpace: true, personal: true });
  if (method === "GET") {
    if (hold) await hold;
    if (path === "/api/secure-safe") return reply(space);
    if (path === "/api/secure-safe/personal") return reply(own);
  }
  if (method === "PATCH") {
    if (patchFails) return reply({ error: "internal", message: "nope" }, 500);
    const id = decodeURIComponent(path.split("/").at(-1)!);
    const body = JSON.parse(String(init!.body)) as Partial<Entry>;
    const patch = (list: Entry[]) => list.map((item) => item.id === id ? { ...item, ...body } as Entry : item);
    own = patch(own);
    space = patch(space);
    return reply([...own, ...space].find((item) => item.id === id));
  }
  return reply({ error: "not-found" }, 404);
}) as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: CredentialVaultPage } = await import("../widgets/CredentialVaultPage.tsx");

const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0)); });

async function mount() {
  own = [entry("p1", "FIRST_KEY", "First key"), entry("p2", "SECOND_KEY", "Second key"), entry("p3", "THIRD_KEY", "Third key")];
  space = [entry("s1", "SHARED_KEY", "Shared key")];
  touch = false;
  patchFails = false;
  hold = null;
  shown.length = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(CredentialVaultPage)));
  await settle();
  /** Every section as its heading and what it lists: rows, or the open form. */
  const outline = () => [...host.querySelectorAll("section")].map((section) => [
    section.querySelector("h3")?.textContent ?? "",
    ...[...section.querySelector(".settings-section-body")!.children].map((child) =>
      child.querySelector(".credential-vault-handle")?.textContent
        ?? `form: ${child.querySelector("h4")?.textContent ?? "add"}`),
  ]);
  const button = (text: string, handle?: string) => {
    const scope = handle
      ? [...host.querySelectorAll(".set-row")].find((row) => row.querySelector(".credential-vault-handle")?.textContent === handle)
      : host;
    const found = [...(scope?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((item) => item.textContent === text);
    assert.ok(found, `${text} is offered${handle ? ` on ${handle}` : ""}`);
    return found;
  };
  const press = async (text: string, handle?: string) => {
    await act(async () => { button(text, handle).click(); });
    await settle();
  };
  const type = (index: number, text: string) => act(async () => {
    const input = host.querySelectorAll("form.credential-vault-form input")[index]!;
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  const submit = () => act(async () => {
    host.querySelector("form.credential-vault-form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
  });
  /** The row whose Edit button holds the focus. */
  const focusedRow = () => document.activeElement?.textContent === "Edit"
    ? document.activeElement.closest(".set-row")?.querySelector(".credential-vault-handle")?.textContent
    : undefined;
  return { host, outline, press, type, submit, focusedRow, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

const LIST = [
  ["Your credentials", "FIRST_KEY", "SECOND_KEY", "THIRD_KEY"],
  ["Space credentials", "SHARED_KEY"],
  ["Add credential", "form: add"],
];

test("Edit opens the form in the row's place and Cancel gives the row back", async () => {
  const page = await mount();
  try {
    assert.deepEqual(page.outline(), LIST);

    await page.press("Edit", "SECOND_KEY");
    assert.deepEqual(page.outline(), [
      ["Your credentials", "FIRST_KEY", "form: Edit “Second key”", "THIRD_KEY"],
      ["Space credentials", "SHARED_KEY"],
    ]);
    assert.ok(shown.includes("credential-vault-edit"), "the whole form is brought into view");
    assert.equal((document.activeElement as HTMLInputElement).value, "Second key", "the caret is in the first field");

    // Another row's Edit moves the form there.
    await page.press("Edit", "SHARED_KEY");
    assert.deepEqual(page.outline(), [
      ["Your credentials", "FIRST_KEY", "SECOND_KEY", "THIRD_KEY"],
      ["Space credentials", "form: Edit “Shared key”"],
    ]);

    shown.length = 0;
    await page.press("Cancel");
    assert.deepEqual(page.outline(), LIST);
    assert.equal(page.focusedRow(), "SHARED_KEY");
    assert.deepEqual(shown, ["set-row settings-row"], "the row is brought back into view");
    const values = [...page.host.querySelectorAll<HTMLInputElement>("form.credential-vault-form input")].map((input) => input.value);
    assert.deepEqual(values, ["", "", "", ""], "the add form starts empty again");
  } finally {
    await page.unmount();
  }
});

test("on touch the title takes the focus, so no keyboard covers the form", async () => {
  const page = await mount();
  try {
    touch = true;
    await page.press("Edit", "FIRST_KEY");
    assert.equal(document.activeElement?.tagName, "H4");
    assert.equal(document.activeElement?.textContent, "Edit “First key”");
  } finally {
    await page.unmount();
  }
});

test("a saved row comes back with its new text, never the old one", async () => {
  const page = await mount();
  try {
    await page.press("Edit", "SECOND_KEY");
    await page.type(0, "Renamed key");
    await page.type(1, "RENAMED_KEY");
    let release = () => {};
    hold = new Promise((resolve) => { release = resolve; });
    await page.submit();
    await settle();
    assert.equal(page.outline()[0]![2], "form: Edit “Second key”", "the form stays until the list is reloaded");

    release();
    hold = null;
    await settle();
    assert.deepEqual(page.outline(), [["Your credentials", "FIRST_KEY", "RENAMED_KEY", "THIRD_KEY"], ...LIST.slice(1)]);
    assert.equal(page.host.textContent?.includes("Renamed key"), true);
    assert.equal(page.focusedRow(), "RENAMED_KEY");
  } finally {
    await page.unmount();
  }
});

test("a failed save keeps the form in place, and its error leaves with it", async () => {
  const page = await mount();
  try {
    patchFails = true;
    await page.press("Edit", "SECOND_KEY");
    await page.submit();
    await settle();
    assert.equal(page.outline()[0]![2], "form: Edit “Second key”");
    assert.match(page.host.querySelector(".credential-vault-edit [role=alert]")?.textContent ?? "", /Could not save/);

    await page.press("Cancel");
    assert.deepEqual(page.outline(), LIST);
    assert.equal(page.host.querySelectorAll("[role=alert]").length, 0, "the add form does not inherit the error");
  } finally {
    await page.unmount();
  }
});
