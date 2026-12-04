// The Composer's pending-stack lines, attachment tray, model/effort controls
// and context pie, mounted for real: the rendered HTML in each state must stay
// byte-identical across refactors of ComposerBody. Regenerate the fixture only
// for an intended DOM change: UPDATE_COMPOSER_SNAPSHOT=1.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { Window } from "happy-dom";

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
const { api } = await import("@polyth/session/web-api");
const { activateProject, activateSession, seedSessionCache, setModels } = await import("../src/store.ts");
const { addAttachment, clearAttachments } = await import("../src/attachments.ts");

const FIXTURE = new URL("./fixtures/composerBlocks.snapshot.json", import.meta.url);
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

interface Scenario {
  name: string;
  sessionId: string;
  suggestion?: string;
  attachments?: boolean;
  contextWindow?: boolean;
  clearDraft?: boolean;
  models: "plain" | "thinking";
}
const SCENARIOS: Scenario[] = [
  { name: "plain", sessionId: "s-plain", models: "plain" },
  { name: "suggestion", sessionId: "s-suggest", suggestion: "Run the tests again", models: "plain" },
  { name: "restore line", sessionId: "s-restore", clearDraft: true, models: "plain" },
  { name: "attachments", sessionId: "s-attach", attachments: true, models: "plain" },
  { name: "model and effort controls", sessionId: "s-effort", models: "thinking" },
  { name: "context pie", sessionId: "s-pie", contextWindow: true, models: "plain" },
  { name: "everything", sessionId: "s-all", suggestion: "Summarise the diff", attachments: true, contextWindow: true, models: "thinking" },
];

async function render(scenario: Scenario): Promise<string> {
  const projectId = `p-${scenario.sessionId}`;
  const originalFetch = globalThis.fetch;
  const originalSaveDraft = api.saveDraft;
  api.saveDraft = (async () => ({ draftUpdatedAt: 2 })) as typeof api.saveDraft;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return json(url.includes("/queue") || url.includes("/api/files/search") || url.includes("/mention-candidates") ? [] : {});
  }) as typeof fetch;
  activateProject(projectId);
  setModels(scenario.models === "thinking"
    ? [{ providerID: "test", modelID: "think", name: "Thinking model", connected: true, context: 200_000, variants: ["low", "medium", "high"], defaultVariant: "medium" }]
    : [{ providerID: "test", modelID: "model", name: "Test model", connected: true, context: 200_000 }]);
  seedSessionCache({
    id: scenario.sessionId, projectId, title: "Chat", status: "idle" as const,
    createdAt: 1, updatedAt: 1, draft: "", draftUpdatedAt: 1,
    model: { providerID: "test", modelID: scenario.models === "thinking" ? "think" : "model" },
    ...(scenario.suggestion ? { promptSuggestion: scenario.suggestion } : {}),
    ...(scenario.contextWindow
      ? { contextWindow: { usedTokens: 84_000, limitTokens: 200_000, fraction: 0.42, source: "native" as const, updatedAt: 1 } }
      : {}),
  });
  activateSession(scenario.sessionId);
  if (scenario.attachments) {
    addAttachment(scenario.sessionId, { id: "a1", name: "spec.pdf", mime: "application/pdf", size: 2_480_000, kind: "file", path: "_inbox/spec.pdf" });
    addAttachment(scenario.sessionId, { id: "a2", name: "notes.txt", mime: "text/plain", size: 912, kind: "file", path: "_inbox/notes.txt" });
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(createElement(Composer)); });
    if (scenario.clearDraft) {
      const input = host.querySelector<HTMLTextAreaElement>("textarea[data-composer-input]")!;
      for (const value of ["a draft long enough to be offered back", ""]) {
        await act(async () => {
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
    }
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    return host.innerHTML;
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    if (scenario.attachments) clearAttachments(scenario.sessionId);
    globalThis.fetch = originalFetch;
    api.saveDraft = originalSaveDraft;
  }
}

test("Composer blocks render byte-identical HTML", async () => {
  const actual: Record<string, string> = {};
  for (const scenario of SCENARIOS) actual[scenario.name] = await render(scenario);
  // Each scenario must actually show the block it is named for.
  assert.match(actual.suggestion!, /composer-suggestion"/);
  assert.match(actual["restore line"]!, /composer-restore/);
  assert.match(actual.attachments!, /composer-tray/);
  assert.match(actual["model and effort controls"]!, /composer-effort-trigger/);
  assert.match(actual["context pie"]!, /context-pie|ContextPie|context/i);
  assert.match(actual.everything!, /composer-tray[\s\S]*composer-suggestion|composer-suggestion[\s\S]*composer-tray/);
  if (process.env.UPDATE_COMPOSER_SNAPSHOT === "1") {
    writeFileSync(FIXTURE, `${JSON.stringify(actual, null, 2)}\n`);
    return;
  }
  const expected = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, string>;
  for (const name of Object.keys(actual)) assert.equal(actual[name], expected[name], `state "${name}" changed`);
  assert.deepEqual(Object.keys(actual), Object.keys(expected));
});
