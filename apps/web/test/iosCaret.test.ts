// The iPhone's text caret stays on the text it belongs to, on the REAL phone
// Composer. Chromium paints its own caret, so the page carries a model of
// where iOS draws one, taken from WebKit's source (bug 328498, present in
// every release up to safari-7626):
// - the caret is a view inside the composited layer that holds the field (here
//   the glass card), so it travels with that layer;
// - it is placed only when an editor state arrives: after a selection change
//   or an edit, or when an animation ends on an element that holds the field;
// - and only when that state LOOKS different from the last one: the caret's
//   place on the PAGE, or its colour. A card that grows upward around a field
//   that stays put changes neither, so the caret rides off with the card.
// Counting refresh requests proves nothing about that last rule, which is how
// earlier fixes passed their tests and failed on the phone.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { browserBuildOptions, hostCssPlugin } from "../buildConfig.ts";
import { chromium, type Browser, type Page } from "playwright-core";
import { findChromium } from "./chromium.ts";

const CHROME = await findChromium();
if (!CHROME && process.env.POLYTH_REQUIRE_CHROMIUM === "1") {
  throw new Error("This layout test requires an installed Chromium (set POLYTH_CHROMIUM_PATH).");
}
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const ORIGIN = "http://ios-caret.test";
const SHOT = {
  id: "png", name: "screen.png", mime: "image/svg+xml", size: 18_200, kind: "image", path: "_inbox/screen.png",
  url: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="#345"/></svg>')}`,
};

let browser: Browser | null = null;
let html = "";

before(async () => {
  if (!CHROME) return;
  browser = await chromium.launch({ executablePath: CHROME, headless: true });
  html = await fixture();
});

after(async () => { await browser?.close(); });

async function fixture(): Promise<string> {
  const css = (await build({
    ...browserBuildOptions,
    entryPoints: [fileURLToPath(new URL("../src/main.tsx", import.meta.url))],
    outdir: "/tmp/opencode/ios-caret-build",
    write: false, sourcemap: false, minify: false, logLevel: "silent",
    plugins: [hostCssPlugin],
  })).outputFiles.find((file) => file.path.endsWith("/main.css"))!.text;
  const entry = `
    import { createElement } from "react";
    import { createRoot } from "react-dom/client";
    import Composer from "./components/Composer.tsx";
    import { api } from "@polyth/session/web-api";
    import { activateProject, applyProjectUpsert, setModels, startNewSession } from "./store.ts";
    import { addAttachment, removeAttachment } from "./attachments.ts";
    import { startMobileViewport } from "./mobileViewport.ts";
    api.listWorktrees = async () => [{ path: "/repo", branch: "master", head: "0000000", isMain: true }];
    api.gitBranches = async () => ({ current: "master", branches: [{ name: "master", current: true }] });
    applyProjectUpsert({ id: "polyth", path: "/projects/polyth", name: "Polyth", createdAt: 0, defaults: { isolation: "workspace" } });
    activateProject("polyth");
    setModels([{ providerID: "anthropic", modelID: "opus", name: "Opus 5.6", connected: true }]);
    startNewSession("polyth", { draft: "" });
    window.__files = { add: (ref) => addAttachment(null, ref), remove: (id) => removeAttachment(null, id) };
    startMobileViewport();
    createRoot(document.querySelector(".hero-dock")).render(createElement(Composer));
  `;
  const js = (await build({
    ...browserBuildOptions,
    stdin: { contents: entry, resolveDir: SRC, loader: "tsx", sourcefile: "ios-caret-entry.tsx" },
    format: "iife", splitting: false, external: [], outdir: "/tmp/opencode/ios-caret-js",
    write: false, sourcemap: false, minify: true, logLevel: "silent",
  })).outputFiles.find((file) => file.path.endsWith(".js"))!.text;
  return `<!doctype html><html data-theme-style="liquid-glass"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>${css}</style>
    <script>
      window.fetch = async (input) => String(input).includes("/api/prompt-history")
        ? new Response('{"items":[]}', { status: 200, headers: { "content-type": "application/json" } })
        : new Response("{}", { status: 404 });
    </script></head>
    <body data-glass="matte" data-hide-borders="true"><div id="root"><div class="app"><div class="app-shell"><main class="main">
      <div class="stage stage-new"><div class="hero">
        <div class="hero-body"><h2>What are we working on?</h2></div>
        <div class="hero-dock"></div>
      </div></div>
    </main></div></div></div>
    <script>${js.replaceAll("</script", "<\\/script")}</script>
    </body></html>`;
}

/** Where the model draws the caret, and where the text puts it. */
type Caret = { drawn: number; text: number; hidden: boolean };
type Probe = {
  __files: { add(ref: unknown): void; remove(id: string): void };
  __caret(): Caret | null;
  __inkWrites: number;
};

