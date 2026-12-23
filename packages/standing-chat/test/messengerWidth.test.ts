// How wide a stream of bubbles is, measured in a real browser (skipped without
// one): the column, the field and the bubbles follow Settings → Chat → Width.
// And what leads to a request that waits: the status in the head, the pill.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
const styles = async () => (await Promise.all([
  "../../../apps/web/src/tokens.css", "../../../apps/web/src/styles.css", "../widgets/standing.css", "../widgets/matters/matters.css", "../widgets/messenger.css",
].map(source))).join("\n").replace(/^@import .*$/gm, "");

test("a stream of bubbles is as wide as the chat width says; words without bubbles keep their reading measure", async (t) => {
  const { findChromium } = await import("../../../apps/web/test/chromium.ts");
  const executablePath = await findChromium();
  if (!executablePath) { t.skip("no Chromium"); return; }
  const { chromium } = await import("playwright-core");
  const css = await styles();
  const words = "Every platform has its new version and nothing broke on the way. ".repeat(30);
  const fixture = (bubbles: boolean) => `<div style="block-size:700px"><div class="standing" ${bubbles ? "data-bubbles" : ""}><div class="standing-body"><div class="standing-main">
    <div class="standing-scroll"><div class="standing-column standing-stream"><div class="standing-row"><div class="standing-turn"><div class="msg assistant standing-balloon"><p>${words}</p></div></div></div></div></div>
    <div class="standing-dock"><div class="standing-column"><div id="field">.</div></div></div>
  </div></div></div></div>`;
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1900, height: 800 } });
    const measure = async (width: string, bubbles: boolean, view = 1900) => {
      await page.setViewportSize({ width: view, height: 800 });
      await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body data-chatwidth="${width}">${fixture(bubbles)}</body></html>`);
      return page.evaluate(() => {
        const wide = (selector: string) => Math.round(document.querySelector(selector)!.getBoundingClientRect().width);
        return { field: wide("#field"), bubble: wide(".standing-turn"), spills: document.querySelector(".standing-scroll")!.scrollWidth > document.querySelector(".standing-scroll")!.clientWidth };
      });
    };
    for (const [width, column] of [["normal", 768], ["wide", 1180], ["ultrawide", 1600]] as const) {
      const { field, bubble, spills } = await measure(width, true);
      assert.ok(Math.abs(field - column) <= 2, `${width}: the field is ${field}px, the setting says ${column}px`);
      assert.ok(Math.abs(bubble - column * 0.85) <= 16, `${width}: a long message is ${bubble}px of ${column}px`);
      assert.equal(spills, false, `${width}: nothing scrolls sideways`);
    }
    const narrow = await measure("ultrawide", true, 390);
    assert.ok(narrow.field <= 390 && !narrow.spills, "a window narrower than the setting keeps its margins");
    const plain = await measure("wide", false);
    assert.ok(plain.field <= 42 * 16, `without bubbles the column stays a reading measure (${plain.field}px)`);
  } finally { await browser.close(); }
});

test("the status that leads to a request is one line, short on a phone, and the pill at the end stands under the last words", async (t) => {
  const { findChromium } = await import("../../../apps/web/test/chromium.ts");
  const executablePath = await findChromium();
  if (!executablePath) { t.skip("no Chromium"); return; }
  const { chromium } = await import("playwright-core");
  const css = await styles();
  const full = "Waiting for you: Create a new access token for the repository of the nightly reports and put it in the vault in place of the old one";
  const fixture = `<div style="block-size:600px"><div class="standing" data-bubbles>
    <header class="standing-head"><div class="standing-head-inner" data-views="icons"><div class="standing-id"><div class="standing-who"><div class="standing-titles"><h1 class="standing-name">Release captain</h1>
      <p class="standing-status" data-waits="true" data-leads="true"><button type="button"><span data-short="Waiting for you"><span>${full}</span></span></button></p></div></div></div>
      <div class="standing-actions"><button style="inline-size:40px">.</button></div></div></header>
    <div class="standing-body"><div class="standing-main"><div class="standing-scroll"><div class="standing-column standing-stream"><section class="standing-day" data-today><div class="standing-row" id="last">Last words</div><div data-standing-end></div></section></div></div>
    <div class="standing-dock"><div class="standing-pills"><button type="button" class="standing-pill" data-awaited="true"><span>Waiting for an answer: 1</span></button></div><div class="standing-column">.</div></div></div></div>
  </div></div>`;
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 700, height: 700 } });
    for (const [width, short] of [[700, false], [390, true]] as const) {
      await page.setViewportSize({ width, height: 700 });
      await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>${fixture}</body></html>`);
      const seen = await page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        const words = document.querySelector<HTMLElement>("[data-short] > span")!;
        return {
          line: box(".standing-status > button").height, name: box(".standing-name").height, end: box(".standing-status > button").right, actions: box(".standing-actions").left,
          hidden: getComputedStyle(words).display === "none", mark: box("[data-standing-end]").height, pill: box(".standing-pill").height,
        };
      });
      assert.equal(seen.hidden, short, `${width}px: ${short ? "only that it waits" : "what it waits for"}`);
      assert.ok(seen.line < seen.name * 1.2, `${width}px: one line (${seen.line}px)`);
      assert.ok(seen.end <= seen.actions, `${width}px: it ends before the actions`);
      assert.ok(seen.mark >= seen.pill - 1, `${width}px: the end keeps ${seen.mark}px free for a pill of ${seen.pill}px`);
    }
  } finally { await browser.close(); }
});
