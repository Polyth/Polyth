// Selection quick actions: markdown quoting is bounded and block-shaped,
// the derived session title clips to its cap, and the floating menu never
// leaves the viewport. Glass coverage is Chromium-checked because the menu
// sits on transcript text.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { assertInAppearanceLayer } from "./appearanceLayer.ts";
import { CSS_LAYER_ORDER, layerStylesheet } from "../src/cssLayers.ts";
import { chromium, type Browser, type Page } from "playwright-core";
import {
  besideSelection,
  clampMenuPosition,
  isCopyShortcut,
  isEditableTarget,
  quoteForReply,
  selectionSurface,
  selectionTitle,
  type CopyKeyEvent,
} from "../src/selectionActions.ts";
import { findChromium } from "./chromium.ts";

const stylesSource = () => readFile(new URL("../src/styles.css", import.meta.url), "utf8");
const tokensSource = () => readFile(new URL("../src/tokens.css", import.meta.url), "utf8");
const stripSource = () => readFile(new URL("../src/components/SelectionStrip.css", import.meta.url), "utf8");
const CHROME = await findChromium();
if (!CHROME && process.env.POLYTH_REQUIRE_CHROMIUM === "1") {
  throw new Error("This layout test requires an installed Chromium (set POLYTH_CHROMIUM_PATH).");
}

let browser: Browser | null = null;
let page: Page | null = null;

before(async () => {
  if (!CHROME) return;
  browser = await chromium.launch({ executablePath: CHROME, headless: true });
  page = await browser.newPage({ viewport: { width: 720, height: 480 } });
});

after(async () => {
  await browser?.close();
});

test("selection glass separates overlapping text while retaining user transparency and fallbacks", async () => {
  const css = await stylesSource();
  const base = css.slice(css.indexOf(".selection-menu {"), css.indexOf(".selection-menu-flash"));
  assert.match(base, /--selection-menu-glass-fill:\s*calc\(88% \+ var\(--material-glass-fill\) \* 0\.22\)/);
  assert.match(base, /--selection-menu-glass-edge:\s*calc\(72% \+ var\(--material-glass-edge\) \* 0\.5\)/);
  assert.match(base, /--selection-menu-glass-blur:\s*calc\(var\(--material-glass-blur\) \* 3\.2\)/);
  assert.match(base, /\.selection-menu \.ui-btn--ghost \{ color: var\(--text\); \}/);
  assert.doesNotMatch(base, /calc\(\(100% \+ var\(--material-glass-(?:fill|edge)\)\) \/ 2\)/);

  const selector = 'body:not([data-glass="off"]):not([data-desktop-low-resource="true"]) .selection-menu';
  // The touch strip shares this material rule.
  const start = css.indexOf(`${selector},\n    ${selector.replace(".selection-menu", ".selection-strip")} {`);
  assert.ok(start >= 0);
  const rule = css.slice(start, css.indexOf("}", start));
  assert.match(rule, /var\(--material-glass-strong\) var\(--selection-menu-glass-fill\)/);
  assert.match(rule, /var\(--material-glass-strong\) var\(--selection-menu-glass-edge\)/);
  // The blur travels in the appearance layer, as a sibling of the fill rule above.
  const blur = /body:not\(\[data-glass="off"\]\):not\(\[data-desktop-low-resource="true"\]\) \.selection-menu,\s*body:not\(\[data-glass="off"\]\):not\(\[data-desktop-low-resource="true"\]\) \.selection-strip \{\s*-webkit-backdrop-filter:[^}]*backdrop-filter: blur\(var\(--selection-menu-glass-blur\)\)/;
  assert.match(css, blur);
  assertInAppearanceLayer(css, blur, "the selection blur sits in the appearance layer");
  const glassOff = /body\[data-glass="off"\][^{]*\.selection-menu[^}]*backdrop-filter:\s*none;/s;
  assert.match(css, glassOff);
  assertInAppearanceLayer(css, glassOff, "the glass-off reset sits in the appearance layer");
  assert.match(css, /body\[data-desktop-low-resource="true"\][^{]*\.selection-menu[^}]*backdrop-filter:\s*none/s);
});

