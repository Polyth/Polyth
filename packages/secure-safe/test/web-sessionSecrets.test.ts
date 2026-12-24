// The credential form of a session that is not the open chat
// (`session.secret.requests`): the same form a chat shows, read from the
// session's canonical events because the socket follows only the active chat.
// Assert on strings and booleans only; never pass a DOM node to an assert.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  location: dom.location,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: SessionSecrets } = await import("../widgets/SessionSecrets.tsx");
const { setSessions } = await import("../../../apps/web/src/store.ts");

type Fixture = { id: string; sessionId: string; seq: number; time: number; v: number; type: string; data: Record<string, unknown> };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

setSessions("p1", ["saves", "others", "old", "expired"].map((id) => (
  { id, projectId: "p1", title: id, status: "waiting", createdAt: 1, updatedAt: 1 }
)) as never);

const form = (requestId: string, label: string) => ({ requestId, handle: requestId, label, purpose: "Publish the nightly", origin: "agent-tool" });

/** One session's log, served the way the server does; a saved value closes its request. */
function serve(id: string, entries: Array<[type: string, data: Record<string, unknown>]>, window?: number) {
  const log: Fixture[] = [];
  const add = (type: string, data: Record<string, unknown>) => {
    const seq = log.length + 1;
    log.push({ id: `${id}-${seq}`, sessionId: id, seq, time: seq, v: 1, type, data });
  };
  for (const [type, data] of entries) add(type, data);
  const replies: Array<{ path: string; body: unknown }> = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost/");
    if (url.pathname.endsWith("/events/forward")) {
      const after = Number(url.searchParams.get("afterSeq"));
      const events = log.filter((event) => event.seq > after);
      return json({ events, highWater: log.length, cursor: events.at(-1)?.seq ?? after, complete: true });
    }
    if (url.pathname.endsWith("/events")) {
      const before = Number(url.searchParams.get("beforeSeq") ?? Infinity);
      return json(log.filter((event) => event.seq < before).slice(-(window ?? 400)));
    }
    if (url.pathname === "/api/secure-safe/access") return json({ canManageSpace: false, personal: true });
    if (init?.method === "POST") {
      replies.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
      add("secret/resolved", { requestId: "k1", action: "saved", handle: "k1" });
    }
    return json({ ok: true });
  }) as typeof fetch;
  return replies;
}

async function mount(sessionId: string, requestIds?: string[]) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(SessionSecrets, { sessionId, ...(requestIds ? { requestIds } : {}) })); await delay(60); });
  return {
    titles: () => [...host.querySelectorAll(".credential-vault-title")].map((title) => title.textContent),
    host, unmount: () => act(async () => { root.unmount(); host.remove(); }),
  };
}

test("the form of a session in the background takes the value and leaves once it is saved", async () => {
  const replies = serve("saves", [["secret/requested", form("k1", "Nightly token")]]);
  const view = await mount("saves", ["k1"]);
  try {
    assert.deepEqual(view.titles(), ["Nightly token"]);
    const input = view.host.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, "not-a-real-token");
      input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    });
    await act(async () => {
      view.host.querySelector("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      await delay(1_200);
    });
    assert.equal(replies.length, 1);
    assert.match(replies[0]!.path, /^\/api\/sessions\/saves\/.*k1$/, "it answers the session that asked");
    assert.equal(view.host.textContent!.includes("not-a-real-token"), false);
    assert.deepEqual(view.titles(), [], "the session says it is closed, so the form is gone");
  } finally { await view.unmount(); }
});

test("a page that names one request gets that form; one that names none gets all that are open", async () => {
  serve("others", [["secret/requested", form("k1", "First")], ["secret/requested", form("k2", "Second")]]);
  const one = await mount("others", ["k2"]);
  assert.deepEqual(one.titles(), ["Second"]);
  await one.unmount();
  const all = await mount("others");
  assert.deepEqual(all.titles(), ["First", "Second"]);
  await all.unmount();
});

test("a form older than the first window is still found, an expired one is not offered", async () => {
  serve("old", [["secret/requested", form("k1", "Nightly token")], ...Array.from({ length: 5 }, (): [string, Record<string, unknown>] => ["assistant/chunk", { text: "x", partId: "p" }])], 3);
  const old = await mount("old", ["k1"]);
  assert.deepEqual(old.titles(), ["Nightly token"], "paged back to it");
  await old.unmount();
  serve("expired", [["secret/requested", form("k1", "Nightly token")], ["secret/expired", { requestId: "k1" }]]);
  const expired = await mount("expired", ["k1"]);
  assert.deepEqual(expired.titles(), []);
  await expired.unmount();
});
