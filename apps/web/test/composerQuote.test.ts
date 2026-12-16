// "Quote in reply" in the composer: the quote joins the draft as its own
// Markdown block, the field draws quote lines like the transcript's
// `.md-quote` through a text layer (the draft text itself never changes), and
// the field's own glyphs only go transparent while the draft holds a quote.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  HTMLTextAreaElement: (dom as unknown as { HTMLTextAreaElement: typeof HTMLTextAreaElement }).HTMLTextAreaElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: (dom as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement, createRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const AdaptiveTextInput = (await import("../src/components/input/AdaptiveTextInput.tsx")).default;
type TextInputHandle = import("../src/components/input/AdaptiveTextInput.tsx").TextInputHandle;
const { caretReachLine, hasQuote, mirrorLines, QUOTE_MIRROR_ATTR } = await import("../src/components/input/quoteMirror.ts");
const { COMPOSER_QUOTE, COMPOSER_REPLACE, drainInserts, joinComposerInsert, requestComposerQuote, requestComposerReplace } = await import("../src/composerInsert.ts");
const { quoteForReply } = await import("../src/selectionActions.ts");
const { parseMarkdown, quoteLineMask } = await import("../src/markdown/parse.ts");
const EventCtor = (dom as unknown as { Event: typeof Event }).Event;

test("a quote joins the draft as its own block; other inserts still join with a space", () => {
  const q = quoteForReply("picked words");
  assert.equal(q, "> picked words\n\n");
  assert.equal(joinComposerInsert("", q), q);
  assert.equal(joinComposerInsert("my note", q), "my note\n\n> picked words\n\n");
  assert.equal(joinComposerInsert("my note  ", q), "my note\n\n> picked words\n\n", "trailing spaces do not stay before the break");
  assert.equal(joinComposerInsert("> earlier\n\n", q), "> earlier\n\n> picked words\n\n", "two quotes stay two blocks");
  assert.equal(joinComposerInsert("> earlier\n", q), "> earlier\n\n> picked words\n\n");
  assert.equal(joinComposerInsert("Explain", "@src/a.ts"), "Explain @src/a.ts");
});

test("the reply under a quote is not part of it", () => {
  const blocks = parseMarkdown(`${quoteForReply("one\ntwo")}my reply`);
  assert.deepEqual(blocks.map((b) => b.kind), ["quote", "para"]);
});

test("the composer marks exactly the lines the transcript renders as a quote", () => {
  const draft = "> real quote\n```sh\n> not a quote\n```\n$$\n> x\n$$\nplain > inline\n  > indented quote";
  assert.deepEqual(quoteLineMask(draft), [true, false, false, false, false, false, false, false, true]);
  const rendered = parseMarkdown(draft).map((b) => b.kind);
  assert.deepEqual(rendered, ["quote", "code", "mathBlock", "para", "quote"]);
  assert.equal(hasQuote("```\n> only code\n```"), false, "a quote-free draft keeps its own glyphs");
});

test("mirror lines mark quote runs and keep the > marks as aligned text", () => {
  assert.equal(hasQuote("plain\ntext"), false);
  assert.equal(hasQuote("a\n  > b"), true);
  const lines = mirrorLines("> one\n>\n> two\nreply\n> solo");
  assert.deepEqual(lines.map((l) => [l.marker, l.text, l.edge ?? "", l.reach ?? ""]), [
    ["> ", "one", "first", "start"],
    [">", "", "middle", ""],
    ["> ", "two", "last", ""],
    ["", "reply", "", ""],
    ["> ", "solo", "only", "end"],
  ]);
  // A blank line beside a quote is where the band takes its padding and gap.
  assert.deepEqual(mirrorLines("note\n\n> q\n\nreply").map((l) => l.reach ?? ""), ["", "", "both", "", ""]);
  assert.deepEqual(mirrorLines(">> nested").map((l) => l.marker), [">> "]);
});

