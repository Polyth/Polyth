// Mounted RepositoryTree: a file opened from outside the tree (a chat link,
// a search result, a resource) must own the strong "selected" highlight, not
// leave it on the file the person opened earlier in the tree.
import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { register } from "node:module";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document as unknown as Document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  localStorage: dom.localStorage,
  location: dom.location,
  getComputedStyle: (element: Element) => dom.getComputedStyle(
    element as unknown as Parameters<Window["getComputedStyle"]>[0],
  ),
  requestAnimationFrame: (callback: FrameRequestCallback) => { callback(0); return 1; },
  cancelAnimationFrame: () => {},
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(dom.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("@polyth/session/web-api");
const { default: RepositoryTree } = await import("../widgets/editor/RepositoryTree.tsx");

const FS: Record<string, string[]> = {
  "": [".github/", ".gitignore", ".scratch/", "docs/", "src/", "README.md"],
  ".scratch": ["out/"],
  ".scratch/out": ["report.pdf"],
  docs: ["guide.md"],
  src: ["components/", "main.ts"],
  "src/components": ["Button.tsx", "Menu.tsx"],
};
// Like the server, dotfiles are listed only when asked for.
api.filesTree = async (_projectId, path, hidden) => {
  return (FS[path ?? ""] ?? []).filter((name) => hidden || !name.startsWith(".")).map((name) => {
    const dir = name.endsWith("/");
    const base = dir ? name.slice(0, -1) : name;
    return { name: base, path: path ? `${path}/${base}` : base, dir };
  });
};

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

let mountIndex = 0;
async function mount(props: Record<string, unknown>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = async (extra: Record<string, unknown> = {}) => act(async () => {
    root.render(createElement(RepositoryTree, {
      projectId: "p", sessionId: "s",
      repository: { repositoryId: "r", alias: "app", path: "/repo", state: "ready" },
      storageNamespace: `tree-active-selection-${mountIndex}`,
      visible: true, activePath: null, compact: true, autoReveal: false,
      onOpenFile: () => {}, onPinFile: () => {},
      onContextMenu: () => {},
      onFocusSearch: () => {},
      ...props, ...extra,
    }));
  });
  mountIndex++;
  await render();
  await settle();
  const rows = () => [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  const row = (name: string) => rows().find((item) => item.querySelector(".ft-name")?.textContent === name);
  return {
    container, rows, row, render,
    names: () => rows().map((item) => item.querySelector(".ft-name")?.textContent),
    active: () => {
      const id = container.querySelector('[role="tree"]')!.getAttribute("aria-activedescendant");
      return id ? document.getElementById(id)?.querySelector(".ft-name")?.textContent : null;
    },
    unmount: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

test("an externally opened file becomes the tree's selected row", async () => {
  const tree = await mount({ activePath: null });
  assert.equal(tree.active(), null, "nothing is selected before a file is opened");
  assert.equal(tree.row("README.md")!.classList.contains("ft-selected"), false);

  // Opened from a chat/resource link: no click in the tree, only activePath.
  await tree.render({ activePath: "README.md" });
  await settle();

  assert.equal(tree.active(), "README.md", "the active row is the file just opened");
  const readme = tree.row("README.md")!;
  assert.ok(readme.classList.contains("ft-selected"), "the strong selected highlight follows the opened file");
  assert.ok(readme.classList.contains("ft-open"), "the thin open highlight still marks it");
  assert.equal(tree.row("src")!.classList.contains("ft-selected"), false);
  await tree.unmount();
});

test("a forced chat-link reveal opens a hidden ignored file even when auto-reveal is off", async () => {
  const tree = await mount({
    activePath: null, autoReveal: false, showHidden: false, hideIgnored: true,
    forceRevealPath: ".scratch/out/report.pdf", forceRevealToken: 1,
  });
  try {
    await tree.render({ activePath: ".scratch/out/report.pdf" });
    await settle();
    assert.ok(tree.row("report.pdf"), "the hidden file's row is revealed despite the hidden/ignored filters");
    assert.equal(tree.active(), "report.pdf", "and the revealed row owns the selection");
  } finally {
    await tree.unmount();
  }
});
