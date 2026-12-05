// Contract for the shared DockCard: one anatomy for every decision card in
// the chat column (provider limit, Changes ready, a changed runtime), so the
// cards that stack above the composer cannot drift apart again.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactElement } from "react";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document as unknown as Document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: DockCard } = await import("../src/components/ui/DockCard.tsx");

async function mount(node: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return {
    container,
    async unmount() {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("DockCard renders glyph, title, meta, trailing, body and actions in one order", async () => {
  const card = await mount(createElement(DockCard, {
    tone: "warning",
    className: "role-card",
    role: "status",
    glyph: createElement("svg", { "data-glyph": "warn" }),
    title: "Provider limit reached",
    meta: createElement("span", null, "Work resumes in 3:58:05"),
    trailing: createElement("button", { type: "button" }, "More"),
    actions: createElement("button", { type: "button", className: "ui-dock-card-lead" }, "Resume now"),
  }, createElement("p", { className: "ui-dock-card-note" }, "Body")));
  try {
    const root = card.container.querySelector("section")!;
    assert.deepEqual([...root.classList], ["ui-dock-card", "ui-glass-dock", "role-card"]);
    assert.equal(root.getAttribute("data-tone"), "warning");
    assert.equal(root.getAttribute("role"), "status");
    assert.ok(root.hasAttribute("data-glyph"), "a glyph turns on the body indent");
    assert.deepEqual(
      [...root.children].map((child) => child.className),
      ["ui-dock-card-head", "ui-dock-card-note", "ui-dock-card-actions"],
    );
    const head = root.querySelector(".ui-dock-card-head")!;
    assert.deepEqual(
      [...head.children].map((child) => child.className),
      ["ui-dock-card-glyph", "ui-dock-card-copy", "ui-dock-card-trailing"],
    );
    assert.equal(head.querySelector(".ui-dock-card-glyph")?.getAttribute("aria-hidden"), "true");
    assert.equal(head.querySelector(".ui-dock-card-title")?.textContent, "Provider limit reached");
    assert.equal(head.querySelector(".ui-dock-card-meta")?.textContent, "Work resumes in 3:58:05");
  } finally {
    await card.unmount();
  }
});

test("DockCard leaves out the parts it is not given and defaults to the info tone", async () => {
  const card = await mount(createElement(DockCard, { title: "Changes ready" }));
  try {
    const root = card.container.querySelector("section")!;
    assert.equal(root.getAttribute("data-tone"), "info");
    assert.equal(root.hasAttribute("data-glyph"), false);
    assert.equal(root.querySelector(".ui-dock-card-glyph, .ui-dock-card-meta, .ui-dock-card-trailing, .ui-dock-card-actions"), null);
  } finally {
    await card.unmount();
  }
});

test("the decision cards share DockCard instead of re-declaring its shell", () => {
  const timeline = read("../src/components/Timeline.tsx");
  const isolation = read("../../../packages/git/widgets/IsolationCard.tsx");
  const runtime = read("../src/components/RuntimeEpochBanner.tsx");
  for (const [name, source] of [["RateLimitNotice", timeline], ["IsolationCard", isolation], ["RuntimeEpochBanner", runtime]] as const) {
    assert.match(source, /<DockCard\b/, `${name} renders a DockCard`);
  }
  const styles = read("../src/styles.css");
  const gitStyles = read("../../../packages/git/widgets/styles.css");
  // The shell, head, actions and narrow layout live once, in DockCard.css.
  // The provider-limit card keeps only its own parts (error line, retry rail).
  assert.doesNotMatch(styles, /\.turn-rate-limit(--retry)?(\.ui-glass-dock)?\s*[{,]/);
  assert.doesNotMatch(styles, /\.turn-rate-limit[^{]*\.(ui-notice|picker-chip|switch)/);
  assert.doesNotMatch(styles, /\.runtime-recovery\s*\{[^}]*(border|background|padding):/);
  assert.doesNotMatch(gitStyles, /\.isolation-card(-head|-title|-copy|-meta|-note|-actions|-primary|--warn|--done)\b/);
  assert.doesNotMatch(gitStyles, /@container isolation-card\b/);
  const dock = read("../src/components/ui/DockCard.css");
  assert.match(dock, /@container dock-card \(max-width: 420px\)[\s\S]*\.ui-dock-card-lead \{ flex-basis: 100%; \}/,
    "on a narrow card the forward action takes the full last row");
});
