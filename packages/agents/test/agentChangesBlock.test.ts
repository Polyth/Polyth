// The block of proposed changes in the chat of a review: rows that lead to
// their cards, and never the block as it was written for the machine.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window, document: dom.document as unknown as Document, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AgentChangesBlock } = await import("../widgets/AgentChangesBlock.tsx");
const { putAgent, refreshAgents } = await import("../widgets/agentsStore.ts");

const RARER = "{\"heartbeat\":{\"everyMinutes\":480},\"why\":\"86 of 105 checks found “nothing”.\"}";
const SILENT = "{\"notify\":\"off\",\"why\":\"Nobody reads them.\"}";

test("the chat of a review shows what waits for an answer, in words; any other chat shows the block as it is", async () => {
  const task = {
    id: "watch", projectId: "p", title: "Release watch", prompt: "Watch.", enabled: true, kind: "every", everyMinutes: 60, history: [], createdAt: 1, updatedAt: 1, runs: 1,
    proposals: [
      { id: "p1", at: 1, sessionId: "review", change: { kind: "beat", everyMinutes: 480, was: 180 }, why: "86 of 105 checks found “nothing”." },
      { id: "p9", at: 1, sessionId: "older", change: { kind: "pause" }, why: "Nothing came of it." },
    ],
  } as unknown as ScheduleTaskDto;
  let known!: () => void;
  const waits = new Promise<void>((resolve) => { known = resolve; });
  globalThis.fetch = (async () => {
    await waits;
    return new Response(JSON.stringify({ tasks: [task], loopErrors: [] }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const opened: unknown[] = [];
  const host = {
    sessions: { subscribe: () => () => {}, get: (id: string) => ({ id, purpose: id === "review" ? "agents.review" : undefined }) },
    navigation: { openPage: (...args: unknown[]) => { opened.push(args[1]); return true; } },
  } as unknown as WebPackageHost;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const show = (text: string, over: { sessionId?: string; closed?: boolean } = {}) => act(async () => {
    root.render(createElement(AgentChangesBlock, {
      host, lang: "agent-changes", text, closed: over.closed ?? true, context: { blockKey: "b", sessionId: over.sessionId ?? "review" }, source: createElement("pre", null, text),
    }));
  });
  try {
    await show(RARER);
    assert.equal(container.textContent, "", "nothing is said of it before the agents are known");
    known();
    await act(async () => { await refreshAgents(); });
    await show(`${RARER}\n${SILENT}`);
    assert.deepEqual([...container.querySelectorAll("button")].map((row) => row.textContent), ["Check every 8 h?86 of 105 checks found “nothing”."], "the other one was answered");
    await act(async () => { container.querySelector("button")!.click(); });
    assert.deepEqual(opened, ["watch"]);
    await show(SILENT);
    assert.equal(container.textContent, "Nothing here waits for an answer", "it was answered, or the agent could not be changed so");
    await show(RARER.slice(0, 20), { closed: false });
    assert.equal(container.textContent, "In progress", "half a line of it is not shown either");
    await show(RARER, { sessionId: "another-chat" });
    assert.equal(container.querySelector("pre")?.textContent, RARER);
    delete task.proposals;
    await act(async () => { putAgent({ ...task }); });
    await show(RARER);
    assert.equal(container.textContent, "Nothing here waits for an answer");
    await act(async () => { putAgent({ ...task, lastReview: { at: 1, sessionId: "review", state: "running" } }); });
    assert.equal(container.textContent, "In progress", "its turn goes on: what it proposes is not known yet");
  } finally { await act(async () => { root.unmount(); }); container.remove(); }
});