test("a blank line holding the caret keeps its whole line box: no band reaches into it", () => {
  // The caret on the line under a quote (Backspace after "Quote in reply", or
  // Enter after a typed quote) and between two quotes.
  const under = "> one\n\n> two\n";
  assert.equal(caretReachLine(under, under.length), 3);
  assert.deepEqual(mirrorLines(under, [], 3).map((l) => l.reach ?? ""), ["both", "", "start", ""]);
  assert.deepEqual(mirrorLines(under).map((l) => l.reach ?? ""), ["both", "", "both", ""], "without the caret there, it still pads the band");
  const between = "> one\n\n> two\n\n";
  assert.equal(caretReachLine(between, "> one\n".length), 1);
  assert.deepEqual(mirrorLines(between, [], 1).map((l) => l.reach ?? ""), ["start", "", "end", "", ""]);
  assert.equal(caretReachLine("\n> q", 0), 0, "a blank first line above a quote");
  // A caret that cannot be under a band changes nothing.
  assert.equal(caretReachLine(between, between.length), -1, "the reply line under the blank one");
  assert.equal(caretReachLine("> q\nreply", 9), -1, "a line with text");
  assert.equal(caretReachLine("> q", 2), -1, "the quote line itself");
  assert.equal(caretReachLine("plain\n\ntext", 6), -1, "no quote beside it");
  assert.equal(caretReachLine("> q\n", 99), -1);
});

type Spans = (text: string) => ReadonlyArray<{ start: number; end: number }>;

async function mount(quoteMirror: boolean, mentionSpans?: Spans) {
  const handle = createRef<TextInputHandle>();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(AdaptiveTextInput, { ref: handle, quoteMirror, ...(mentionSpans ? { mentionSpans } : {}) }));
  });
  const ta = container.querySelector("textarea")!;
  const layer = () => container.querySelector<HTMLElement>(".quote-mirror");
  const unmount = async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  };
  return { handle, ta, layer, unmount };
}

test("the field draws its quotes through the layer only while it holds one", async () => {
  const { handle, ta, layer, unmount } = await mount(true);
  try {
    assert.ok(layer(), "layer mounted beside the field");
    assert.equal(layer()!.hidden, true);
    assert.equal(ta.hasAttribute(QUOTE_MIRROR_ATTR), false, "plain drafts keep their own glyphs");

    await act(async () => { handle.current!.replaceText("> quoted\nreply"); });
    assert.equal(ta.value, "> quoted\nreply", "the draft text is untouched");
    assert.equal(ta.hasAttribute(QUOTE_MIRROR_ATTR), true);
    assert.equal(layer()!.hidden, false);
    const rows = [...layer()!.querySelectorAll(".quote-mirror-line")];
    assert.equal(rows.length, 2);
    assert.ok(rows[0]!.classList.contains("quote-mirror-quote"));
    assert.equal(rows[0]!.querySelector(".quote-mirror-mark")?.textContent, "> ");
    assert.equal(rows[1]!.textContent, "reply");

    // Typing follows the layer (user input, not only programmatic edits).
    ta.value = "> quoted\nreply and more";
    ta.dispatchEvent(new EventCtor("input", { bubbles: true }));
    assert.equal(layer()!.querySelectorAll(".quote-mirror-line")[1]!.textContent, "reply and more");

    // Deleting the quote hands the glyphs back to the field.
    ta.value = "reply and more";
    ta.dispatchEvent(new EventCtor("input", { bubbles: true }));
    assert.equal(ta.hasAttribute(QUOTE_MIRROR_ATTR), false);
    assert.equal(layer()!.hidden, true);
    assert.equal(layer()!.childElementCount, 0);
  } finally {
    await unmount();
  }
});

