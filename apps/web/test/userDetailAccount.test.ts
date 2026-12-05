// Settings > Users > a person > Account: mount the real page against a mocked
// server. Someone who never opened their invitation gets a new link here, and
// the owner can delete an account for good instead of leaving it hanging.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "https://polyth.example.org/?settings=users" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  Event: dom.Event,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "location", { value: dom.location, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LINK = `https://polyth.example.org/#invite=pinv_${"a".repeat(43)}`;
const UNTIL = Date.UTC(2026, 11, 10);
interface Call { method: string; path: string }
let calls: Call[] = [];
let pending: number | null = null;
let deleteAnswer: { status: number; body: unknown } = { status: 200, body: { ok: true } };
const json = (status: number, body: unknown) => ({
  ok: status < 400, status, statusText: "", headers: { get: () => null },
  json: async () => body, text: async () => JSON.stringify(body),
});
(globalThis as { fetch?: unknown }).fetch = async (path: string, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  calls.push({ method, path });
  if (path === "/api/auth/status") return json(200, { required: true, authorized: true, scope: "ui-session", csrfToken: "a".repeat(64) });
  if (path === "/api/accounts/usr_olia/private-data") return json(200, { bytes: 0 });
  if (path === "/api/auth/accounts/usr_olia/limits") return json(200, { userId: "usr_olia", limits: null, revision: 0 });
  if (path === "/api/auth/accounts/usr_olia/guardrails") return json(200, { userId: "usr_olia", guardrails: null, revision: 0 });
  if (path === "/api/auth/accounts/usr_olia/permissions") return json(200, { userId: "usr_olia", permissions: [], revision: 0 });
  if (path === "/api/auth/accounts/usr_olia/invitation") {
    if (method === "GET") return json(200, { invitation: pending === null ? null : { expiresAt: pending } });
    if (method === "POST") { pending = UNTIL; return json(200, { code: "x", url: LINK, expiresAt: UNTIL }); }
    if (method === "DELETE") { pending = null; return json(200, { revoked: 1 }); }
  }
  if (path === "/api/accounts/usr_olia/delete" && method === "POST") return json(deleteAnswer.status, deleteAnswer.body);
  if (path.startsWith("/api/projects") || path.startsWith("/api/models")) return json(200, []);
  return json(404, { error: "not-found" });
};

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: UserDetail } = await import("../src/components/settings/UserDetail.tsx");
const { resolveAlert } = await import("../src/alerts.ts");

const settle = async () => { for (let i = 0; i < 12; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const olia = { id: "usr_olia", name: "Olia", login: "olia", status: "active", revision: 3 };

async function mount(account: Record<string, unknown> = olia) {
  calls = [];
  const events: string[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(UserDetail, {
      account: account as never,
      name: String(account.name),
      spaceAccess: null,
      withReauth: <T,>(action: () => Promise<T>) => action(),
      onBack: () => events.push("back"),
      onChanged: async () => { events.push("changed"); },
      onRemoved: (message: string) => events.push(`removed:${message}`),
    }));
  });
  await settle();
  const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text);
  const click = async (node: HTMLElement | undefined) => {
    assert.ok(node, "the control is there");
    await act(async () => { node.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
    await settle();
  };
  await click(button("Account"));
  const unmount = async () => { await act(async () => root.unmount()); container.remove(); };
  return { container, events, button, click, unmount };
}

test("a person who never opened their invitation gets a new link from their page", async () => {
  pending = null;
  const page = await mount();
  assert.match(page.container.textContent ?? "", /A one-time link that lets Olia choose their own password and sign in\./);
  assert.equal(page.button("Revoke"), undefined, "nothing to revoke without a link");

  await page.click(page.button("Create link"));
  assert.ok(calls.some((call) => call.method === "POST" && call.path === "/api/auth/accounts/usr_olia/invitation"));
  const shown = page.container.querySelector<HTMLInputElement>("input[readonly]");
  assert.equal(shown?.value, LINK, "the link shows once, to copy");
  assert.match(page.container.textContent ?? "", /A link works until/);
  assert.ok(page.button("New link"), "a second press replaces it");

  await page.click(page.button("Revoke"));
  assert.ok(calls.some((call) => call.method === "DELETE" && call.path === "/api/auth/accounts/usr_olia/invitation"));
  assert.equal(page.container.querySelector("input[readonly]"), null);
  assert.ok(page.button("Create link"));
  await page.unmount();
});

test("a waiting link shows when it stops working, and can be revoked", async () => {
  pending = UNTIL;
  const page = await mount();
  assert.match(page.container.textContent ?? "", /A link works until/);
  assert.ok(page.button("Revoke"));
  assert.equal(page.container.querySelector("input[readonly]"), null, "the server keeps only a hash: no old link to show");
  await page.unmount();
});

test("the owner deletes an account for good after confirming", async () => {
  pending = null;
  deleteAnswer = { status: 200, body: { ok: true } };
  const page = await mount();
  const remove = page.button("Delete account");
  assert.ok(page.button("Disable account"), "pausing for good stays next to it");
  await act(async () => { remove!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
  assert.ok(!calls.some((call) => call.path === "/api/accounts/usr_olia/delete"), "nothing goes before the confirmation");
  await act(async () => { resolveAlert(true); });
  await settle();
  assert.ok(calls.some((call) => call.method === "POST" && call.path === "/api/accounts/usr_olia/delete"));
  assert.deepEqual(page.events.filter((event) => event.startsWith("removed:")), ["removed:Olia was deleted."]);
  await page.unmount();
});

test("the only owner of a Space is named with the Space to hand over", async () => {
  pending = null;
  deleteAnswer = { status: 409, body: { error: "last-owner", message: "Make someone else an owner of their Spaces first", spaces: ["Olia team"] } };
  const page = await mount();
  await act(async () => { page.button("Delete account")!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
  await act(async () => { resolveAlert(true); });
  await settle();
  assert.match(page.container.textContent ?? "", /Olia is the only owner of Olia team\. Make someone else an owner there first\./);
  assert.ok(!page.events.some((event) => event.startsWith("removed:")));
  await page.unmount();
});

test("an owner or yourself is never invited or deleted here", async () => {
  for (const account of [{ ...olia, instanceOwner: true }, { ...olia, current: true }]) {
    const page = await mount(account);
    assert.equal(page.button("Delete account"), undefined);
    assert.equal(page.button("Create link"), undefined);
    assert.ok(!calls.some((call) => call.path.endsWith("/invitation")), "no invitation is even read");
    await page.unmount();
  }
});
