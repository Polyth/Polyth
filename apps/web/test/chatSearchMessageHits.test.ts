// The phone navigator's message hits: chats a title filter cannot show, listed
// in place with the full search's rows and excerpts, each opening its chat
// (at the matching message for an excerpt), then a way into the full search.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactElement } from "react";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "location", { value: dom.location, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", {
  value: (dom as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement,
  configurable: true,
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const store = await import("../src/store.ts");
const { ChatSearchMessageHits } = await import("../src/components/ChatSearchMessageHits.tsx");
type Hits = Parameters<typeof ChatSearchMessageHits>[0]["hits"];

before(() => {
  const ticket = store.beginProjectListRequest();
  store.publishProjectList(ticket, [
    { id: "p1", name: "Polyth", path: "/repos/polyth", createdAt: 1 },
    { id: "p2", name: "Website", path: "/repos/site", createdAt: 1 },
  ]);
  store.setSessions("p1", [
    { id: "s-deploy", projectId: "p1", title: "Deploy pipeline", status: "working", branch: "feat/release", createdAt: 1, updatedAt: Date.now() - 5000 },
  ]);
});

after(() => { store.setOverlay(null); });

const hits = (query: string, over: Partial<Hits> = {}): Hits => ({
  query,
  failed: false,
  pending: false,
  results: [
    {
      // Matched by its title: the filtered list shows it already.
      sessionId: "s-title", projectId: "p1", title: "Webhook retries", status: "idle", updatedAt: 1, messageHits: 1,
      matches: [{ field: "title", snippet: "Webhook retries" }, { field: "message", snippet: "webhook", seq: 2 }],
    },
    {
      sessionId: "s-deploy", projectId: "p1", title: "Deploy pipeline", status: "working", updatedAt: 1, messageHits: 5,
      matches: [
        { field: "message", snippet: "…the store calls our webhook after…", ranges: [[21, 28]], seq: 42, role: "assistant", time: Date.now() - 60_000 },
        { field: "message", snippet: "add the webhook", ranges: [[8, 15]], seq: 7, role: "user", time: Date.now() - 120_000 },
      ],
    },
    {
      // Not paged in on this client: the server's own row still shows.
      sessionId: "s-remote", projectId: "p2", title: "Landing copy", status: "archived", updatedAt: 1, messageHits: 1,
      matches: [{ field: "message", snippet: "any service with a webhook", ranges: [[19, 26]], seq: 3, role: "user" }],
    },
  ],
  ...over,
});

async function mount(element: () => ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element()); });
  return {
    container,
    rerender: async (next: () => ReactElement) => { await act(async () => { root.render(next()); }); },
    unmount: async () => { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

const text = (root: ParentNode, selector: string) => [...root.querySelectorAll(selector)].map((el) => el.textContent ?? "");

test("message-only hits list in place with the full search's rows, excerpts and project", async () => {
  const opened: string[] = [];
  const view = await mount(() => createElement(ChatSearchMessageHits, { hits: hits("webhook"), onOpen: (id: string, seq?: number) => opened.push(`${id}@${seq ?? "-"}`) }));
  const { container } = view;
  assert.equal(container.querySelector('[role="separator"]')?.textContent, "Found in messages: 2");
  assert.deepEqual(text(container, ".session-search-row--session .session-search-title"), ["Deploy pipeline", "Landing copy"],
    "a title hit is the filtered list's, not repeated here");
  assert.deepEqual(text(container, ".session-search-project"), ["Polyth", "Website"]);
  assert.deepEqual(text(container, ".session-search-row--message .session-search-snippet"), [
    "Agent: …the store calls our webhook after…",
    "You: add the webhook",
    "You: any service with a webhook",
  ]);
  assert.deepEqual(text(container, ".session-search-mark"), ["webhook", "webhook", "webhook"]);
  assert.equal(container.querySelector('[role="option"]'), null, "plain buttons outside a listbox");
  assert.equal(container.querySelector(".session-search-more")?.textContent, "+3 more");

  const buttons = [...container.querySelectorAll<HTMLButtonElement>("button.session-search-row")];
  await act(async () => { buttons[0]!.click(); buttons[1]!.click(); buttons[4]!.click(); });
  assert.deepEqual(opened, ["s-deploy@-", "s-deploy@42", "s-remote@3"]);

  const link = container.querySelector<HTMLButtonElement>(".chat-search-messages-row")!;
  assert.equal(link.textContent, "All chats and messages for “webhook”");
  await act(async () => { link.click(); });
  assert.equal(store.getState().overlay, "search");
  assert.equal(store.getState().sessionSearchSeed?.query, "webhook");
  await view.unmount();
});

test("the last answer stays while the next keystroke is pending; nothing without message hits", async () => {
  const onOpen = () => {};
  const view = await mount(() => createElement(ChatSearchMessageHits, { hits: hits("webhook"), onOpen }));
  await view.rerender(() => createElement(ChatSearchMessageHits, { hits: { query: "webhooks", results: [], failed: false, pending: true }, onOpen }));
  assert.deepEqual(text(view.container, ".session-search-row--session .session-search-title"), ["Deploy pipeline", "Landing copy"]);
  assert.equal(view.container.querySelector(".chat-search-messages-row")?.textContent, "All chats and messages for “webhooks”");

  const titleOnly = hits("webhooks");
  await view.rerender(() => createElement(ChatSearchMessageHits, { hits: { ...titleOnly, results: titleOnly.results.slice(0, 1) }, onOpen }));
  assert.equal(view.container.innerHTML, "");

  await view.rerender(() => createElement(ChatSearchMessageHits, { hits: { query: "", results: [], failed: false, pending: false }, onOpen }));
  assert.equal(view.container.innerHTML, "");
  await view.unmount();
});

test("a failed lookup offers the full search instead of an empty list", async () => {
  const view = await mount(() => createElement(ChatSearchMessageHits, { hits: hits("webhook", { results: [], failed: true }), onOpen: () => {} }));
  assert.deepEqual(text(view.container, "button"), ["Search messages for “webhook”"]);
  await view.unmount();
});
