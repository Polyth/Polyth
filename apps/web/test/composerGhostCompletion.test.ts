// Inline completion on the REAL Composer (ComposerDraftContext.offerCompletion,
// input/ghostCompletion.ts): a `composer.completion` source offers the rest of
// a phrase and the field draws it after the caret. What is drawn is what an
// accept inserts, the card never changes height for it, and nothing enters
// the draft before the person takes it.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { browserBuildOptions, hostCssPlugin } from "../buildConfig.ts";
import { chromium, type Browser, type Page } from "playwright-core";
import { findChromium } from "./chromium.ts";
import { dropDanglingPieces, ghostPieces } from "../src/components/input/ghostCompletion.ts";

const CHROME = await findChromium();
if (!CHROME && process.env.POLYTH_REQUIRE_CHROMIUM === "1") {
  throw new Error("This layout test requires an installed Chromium (set POLYTH_CHROMIUM_PATH).");
}
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const ORIGIN = "http://composer-ghost-completion.test";
const TYPED = "Перевір тести і ";
const REST = "зроби скриншоти до і після";

let browser: Browser | null = null;
let html = "";

before(async () => {
  if (!CHROME) return;
  browser = await chromium.launch({ executablePath: CHROME, headless: true });
  html = await fixture();
});

after(async () => {
  await browser?.close();
});

async function fixture(): Promise<string> {
  const css = (await build({
    ...browserBuildOptions,
    entryPoints: [fileURLToPath(new URL("../src/main.tsx", import.meta.url))],
    outdir: "/tmp/opencode/composer-ghost-completion-build",
    write: false, sourcemap: false, minify: false, logLevel: "silent",
    plugins: [hostCssPlugin],
  })).outputFiles.find((file) => file.path.endsWith("/main.css"))!.text;
  // The source stands in for a package: it completes any prefix of its phrases
  // at once, so the test drives the host, not a package's timing.
  const entry = `
    import { createElement, useEffect, useRef } from "react";
    import { createRoot } from "react-dom/client";
    import Composer from "./components/Composer.tsx";
    import { api } from "@polyth/session/web-api";
    import { registerSlot } from "./slots.ts";
    import { activateProject, applyProjectUpsert, setModels, startNewSession } from "./store.ts";
    api.listWorktrees = async () => [{ path: "/repo", branch: "master", head: "0000000", isMain: true }];
    api.gitBranches = async () => ({ current: "master", branches: [{ name: "master", current: true }] });
    applyProjectUpsert({ id: "polyth", path: "/projects/polyth", name: "Polyth", createdAt: 0, defaults: { isolation: "workspace" } });
    activateProject("polyth");
    setModels([{ providerID: "anthropic", modelID: "opus", name: "Opus 5.5", connected: true }]);
    startNewSession("polyth", { draft: "" });
    const PHRASES = [${JSON.stringify(TYPED + REST)}, "/compact the chat now"];
    window.__dismissed = 0;
    function Source({ draft }) {
      const latest = useRef(draft);
      latest.current = draft;
      useEffect(() => {
        const now = latest.current.read();
        const phrase = now.text ? PHRASES.find((candidate) => candidate.startsWith(now.text) && candidate !== now.text) : undefined;
        window.__drawn = latest.current.offerCompletion(phrase
          ? { revision: now.revision, suffix: phrase.slice(now.text.length), onDismiss: () => { window.__dismissed += 1; } }
          : null);
      }, [draft.text, draft.revision]);
      return null;
    }
    registerSlot("composer.completion", "test.completion", (context) => context.composerDraft
      ? createElement(Source, { draft: context.composerDraft })
      : null);
    createRoot(document.querySelector(".hero-dock")).render(createElement(Composer));
  `;
  const js = (await build({
    ...browserBuildOptions,
    stdin: { contents: entry, resolveDir: SRC, loader: "tsx", sourcefile: "composer-ghost-completion-entry.tsx" },
    format: "iife", splitting: false, external: [], outdir: "/tmp/opencode/composer-ghost-completion-js",
    write: false, sourcemap: false, minify: true, logLevel: "silent",
  })).outputFiles.find((file) => file.path.endsWith(".js"))!.text;
  return `<!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>${css}</style>
    <script>
      window.fetch = async (input) => String(input).includes("/api/prompt-history")
        ? new Response('{"items":[]}', { status: 200, headers: { "content-type": "application/json" } })
        : new Response("{}", { status: 404 });
    </script></head>
    <body><div id="root"><div class="app"><div class="app-shell"><main class="main">
      <div class="stage stage-new"><div class="hero">
        <div class="hero-body"><h2>What are we working on?</h2></div>
        <div class="hero-dock"></div>
      </div></div>
    </main></div></div></div>
    <script>${js.replaceAll("</script", "<\\/script")}</script>
    </body></html>`;
}

