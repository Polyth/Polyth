import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReviewShape } from "../src/shared.ts";
import { REVIEW_MARK_COLOR, drawMarks, markMetrics, markedName, renderMarkedImage, type MarkContext } from "../widgets/renderMarked.ts";

interface Paint {
  op: "stroke" | "fill" | "text";
  path: [string, ...number[]][];
  width: number;
  style: unknown;
  font: string;
  text?: string;
  at?: [number, number];
}

function fakeContext() {
  const paints: Paint[] = [];
  let path: [string, ...number[]][] = [];
  const step = (name: string) => (...args: number[]) => { path.push([name, ...args]); };
  const paint = (op: Paint["op"], style: unknown, extra: Partial<Paint> = {}) =>
    paints.push({ op, path: [...path], width: ctx.lineWidth, style, font: ctx.font, ...extra });
  const ctx: MarkContext = {
    lineWidth: 1, lineJoin: "", lineCap: "", strokeStyle: "", fillStyle: "", font: "", textAlign: "", textBaseline: "",
    beginPath: () => { path = []; },
    closePath: step("close"),
    moveTo: step("move"),
    lineTo: step("line"),
    arc: step("arc"),
    ellipse: step("ellipse"),
    stroke: () => { paint("stroke", ctx.strokeStyle); },
    fill: () => { paint("fill", ctx.fillStyle); },
    fillText: (text, x, y) => { paint("text", ctx.fillStyle, { text, at: [x, y] }); },
  };
  return { ctx, paints };
}

const rect: ReviewShape = { kind: "rect", x: 0.1, y: 0.2, w: 0.5, h: 0.4 };
const ellipse: ReviewShape = { kind: "ellipse", x: 0.2, y: 0.2, w: 0.4, h: 0.6 };
const polygon: ReviewShape = { kind: "polygon", points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.1 }, { x: 0.5, y: 0.9 }] };
const pin: ReviewShape = { kind: "pin", x: 0.5, y: 0.5 };

test("every outlined shape gets a wider light stroke under a coloured one", () => {
  for (const shape of [rect, ellipse, polygon]) {
    const { ctx, paints } = fakeContext();
    drawMarks(ctx, 1000, 500, [{ shape, number: 1 }]);
    const strokes = paints.filter((paint) => paint.op === "stroke");
    assert.equal(strokes.length, 2, shape.kind);
    const [under, over] = strokes as [Paint, Paint];
    assert.notEqual(under.style, REVIEW_MARK_COLOR);
    assert.equal(over.style, REVIEW_MARK_COLOR);
    assert.ok(under.width > over.width);
    assert.ok(under.path.length > 0);
    assert.deepEqual(under.path, over.path);
  }
});

test("outlines are drawn in the picture's pixels", () => {
  const trace = (shape: ReviewShape) => {
    const { ctx, paints } = fakeContext();
    drawMarks(ctx, 1000, 500, [{ shape, number: 1 }]);
    return paints[0]!.path;
  };
  assert.deepEqual(trace(rect), [["move", 100, 100], ["line", 600, 100], ["line", 600, 300], ["line", 100, 300], ["close"]]);
  const [name, cx, cy, rx, ry] = trace(ellipse)[0]!;
  assert.equal(name, "ellipse");
  assert.deepEqual([cx, cy, rx, ry].map((value) => Math.round(value as number)), [400, 250, 200, 150]);
  assert.deepEqual(trace(polygon), [["move", 100, 50], ["line", 900, 50], ["line", 500, 450], ["close"]]);
});

test("each mark draws its own number on a disc, after all outlines", () => {
  const { ctx, paints } = fakeContext();
  drawMarks(ctx, 1000, 500, [{ shape: rect, number: 3 }, { shape: pin, number: 7 }, { shape: polygon, number: 12 }]);
  const texts = paints.filter((paint) => paint.op === "text");
  assert.deepEqual(texts.map((paint) => paint.text), ["3", "7", "12"]);
  assert.equal(paints.filter((paint) => paint.op === "stroke").length, 4, "a pin is its disc, without an outline");
  assert.ok(paints.findLastIndex((paint) => paint.op === "stroke") < paints.findIndex((paint) => paint.op === "fill"));
  const discs = paints.filter((paint) => paint.op === "fill" && paint.style === REVIEW_MARK_COLOR);
  assert.equal(discs.length, 3);
  assert.deepEqual(texts[1]!.path[0]!.slice(0, 3), ["arc", 500, 250]);
  assert.equal(texts[1]!.at![0], 500);
  assert.notEqual(texts[1]!.style, REVIEW_MARK_COLOR, "the number contrasts with its disc");
  const size = (paint: Paint) => Number(/(\d+)px/.exec(paint.font)![1]);
  assert.ok(size(texts[2]!) < size(texts[0]!), "two digits are set smaller");
});

