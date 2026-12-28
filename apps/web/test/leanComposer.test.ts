// A composer with one field: what its own mic hears lands in its draft and in
// no other one, and files may go without words.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, CustomEvent: dom.CustomEvent,
  MutationObserver: dom.MutationObserver, getComputedStyle: dom.getComputedStyle.bind(dom), localStorage: dom.localStorage,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { registerSlot } = await import("../src/slots.ts");
const { COMPOSER_DICTATION, requestComposerDictation } = await import("../src/composerInsert.ts");
const { default: LeanComposer } = await import("../src/components/LeanComposer.tsx");

async function mount(props: Record<string, unknown> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const sent: string[] = [];
  const Page = () => {
    const [value, onChange] = useState("");
    return createElement(LeanComposer, { value, onChange, onSend: (text: string) => { sent.push(text); }, placeholder: "Write", voice: true, ...props });
  };
  await act(async () => { root.render(createElement(Page)); });
  return {
    sent, container,
    field: () => container.querySelector("textarea")!,
    send: () => container.querySelector<HTMLButtonElement>(".lean-composer-send")!,
    done: () => act(async () => { root.unmount(); container.remove(); }),
  };
}

test("its own mic writes into its draft, ahead of any other composer", async () => {
  const off = registerSlot("composer.voice", "mic", () => createElement("i", { className: "mic" }));
  const page = await mount();
  const elsewhere: string[] = [];
  const chat = (event: Event) => { elsewhere.push((event as CustomEvent).detail.text); };
  window.addEventListener(COMPOSER_DICTATION, chat);
  try {
    const origin = page.container.querySelector(".mic");
    assert.ok(origin, "the mic stands in the field's line");
    await act(async () => { assert.equal(requestComposerDictation({ runId: "a", text: "коліно", final: false, origin }), true); });
    await act(async () => { requestComposerDictation({ runId: "a", text: "Коліно тягне", final: true, origin }); });
    assert.equal(page.field().value, "Коліно тягне", "an update rewrites the run's words");
    assert.deepEqual(elsewhere, []);

    const other = document.createElement("i");
    await act(async () => { requestComposerDictation({ runId: "b", text: "інший чат", final: false, origin: other }); });
    await act(async () => { requestComposerDictation({ runId: "c", text: "без мікрофона", final: false }); });
    assert.equal(page.field().value, "Коліно тягне", "another mic's words are not taken");
    assert.deepEqual(elsewhere, ["інший чат", "без мікрофона"]);
  } finally {
    window.removeEventListener(COMPOSER_DICTATION, chat);
    await page.done();
    off();
  }
});

test("files go without words; without files an empty field sends nothing", async () => {
  const bare = await mount();
  assert.equal(bare.container.querySelector(".lean-composer-add"), null, "no way in where the owner takes none");
  assert.equal(bare.send().disabled, true);
  await bare.done();

  const file = { id: "f1", name: "analysis.pdf", mime: "application/pdf", size: 10, kind: "file", path: "_inbox/f1-analysis.pdf" };
  const page = await mount({ files: { projectId: "p", value: [file], onChange: () => undefined } });
  assert.ok(page.container.querySelector(".lean-composer-add"));
  assert.match(page.container.textContent ?? "", /analysis\.pdf/);
  assert.equal(page.send().disabled, false);
  await act(async () => { page.container.querySelector("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
  assert.deepEqual(page.sent, [""]);
  await page.done();
});

test("words that need more than a line take the whole width, and what stood beside them goes under", async (t) => {
  // Twenty letters to a line at the one-line width, forty across the card.
  const area = dom.HTMLTextAreaElement.prototype as unknown as HTMLTextAreaElement;
  const whole = dom.HTMLElement.prototype.getBoundingClientRect;
  Object.defineProperty(area, "scrollHeight", { configurable: true, get(this: HTMLTextAreaElement) {
    return 22 * Math.max(1, Math.ceil(this.value.length / (parseFloat(this.style.width) / 10)));
  } });
  dom.HTMLElement.prototype.getBoundingClientRect = function box(this: HTMLElement) {
    const tall = this.closest("[data-tall]") !== null;
    return { width: this.matches("textarea") && !tall ? 200 : 400, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0 } as DOMRect;
  } as unknown as typeof whole;
  t.after(() => { delete (area as { scrollHeight?: number }).scrollHeight; dom.HTMLElement.prototype.getBoundingClientRect = whole; });
  const page = await mount();
  const tall = () => page.container.querySelector(".lean-composer-line")!.hasAttribute("data-tall");
  const type = (words: string) => act(async () => {
    page.field().value = words;
    page.field().dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  try {
    assert.equal(tall(), false, "one line stands between the plus and Send");
    await type("a".repeat(30));
    assert.equal(tall(), true);
    assert.equal(page.field().style.height, "22px", "thirty letters fit one line of the whole width");
    await type("a".repeat(31));
    assert.equal(tall(), true, "it is judged by the narrow line, so it does not go back and forth at the edge");
    await type("a".repeat(12));
    assert.equal(tall(), false);
  } finally { await page.done(); }
});
