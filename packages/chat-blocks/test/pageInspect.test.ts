// Layers on a ```page block: the element lookup the bridge answers, the
// validation of those answers, and a mounted block that hosts another
// package's layer. The frame has an opaque origin, so this protocol is the
// only way a host layer learns anything about the page.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import { PAGE_CHANNEL, PAGE_MAX_ELEMENTS, PAGE_MAX_ELEMENT_PATH, buildPageDocument, parsePageElement, parsePageMessage } from "../src/page.ts";

register("./tsxHooks.mjs", import.meta.url);
const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  localStorage: dom.localStorage,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
after(async () => { await dom.happyDOM.close(); });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: PageBlock } = await import("../widgets/PageBlock.tsx");

type Posted = Record<string, unknown>;

/** Run the bridge over a real document, with a recording parent. */
function runBridge(html: string) {
  const page = new Window({ url: "http://127.0.0.1:4400/" });
  page.document.body.innerHTML = html;
  const doc = buildPageDocument("");
  const script = doc.slice(doc.indexOf("<script>") + 8, doc.indexOf("</script>"));
  const posted: Posted[] = [];
  const handlers: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const parent = { postMessage: (message: Posted) => { posted.push(message); } };
  let under: unknown = null;
  (page.document as unknown as { elementFromPoint: () => unknown }).elementFromPoint = () => under;
  const scope = {
    parent,
    document: page.document,
    window: page,
    addEventListener: (type: string, handler: (event: { source: unknown; data: unknown }) => void) => { if (type === "message") handlers.push(handler); },
    requestAnimationFrame: (run: () => void) => { run(); return 1; },
    ResizeObserver: class { observe() {} },
  };
  new Function(...Object.keys(scope), script)(...Object.values(scope));
  posted.length = 0;
  const send = (data: unknown, source: unknown = parent) => { for (const handler of handlers) handler({ source, data }); };
  return { page, posted, send, pointAt: (element: unknown) => { under = element; }, close: () => page.happyDOM.close() };
}

test("the bridge names the element under a point and finds it again by its path", async () => {
  const { page, posted, send, pointAt, close } = runBridge(
    `<div><button>Reset</button><button aria-label="Save changes">💾</button></div><main><p id="note">Quiet <b>hours</b></p><input placeholder="Email" value="secret@example.com"></main>`,
  );
  const save = page.document.querySelectorAll("button")[1];
  pointAt(save);
  send({ channel: PAGE_CHANNEL, kind: "inspect", id: 7, x: 10, y: 20 });
  const inspected = parsePageMessage(posted.at(-1));
  assert.ok(inspected && inspected.kind === "inspected" && inspected.el, "a validated answer");
  assert.equal(inspected.id, 7);
  assert.equal(inspected.el.tag, "button");
  assert.equal(inspected.el.text, "Save changes", "the accessible name wins over the glyph");
  assert.equal(inspected.el.path, "body > div:nth-of-type(1) > button:nth-of-type(2)");
  assert.equal(page.document.querySelector(inspected.el.path), save, "the path finds the same element");

  pointAt(page.document.querySelector("b"));
  send({ channel: PAGE_CHANNEL, kind: "inspect", id: 8, x: 1, y: 1 });
  const nested = parsePageMessage(posted.at(-1));
  assert.ok(nested && nested.kind === "inspected" && nested.el);
  assert.equal(nested.el.path, "#note > b:nth-of-type(1)", "a unique id anchors the path");

  pointAt(page.document.querySelector("input"));
  send({ channel: PAGE_CHANNEL, kind: "inspect", id: 9, x: 1, y: 1 });
  const field = parsePageMessage(posted.at(-1));
  assert.ok(field && field.kind === "inspected" && field.el);
  assert.equal(field.el.text, "Email");
  assert.ok(!JSON.stringify(posted).includes("secret@example.com"), "what a person typed never leaves the page");

  pointAt(page.document.body);
  send({ channel: PAGE_CHANNEL, kind: "inspect", id: 10, x: 1, y: 1 });
  assert.deepEqual(parsePageMessage(posted.at(-1)), { kind: "inspected", id: 10, el: null }, "the page itself is not an element to comment on");

  send({ channel: PAGE_CHANNEL, kind: "locate", id: 11, paths: [inspected.el.path, "body > nav:nth-of-type(1)", "::bad(("] });
  const located = parsePageMessage(posted.at(-1));
  assert.ok(located && located.kind === "located");
  assert.equal(located.els.length, 3);
  assert.equal(located.els[0]?.text, "Save changes");
  assert.equal(located.els[1], null, "an element that is gone");
  assert.equal(located.els[2], null, "a selector that does not parse");
  assert.ok(posted.some((message) => message.kind === "layout") === false, "no layout report without a scroll or resize");
  await close();
});