/** The model described at the top of this file. */
function installCaretModel(ios: boolean): void {
  const EDITOR = ".composer-editor[data-composer-input]";
  const supports = CSS.supports.bind(CSS);
  CSS.supports = ((property: string, value?: string) => property === "-webkit-touch-callout" ? ios
    : value === undefined ? supports(property) : supports(property, value)) as typeof CSS.supports;
  const probe = window as unknown as Probe;
  probe.__inkWrites = 0;
  const editor = (): HTMLTextAreaElement | null => {
    const active = document.activeElement;
    return active?.matches(EDITOR) ? active as HTMLTextAreaElement : null;
  };
  /** The caret's page position: the draft's last line (tests type at the end). */
  const caretTop = (field: HTMLTextAreaElement): number => {
    const style = getComputedStyle(field);
    return Math.round(field.getBoundingClientRect().bottom - parseFloat(style.paddingBottom) - parseFloat(style.lineHeight));
  };
  const layerTop = (field: HTMLTextAreaElement): number => field.closest(".composer-card")!.getBoundingClientRect().top;
  const ink = (field: HTMLTextAreaElement): string => getComputedStyle(field).caretColor;

  let last = "";
  let inLayer: number | null = null;
  let drawnInk = "";
  let pending = false;
  const editorState = () => {
    if (pending) return;
    pending = true;
    // Sent with the frame's commit, once its scripts, style and layout ran.
    requestAnimationFrame(() => {
      const committed = new MessageChannel();
      committed.port1.onmessage = () => {
        pending = false;
        const field = editor();
        if (!field) { last = ""; inLayer = null; return; }
        const state = `${field.selectionEnd}|${caretTop(field)}|${ink(field)}`;
        if (state === last) return;
        last = state;
        inLayer = caretTop(field) - layerTop(field);
        drawnInk = ink(field); // the colour travels with the state, not with the page
      };
      committed.port2.postMessage(null);
    });
  };
  for (const type of ["selectionchange", "input", "focusin", "focusout"]) document.addEventListener(type, editorState, true);
  const ended = (event: Event) => {
    const field = editor();
    if (field && (event.target as Element).contains(field)) editorState();
  };
  for (const type of ["animationend", "transitionend"]) document.addEventListener(type, ended, true);
  const animate = Element.prototype.animate;
  Element.prototype.animate = function (this: Element, keyframes, timing) {
    const animation = animate.call(this, keyframes, timing);
    animation.finished.then(() => {
      const field = editor();
      if (field && this.contains(field)) editorState();
    }, () => {});
    return animation;
  } as typeof Element.prototype.animate;
  const setProperty = CSSStyleDeclaration.prototype.setProperty;
  CSSStyleDeclaration.prototype.setProperty = function (name, value, priority) {
    if (name === "caret-color") probe.__inkWrites += 1;
    setProperty.call(this, name, value, priority);
  };
  probe.__caret = () => {
    const field = editor();
    if (!field || inLayer === null) return null;
    return { drawn: Math.round(layerTop(field) + inLayer), text: caretTop(field), hidden: drawnInk === "rgba(0, 0, 0, 0)" };
  };
}