async function open(phone = false): Promise<Page> {
  assert.ok(browser);
  const page = await browser.newPage(phone
    ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
    : { viewport: { width: 1180, height: 760 } });
  await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${ORIGIN}/`);
  await page.waitForSelector(".composer-card .composer-editor");
  await page.locator(".composer-editor[data-composer-input]").click();
  return page;
}

/** What the field draws after the caret, "" when nothing. */
const ghost = (page: Page) => page.evaluate(() => {
  const layer = document.querySelector<HTMLElement>(".composer-ghost");
  return layer && !layer.hidden ? layer.querySelector(".composer-ghost-ink")?.textContent ?? "" : "";
});
const draft = (page: Page) => page.evaluate(() => document.querySelector<HTMLTextAreaElement>(".composer-editor[data-composer-input]")!.value);
const cardHeight = (page: Page) => page.evaluate(() => document.querySelector(".composer-card")!.getBoundingClientRect().height);
const settle = (page: Page) => page.waitForTimeout(120);

async function type(page: Page, text: string) {
  await page.keyboard.type(text);
  await settle(page);
}

test("a trim drops whole words and never leaves a stray short one", () => {
  assert.deepEqual(ghostPieces("ти і зроби\nнаступний рядок"), ["ти", " і", " зроби"], "only the first line, each word with its space");
  assert.deepEqual(dropDanglingPieces([" зроби", " скриншоти", " до", " і"]), [" зроби", " скриншоти"]);
  assert.deepEqual(dropDanglingPieces(["ти"]), ["ти"], "the piece finishing the typed word stays");
  assert.deepEqual(dropDanglingPieces([" і"]), []);
});

test("the continuation is drawn after the caret and leaves the draft and the card alone", { skip: !CHROME }, async () => {
  const page = await open();
  await type(page, TYPED);
  assert.equal(await ghost(page), REST);
  assert.equal(await draft(page), TYPED, "nothing enters the draft before an accept");
  const shown = await cardHeight(page);
  await page.keyboard.press("Escape");
  await settle(page);
  assert.equal(await ghost(page), "");
  assert.equal(await cardHeight(page), shown, "the card is as tall with the continuation as without");
  assert.equal(await page.evaluate(() => (window as unknown as { __dismissed: number }).__dismissed), 1, "Esc tells the source");
  assert.equal(await draft(page), TYPED);
  await page.close();
});

test("Tab takes all of it; Ctrl+ArrowRight takes a word and keeps the rest", { skip: !CHROME }, async () => {
  const page = await open();
  await type(page, TYPED);
  await page.keyboard.press("Control+ArrowRight");
  await settle(page);
  assert.equal(await draft(page), `${TYPED}зроби`);
  assert.equal((await ghost(page)).trim(), "скриншоти до і після");
  await page.keyboard.press("Tab");
  await settle(page);
  assert.equal(await draft(page), TYPED + REST);
  assert.equal(await ghost(page), "");
  assert.equal(await page.evaluate(() => document.activeElement === document.querySelector(".composer-editor[data-composer-input]")), true, "Tab stayed in the field");
  await page.close();
});

test("typing through keeps what is ahead; a caret move, a composition and a popup clear it", { skip: !CHROME }, async () => {
  const page = await open();
  await type(page, `${TYPED}зр`);
  assert.equal(await ghost(page), REST.slice(2));
  await page.keyboard.press("ArrowLeft");
  await settle(page);
  assert.equal(await ghost(page), "", "the caret left the end of the text");
  await page.keyboard.press("End");
  await type(page, "о");
  assert.equal(await ghost(page), REST.slice(3));
  await page.evaluate(() => document.querySelector(".composer-editor[data-composer-input]")!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  await settle(page);
  assert.equal(await ghost(page), "", "an IME composition owns the field");
  await page.evaluate(() => document.querySelector(".composer-editor[data-composer-input]")!.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Backspace");
  await type(page, "/comp");
  assert.equal(await page.locator(".ac-popup").count(), 1, "the command popup is open");
  assert.equal(await ghost(page), "", "a popup owns Tab and Esc");
  await page.close();
});

test("on a phone only the words that fit are drawn, and a tap takes exactly those", { skip: !CHROME }, async () => {
  const page = await open(true);
  await type(page, TYPED);
  const drawn = await ghost(page);
  assert.ok(drawn.length > 0 && drawn.length < REST.length, `a narrow field draws part of it, got "${drawn}"`);
  assert.ok(REST.startsWith(drawn) && REST[drawn.length] === " ", "whole words from the start");
  assert.ok(drawn.split(" ").at(-1)!.length > 2, "no stray short word at the end");
  const shown = await cardHeight(page);
  const box = await page.evaluate(() => {
    const rect = document.querySelector(".composer-ghost-ink")!.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.touchscreen.tap(box.x, box.y);
  await settle(page);
  assert.equal(await draft(page), TYPED + drawn, "the tap inserts what was drawn, no more");
  assert.equal(await cardHeight(page), shown);
  await page.close();
});