test("the bridge answers only its parent, and only well-formed questions", async () => {
  const { page, posted, send, pointAt, close } = runBridge("<p>x</p>");
  pointAt(page.document.querySelector("p"));
  send({ channel: PAGE_CHANNEL, kind: "inspect", id: 1, x: 1, y: 1 }, {});
  send({ channel: "other", kind: "inspect", id: 1, x: 1, y: 1 });
  send({ channel: PAGE_CHANNEL, kind: "inspect", id: -1, x: 1, y: 1 });
  send({ channel: PAGE_CHANNEL, kind: "inspect", id: 1.5, x: 1, y: 1 });
  send({ channel: PAGE_CHANNEL, kind: "inspect", id: 1, x: "1", y: 1 });
  send({ channel: PAGE_CHANNEL, kind: "locate", id: 1, paths: "body" });
  send({ channel: PAGE_CHANNEL, kind: "locate", id: 1, paths: Array.from({ length: PAGE_MAX_ELEMENTS + 1 }, () => "p") });
  assert.deepEqual(posted, []);
  send({ channel: PAGE_CHANNEL, kind: "locate", id: 2, paths: ["p".repeat(PAGE_MAX_ELEMENT_PATH + 1), 5] });
  assert.deepEqual(parsePageMessage(posted.at(-1)), { kind: "located", id: 2, els: [null, null] });
  await close();
});

test("element answers are validated and clamped before a layer sees them", () => {
  const el = { path: "body > p:nth-of-type(1)", tag: "p", rect: [1, 2, 30, 40] };
  assert.deepEqual(parsePageElement(el), { path: el.path, tag: "p", rect: [1, 2, 30, 40] });
  assert.deepEqual(parsePageElement({ ...el, rect: [-5e9, 5e9, -1, 5e9] })?.rect, [-100000, 100000, 0, 100000]);
  assert.equal(parsePageElement({ ...el, role: "x".repeat(90) })?.role?.length, 40);
  assert.equal(parsePageElement({ ...el, text: "t".repeat(900) })?.text?.length, 160);
  // One line each: a page cannot hand a layer text that reads as structure.
  assert.equal(parsePageElement({ ...el, text: " Save\n## Not a heading\r\n1. not a note\u2028x " })?.text, "Save ## Not a heading 1. not a note x");
  assert.equal(parsePageElement({ ...el, role: "but\nton" })?.role, "but ton");
  assert.equal(parsePageElement({ ...el, text: " \n " })?.text, undefined);
  assert.equal(parsePageElement({ ...el, path: "main > p\n## x" }), null);
  for (const bad of [
    null, "p", { ...el, path: "" }, { ...el, path: "p".repeat(PAGE_MAX_ELEMENT_PATH + 1) }, { ...el, tag: "P" }, { ...el, tag: "<img>" },
    { ...el, rect: [1, 2, 3] }, { ...el, rect: [1, 2, 3, Number.NaN] }, { ...el, rect: [1, 2, 3, "4"] }, { ...el, rect: "1,2,3,4" },
  ]) assert.equal(parsePageElement(bad), null);
  const message = (extra: Record<string, unknown>) => parsePageMessage({ channel: PAGE_CHANNEL, ...extra });
  assert.deepEqual(message({ kind: "layout" }), { kind: "layout" });
  assert.deepEqual(message({ kind: "inspected", id: 0, el: { ...el, tag: "SCRIPT" } }), { kind: "inspected", id: 0, el: null });
  assert.equal(message({ kind: "inspected", id: "1", el }), null);
  assert.equal(message({ kind: "located", id: 1, els: Array.from({ length: PAGE_MAX_ELEMENTS + 1 }, () => el) }), null);
  assert.equal(message({ kind: "located", id: 1, els: el }), null);
  assert.equal(parsePageMessage({ channel: "other", kind: "layout" }), null);
});

// ---- a mounted block hosting a layer ---------------------------------------

interface LayerProps {
  active: boolean;
  exit(): void;
  input: { title: string; content: string };
  inspector: null | {
    elementAt(x: number, y: number): Promise<unknown>;
    locate(paths: readonly string[]): Promise<readonly unknown[]>;
    subscribe(listener: () => void): () => void;
  };
}

async function mountWithActions(actions: unknown[]) {
  const host = {
    ui: { locale: { get: () => "en" } },
    conversation: { send: async () => true, insert: () => {} },
    markdown: { fenceActions: () => actions, subscribeFenceActions: () => () => {} },
  } as never;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(PageBlock, {
      lang: "page", text: "Mock\n<p>x</p>", closed: true, source: null,
      context: { blockKey: `layer${Math.random()}`, projectId: "p1", sessionId: "s1", conversation: true }, host,
    }));
  });
  return container;
}

