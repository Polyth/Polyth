// The size of an answer's pictures, known before they are downloaded: from the
// first bytes of the file (imageHeaderSize.ts), asked for a few at a time
// (imageProbe.ts) and kept as the picture's box (InlineImage in render.tsx).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  getComputedStyle: dom.getComputedStyle.bind(dom),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { imageHeaderSize } = await import("../src/markdown/imageHeaderSize.ts");
const { imageProbe, resetImageProbe } = await import("../src/markdown/imageProbe.ts");
const { MarkdownDoc } = await import("../src/markdown/render.tsx");
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

// ---------------------------------------------------------------- the header

/** Bytes from numbers and text, padded to the length a first read has. */
const file = (parts: ReadonlyArray<number | string>, length = 64): Uint8Array => {
  const bytes = Buffer.concat(parts.map((part) => typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from([part])));
  return new Uint8Array(Buffer.concat([bytes, Buffer.alloc(Math.max(0, length - bytes.length))]));
};
const be16 = (n: number) => [n >> 8, n & 255];
const le16 = (n: number) => [n & 255, n >> 8];
const PNG = (width: number, height: number) => file([0x89, "PNG\r\n\x1a\n", 0, 0, 0, 13, "IHDR", 0, 0, ...be16(width), 0, 0, ...be16(height), 8, 6]);
const jfif = [0xff, 0xe0, ...be16(16), "JFIF\0", 1, 1, 0, 0, 1, 0, 1, 0, 0];
const frame = (marker: number, width: number, height: number) => [0xff, marker, ...be16(17), 8, ...be16(height), ...be16(width), 3];
/** A phone's camera block: its orientation flag, then a thumbnail of `pad` bytes. */
const exif = (orientation: number, pad = 0) => [
  0xff, 0xe1, ...be16(2 + 6 + 26 + pad), "Exif\0\0",
  "MM\0*", 0, 0, 0, 8, ...be16(1), ...be16(0x0112), ...be16(3), 0, 0, 0, 1, ...be16(orientation), 0, 0, 0, 0, 0, 0,
  "\0".repeat(pad),
];

test("the first bytes of a picture tell how large it shows", () => {
  assert.deepEqual(imageHeaderSize(PNG(1280, 800)), { width: 1280, height: 800 });
  assert.deepEqual(imageHeaderSize(file(["GIF89a", ...le16(320), ...le16(200)])), { width: 320, height: 200 });
  assert.deepEqual(imageHeaderSize(file(["RIFF", 0, 0, 0, 0, "WEBPVP8 ", 0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(1200), ...le16(500)])), { width: 1200, height: 500 });
  // 14 bits each, less one: 601 × 903.
  assert.deepEqual(imageHeaderSize(file(["RIFF", 0, 0, 0, 0, "WEBPVP8L", 0, 0, 0, 0, 0x2f, 0x58, 0x82, 0xe1, 0x00])), { width: 601, height: 903 });
  assert.deepEqual(imageHeaderSize(file(["RIFF", 0, 0, 0, 0, "WEBPVP8X", 10, 0, 0, 0, 0x10, 0, 0, 0, ...le16(639), 0, ...le16(479), 0])), { width: 640, height: 480 });
  assert.deepEqual(imageHeaderSize(file([0xff, 0xd8, ...jfif, ...frame(0xc0, 390, 844)])), { width: 390, height: 844 });
  assert.deepEqual(imageHeaderSize(file([0xff, 0xd8, ...jfif, ...frame(0xc2, 390, 844)])), { width: 390, height: 844 }, "a progressive one too");
});

test("a photo a phone keeps on its side counts as it is shown", () => {
  const photo = (orientation: number) => imageHeaderSize(file([0xff, 0xd8, ...exif(orientation), ...frame(0xc0, 4032, 3024)], 128));
  assert.deepEqual(photo(1), { width: 4032, height: 3024 });
  assert.deepEqual(photo(3), { width: 4032, height: 3024 });
  assert.deepEqual(photo(6), { width: 3024, height: 4032 });
  assert.deepEqual(photo(8), { width: 3024, height: 4032 });
});

