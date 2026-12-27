// One long agent turn outgrows the events a chat loads, so its `turn/started`
// is not among them. The composer read that as a chat at rest: Send over a
// running turn, no Stop, and a follow-up that ignored the queue, steer or
// interrupt choice (2026-12-27).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { JsonObject, SessionEvent, SessionStatus } from "@polyth/contracts";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage as unknown as Storage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MouseEvent: dom.MouseEvent,
  PointerEvent: dom.PointerEvent,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.matchMedia = () => ({
  matches: false, media: "", onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  dispatchEvent() { return false; },
});

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Composer } = await import("../src/components/Composer.tsx");
const { tr } = await import("../src/i18n/index.ts");
const { api } = await import("@polyth/session/web-api");
const { activateProject, activateSession, applyEvents, setModels, setSessions } = await import("../src/store.ts");

const PROJECT = "long-turn-project";
const MODEL = { providerID: "anthropic", modelID: "opus" };

/** A chat whose loaded events start in the middle of its log. */
async function longTurn(sessionId: string, status: SessionStatus, run: (chat: {
  primary(): "stop" | "queue" | "send";
  label(): string | null;
  apply(type: string, data: JsonObject): Promise<void>;
  type(text: string): Promise<void>;
  enter(): Promise<void>;
  sent: Array<Record<string, unknown>>;
}) => Promise<void>): Promise<void> {
  const originalFetch = globalThis.fetch;
  const originalSendMessage = api.sendMessage;
  const originalSaveDraft = api.saveDraft;
  const sent: Array<Record<string, unknown>> = [];
  api.sendMessage = (async (_id, body) => { sent.push({ ...body }); return { queueId: "q" }; }) as typeof api.sendMessage;
  api.saveDraft = (async () => ({ draftUpdatedAt: 2 })) as typeof api.saveDraft;
  globalThis.fetch = (async (url: RequestInfo | URL) =>
    new Response(String(url).includes("/api/prompt-history") ? '{"items":[]}' : "[]",
      { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
  let seq = 2_100;
  const event = (type: string, data: JsonObject): SessionEvent => {
    seq += 1;
    return { id: `${sessionId}-${seq}`, sessionId, seq, time: 10_000 + seq, type, data, v: 1 };
  };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const input = () => host.querySelector<HTMLTextAreaElement>("textarea[data-composer-input]")!;
  const queue = () => host.querySelector(".composer-send-split .composer-running-send");
  const stop = () => host.querySelector(".composer-stop-primary");
  try {
    await act(async () => {
      activateProject(PROJECT);
      setModels([{ ...MODEL, name: "Opus", connected: true, harnessId: "claude" } as never]);
      setSessions(PROJECT, [{
        id: sessionId, projectId: PROJECT, title: "Long turn", status, model: MODEL, resolvedHarnessId: "claude",
        createdAt: 1, updatedAt: 1, lastTurnAt: 1,
      }]);
      activateSession(sessionId);
      applyEvents([
        event("assistant/message", { partId: "a1", text: "Still at it." }),
        event("tool/call", { callId: "c1", tool: "bash", input: { command: "npm test" } }),
      ], { notifySessionEvents: false });
      root.render(createElement(Composer));
      await settle();
    });
    await run({
      primary: () => stop() !== null ? "stop" : queue() !== null ? "queue" : "send",
      label: () => (queue() ?? stop() ?? host.querySelector("button.send"))?.getAttribute("aria-label") ?? null,
      apply: (type, data) => act(async () => {
        applyEvents([event(type, data)], { notifySessionEvents: false });
        await settle();
      }),
      type: (text) => act(async () => {
        input().value = text;
        input().dispatchEvent(new Event("input", { bubbles: true }));
        await settle();
      }),
      enter: () => act(async () => {
        input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await settle();
        await settle();
      }),
      sent,
    });
  } finally {
    await act(async () => {
      root.unmount();
      activateSession(null);
      setSessions(PROJECT, []);
    });
    host.remove();
    globalThis.fetch = originalFetch;
    api.sendMessage = originalSendMessage;
    api.saveDraft = originalSaveDraft;
  }
}

for (const status of ["working", "waiting"] as const) {
  test(`a turn older than the loaded events keeps Stop and Queue in the composer (${status})`, async () => {
    await longTurn(`long-${status}`, status, async (chat) => {
      assert.equal(chat.primary(), "stop", "an empty composer stops the running turn");
      await chat.type("One more thing");
      assert.equal(chat.primary(), "queue", "a draft waits behind the running turn");
      assert.equal(chat.label(), tr("composer.queueMessageUntilTheCurrentResponseFinishes"));
      await chat.enter();
      assert.deepEqual(chat.sent.map((body) => [body.text, body.delivery]), [["One more thing", "queue"]]);
    });
  });
}

test("the log ends a turn older than the loaded events before the projection does", async () => {
  await longTurn("long-stopped", "working", async (chat) => {
    assert.equal(chat.primary(), "stop");
    await chat.apply("turn/stopped", { turnId: "t", reason: "completed" });
    assert.equal(chat.primary(), "send", "a closed turn offers no Stop, whatever the projection still says");
  });
});

test("a chat at rest offers Send though its loaded events name no turn", async () => {
  await longTurn("long-idle", "idle", async (chat) => {
    assert.equal(chat.primary(), "send");
    await chat.type("Next task");
    assert.equal(chat.label(), tr("composer.sendMessage"));
  });
});
