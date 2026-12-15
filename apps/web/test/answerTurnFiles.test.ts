// Mounted check: a turn's edited/created files become links under its final
// answer even when the answer never names them, and a bare basename in the
// answer resolves to that exact changed file — with no agent instruction.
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

const sessionId = "answer-turn-files";
let seq = 0;
const event = (type: string, data: JsonObject): SessionEvent => {
  seq += 1;
  return { id: `ev-${seq}`, sessionId, seq, time: Date.UTC(2026, 9, 14, 9, seq), type, data, v: 1 };
};

test("changed files and a bare basename in the final answer open the exact files", async () => {
  const timeline = document.createElement("div");
  timeline.className = "timeline";
  const host = document.createElement("div");
  timeline.appendChild(host);
  document.body.appendChild(timeline);
  const root = createRoot(host);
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
    const row = answer!.querySelector<HTMLElement>(".turn-files");
    assert.ok(row, "the turn's changed files render under the final answer");
    assert.match(row!.textContent ?? "", /report\.pdf/);
    assert.match(row!.querySelector<HTMLElement>(".resource-link")?.getAttribute("title") ?? "", /^docs\/report\.pdf/);
    const inline = answer!.querySelector<HTMLElement>(".bubble .resource-link");
    assert.ok(inline, "the bare basename in the answer becomes a file link");
    assert.match(inline!.getAttribute("title") ?? "", /^docs\/report\.pdf/);
  } finally {
    await act(async () => {
      activateSession(null);
      setSessions("p-turn-files", []);
    });
    await act(async () => root.unmount());
    timeline.remove();
  }
});