test("a size that stands further into the file asks for more of it; what is no picture has none", () => {
  const long = file([0xff, 0xd8, ...exif(6, 9000), ...frame(0xc0, 4032, 3024)]);
  assert.equal(imageHeaderSize(long.subarray(0, 2048)), "more");
  assert.deepEqual(imageHeaderSize(long), { width: 3024, height: 4032 });
  assert.equal(imageHeaderSize(file(["<svg xmlns=\"http://www.w3.org/2000/svg\"/>"])), null);
  assert.equal(imageHeaderSize(new Uint8Array(3)), null);
  assert.equal(imageHeaderSize(PNG(0, 0)), null);
});

// ---------------------------------------------------------------- the reads

const readsHeader = imageProbe.load;
/** What the server is asked, answered in parts of `bytes` (null: no such file). */
async function reading(bytes: Uint8Array | null, run: (asked: string[]) => Promise<void>, ranges = true) {
  const asked: string[] = [];
  const kept = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const range = String((init?.headers as Record<string, string>)?.range ?? "");
    asked.push(range);
    if (bytes === null) return new Response("", { status: 404 });
    const end = Number(/-(\d+)$/.exec(range)?.[1] ?? 0) + 1;
    return ranges ? new Response(bytes.slice(0, end), { status: 206 }) : new Response(bytes.slice(), { status: 200 });
  }) as typeof fetch;
  try { await run(asked); } finally { globalThis.fetch = kept; }
}

test("only the beginning of a file is read, and more of it only when its size stands further in", async () => {
  await reading(PNG(1280, 800), async (asked) => {
    assert.deepEqual(await readsHeader("/api/files/raw?projectId=p&path=a.png"), { width: 1280, height: 800 });
    assert.deepEqual(asked, ["bytes=0-2047"]);
  });
  await reading(file([0xff, 0xd8, ...exif(6, 9000), ...frame(0xc0, 4032, 3024)]), async (asked) => {
    assert.deepEqual(await readsHeader("/api/files/raw?projectId=p&path=a.jpg"), { width: 3024, height: 4032 });
    assert.deepEqual(asked, ["bytes=0-2047", "bytes=0-131071"]);
  });
  await reading(null, async (asked) => {
    assert.equal(await readsHeader("/api/files/raw?projectId=p&path=gone.png"), null);
    assert.equal(asked.length, 1, "a missing file is not asked for again");
  });
});

// ---------------------------------------------------------------- mounted

/** Reads under way, answered by the test. */
const open: Array<{ path: string; answer: (size: { width: number; height: number } | null) => void }> = [];
imageProbe.load = (src: string) => new Promise((resolve) => {
  open.push({ path: new URL(src, "http://x").searchParams.get("path") ?? src, answer: resolve });
});
async function mount(text: string, conversation = true) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(MarkdownDoc, { text, keyBase: "m", conversation, resourceContext: { projectId: "p", sessionId: null } }));
  });
  return {
    pictures: () => [...host.querySelectorAll<HTMLImageElement>("img.md-img")],
    async unmount() { await act(async () => { root.unmount(); }); host.remove(); },
  };
}
const answer = (at: number, size: { width: number; height: number } | null) => act(async () => { open.splice(at, 1)[0]!.answer(size); await Promise.resolve(); });
const paths = () => open.map((read) => read.path);
/** One picture a paragraph. */
const pictures = (names: readonly string[]) => names.map((name) => `![${name}](shots/${name}.png)`).join("\n\n");
/** Where the pictures and the texts stand in the window (768 px tall), by their
 *  name or their words, and how far the reader has scrolled up since. */
const stands = new Map<string, number>();
let scrolledUp = 0;
dom.Element.prototype.getClientRects = function (this: { getAttribute(name: string): string | null; textContent: string }) {
  const at = stands.get(this.getAttribute("alt") ?? this.textContent);
  return (at === undefined ? [] : [{ bottom: at + scrolledUp }]) as never;
};
/** Answers what is under way until nothing is asked any more; what was asked, in order. */
async function answerAll(): Promise<string[]> {
  const asked: string[] = [];
  while (open.length > 0) {
    asked.push(open[0]!.path);
    await answer(0, { width: 10, height: 10 });
  }
  return asked;
}

