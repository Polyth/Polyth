import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

// A failed start puts the prompt back in the chat's draft on the server and, in
// the same moment, swaps the composer on screen (the empty-chat one for the
// transcript one, or back). The composer that leaves holds an empty input: its
// farewell save must not replace the words the new one has just taken over
// (2026-12-24: "Your message is back in the composer" over an empty composer,
// and the server copy erased too). Mounts the real Composer.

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
globalThis.fetch = async () => new Response("{}", { status: 404 });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Composer } = await import("../src/components/Composer.tsx");
const { api } = await import("@polyth/session/web-api");
const { activateProject, activateSession, applyEvents, applyProjectUpsert, getState, upsertSession, useStore } = await import("../src/store.ts");
const { loadDraft } = await import("../src/utils.ts");

const type = (field: HTMLTextAreaElement, value: string) => act(async () => {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const pause = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const failStart = (sessionId: string, seq: number, data: Record<string, unknown> = {}) => act(async () => {
  applyEvents([{
    v: 1, id: `${sessionId}-${seq}`, sessionId, seq, time: seq, type: "session/start-failed", ignorable: true,
    data: { code: "outcome-unknown", message: "Pi did not confirm new_session", text: "turn on the lights", ...data },
  }] as never);
});

const settle = () => act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });

async function mounted(name: string, run: (view: {
  sessionId: string;
  input: () => HTMLTextAreaElement;
  /** One store update replaces the composer and carries the projection `patch`,
   *  as the workspace does when a start fails. */
  swap: (patch?: { draft?: string; draftUpdatedAt?: number }) => Promise<void>;
  saved: string[];
}) => Promise<void>): Promise<void> {
  const originals = { saveDraft: api.saveDraft, events: api.getEvents, worktrees: api.listWorktrees, branches: api.gitBranches };
  const originalError = console.error;
  const projectId = `start-failure-${name}`;
  const sessionId = `${projectId}-chat`;
  const saved: string[] = [];
  api.saveDraft = (async (_id: string, text: string) => { saved.push(text); return { draftUpdatedAt: 900 + saved.length }; }) as typeof api.saveDraft;
  api.getEvents = (async () => []) as typeof api.getEvents;
  api.listWorktrees = (async () => []) as unknown as typeof api.listWorktrees;
  api.gitBranches = (async () => ({ current: "main", branches: [] })) as unknown as typeof api.gitBranches;
  console.error = () => {};
  const row = { id: sessionId, projectId, title: "", status: "unknown" as const, createdAt: 1, updatedAt: 1 };
  applyProjectUpsert({ id: projectId, path: `/projects/${projectId}`, name: projectId, createdAt: 0 });
  activateProject(projectId);
  upsertSession(row);
  activateSession(sessionId);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  // The surface switch: another composer instance per projection revision.
  const Surface = () => {
    const key = useStore((state) => state.sessions.find((item) => item.id === sessionId)?.updatedAt ?? 0);
    return createElement(Composer, { key });
  };
  let revision = row.updatedAt;
  try {
    await act(async () => { root.render(createElement(Surface)); });
    for (let round = 0; round < 6; round++) await settle();
    // The composer that will leave belongs to the open chat.
    await act(async () => { upsertSession({ ...row, updatedAt: ++revision }); });
    for (let round = 0; round < 6; round++) await settle();
    assert.equal(getState().activeSessionId, sessionId);
    await run({
      sessionId,
      saved,
      input: () => {
        const input = host.querySelector<HTMLTextAreaElement>("textarea[data-composer-input]");
        assert.ok(input);
        return input;
      },
      swap: async (patch) => {
        await act(async () => { upsertSession({ ...row, ...patch, updatedAt: ++revision }); });
        for (let round = 0; round < 6; round++) await settle();
      },
    });
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    Object.assign(api, { saveDraft: originals.saveDraft, getEvents: originals.events, listWorktrees: originals.worktrees, gitBranches: originals.branches });
    console.error = originalError;
  }
}

test("a prompt returned by a failed start survives the composer swap", async () => {
  await mounted("returned", async ({ sessionId, input, swap, saved }) => {
    assert.equal(input().value, "");
    await swap({ draft: "turn on the lights", draftUpdatedAt: 500 });
    assert.equal(input().value, "turn on the lights", "the new composer shows the returned words");
    assert.equal(loadDraft(sessionId), "turn on the lights", "the leaving composer did not blank the stored draft");
    // The autosave window passes too: nothing sends an empty draft to the server.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 320)); });
    assert.deepEqual(saved.filter((text) => text === ""), [], "the server copy is not erased");
  });
});

test("words typed just before a composer swap are still saved by the one that leaves", async () => {
  await mounted("typed", async ({ sessionId, input, swap }) => {
    await type(input(), "half a thought");
    await swap();
    assert.equal(loadDraft(sessionId), "half a thought");
  });
});

test("words typed and deleted while the chat was starting do not cost the returned prompt", async () => {
  await mounted("cleared", async ({ sessionId, input, swap, saved }) => {
    await type(input(), "x");
    await pause(300);
    await type(input(), "");
    await pause(300);
    // The unsaved empty edit is on its way to the server when the start fails.
    await swap({ draft: "turn on the lights", draftUpdatedAt: 500 });
    await failStart(sessionId, 8);
    await settle();
    assert.equal(input().value, "turn on the lights");
    assert.equal(loadDraft(sessionId), "turn on the lights");
    await pause(2_900);
    assert.equal(input().value, "turn on the lights");
    assert.equal(saved.at(-1), "turn on the lights", "the server ends with the prompt, not with the empty edit");
    // Deleting it is the person's decision: it does not come back.
    await type(input(), "");
    await pause(300);
    await swap();
    assert.equal(input().value, "");
  });
});

test("newer words in the input are kept, and a chat that is starting again takes nothing back", async () => {
  await mounted("newer", async ({ sessionId, input }) => {
    await type(input(), "something else");
    await failStart(sessionId, 8);
    await settle();
    assert.equal(input().value, "something else");
  });
  await mounted("restarting", async ({ sessionId, input }) => {
    await act(async () => { upsertSession({ ...getState().sessions.find((item) => item.id === sessionId)!, status: "reconciling" }); });
    await failStart(sessionId, 8);
    await settle();
    assert.equal(input().value, "");
  });
});
