// Mounted check: a turn's final answer offers the artifacts the chat made (never
// its code changes) from its own line, and a bare basename in the answer
// resolves to the exact changed file — with no agent instruction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { JsonObject, SessionEvent } from "@polyth/contracts";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  location: dom.location,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  PointerEvent: dom.PointerEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MutationObserver: dom.MutationObserver,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Timeline } = await import("../src/components/Timeline.tsx");
const { activateProject, activateSession, applyEvent, applyProjectUpsert, getState, reduceSessionModel, setSessions } = await import("../src/store.ts");

const { refreshSessionArtifacts } = await import("../src/sessionArtifacts.ts");

const sessionId = "answer-turn-files";
let seq = 0;
const event = (type: string, data: JsonObject): SessionEvent => {
  seq += 1;
  return { id: `ev-${seq}`, sessionId, seq, time: Date.UTC(2026, 9, 14, 9, seq), type, data, v: 1 };
};

type Artifact = { path: string; seq: number; from: "agent" | "person"; size: number; ignored: boolean };
let served: Artifact[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  return new Response(JSON.stringify(url.includes("/api/files/session-artifacts") ? { artifacts: served } : {}), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

test("an answer offers its artifacts and the whole chat's, and a bare basename opens the exact file", async () => {
  const timeline = document.createElement("div");
  timeline.className = "timeline";
  const host = document.createElement("div");
  timeline.appendChild(host);
  document.body.appendChild(timeline);
  const root = createRoot(host);
  const text = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)].map((node) => node.textContent?.trim());
  const click = async (selector: string) => {
    const node = document.body.querySelector<HTMLElement>(selector);
    assert.ok(node, `${selector} is on the page`);
    await act(async () => { node!.click(); });
  };
  try {
    await act(async () => {
      applyProjectUpsert({ id: "p-turn-files", path: "/work/app", name: "App", createdAt: 1 } as never);
      activateProject("p-turn-files");
      setSessions("p-turn-files", [{ id: sessionId, projectId: "p-turn-files", title: "Chat", status: "idle", createdAt: 1, updatedAt: 1 }]);
      activateSession(sessionId);
      for (const ev of [
        event("user/message", { text: "Make the report." }),
        event("turn/started", { turnId: "t1" }),
        event("tool/call", { callId: "c1", tool: "write", input: { file_path: "docs/report.pdf" } }),
        event("tool/result", { callId: "c1", tool: "write", output: "ok", input: { file_path: "docs/report.pdf" } }),
        event("assistant/message", { partId: "a1", text: "Готово: report.pdf" }),
        event("turn/stopped", { turnId: "t1", reason: "completed" }),
      ]) applyEvent(ev);
      root.render(createElement(Timeline, { model: reduceSessionModel(sessionId, getState().events[sessionId] ?? []) }));
    });
    const answer = [...host.querySelectorAll<HTMLElement>(".msg.assistant")]
      .find((row) => row.querySelector(".bubble")?.textContent?.includes("Готово"));
    assert.ok(answer, "final answer rendered");
    assert.equal(answer!.querySelectorAll(".turn-files, .chat-artifacts").length, 0, "no artifacts: no line, and no row of changed files");
    const inline = answer!.querySelector<HTMLElement>(".bubble .resource-link");
    assert.ok(inline, "the bare basename in the answer becomes a file link");
    assert.match(inline!.getAttribute("title") ?? "", /^docs\/report\.pdf/);

    // Turn 1 ends at its answer (5); the person's next message is 7.
    await act(async () => {
      for (const ev of [
        event("user/message", { text: "And a chart.", attachments: [] }),
        event("turn/started", { turnId: "t2" }),
        event("assistant/message", { partId: "a2", text: "Ось графік" }),
        event("turn/stopped", { turnId: "t2", reason: "completed" }),
      ]) applyEvent(ev);
      served = [
        { path: "_inbox/3f0c8a52-6d1e-4b7a-9c55-0a1b2c3d4e5f-from-me.png", seq: 1, from: "person", size: 2048, ignored: true },
        { path: "out/old.zip", seq: 5, from: "agent", size: 1, ignored: false },
        { path: "docs/report.pdf", seq: 5, from: "agent", size: 1536, ignored: false },
        { path: "docs/report.pdf", seq: 9, from: "agent", size: 1536, ignored: false },
        { path: "_inbox/chart.png", seq: 9, from: "agent", size: 10, ignored: true },
      ];
      root.render(createElement(Timeline, { model: reduceSessionModel(sessionId, getState().events[sessionId] ?? []) }));
    });
    await act(async () => { await refreshSessionArtifacts("p-turn-files", sessionId); });
    const lines = [...host.querySelectorAll<HTMLElement>(".chat-response-footer .chat-artifacts")].map((line) => line.textContent);
    assert.deepEqual(lines, ["2 artifacts", "2 artifactsall 3 in chat"], "each answer counts its own; the chat's total stands once");
    assert.equal(document.body.querySelectorAll(".chat-artifacts-shelf").length, 0, "the shelf starts closed");

    await click(".msg.assistant .chat-artifacts button");
    assert.deepEqual(text(".chat-artifacts-shelf .chat-artifacts-name"), ["old.zip", "report.pdf"], "the count opens its own answer's files");
    await click('.chat-artifacts-shelf [role="tab"]:nth-child(2)');
    assert.deepEqual(text(".chat-artifacts-shelf .chat-artifacts-name"), ["report.pdf", "chart.png", "old.zip"], "newest first, each file once");
    await click('.chat-artifacts-shelf [role="tab"]:nth-child(3)');
    assert.deepEqual(text(".chat-artifacts-shelf .chat-artifacts-name"), ["from-me.png"], "the person's own files stand apart, by the names they had");

    const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await click(".chat-artifacts-shelf li .ui-icon-btn");
    assert.ok(document.body.querySelectorAll('[role="menuitem"]').length >= 3, "a file offers its actions");
    await escape();
    assert.equal(document.body.querySelectorAll('[role="menuitem"]').length, 0);
    assert.equal(document.body.querySelectorAll(".chat-artifacts-shelf ul").length, 1, "Escape leaves the file's menu before the shelf");
    await escape();
    assert.equal(document.body.querySelectorAll(".chat-artifacts-shelf ul").length, 0);
  } finally {
    await act(async () => {
      activateSession(null);
      setSessions("p-turn-files", []);
    });
    await act(async () => root.unmount());
    timeline.remove();
  }
});