test("a picture in an answer stands at its own size before it loads, and at once the next time", async () => {
  resetImageProbe(); open.length = 0;
  const first = await mount("Before:\n\n![shot](shots/a.png)");
  assert.equal(first.pictures()[0]!.hasAttribute("data-sized"), false);
  await answer(0, { width: 390, height: 844 });
  const [shot] = first.pictures();
  assert.ok(shot!.hasAttribute("data-sized"));
  assert.equal(shot!.style.getPropertyValue("--md-img-width"), "390px");
  assert.equal(shot!.style.getPropertyValue("--md-img-ratio"), String(390 / 844));
  assert.equal(shot!.getAttribute("loading"), "lazy", "the picture itself waits until it is in view");
  await first.unmount();
  const again = await mount("Before:\n\n![shot](shots/a.png)");
  assert.ok(again.pictures()[0]!.hasAttribute("data-sized"), "a row scrolled back to has its size in its first frame");
  assert.equal(open.length, 0);
  await again.unmount();
});

test("sizes are read three at a time, first what the reader is about to get to on the way up", async () => {
  resetImageProbe(); open.length = 0; scrolledUp = 0;
  for (const [name, at] of Object.entries({ top: -5000, higher: -3000, high: -900, near: -200, seen: 400, below: 900, "Kept as shots/named.png.": -2000 })) stands.set(name, at);
  const chat = await mount(pictures(["top", "higher", "high", "near", "seen", "below"]));
  assert.deepEqual(paths(), ["shots/seen.png", "shots/near.png", "shots/high.png"]);
  // A strip of files only named stands under the text that names them.
  const named = await mount("Kept as `shots/named.png`.");
  await answer(0, { width: 10, height: 10 });
  assert.equal(paths().at(-1), "shots/named.png");
  // They have gone up past the next two: what is under the window pushes nothing.
  scrolledUp = 4000;
  assert.deepEqual((await answerAll()).slice(3), ["shots/top.png", "shots/higher.png", "shots/below.png"]);
  assert.ok(chat.pictures().every((img) => img.hasAttribute("data-sized")));
  await chat.unmount();
  await named.unmount();
  stands.clear();
});

test("a chat that was left has no more sizes read", async () => {
  resetImageProbe(); open.length = 0;
  const left = await mount(pictures(["a", "b", "c", "d", "e"]));
  await left.unmount();
  const next = await mount(pictures(["next"]));
  assert.deepEqual(await answerAll(), ["shots/a.png", "shots/b.png", "shots/c.png", "shots/next.png"]);
  // Back in it, what was read is known and the rest is asked for again.
  const back = await mount(pictures(["a", "b", "c", "d", "e"]));
  assert.deepEqual(back.pictures().map((img) => img.hasAttribute("data-sized")), [true, true, true, false, false]);
  assert.deepEqual(await answerAll(), ["shots/d.png", "shots/e.png"]);
  assert.ok(back.pictures().every((img) => img.hasAttribute("data-sized")));
  await next.unmount();
  await back.unmount();
});

test("a picture from the web, and one outside the chat, is not asked for its size", async () => {
  resetImageProbe(); open.length = 0;
  const web = await mount("![logo](https://pics.example.test/logo.png)");
  const note = await mount("![shot](shots/a.png)", false);
  assert.equal(open.length, 0);
  assert.equal(note.pictures()[0]!.getAttribute("loading"), "lazy");
  // It says its size once it has loaded, for the next time it is shown.
  const [logo] = web.pictures();
  Object.defineProperties(logo!, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } });
  await act(async () => { logo!.dispatchEvent(new dom.Event("load") as unknown as Event); });
  await web.unmount();
  const again = await mount("![logo](https://pics.example.test/logo.png)");
  assert.equal(again.pictures()[0]!.style.getPropertyValue("--md-img-width"), "640px");
  await again.unmount();
  await note.unmount();
});

test("a picture from the web starts to load some screens before the reader gets to it", async () => {
  const watched: Array<{ options: IntersectionObserverInit; reach: () => void }> = [];
  const kept = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class {
    constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
      watched.push({ options, reach: () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver) });
    }
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
  try {
    resetImageProbe(); open.length = 0;
    const chat = await mount("![logo](https://pics.example.test/far.png)\n\n![shot](shots/own.png)");
    assert.equal(watched.length, 1, "the server's own file tells its size by itself");
    assert.equal(watched[0]!.options.rootMargin, "300% 0px");
    assert.deepEqual(chat.pictures().map((img) => img.getAttribute("loading")), ["lazy", "lazy"]);
    await act(async () => { watched[0]!.reach(); });
    assert.deepEqual(chat.pictures().map((img) => img.getAttribute("loading")), ["eager", "lazy"]);
    await answerAll();
    await chat.unmount();
  } finally {
    globalThis.IntersectionObserver = kept;
  }
});
