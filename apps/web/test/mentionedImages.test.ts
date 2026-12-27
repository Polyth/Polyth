// Image files an answer names without showing them: which paths count
// (mentionedImages.ts) and the strip the renderer draws for the ones that
// exist (MentionedImages in render.tsx, probe in imageProbe.ts).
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

const { MarkdownDoc } = await import("../src/markdown/render.tsx");
const { parseMarkdown } = await import("../src/markdown/parse.ts");
const { collectMentionedImages, MAX_MENTIONED_IMAGES } = await import("../src/markdown/mentionedImages.ts");
const { imageProbe, resetImageProbe } = await import("../src/markdown/imageProbe.ts");
const { applyProjectUpsert } = await import("../src/store.ts");
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

applyProjectUpsert({ id: "shots-project", path: "/work/app", name: "App", createdAt: 0 } as never);

const resolve = (path: string): string | null => path.includes("..") || path.startsWith("~") ? null : `R:${path.replace(/^\.\//, "")}`;
const paths = (text: string, shown: string[] = []): string[] => collectMentionedImages(parseMarkdown(text), resolve, shown).map((image) => image.path);

test("paths in prose, code spans, links, lists, tables and quotes are found in reading order", () => {
  assert.deepEqual(
    paths("Готово. Скриншоти: shots/before.png, `shots/after.png`. Також (.scratch/x/a.jpg) і /work/app/b.webp."),
    ["shots/before.png", "shots/after.png", ".scratch/x/a.jpg", "/work/app/b.webp"],
  );
  assert.deepEqual(paths("| a | b |\n|---|---|\n| shots/t.png | x |\n\n- item `icons/i.svg`\n> quote q.gif"), ["shots/t.png", "icons/i.svg", "q.gif"]);
  assert.deepEqual(paths("[the shot](shots/a%20b.png) and **`bold/c.avif`**"), ["shots/a b.png", "bold/c.avif"]);
  assert.deepEqual(paths("`shots/after fix.png`"), ["shots/after fix.png", "fix.png"]);
  const [image] = collectMentionedImages(parseMarkdown("see `deep/dir/Final Shot.PNG`"), resolve);
  assert.deepEqual([image?.name, image?.src], ["Final Shot.PNG", "R:deep/dir/Final Shot.PNG"]);
});

test("what is not a file of this workspace is not a candidate", () => {
  assert.deepEqual(paths("See https://x.dev/a.png and example.com/b.png, ~/c.png, *.png, a.png.bak, image/png, .png, <name>.png, ../up.png"), []);
  // A command names its files one by one, never as one path with spaces.
  assert.deepEqual(paths("`cp in.png out.png`"), ["in.png", "out.png"]);
});

test("pictures the answer already shows, lists in a block or prints in a fence are left alone", () => {
  const text = "![x](shots/shown.png) shots/shown.png shots/new.png shots/new.png\n\n```ui\nmedia X\n- shots/inblock.png | a\n```\n\nshots/inblock.png\n\n```\nlog shots/infence.png\n```";
  assert.deepEqual(paths(text, ["R:shots/shown.png"]), ["shots/new.png"]);
  // The same file written absolute carries its checkout; it is still shown.
  assert.deepEqual(
    collectMentionedImages(parseMarkdown("a.png"), () => "/api/files/raw?projectId=p&path=a.png&repositoryId=primary", ["/api/files/raw?projectId=p&path=a.png"]),
    [],
  );
});

test("an answer that lists a whole folder starts a bounded number of probes", () => {
  const many = Array.from({ length: MAX_MENTIONED_IMAGES + 10 }, (_, i) => `assets/i${i}.png`).join(" ");
  assert.equal(paths(many).length, MAX_MENTIONED_IMAGES);
});

// ---------------------------------------------------------------- mounted

const existing = new Map<string, { width: number; height: number }>();
const asked: string[] = [];
imageProbe.load = async (src: string) => { asked.push(src); return existing.get(new URL(src, "http://x").searchParams.get("path") ?? "") ?? null; };