const post = async (source: unknown, data: unknown) => {
  await act(async () => { (dom as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(Object.assign(new dom.Event("message"), { source, data })); });
};

test("a layer action is a pressed toggle whose layer stays mounted and can ask the page", async () => {
  const seen: LayerProps[] = [];
  let ran = 0;
  const Layer = (props: LayerProps) => { seen.push(props); return createElement("i", { className: "probe" }, props.active ? "on" : "off"); };
  const container = await mountWithActions([
    { id: "comment", languages: ["page"], label: () => "Comment", icon: () => null, Layer, run: () => { ran += 1; } },
    { id: "save", languages: ["page"], label: () => "Save", icon: () => null, run: () => { ran += 10; } },
  ]);
  const layer = container.querySelector(".chat-block-page-stage > .chat-block-page-layer")!;
  assert.ok(layer, "the layer sits over the frame from the start");
  assert.equal(layer.textContent, "off");
  assert.equal(layer.hasAttribute("data-active"), false);
  const toggle = container.querySelector(".chat-block-page-mode") as HTMLElement;
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(toggle.getAttribute("aria-label"), "Comment");
  await act(async () => { toggle.click(); });
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(layer.textContent, "on");
  assert.equal(layer.hasAttribute("data-active"), true);
  assert.equal(ran, 0, "a mode is toggled; its run is not called");
  assert.equal(seen.at(-1)!.input.title, "Mock");
  assert.ok(seen.at(-1)!.input.content.includes("<p>x</p>"));

  const frame = container.querySelector("iframe") as unknown as { contentWindow: { postMessage(message: unknown): void } };
  const asked: Array<Record<string, unknown>> = [];
  frame.contentWindow.postMessage = (message: unknown) => { asked.push(message as Record<string, unknown>); };
  const inspector = seen.at(-1)!.inspector!;
  let layouts = 0;
  const off = inspector.subscribe(() => { layouts += 1; });
  const answer = inspector.elementAt(12, 34);
  assert.deepEqual(asked[0], { channel: PAGE_CHANNEL, kind: "inspect", id: asked[0]!.id, x: 12, y: 34 });
  const reply = { channel: PAGE_CHANNEL, kind: "inspected", id: asked[0]!.id, el: { path: "body > p:nth-of-type(1)", tag: "p", text: "x", rect: [1, 2, 30, 40] } };
  await post({}, { ...reply, el: { ...reply.el, text: "forged" } });
  await post(frame.contentWindow, reply);
  assert.deepEqual(await answer, { path: "body > p:nth-of-type(1)", tag: "p", text: "x", rect: { x: 1, y: 2, width: 30, height: 40 } });

  const found = inspector.locate(["body > p:nth-of-type(1)", "body > nav:nth-of-type(1)"]);
  await post(frame.contentWindow, { channel: PAGE_CHANNEL, kind: "located", id: asked[1]!.id, els: [reply.el, null] });
  assert.deepEqual((await found).map((el) => (el as { tag?: string } | null)?.tag ?? null), ["p", null]);
  assert.deepEqual(await inspector.locate([]), []);

  await post(frame.contentWindow, { channel: PAGE_CHANNEL, kind: "layout" });
  await post({}, { channel: PAGE_CHANNEL, kind: "layout" });
  assert.equal(layouts, 1, "only the frame's own layout report reaches the layer");
  off();

  await act(async () => { seen.at(-1)!.exit(); });
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(layer.textContent, "off", "the layer outlives its mode");
});

test("a page that never answers reads as nothing there", async () => {
  let inspector: LayerProps["inspector"] = null;
  const Layer = (props: LayerProps) => { inspector = props.inspector; return null; };
  const container = await mountWithActions([{ id: "comment", languages: ["page"], label: () => "Comment", icon: () => null, Layer }]);
  const frame = container.querySelector("iframe") as unknown as { contentWindow: { postMessage(message: unknown): void } };
  frame.contentWindow.postMessage = () => {};
  assert.equal(await inspector!.elementAt(1, 1), null);
  assert.deepEqual(await inspector!.locate(["body > p:nth-of-type(1)"]), [null]);
  assert.equal(await inspector!.elementAt(Number.NaN, 1), null);
});

test("a layer that throws is dropped and the page stays", async () => {
  const error = console.error;
  console.error = () => {};
  try {
    const container = await mountWithActions([
      { id: "broken", languages: ["page"], label: () => "Broken", icon: () => null, Layer: () => { throw new Error("boom"); } },
    ]);
    assert.ok(container.querySelector("iframe"), "the frame is still there");
    assert.equal(container.querySelector(".chat-block-page-layer")!.textContent, "");
  } finally {
    console.error = error;
  }
});