test("the band steps out of the caret's blank line as the caret moves, without an edit", async () => {
  const { handle, ta, layer, unmount } = await mount(true);
  const reach = () => [...layer()!.querySelectorAll<HTMLElement>(".quote-mirror-line")].map((row) => row.dataset.reach ?? "").join(",");
  const caretMoved = () => document.dispatchEvent(new EventCtor("selectionchange"));
  try {
    // The caret lands on the empty line right under the quote.
    await act(async () => { handle.current!.replaceText("> quoted\n"); });
    assert.equal(ta.selectionStart, ta.value.length);
    assert.equal(reach(), "both,", "no caret is drawn without focus");
    ta.focus();
    assert.equal(reach(), "start,", "focus draws the caret there, so the band stays out");
    ta.blur();
    assert.equal(reach(), "both,");
    ta.focus();

    // Arrowing up onto the quote line gives the blank line back to the band.
    ta.setSelectionRange(2, 2);
    caretMoved();
    assert.equal(reach(), "both,");
    ta.setSelectionRange(ta.value.length, ta.value.length);
    caretMoved();
    assert.equal(reach(), "start,");
    // A selection draws no caret.
    ta.setSelectionRange(0, ta.value.length);
    caretMoved();
    assert.equal(reach(), "both,");
  } finally {
    ta.blur();
    await unmount();
  }
});

test("mirror lines carry a draft's mentions as ranges of their own text", () => {
  const draft = "see @Tax bug now\n> quoted @Tax bug\nlast";
  const first = draft.indexOf("@Tax bug");
  const second = draft.lastIndexOf("@Tax bug");
  const lines = mirrorLines(draft, [{ start: first, end: first + 8 }, { start: second, end: second + 8 }]);
  assert.deepEqual(lines.map((line) => (line.marks ?? []).map((mark) => line.text.slice(mark.from, mark.to))), [["@Tax bug"], ["@Tax bug"], []]);
  assert.equal(lines[1]!.marker, "> ", "a mention inside a quote is measured past the quote marks");
  // A span that leaves its line, reaches into the quote marks or is empty is not drawn.
  assert.deepEqual(mirrorLines("ab\ncd", [{ start: 1, end: 4 }]).map((line) => line.marks ?? []), [[], []]);
  assert.deepEqual(mirrorLines("> ab", [{ start: 0, end: 3 }]).map((line) => line.marks ?? []), [[]]);
  assert.deepEqual(mirrorLines("ab", [{ start: 1, end: 1 }]).map((line) => line.marks ?? []), [[]]);
  assert.deepEqual(mirrorLines("ab").map((line) => line.marks), [undefined], "no spans, no marks");
});

