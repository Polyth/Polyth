// The chat's composer on a thread that keeps its own words: its parts stand
// where the chat has them, and the owner's line, ways and Stop come in with them.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event, CustomEvent: dom.CustomEvent,
  KeyboardEvent: dom.KeyboardEvent, MutationObserver: dom.MutationObserver, getComputedStyle: dom.getComputedStyle.bind(dom), localStorage: dom.localStorage,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0), cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A phone from the second half on: the shell asks its media queries again. */
let phone = false;
const asked = new Set<() => void>();
const media = (query: string) => ({
  get matches() { return phone && /max-width|coarse/.test(query); }, media: query, onchange: null,
  addListener() {}, removeListener() {}, dispatchEvent: () => false,
  addEventListener: (_: string, listener: () => void) => { asked.add(listener); }, removeEventListener: (_: string, listener: () => void) => { asked.delete(listener); },
});
Object.assign(globalThis, { matchMedia: media });
Object.defineProperty(dom, "matchMedia", { value: media, configurable: true });

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { registerSlot } = await import("../src/slots.ts");
const { default: ThreadComposer } = await import("../src/components/ThreadComposer.tsx");

async function mount(props: Record<string, unknown> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const sent: string[] = [];
  let latest: Record<string, unknown> = props;
  const Page = ({ now }: { now: Record<string, unknown> }) => {
    const [value, onChange] = useState("");
    return createElement(ThreadComposer, { value, onChange, onSend: (text: string) => { sent.push(text); onChange(""); }, placeholder: "Message the agent", voice: true, ...now });
  };
  const draw = (next: Record<string, unknown> = latest) => act(async () => { latest = next; root.render(createElement(Page, { now: next })); });
  await draw();
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector);
  return {
    sent, container, find,
    draw: (more: Record<string, unknown>) => draw({ ...props, ...more }),
    field: () => find<HTMLTextAreaElement>("textarea")!,
    send: () => find<HTMLButtonElement>(".send"),
    stop: () => find<HTMLButtonElement>(".composer-stop-primary"),
    async type(words: string) {
      await act(async () => {
        this.field().value = words;
        this.field().dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
      });
    },
    key: (name: string, more: Record<string, unknown> = {}) => act(async () => {
      (find("textarea") as HTMLElement).dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...more }) as unknown as Event);
    }),
    press: (element: HTMLElement | null) => act(async () => { element!.click(); await new Promise((resolve) => setTimeout(resolve, 5)); }),
    done: () => act(async () => { root.unmount(); container.remove(); }),
  };
}
/** Which of the composer's parts comes first in it. */
const order = (container: HTMLElement, ...selectors: string[]) => {
  const found = selectors.map((selector) => container.querySelector(selector));
  assert.ok(found.every(Boolean), `all of ${selectors.join(", ")} are there`);
  return found.every((element, index) => index === 0 || !!(found[index - 1]!.compareDocumentPosition(element!) & 4));
};
const row = (label: string) => [...document.querySelectorAll<HTMLElement>(".add-menu-item")].find((item) => item.textContent?.includes(label)) ?? null;
const tile = (label: string) => [...document.querySelectorAll<HTMLElement>(".add-menu-tile")].find((item) => item.textContent?.includes(label)) ?? null;

test("the model line stands over the words, the plus, the mic and Send under them", async () => {
  const off = registerSlot("composer.voice", "mic", () => createElement("i", { className: "mic" }));
  const file = { id: "f1", name: "analysis.pdf", mime: "application/pdf", size: 10, kind: "file", path: "_inbox/f1-analysis.pdf" };
  const page = await mount({ config: createElement("button", { type: "button", id: "model" }, "Claude Opus"), files: { projectId: "p", value: [file], onChange: () => undefined } });
  try {
    assert.ok(page.find("form.composer .composer-card"), "the card every theme shapes");
    assert.ok(order(page.container, ".composer-config #model", ".composer-tray", "textarea", ".composer-add-trigger", ".mic", ".send"));
    assert.equal(page.send()!.disabled, false, "files go without words");
    await page.draw({ files: undefined, config: undefined });
    assert.equal(page.find(".composer-config"), null, "no line is kept for a model that is chosen elsewhere");
    assert.equal(page.find(".composer-add-trigger"), null, "nor a plus with nothing behind it");
    assert.equal(page.send()!.disabled, true);
  } finally { await page.done(); off(); }
});

