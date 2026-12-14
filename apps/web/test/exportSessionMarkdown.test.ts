// "Export as Markdown" in a session row's menu exports that row's session, not
// the open one, and never silently cuts history: earlier events are loaded
// first, and what cannot be loaded is marked as partial.
import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

const ev = (sessionId: string, seq: number, text: string) => ({
  id: `${sessionId}:${seq}`, sessionId, seq, time: seq, type: "assistant/chunk", data: { partId: `p${seq}`, text }, v: 1,
}) as never;

let failOlder = false;
const asked: string[] = [];
(globalThis as { fetch?: unknown }).fetch = async (url: string) => {
  asked.push(String(url));
  const u = new URL(String(url), "http://127.0.0.1:4400");
  const ok = (body: unknown) => ({ ok: true, status: 200, statusText: "OK", json: async () => body, text: async () => JSON.stringify(body) });
  if (u.pathname.endsWith("/events") && u.searchParams.get("beforeSeq") && !failOlder) return ok([ev("other", 1, "first question")]);
  if (u.pathname.endsWith("/events") && u.searchParams.get("beforeSeq")) return ok([]);
  return ok([]);
};

const { buildSessionMarkdown } = await import("../src/init.ts");
const store = await import("../src/store.ts");

test("a session other than the open one is exported, with its older history loaded first", async () => {
  store.activateSession("open-one");
  store.applyEvents([ev("other", 2, "second question")], { notifySessionEvents: false });
  const out = await buildSessionMarkdown("other");
  assert.equal(out.complete, true);
  assert.ok(out.markdown.includes("first question") && out.markdown.includes("second question"));
  assert.ok(asked.some((url) => url.includes("/api/sessions/other/events") && url.includes("beforeSeq=2")));
  assert.ok(!out.markdown.startsWith(">"), "a complete export carries no partial note");
});

test("history that cannot be loaded is marked partial, never silently cut", async () => {
  failOlder = true;
  store.applyEvents([ev("cut", 5, "late question")], { notifySessionEvents: false });
  const out = await buildSessionMarkdown("cut");
  assert.equal(out.complete, false);
  assert.ok(out.markdown.startsWith("> "), "the file opens with the partial note");
  assert.ok(out.markdown.includes("late question"));
});
