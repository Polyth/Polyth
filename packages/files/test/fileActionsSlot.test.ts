// The editor's toolbar has a place for other packages' actions on the open
// file (slot `files.file.actions`). Mounts the REAL FilePane.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { FileActionsContext, WebPackageHost } from "@polyth/web-sdk";

const dom = new Window({ url: "http://localhost:3000/" });
/** The width the shell's media queries see. */
let width = 1280;
const queries = new Set<() => void>();
Object.defineProperty(dom, "matchMedia", {
  value: (query: string) => ({
    get matches() { const max = /max-width: (\d+)px/.exec(query); return max !== null && width <= Number(max[1]); },
    addEventListener: (_type: string, listener: () => void) => { queries.add(listener); },
    removeEventListener: (_type: string, listener: () => void) => { queries.delete(listener); },
  }),
});
Object.assign(globalThis, {
  window: dom, document: dom.document, HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node,
  getComputedStyle: (element: Element) => dom.getComputedStyle(element as never),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "location", { value: dom.location, configurable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: (callback: FrameRequestCallback) => { callback(0); return 1; } });
Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const written: string[] = [];
let refuse = false;
(globalThis as { fetch?: unknown }).fetch = async (url: string, init?: RequestInit) => {
  const { pathname, searchParams } = new URL(String(url), "http://localhost:3000");
  const path = searchParams.get("path") ?? "";
  const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: "", json: async () => body, text: async () => JSON.stringify(body) });
  if (pathname === "/api/files/read") return answer({ path, content: "text\n", truncated: false, revision: "r1" });
  if (pathname === "/api/files/stat") return answer({ path, kind: "file", size: 5, revision: "r1" });
  if (pathname === "/api/files/write") {
    if (refuse) return answer({ error: "io", message: "The disk is full" }, 500);
    written.push((JSON.parse(String(init?.body)) as { content: string }).content);
    return answer({ ok: true, revision: `w${written.length}` });
  }
  return answer({});
};

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { openFileDoc, resetDocsForTest } = await import("../widgets/editor/fileDocs.ts");
const { registerEditorSurface } = await import("../../../apps/web/src/resources/views.ts");
const { registerResourceProvider } = await import("../../../apps/web/src/resources/providers.ts");
const { fileResourceProvider } = await import("../widgets/fileProvider.ts");
const { bindFileActions } = await import("../widgets/fileActions.ts");
const { default: FilePane } = await import("../widgets/editor/FilePane.tsx");
registerResourceProvider(fileResourceProvider);
registerEditorSurface((props) => createElement("div", { className: "editor-code", "data-path": props.path }));

const seen: Array<{ slot: string; context: FileActionsContext }> = [];
const last = () => seen.at(-1)!.context;
const Slot = ((props: { slot: string; context: FileActionsContext }) => {
  seen.push(props);
  return createElement("button", { type: "button", className: "from-package" }, props.context.path);
}) as unknown as WebPackageHost["ui"]["Slot"];

async function mount(props: { path: string; visible?: boolean; sessionId?: string; repositoryId?: string }) {
  resetDocsForTest();
  seen.length = 0;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = async (visible: boolean) => {
    await act(async () => {
      root.render(createElement(FilePane, {
        projectId: "p1", sessionId: props.sessionId ?? null, resource: props.path, visible,
        ...(props.repositoryId ? { repositoryId: props.repositoryId } : {}),
      }));
    });
    for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); });
  };
  await render(props.visible ?? true);
  return { container, render, unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
}

test("the open file is offered to other packages, in a toolbar of its own when the file has none", async () => {
  const bare = await mount({ path: "src/app.ts" });
  try {
    assert.ok(!bare.container.querySelector(".editor-toolbar"), "without a slot nothing changes");
    let unbind = () => {};
    await act(async () => { unbind = bindFileActions(Slot); });
    assert.ok(bare.container.querySelector(".editor-toolbar.is-for-actions > .editor-file-actions > .from-package"));
    assert.equal(seen[0]!.slot, "files.file.actions");
    const { save, ...facts } = last();
    assert.equal(typeof save, "function");
    assert.deepEqual({ ...facts, revision: typeof facts.revision }, { projectId: "p1", sessionId: null, path: "src/app.ts", dirty: false, revision: "number" });
    await act(async () => unbind());
    assert.ok(!bare.container.querySelector(".editor-toolbar"), "and it goes with the package");
  } finally { await bare.unmount(); }

  const unbind = bindFileActions(Slot);
  const document = await mount({ path: "README.md", sessionId: "s1", repositoryId: "repo" });
  try {
    const toolbar = document.container.querySelector(".editor-toolbar")!;
    assert.ok(toolbar.querySelector(".editor-mode-switch") && toolbar.querySelector(".from-package"), "a file with a toolbar keeps one row");
    assert.equal(toolbar.classList.contains("is-for-actions"), false);
    assert.equal(last().sessionId, "s1");
    assert.equal(last().repositoryId, "repo");
  } finally { await document.unmount(); unbind(); }
});

test("a tab in the background offers nothing", async () => {
  const unbind = bindFileActions(Slot);
  const view = await mount({ path: "src/app.ts", visible: false });
  try {
    assert.equal(seen.length, 0);
    assert.ok(!view.container.querySelector(".editor-toolbar"));
    await view.render(true);
    assert.ok(view.container.querySelector(".from-package"));
  } finally { await view.unmount(); unbind(); }
});

test("on a phone the actions take the row under the file's own controls", async () => {
  const unbind = bindFileActions(Slot);
  const resize = (to: number) => act(async () => { width = to; for (const listener of [...queries]) listener(); });
  await resize(390);
  const view = await mount({ path: "README.md" });
  try {
    const [own, offered, ...more] = view.container.querySelectorAll(".editor-toolbar");
    assert.ok(own!.querySelector(".editor-mode-switch"));
    assert.ok(!own!.querySelector(".from-package"));
    assert.ok(offered!.classList.contains("is-for-actions") && offered!.querySelector(".from-package"));
    assert.equal(more.length, 0);
    await resize(1280);
    assert.equal(view.container.querySelectorAll(".editor-toolbar").length, 1);
    assert.ok(view.container.querySelector(".editor-toolbar:not(.is-for-actions) .from-package"));
  } finally { await view.unmount(); await resize(1280); unbind(); }
});

test("an action learns of unsaved edits, can save them, and is told when the file on disk moved on", async () => {
  const unbind = bindFileActions(Slot);
  const view = await mount({ path: "src/app.ts" });
  const doc = openFileDoc("p1", null, "src/app.ts");
  const release = doc.attachSource({ getText: () => "edited\n" });
  try {
    const before = last().revision;
    await act(async () => { doc.markUserEdit(); });
    assert.equal(last().dirty, true);

    refuse = true;
    let saved: boolean | undefined;
    await act(async () => { saved = await last().save(); });
    assert.equal(saved, false, "a failed save is not reported as saved");
    assert.equal(last().dirty, true);

    refuse = false;
    await act(async () => { saved = await last().save(); });
    assert.equal(saved, true);
    assert.deepEqual(written, ["edited\n"]);
    assert.equal(last().dirty, false);
    assert.notEqual(last().revision, before);
  } finally { release?.(); await view.unmount(); unbind(); }
});

test("a row that is only there for the slot takes no room while nobody fills it", () => {
  const css = readFileSync(new URL("../widgets/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.editor-toolbar\.is-for-actions:has\(> \.editor-file-actions:empty\) \{ display: none; \}/);
});