test("a number at the edge is kept inside the picture", () => {
  const { ctx, paints } = fakeContext();
  drawMarks(ctx, 1000, 500, [{ shape: { kind: "pin", x: 0, y: 1 }, number: 1 }, { shape: { kind: "pin", x: 1, y: 0 }, number: 2 }]);
  const { line, radius } = markMetrics(1000);
  const centers = paints.filter((paint) => paint.op === "text").map((paint) => paint.path[0]!.slice(1, 3));
  assert.deepEqual(centers, [[radius + line, 500 - radius - line], [1000 - radius - line, radius + line]]);
});

test("strokes and numbers grow with the picture and never get too thin", () => {
  assert.deepEqual(markMetrics(100), { line: 2, radius: 11 });
  assert.deepEqual(markMetrics(200), markMetrics(100));
  const phone = markMetrics(1200);
  const wide = markMetrics(3840);
  assert.ok(wide.line > phone.line && wide.radius > phone.radius);
  assert.ok(Math.abs(wide.radius / phone.radius - 3840 / 1200) < 0.01);
  const widths = (size: number) => {
    const { ctx, paints } = fakeContext();
    drawMarks(ctx, size, size, [{ shape: rect, number: 1 }]);
    return { stroke: paints[1]!.width, font: Number(/(\d+)px/.exec(paints.at(-1)!.font)![1]) };
  };
  assert.ok(widths(3840).stroke > widths(800).stroke);
  assert.ok(widths(3840).font > widths(800).font);
});

test("a marked copy is named after its picture and is always a safe png name", () => {
  assert.equal(markedName("shot.final.png"), "review-shot.final.png");
  assert.equal(markedName("a/b\\My Shot (1).JPEG"), "review-My-Shot-1.png");
  assert.equal(markedName("../.."), "review-image.png");
  assert.equal(markedName("знімок.png"), "review-image.png");
  assert.ok(markedName(`${"x".repeat(300)}.png`).length <= "review-.png".length + 60);
});

/** A browser just large enough to render one marked copy. */
function stubBrowser(t: { after(fn: () => void): void }, size: [number, number], blob: Blob | null = new Blob(["png"])) {
  const drawn: number[][] = [];
  const canvases: { width: number; height: number }[] = [];
  const { ctx, paints } = fakeContext();
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = ["Image", "document", "location"].map((name) => [name, Object.getOwnPropertyDescriptor(globals, name)] as const);
  t.after(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globals, name, descriptor);
      else delete globals[name];
    }
  });
  globals.location = { href: "http://localhost/", origin: "http://localhost" };
  globals.Image = class {
    naturalWidth = size[0];
    naturalHeight = size[1];
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) { queueMicrotask(() => this.onload?.()); }
  };
  globals.document = {
    createElement: () => {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => Object.assign(ctx, { drawImage: (_image: unknown, ...args: number[]) => { drawn.push(args); } }),
        toBlob: (done: (value: Blob | null) => void) => done(blob),
      };
      canvases.push(canvas);
      return canvas;
    },
  };
  return { drawn, canvases, paints };
}

test("the marked copy is the picture, bounded in size, with the shapes of its marks", async (t) => {
  const { drawn, canvases, paints } = stubBrowser(t, [8192, 4096]);
  const file = await renderMarkedImage(
    { id: "a", kind: "image", name: "a.jpg", url: "/a" },
    [
      { id: "m1", sourceId: "a", comment: "", shape: pin },
      { id: "m2", sourceId: "a", comment: "", element: { path: "#x", tag: "a" } },
    ],
    () => 5,
  );
  assert.equal(file.name, "review-a.png");
  assert.equal(file.type, "image/png");
  assert.deepEqual([canvases[0]!.width, canvases[0]!.height], [4096, 2048]);
  assert.deepEqual(drawn, [[0, 0, 4096, 2048]]);
  assert.deepEqual(paints.filter((paint) => paint.op === "text").map((paint) => paint.text), ["5"]);
});

test("a copy that cannot be made rejects with a reason", async (t) => {
  await assert.rejects(renderMarkedImage({ id: "a", kind: "image", name: "a" }, [], () => 1), /no address/);
  stubBrowser(t, [10, 10], null);
  await assert.rejects(renderMarkedImage({ id: "a", kind: "image", name: "a", url: "/a" }, [], () => 1), /could not be made/);
});
