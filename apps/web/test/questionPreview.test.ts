// Option previews in the question card and its record: which one shows, that
// it is safe text, and that the controls stay a plain radio or checkbox group.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  location: dom.location,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  getComputedStyle: dom.getComputedStyle,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: QuestionPrompt } = await import("../src/components/QuestionCards.tsx");
const { default: QuestionRecord } = await import("../src/components/QuestionRecord.tsx");

const options = [
  { value: "a", label: "Rail", preview: "**Rail** <img src=x onerror=alert(1)><script>alert(2)</script>" },
  { value: "b", label: "Tabs", preview: "┌──┐\n│T │\n└──┘" },
  { value: "c", label: "Plain" },
];
let next = 0;
const message = (type: "single" | "multi", list: object[] = options, more: object = {}) => ({
  kind: "question" as const, id: `question-${++next}`, eventSeq: 1, requestId: `r${next}`, status: "pending" as const, time: 1,
  questions: [{ id: "q", prompt: "Which one?", type, options: list }], ...more,
}) as never;

async function mount(node: Parameters<ReturnType<typeof createRoot>["render"]>[0]) {
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(host as never);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return {
    host,
    inputs: () => [...host.querySelectorAll<HTMLInputElement>(".question-option > input")],
    shown: () => [...host.querySelectorAll<HTMLElement>(".question-preview[data-active]")].map((one) => one.dataset.for),
    open: () => [...host.querySelectorAll<HTMLElement>(".question-preview")].map((one) => one.dataset.for),
    done: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}

test("one choice: the preview follows the focused, then the chosen option", async () => {
  const view = await mount(h(QuestionPrompt, { m: message("single"), sessionId: "s" }));
  try {
    assert.deepEqual(view.shown(), ["a"], "the first one shows there is something to see");
    assert.equal(view.inputs().some((input) => input.checked), false, "and chooses nothing");
    const [a, b, c] = view.inputs() as [HTMLInputElement, HTMLInputElement, HTMLInputElement];
    await act(async () => b.focus());
    assert.deepEqual(view.shown(), ["b"]);
    assert.deepEqual(view.open(), ["a", "b"], "what was open stays, so nothing jumps under a finger");
    await act(async () => { c.focus(); c.click(); });
    assert.deepEqual(view.shown(), [], "an option without one shows none");
    assert.ok(view.host.querySelector(".question-preview-none"));

    const preview = view.host.querySelector<HTMLElement>('.question-preview[data-for="a"]')!;
    assert.equal(a.getAttribute("aria-details"), preview.id);
    assert.equal(preview.closest("label") === null, true, "a press inside a preview chooses nothing");
    assert.equal(view.host.querySelector('[role="radiogroup"]')?.querySelectorAll("input[type=radio]").length, 4);
    assert.equal(preview.querySelectorAll("img, script").length, 0, "raw HTML stays text");
    assert.equal(preview.querySelector("strong")?.textContent, "Rail");
    assert.match(view.host.querySelector('.question-preview[data-for="b"] pre')?.textContent ?? "", /│T │/);
  } finally { await view.done(); }
});

test("many choices: each preview stands under its option", async () => {
  const view = await mount(h(QuestionPrompt, { m: message("multi"), sessionId: "s" }));
  try {
    assert.deepEqual(view.open(), ["a", "b"]);
    assert.equal(view.host.querySelector(".question-options")?.hasAttribute("data-previews"), false, "in today's one column");
    assert.equal(view.host.querySelector('.question-preview[data-for="b"]')?.previousElementSibling?.textContent, "Tabs");
  } finally { await view.done(); }
});

test("options without previews keep today's markup", async () => {
  const view = await mount(h(QuestionPrompt, { m: message("single", [{ value: "a", label: "A" }]), sessionId: "s" }));
  try {
    assert.equal(view.host.querySelectorAll('[class*="question-preview"], [data-previews], [aria-details]').length, 0);
  } finally { await view.done(); }
});

test("the record keeps the chosen option's preview with the question", async () => {
  const view = await mount(h(QuestionRecord, { m: message("single", options, { status: "answered", answers: { q: "b" }, answeredSeq: 2, answeredAt: 2 }) }));
  try {
    assert.match(view.host.querySelector(".question-record-card .question-preview pre")?.textContent ?? "", /│T │/);
    assert.equal(view.host.querySelectorAll(".question-preview").length, 1);
    assert.equal(view.host.querySelector(".question-answer .bubble")?.textContent, "Tabs");
  } finally { await view.done(); }
});