test("the field draws a linked mention as a pill, and only while the draft holds one", async () => {
  // The host's own list of what is linked: the text alone does not say.
  let linked = ["Tax bug"];
  const spans: Spans = (text) => linked.flatMap((label) => {
    const start = text.indexOf(`@${label}`);
    return start < 0 ? [] : [{ start, end: start + label.length + 1 }];
  });
  const { handle, ta, layer, unmount } = await mount(true, spans);
  try {
    assert.equal(layer()!.hidden, true);
    await act(async () => { handle.current!.replaceText("see @Tax bug now"); });
    assert.equal(ta.value, "see @Tax bug now", "the draft text is untouched");
    assert.equal(ta.hasAttribute(QUOTE_MIRROR_ATTR), true, "the layer draws the text, so the field's own glyphs step back");
    const row = layer()!.querySelector(".quote-mirror-line")!;
    assert.equal(row.textContent, "see @Tax bug now", "the layer repeats the line glyph for glyph");
    assert.equal(row.querySelectorAll(".quote-mirror-mention").length, 1);
    assert.equal(row.querySelector(".quote-mirror-mention")!.textContent, "@Tax bug");

    // Typing after it keeps the pill; breaking the label hands the glyphs back.
    ta.value = "see @Tax bug now, and more";
    ta.dispatchEvent(new EventCtor("input", { bubbles: true }));
    assert.equal(layer()!.querySelector(".quote-mirror-mention")!.textContent, "@Tax bug");
    ta.value = "see @Tax bu now";
    ta.dispatchEvent(new EventCtor("input", { bubbles: true }));
    assert.equal(ta.hasAttribute(QUOTE_MIRROR_ATTR), false);
    assert.equal(layer()!.hidden, true);

    // The same text gains a link a moment later (the server confirmed a pasted
    // id): nothing was typed, so the host asks for a redraw.
    await act(async () => { handle.current!.replaceText("see @Billing now"); });
    assert.equal(layer()!.hidden, true, "not linked yet: plain text");
    linked = ["Billing"];
    handle.current!.redraw();
    assert.equal(layer()!.querySelector(".quote-mirror-mention")?.textContent, "@Billing");
    linked = [];
    handle.current!.redraw();
    assert.equal(layer()!.hidden, true);

    // A mention inside a quote: both are drawn, each in its own way.
    linked = ["Tax bug"];
    await act(async () => { handle.current!.replaceText("> said @Tax bug\nreply"); });
    const quote = layer()!.querySelector(".quote-mirror-quote")!;
    assert.equal(quote.querySelector(".quote-mirror-mark")!.textContent, "> ");
    assert.equal(quote.querySelector(".quote-mirror-mention")!.textContent, "@Tax bug");
    assert.equal(quote.textContent, "> said @Tax bug");
  } finally {
    await unmount();
  }
});

test("without the option the field renders alone", async () => {
  const { handle, ta, layer, unmount } = await mount(false);
  try {
    await act(async () => { handle.current!.replaceText("> quoted\n"); });
    assert.equal(layer(), null);
    assert.equal(ta.hasAttribute(QUOTE_MIRROR_ATTR), false);
  } finally {
    await unmount();
  }
});

test("a quote with no composer mounted queues for the next one", () => {
  drainInserts();
  const seen: string[] = [];
  const listen = (e: Event) => { seen.push(String((e as CustomEvent).detail)); };
  window.addEventListener(COMPOSER_QUOTE, listen);
  try {
    assert.equal(requestComposerQuote("> q\n"), false, "nobody consumed it");
    assert.deepEqual(seen, ["> q\n"]);
    assert.deepEqual(drainInserts(), ["> q\n"]);
    assert.equal(requestComposerQuote(""), false);
    assert.deepEqual(drainInserts(), [], "an empty quote is not queued");
  } finally {
    window.removeEventListener(COMPOSER_QUOTE, listen);
  }
});

test("a replacement asked to open at its start puts the caret and the scroll on line 1", async () => {
  const { handle, ta, unmount } = await mount(false);
  try {
    const long = Array.from({ length: 12 }, (_, i) => `${i + 1}. item`).join("\n");
    await act(async () => { handle.current!.replaceText(long); });
    assert.equal(ta.selectionStart, long.length, "by default the caret ends the draft");
    ta.scrollTop = 120;
    await act(async () => { handle.current!.replaceText(long, { anchor: 0 }); });
    assert.equal(ta.selectionStart, 0);
    assert.equal(ta.selectionEnd, 0);
    assert.equal(ta.scrollTop, 0, "an unfocused field does not keep the old scroll");
  } finally {
    await unmount();
  }
});

test("a replace event carries the caret request only when one is asked for", () => {
  const seen: unknown[] = [];
  const listen = (e: Event) => { seen.push((e as CustomEvent).detail); };
  window.addEventListener(COMPOSER_REPLACE, listen);
  try {
    requestComposerReplace("plain");
    requestComposerReplace("draft", { caret: "start" });
    requestComposerReplace("end", { caret: "end" });
    assert.deepEqual(seen, ["plain", { text: "draft", caret: "start" }, "end"]);
  } finally {
    window.removeEventListener(COMPOSER_REPLACE, listen);
  }
});