async function open(ios = true): Promise<Page> {
  assert.ok(browser);
  const context = await browser.newContext({ viewport: { width: 390, height: 520 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const page = await context.newPage();
  await page.addInitScript(installCaretModel, ios);
  await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${ORIGIN}/`);
  await page.locator(".composer-editor[data-composer-input]").tap();
  await still(page);
  return page;
}

/** The card has come to rest and the last editor state has landed. */
async function still(page: Page): Promise<void> {
  await page.evaluate(async () => {
    let quiet = 0;
    let previous = "";
    while (quiet < 12) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const box = document.querySelector(".composer-card")!.getBoundingClientRect();
      const field = document.querySelector(".composer-editor")!.getBoundingClientRect();
      const now = `${box.top}|${box.height}|${field.top}|${field.height}`;
      quiet = now === previous ? quiet + 1 : 0;
      previous = now;
    }
  });
}

const caret = (page: Page) => page.evaluate(() => (window as unknown as Probe).__caret());

/** Runs `act`, then samples the caret on every frame for `ms`. */
const during = (page: Page, act: "add" | "remove", ms: number) => page.evaluate(async ({ act, ms, shot }) => {
  const probe = window as unknown as Probe;
  if (act === "add") probe.__files.add(shot);
  else probe.__files.remove(shot.id);
  const frames: Array<Caret & { at: number }> = [];
  const start = performance.now();
  while (performance.now() - start < ms) {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    const now = probe.__caret();
    if (now) frames.push({ ...now, at: Math.round(performance.now() - start) });
  }
  return frames;
}, { act, ms, shot: SHOT });

/** On the text and visible. */
async function assertOnText(page: Page, when: string): Promise<void> {
  const now = await caret(page);
  assert.ok(now, `the editor keeps its focus ${when}`);
  assert.ok(Math.abs(now.drawn - now.text) <= 1, `the caret is on the text ${when}: drawn at ${now.drawn}, text at ${now.text}`);
  assert.equal(now.hidden, false, `the caret is visible ${when}`);
}

test("a file row opening or closing leaves the caret on the text", { skip: !CHROME }, async () => {
  const page = await open();
  await page.keyboard.type("The caret blinks");
  await still(page);
  await assertOnText(page, "after typing");
  const top = () => page.evaluate(() => document.querySelector(".composer-card")!.getBoundingClientRect().top);
  const before = await top();

  const opening = await during(page, "add", 900);
  await still(page);
  assert.ok(before - await top() >= 40, "the card grew upward around the text");
  await assertOnText(page, "once the row is open");
  // While the card is on its way the caret is off the screen, not adrift. The
  // state that hides it leaves with the frame after the first move, so that
  // much may show; the row takes a dozen frames and more.
  const adrift = opening.filter((frame) => !frame.hidden && Math.abs(frame.drawn - frame.text) > 4);
  assert.ok(adrift.length <= 2, `the caret does not travel with the card: ${JSON.stringify(adrift)}`);

  await during(page, "remove", 900);
  await still(page);
  await assertOnText(page, "once the row is gone");
  await page.context().close();
});

test("an empty draft's caret stays on its line when a file row opens", { skip: !CHROME }, async () => {
  const page = await open();
  await assertOnText(page, "on focus");
  await during(page, "add", 900);
  await still(page);
  await assertOnText(page, "with the row open");
  await page.context().close();
});

test("a draft that grows by a line keeps the caret on its last line", { skip: !CHROME }, async () => {
  const page = await open();
  for (const words of ["The caret stays with the last line ", "of a draft that wraps, ", "and wraps again, however long it is"]) {
    await page.keyboard.type(words);
    await still(page);
    await assertOnText(page, `after "${words.trim()}"`);
  }
  await page.context().close();
});

test("placing the caret touches neither the draft nor the field's own style", { skip: !CHROME }, async () => {
  const page = await open();
  await page.keyboard.type("Keep me");
  await still(page);
  const read = () => page.evaluate(() => {
    const field = document.querySelector<HTMLTextAreaElement>(".composer-editor[data-composer-input]")!;
    return { value: field.value, start: field.selectionStart, end: field.selectionEnd, ink: field.style.getPropertyValue("caret-color"), focused: document.activeElement === field };
  });
  const before = await read();
  assert.deepEqual(before, { value: "Keep me", start: 7, end: 7, ink: "", focused: true });
  await during(page, "add", 900);
  await still(page);
  assert.deepEqual(await read(), before);
  await page.context().close();
});

test("an engine that paints its own caret is left alone", { skip: !CHROME }, async () => {
  const page = await open(false);
  await page.keyboard.type("Chromium moves its caret with the text");
  await during(page, "add", 900);
  await still(page);
  assert.equal(await page.evaluate(() => (window as unknown as Probe).__inkWrites), 0);
  await page.context().close();
});

// The rules a browser run cannot time: a fake field on an engine without
// frames (16 ms timers stand in).
async function withField(run: (env: { ink: () => string; states: string[]; caret: typeof import("../src/iosCaret.ts") }) => Promise<void>,
  options: { editable?: boolean; top?: () => number } = {}): Promise<void> {
  const previous = ["document", "CSS"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  let ink = "";
  const states: string[] = [];
  const field = {
    matches: (selector: string) => options.editable ? selector.includes("contenteditable") : selector.includes("textarea"),
    getBoundingClientRect: () => ({ top: options.top?.() ?? 0, left: 0 }),
    style: {
      getPropertyValue: () => ink,
      getPropertyPriority: () => "",
      setProperty: (_name: string, value: string) => { ink = value; },
      removeProperty: () => { ink = ""; },
    },
    animate: () => { states.push(ink || "own"); return {}; },
  };
  Object.defineProperty(globalThis, "document", { value: { activeElement: field }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "CSS", { value: { supports: () => true }, configurable: true, writable: true });
  try {
    await run({ ink: () => ink, states, caret: await import("../src/iosCaret.ts") });
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

test("the keyboard's hold outlasts a layout change inside it", async () => {
  await withField(async ({ ink, states, caret: { holdCaretForKeyboard, placeCaret } }) => {
    holdCaretForKeyboard(400);
    placeCaret();
    await pause(200);
    assert.equal(ink(), "transparent", "the layout has settled, the keyboard has not");
    await pause(400);
    assert.equal(ink(), "");
    assert.deepEqual(states, ["transparent", "own"]);
  });
});

test("a field that never comes to rest still gets its caret back", async () => {
  let top = 0;
  await withField(async ({ ink, caret: { placeCaret } }) => {
    placeCaret();
    await pause(200);
    assert.equal(ink(), "transparent");
    for (let waited = 0; waited < 4_000 && ink(); waited += 100) await pause(100);
    assert.equal(ink(), "");
  }, { top: () => (top += 5) });
});

test("an editor that is not a form field has its state resent and its style left alone", async () => {
  await withField(async ({ ink, states, caret: { placeCaret } }) => {
    placeCaret();
    assert.equal(ink(), "");
    await pause(60);
    assert.deepEqual(states, ["own"]);
  }, { editable: true });
});