async function mount(text: string, props: Record<string, unknown> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(MarkdownDoc, { text, keyBase: "m", conversation: true, resourceContext: { projectId: "shots-project", sessionId: null }, ...props }));
  });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  return {
    host,
    tiles: () => [...host.querySelectorAll(".md-mentioned-tile")] as HTMLElement[],
    async unmount() { await act(async () => { root.unmount(); }); host.remove(); },
  };
}

test("an answer that only names its screenshots gets them as a strip; a missing file gets nothing", async () => {
  resetImageProbe();
  existing.clear(); asked.length = 0;
  existing.set("shots/before.png", { width: 1600, height: 900 });
  existing.set("shots/after.png", { width: 390, height: 844 });
  const cut = await mount("Готово. Скриншоти: `shots/before.png`, shots/after.png і shots/never-made.png.");
  const tiles = cut.tiles();
  assert.deepEqual(tiles.map((tile) => tile.getAttribute("title")), ["shots/before.png", "shots/after.png"]);
  assert.deepEqual(tiles.map((tile) => tile.querySelector("img")?.getAttribute("alt")), ["before.png", "after.png"]);
  assert.match(tiles[0]!.querySelector("img")!.getAttribute("src")!, /^\/api\/files\/raw\?projectId=shots-project&path=shots%2Fbefore\.png$/);
  // The tile reserves the picture's own shape, a phone screenshot included.
  assert.match(tiles[0]!.getAttribute("style") ?? "", /--md-mentioned-ratio:\s*1\.77/);
  assert.match(tiles[1]!.getAttribute("style") ?? "", /--md-mentioned-ratio:\s*0\.46/);
  assert.equal(cut.host.querySelector(".md-mentioned")?.getAttribute("data-count"), "many");
  assert.equal(asked.length, 3);
  await cut.unmount();

  // Remounted (a scrolled-back row): known files draw at once, nothing is asked again.
  asked.length = 0;
  const again = await mount("Готово. Скриншоти: `shots/before.png`, shots/after.png і shots/never-made.png.");
  assert.equal(again.tiles().length, 2);
  assert.equal(asked.length, 0);
  await again.unmount();
});

test("no strip while the answer streams, outside an agent's answer, or for a picture already shown", async () => {
  resetImageProbe();
  existing.clear(); asked.length = 0;
  existing.set("shots/a.png", { width: 800, height: 600 });
  const streaming = await mount("Збережено shots/a.png", { streaming: true });
  assert.equal(streaming.tiles().length, 0);
  await streaming.unmount();
  const preview = await mount("Збережено shots/a.png", { conversation: false });
  assert.equal(preview.tiles().length, 0);
  await preview.unmount();
  assert.equal(asked.length, 0, "nothing was probed for either");
  const shown = await mount("![a](shots/a.png)\n\nЗбережено shots/a.png");
  assert.equal(shown.tiles().length, 0);
  assert.equal(shown.host.querySelectorAll("img.md-img").length, 1);
  await shown.unmount();
  // A shown picture is asked for its own size (imageProbe.test.ts), no more.
  assert.equal(asked.length, 1, "nothing was probed for a strip");
  resetImageProbe();
  const one = await mount("Збережено shots/a.png");
  assert.equal(one.tiles().length, 1);
  assert.equal(one.host.querySelector(".md-mentioned")?.getAttribute("data-count"), "one");
  await one.unmount();
});

test("past eight pictures the last tile counts the rest", async () => {
  resetImageProbe();
  existing.clear(); asked.length = 0;
  const names = Array.from({ length: 11 }, (_, i) => `shots/s${i}.png`);
  for (const name of names) existing.set(name, { width: 400, height: 300 });
  const cut = await mount(names.join(", "));
  assert.equal(cut.tiles().length, 8);
  assert.equal(cut.host.querySelector(".md-mentioned-more")?.textContent, "+3");
  await cut.unmount();
});