test("Enter sends, Shift+Enter does not, and the arrow up brings back what was sent last", async () => {
  const page = await mount({ lastSent: () => page.sent.at(-1) });
  try {
    await page.key("ArrowUp");
    assert.equal(page.field().value, "", "nothing was sent yet");
    await page.type("  What is low?  ");
    await page.key("Enter", { shiftKey: true });
    assert.deepEqual(page.sent, []);
    await page.key("Enter");
    assert.deepEqual(page.sent, ["What is low?"]);
    assert.equal(page.field().value, "");
    await page.key("ArrowUp");
    assert.equal(page.field().value, "What is low?");
    await page.press(page.send());
    assert.deepEqual(page.sent, ["What is low?", "What is low?"]);
  } finally { await page.done(); }
});

test("while the thread's voice works Send is Stop, until there is something to send", async () => {
  let stopped = 0;
  const page = await mount({ stop: async () => { stopped += 1; } });
  try {
    assert.equal(page.send(), null);
    // Without one of them its touch target covers the whole composer, and a tap on the words stops the work.
    const chat = /className="(stop [^"]+)"/.exec(await readFile(new URL("../src/components/Composer.tsx", import.meta.url), "utf8"));
    assert.equal(page.stop()!.className, chat?.[1], "Stop has the classes of the chat's Stop");
    await page.press(page.stop());
    assert.equal(stopped, 1);
    await page.type("And the blue one");
    assert.equal(page.stop(), null);
    assert.ok(page.send());
    await page.draw({ stop: null });
    await page.type("");
    assert.equal(page.stop(), null, "nothing works: nothing to stop");
  } finally { await page.done(); }
});

test("behind the plus stand the files and the thread's own ways, and nothing of the active chat", async () => {
  const chosen: string[] = [];
  const ways = { label: "How to pass these words on", entries: [
    { id: "later", label: "With the next check", detail: "Nothing starts now", onSelect: () => { chosen.push("later"); } },
    { id: "matter", label: "As a matter of its own", disabled: true, detail: "Words only", onSelect: () => { chosen.push("matter"); } },
  ] };
  const page = await mount({ menu: ways, files: { projectId: "p", value: [], onChange: () => undefined } });
  try {
    await page.press(page.find(".composer-add-trigger"));
    assert.ok(tile("Photos"));
    assert.ok(tile("Files"));
    assert.deepEqual([...document.querySelectorAll(".add-menu-item")].map((item) => item.querySelector(".add-menu-label")!.textContent), ["With the next check", "As a matter of its own"]);
    assert.match(row("With the next check")!.textContent!, /Nothing starts now/);
    assert.equal(row("As a matter")!.getAttribute("aria-disabled"), "true");
    await page.press(row("As a matter"));
    assert.deepEqual(chosen, []);
    await page.press(row("With the next check"));
    assert.deepEqual(chosen, ["later"]);
    assert.equal(document.querySelector(".add-menu"), null, "the choice closes the menu");

    await page.draw({ files: { projectId: "p", value: [], onChange: () => undefined, off: "Files cannot wait for the next check" } });
    await page.press(page.find(".composer-add-trigger"));
    assert.equal(tile("Files")!.getAttribute("aria-disabled"), "true");
    assert.match(document.querySelector(".add-menu-attach-note")!.textContent!, /cannot wait/);
    await page.press(page.find(".composer-add-trigger"));

    let kept = true;
    const chip = { icon: () => createElement("svg"), label: "With the next check", removeLabel: "Say it now", onRemove: () => { kept = false; } };
    await page.draw({ chip });
    assert.match(page.find(".composer-card.is-composer-mode .composer-mode-chip")!.textContent!, /With the next check/);
    await page.type("x");
    await page.key("Backspace");
    assert.equal(kept, true, "words are written: the key is theirs");
    await page.type("");
    await page.key("Backspace");
    assert.equal(kept, false, "an empty field leaves the way, as it leaves a mode of the chat");
  } finally { await page.done(); }
});

test("on a phone it rests as one line and opens into the card once it is written in", async () => {
  await act(async () => { phone = true; for (const listener of [...asked]) listener(); });
  const page = await mount({ config: createElement("i", { id: "model" }), files: { projectId: "p", value: [], onChange: () => undefined } });
  try {
    const root = page.find("form.composer")!;
    assert.ok(root.matches(".composer-mobile.composer-mobile-grid.composer-collapsed"));
    assert.ok(page.find('.mobile-composer-rail .mobile-composer-cell[data-launcher-id="host:add"] .composer-add-trigger'));
    assert.ok(page.find(".mobile-composer-primary .send"));
    await act(async () => { page.field().focus(); await new Promise((resolve) => setTimeout(resolve, 5)); });
    assert.ok(root.matches(".composer-expanded.composer-input-active"));
    await page.type("Good morning");
    assert.ok(root.matches(".composer-has-draft"));
  } finally { await page.done(); }
});
