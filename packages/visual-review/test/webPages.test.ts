import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { WebPageElement, WebPageSnapshot } from "@polyth/web-sdk";
import { elementAtPoint, elementBox, elementRefOf, elementShape, forgetWebPages, rememberWebPage, webPageOf } from "../widgets/webPages.ts";

afterEach(() => forgetWebPages());

const el = (tag: string, x: number, y: number, width: number, height: number, more: Partial<WebPageElement> = {}): WebPageElement => ({ tag, rect: { x, y, width, height }, ...more });

const snapshot = (elements: WebPageElement[], more: Partial<WebPageSnapshot> = {}): WebPageSnapshot => ({
  id: "s1",
  image: { url: "/api/browser/artifacts?id=a1", width: 1000, height: 500 },
  title: "Pricing",
  url: "https://example.test/pricing",
  viewport: { width: 1000, height: 500 },
  scroll: { x: 0, y: 240 },
  capturedAt: "2026-11-30T20:00:00.000Z",
  elements,
  tabId: "tab-1",
  ...more,
});

const known = (elements: WebPageElement[]) => {
  const item = rememberWebPage(snapshot(elements))!;
  return webPageOf(item.id)!;
};

test("a snapshot becomes a viewer item and a review source that says which page it shows", () => {
  const item = rememberWebPage(snapshot([]));
  assert.deepEqual(item, { id: "/api/browser/artifacts?id=a1", name: "Pricing", url: "/api/browser/artifacts?id=a1", mime: "image/jpeg" });
  const { source } = webPageOf(item!.id)!;
  assert.equal(source.kind, "image", "it is marked and rendered like any picture");
  assert.deepEqual(source.web, {
    url: "https://example.test/pricing",
    viewport: { width: 1000, height: 500 },
    scroll: { x: 0, y: 240 },
    tabId: "tab-1",
    capturedAt: "2026-11-30T20:00:00.000Z",
  });
});

test("a page that gave no picture is not something to mark", () => {
  assert.equal(rememberWebPage(snapshot([el("a", 0, 0, 10, 10)], { image: null })), null);
  assert.equal(webPageOf("/api/browser/artifacts?id=a1"), null);
});

test("an untitled page is named by its address", () => {
  assert.equal(rememberWebPage(snapshot([], { title: "   " }))!.name, "https://example.test/pricing");
});

test("a point names the smallest element under it", () => {
  const page = known([
    el("section", 100, 100, 400, 200),
    el("button", 150, 150, 80, 30, { name: "Buy" }),
    el("span", 160, 155, 40, 20),
  ]);
  assert.equal(elementAtPoint(page, { x: 0.17, y: 0.33 })?.tag, "span");
  assert.equal(elementAtPoint(page, { x: 0.22, y: 0.33 })?.tag, "button", "beside the span, still inside the button");
  assert.equal(elementAtPoint(page, { x: 0.4, y: 0.5 })?.tag, "section");
  assert.equal(elementAtPoint(page, { x: 0.9, y: 0.9 }), null);
});

test("a layout container is not what a click means", () => {
  const page = known([el("main", 0, 0, 1000, 480), el("p", 20, 20, 300, 40)]);
  assert.equal(elementAtPoint(page, { x: 0.8, y: 0.8 }), null, "only the container is there: the click is a bare spot");
  assert.equal(elementAtPoint(page, { x: 0.1, y: 0.08 })?.tag, "p");
});

test("elements with no box in the viewport are left out", () => {
  const page = known([
    el("a", 10, 10, 0, 20),
    el("a", 2000, 10, 50, 20),
    el("a", 10, -400, 50, 20),
    el("a", Number.NaN, 10, 50, 20),
    el("button", 10, 10, 50, 20),
  ]);
  assert.deepEqual(page.elements.map((element) => element.tag), ["button"]);
});

test("an element's box is the part of it inside the picture, as fractions", () => {
  const page = known([el("header", -50, 450, 600, 100)]);
  const box = elementBox(page, page.elements[0]!);
  assert.deepEqual(box, { x: 0, y: 0.9, w: 0.55, h: 0.09999999999999998 });
  assert.equal(elementShape(page, page.elements[0]!).kind, "rect");
});

test("a mark remembers the selector and the name a person would use", () => {
  assert.deepEqual(
    elementRefOf(el("button", 0, 0, 10, 10, { selector: "#buy", role: "button", name: " Buy\n now ", text: "ignored when there is a name" })),
    { path: "#buy", tag: "button", role: "button", text: "Buy now" },
  );
  assert.deepEqual(elementRefOf(el("p", 0, 0, 10, 10, { text: "Free for teams" })), { path: "p", tag: "p", text: "Free for teams" });
  assert.equal(elementRefOf(el("<img onerror=x>", 0, 0, 10, 10)).tag, "element", "a tag that is not a tag name is not repeated");
  assert.equal(elementRefOf(el("a", 0, 0, 10, 10, { selector: "x".repeat(900) })).path.length, 300);
});

test("only the latest snapshots keep their element lists", () => {
  for (let index = 0; index < 14; index += 1) {
    rememberWebPage(snapshot([el("a", 0, 0, 10, 10)], { image: { url: `/shot/${index}`, width: 10, height: 10 } }));
  }
  assert.equal(webPageOf("/shot/0"), null);
  assert.equal(webPageOf("/shot/1"), null);
  assert.ok(webPageOf("/shot/2") !== null);
  assert.ok(webPageOf("/shot/13") !== null);
});