test("selection menu stays readable over transcript in Clear glass and still tracks user transparency", {
  skip: !CHROME,
}, async () => {
  assert.ok(page);
  // Built the way the app is: the host sheets sit in the `base` layer, under `appearance`.
  const css = `${CSS_LAYER_ORDER}\n${layerStylesheet(`${await tokensSource()}\n${(await stylesSource()).replace(/@import[^;]+;/g, "")}`, "base")}`;
  const transcript = "the quick brown fox jumps over the lazy dog ".repeat(18);
  await page.setContent(`<style>${css}
    html, body { margin: 0; background: #f4f1ea; color: #1a1814; font: 16px/1.45 sans-serif; }
    .stage { position: relative; width: 640px; padding: 48px 24px; }
    .selection-menu { position: absolute; left: 48px; top: 72px; width: 270px; height: 34px; }
  </style>
    <div class="stage">
      <p>${transcript}</p>
      <div class="selection-menu" role="toolbar">
        <button type="button" class="ui-btn ui-btn--sm ui-btn--ghost">Quote in reply</button>
        <button type="button" class="ui-btn ui-btn--sm ui-btn--ghost">New session</button>
        <button type="button" class="ui-btn ui-btn--sm ui-btn--ghost">Copy</button>
      </div>
    </div>`);

  const sample = async (glass: "clear" | "matte" | "off") => page!.evaluate((mode) => {
    const body = document.body;
    if (mode === "matte") delete body.dataset.glass;
    else body.dataset.glass = mode;
    const menu = document.querySelector<HTMLElement>(".selection-menu")!;
    const button = menu.querySelector<HTMLElement>(".ui-btn--ghost")!;
    const style = getComputedStyle(menu);
    const filter = style.backdropFilter || (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || "";
    const fill = getComputedStyle(menu).getPropertyValue("--selection-menu-glass-fill").trim();
    const blur = getComputedStyle(menu).getPropertyValue("--selection-menu-glass-blur").trim();
    const userFill = getComputedStyle(menu).getPropertyValue("--material-glass-fill").trim();
    return {
      filter,
      fill,
      blur,
      userFill,
      background: style.backgroundImage,
      buttonColor: getComputedStyle(button).color,
    };
  }, glass);

  const usedPercent = (expr: string) => {
    const mixed = expr.match(/calc\(([\d.]+)%\s*\+\s*([\d.]+)%\s*\*\s*([\d.]+)\)/);
    if (mixed) return Number(mixed[1]) + Number(mixed[2]) * Number(mixed[3]);
    return Number.parseFloat(expr);
  };
  const usedPx = (expr: string) => {
    const mixed = expr.match(/calc\(([\d.]+)px\s*\*\s*([\d.]+)\)/);
    if (mixed) return Number(mixed[1]) * Number(mixed[2]);
    return Number.parseFloat(expr);
  };
  const clear = await sample("clear");
  const matte = await sample("matte");
  const off = await sample("off");

  assert.match(clear.filter, /blur\(/);
  assert.match(matte.filter, /blur\(/);
  assert.match(off.filter, /none/);
  assert.match(clear.background, /radial-gradient/);
  assert.match(matte.background, /radial-gradient/);
  assert.equal(Number.parseFloat(clear.userFill), 30);
  assert.equal(Number.parseFloat(matte.userFill), 52);
  assert.notEqual(clear.fill, matte.fill, "Clear must keep a lighter fill than Matte");
  assert.ok(usedPercent(clear.fill) >= 90, `Clear fill floor must stay readable, got ${clear.fill}`);
  assert.ok(usedPercent(matte.fill) > usedPercent(clear.fill));
  assert.ok(usedPx(clear.blur) < usedPx(matte.blur), "Clear still uses a lighter blur than Matte");
  assert.match(clear.buttonColor, /^rgb\(/, "labels use solid primary ink");
  assert.equal(clear.buttonColor, matte.buttonColor);
});

test("quoteForReply prefixes every line and leaves the caret on a fresh line", () => {
  assert.equal(quoteForReply("one line"), "> one line\n\n");
  assert.equal(
    quoteForReply("first\nsecond"),
    "> first\n> second\n\n",
  );
  // blank interior lines stay part of the same quote block (bare ">")
  assert.equal(
    quoteForReply("para one\n\npara two"),
    "> para one\n>\n> para two\n\n",
  );
  // CRLF normalizes; leading/trailing whitespace trims before quoting
  assert.equal(quoteForReply("\r\n  a\r\nb  \r\n"), "> a\n> b\n\n");
  // interior indentation survives (only the string's edges trim)
  assert.equal(quoteForReply("head\n  indented"), "> head\n>   indented\n\n");
  assert.equal(quoteForReply("   \n  "), "");
});

test("quoteForReply caps a select-all so the draft cannot flood", () => {
  const out = quoteForReply("x".repeat(10_000));
  assert.ok(out.length < 4_200);
  assert.ok(out.includes("…"));
  assert.ok(out.startsWith("> "));
  assert.ok(out.endsWith("\n\n"));
});

test("selectionTitle takes the first non-empty line, clipped", () => {
  assert.equal(selectionTitle("Fix the bug\nmore detail"), "Fix the bug");
  assert.equal(selectionTitle("\n\n  indented lead  \nrest"), "indented lead");
  assert.equal(selectionTitle(""), "From selection");
  const long = selectionTitle(`${"t".repeat(100)}`);
  assert.equal(long.length, 60);
  assert.ok(long.endsWith("…"));
});

test("clampMenuPosition keeps the menu inside the viewport", () => {
  // fits: unchanged
  assert.deepEqual(clampMenuPosition(100, 50, 270, 34, 1280, 800), { x: 100, y: 50 });
  // off every edge: clamped with the 8px margin
  assert.deepEqual(clampMenuPosition(-40, -40, 270, 34, 1280, 800), { x: 8, y: 8 });
  assert.deepEqual(clampMenuPosition(2000, 2000, 270, 34, 1280, 800), { x: 1280 - 270 - 8, y: 800 - 34 - 8 });
});

test("the strip beside the words clears the finger and the system callout, and never leaves the screen", () => {
  const strip = { width: 210, height: 56 };
  const area = { width: 390, top: 0, bottom: 800 };
  const at = (top: number, bottom: number, right = 220, left = 40) => besideSelection({ first: { top }, last: { left, right, bottom } }, strip, area, area);
  assert.deepEqual(at(180, 200), { x: 115, y: 236 }, "under the end of the selection, a finger's height below it");
  assert.deepEqual(at(20, 40), { x: 115, y: 104 }, "no room above: the callout is under the words, and the strip under the callout");
  assert.deepEqual(at(740, 760), { x: 115, y: 620 }, "at the bottom it goes above the callout");
  assert.equal(at(10, 790)!.y, 736, "a selection as tall as the screen leaves it on the lower edge");
  assert.equal(at(180, 200, 385)!.x, 172);
  assert.equal(at(180, 200, 30)!.x, 8);
  assert.equal(besideSelection({ first: { top: 180 }, last: { left: 200, right: 380, bottom: 200 } }, strip, area, area, { rtl: true })!.x, 95, "right to left the words end on the left");
  assert.equal(at(-60, -10), null, "scrolled out of view");
  assert.equal(at(820, 850), null);
  // The conversation ends above its composer; the strip itself may still lie on the composer.
  const over = (top: number, bottom: number) => besideSelection({ first: { top }, last: { left: 40, right: 220, bottom } }, strip, area, { top: 60, bottom: 700 });
  assert.equal(over(710, 730), null, "words under the composer are out of view, though the screen goes on");
  assert.equal(over(20, 40), null, "and so are words under what stands over the conversation");
  assert.equal(over(660, 680)!.y, 716);
  // The installed app draws no callout over these words, so no room is kept for one.
  const alone = (top: number, bottom: number) => besideSelection({ first: { top }, last: { left: 40, right: 220, bottom } }, strip, area, area, { callout: false })!.y;
  assert.equal(alone(20, 40), 76);
  assert.equal(alone(740, 760), 676);
});

test("Cmd/Ctrl+C is recognised on every layout, including Ukrainian, and nothing else is", () => {
  const press = (over: Partial<CopyKeyEvent>): CopyKeyEvent => ({
    key: "c", code: "KeyC", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, ...over,
  });
  assert.equal(isCopyShortcut(press({})), true);
  assert.equal(isCopyShortcut(press({ metaKey: false, ctrlKey: true })), true);
  assert.equal(isCopyShortcut(press({ key: "C" })), true);
  // Ukrainian/Russian layout: the C key types Cyrillic "с" (U+0441).
  assert.equal(isCopyShortcut(press({ key: "с" })), true);
  assert.equal(isCopyShortcut(press({ key: "С" })), true);
  // Dvorak types "j" on the physical C key: that is Cmd+J, not copy.
  assert.equal(isCopyShortcut(press({ key: "j" })), false);
  // Dvorak's own "c" sits on another physical key and still counts.
  assert.equal(isCopyShortcut(press({ key: "c", code: "KeyJ" })), true);
  // Other chords and a bare C are not copy.
  assert.equal(isCopyShortcut(press({ metaKey: false })), false);
  assert.equal(isCopyShortcut(press({ shiftKey: true })), false);
  assert.equal(isCopyShortcut(press({ altKey: true })), false);
  assert.equal(isCopyShortcut(press({ key: "v", code: "KeyV" })), false);
});

test("a focused text field keeps its native copy", () => {
  assert.equal(isEditableTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(isEditableTarget({ tagName: "input" }), true);
  assert.equal(isEditableTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: "DIV", isContentEditable: false }), false);
  assert.equal(isEditableTarget({ tagName: "BODY" }), false);
  assert.equal(isEditableTarget(null), false);
});

test("touch and pen selections get the strip; mouse keeps the floating toolbar", () => {
  assert.equal(selectionSurface("wide", "touch"), "strip");
  assert.equal(selectionSurface("wide", "pen"), "strip");
  assert.equal(selectionSurface("phone", "mouse"), "float");
  // No press seen yet (keyboard selection, first paint): the shell decides.
  assert.equal(selectionSurface("phone", null), "strip");
  assert.equal(selectionSurface("compact", null), "float");
  assert.equal(selectionSurface("wide", null), "float");
});

test("the strip sits on the measured interaction frame, with shared glass and motion", async () => {
  const strip = await stripSource();
  const frame = strip.slice(strip.indexOf(".selection-strip-frame {"), strip.indexOf("}", strip.indexOf(".selection-strip-frame {")));
  assert.match(frame, /height: var\(--layer-frame-bottom, var\(--visual-frame-bottom, 100dvh\)\)/);
  assert.match(frame, /z-index: var\(--z-popover\)/);
  assert.match(frame, /pointer-events: none/);
  // Motion uses the shared surface duration/curve; no component-local timing.
  const animations = [...strip.matchAll(/animation:\s*([^;]+);/g)];
  assert.ok(animations.length >= 2);
  for (const m of animations) assert.match(m[1]!, /var\(--motion-surface\) var\(--motion-ease\)/, m[0]);
  assert.doesNotMatch(strip, /transition:[^;]*\b\d+m?s\b/, "transitions use motion tokens");
  const css = await stylesSource();
  const glassOff = /body\[data-glass="off"\][^{]*\.selection-strip[^}]*backdrop-filter:\s*none;/s;
  assert.match(css, glassOff);
  assertInAppearanceLayer(css, glassOff, "the glass-off strip reset sits in the appearance layer");
  assert.match(css, /body\[data-desktop-low-resource="true"\] :is\([^)]*\.selection-strip[^{]*\{\s*-webkit-backdrop-filter: none/s);
});

test("the strip fits the narrowest phone in one row of thumb-sized signs, names under them", {
  skip: !CHROME,
}, async () => {
  assert.ok(browser);
  const phone = await browser.newPage({ viewport: { width: 320, height: 568 }, deviceScaleFactor: 2, hasTouch: true });
  try {
    const css = `${await tokensSource()}\n${await stylesSource()}\n${await stripSource()}`;
    const sign = '<button type="button"><svg width="18" height="18"></svg></button>';
    const named = (label: string) => `<button type="button" class="selection-strip-named"><svg width="18" height="18"></svg><span>${label}</span></button>`;
    await phone.setContent(`<style>${css}
      html, body { margin: 0; background: #f4f1ea; color: #1a1814; }
    </style>
    <div class="selection-strip-frame">
      <div class="selection-strip" role="toolbar" data-phase="open">
        <div class="selection-strip-signs">${sign.repeat(3)}<span class="selection-strip-rule"></span>${sign.repeat(2)}</div>
      </div>
    </div>`);
    const measure = () => phone.evaluate(() => {
      const strip = document.querySelector<HTMLElement>(".selection-strip")!;
      const signs = [...strip.querySelectorAll<HTMLElement>(".selection-strip-signs > button")].map((b) => b.getBoundingClientRect());
      const names = [...strip.querySelectorAll<HTMLElement>(".selection-strip-named")].map((b) => b.getBoundingClientRect());
      return {
        opacity: getComputedStyle(strip).opacity, width: strip.offsetWidth, height: strip.offsetHeight,
        least: Math.min(...[...signs, ...names].map((b) => Math.min(b.width, b.height))),
        rows: new Set(signs.map((b) => Math.round(b.top))).size,
        under: names.every((b) => b.top >= signs[0]!.bottom - 1), inside: names.every((b) => b.right <= strip.getBoundingClientRect().right),
      };
    });
    await phone.waitForTimeout(500);
    const alone = await measure();
    assert.equal(alone.opacity, "1");
    assert.ok(alone.width <= 320 - 16, `margins on both sides, got ${alone.width}`);
    assert.ok(alone.height <= 60, `covers little of the transcript, got ${alone.height}`);
    assert.ok(alone.least >= 44, `thumb-sized targets, got ${alone.least}`);
    assert.equal(alone.rows, 1, "one row");

    await phone.evaluate((html) => { document.querySelector(".selection-strip")!.insertAdjacentHTML("beforeend", html); },
      named("Keep") + named("A name of an action that is far longer than the narrowest phone is wide"));
    const more = await measure();
    assert.ok(more.width <= 320 - 16, `a long name does not widen it past the margins, got ${more.width}`);
    assert.ok(more.least >= 44);
    assert.ok(more.under && more.inside);
  } finally {
    await phone.close();
  }
});
