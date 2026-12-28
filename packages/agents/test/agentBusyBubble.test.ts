// The bubble of a run at work, measured in a real browser (skipped without one):
// its dots, its words, its time and Stop are one line however long the words
// are, the time and Stop beside the bubble. Blocks of a message stay apart, and
// a long link is cut inside it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
const styles = async () => (await Promise.all([
  "../../../apps/web/src/tokens.css", "../../../apps/web/src/styles.css",
  "../../standing-chat/widgets/standing.css", "../../standing-chat/widgets/matters/matters.css", "../../standing-chat/widgets/messenger.css",
  "../widgets/standing-agent.css", "../widgets/agent-letter.css",
].map(source))).join("\n").replace(/^@import .*$/gm, "");

test("a run at work is one line: dots, words, time and Stop", async (t) => {
  const { findChromium } = await import("../../../apps/web/test/chromium.ts");
  const executablePath = await findChromium();
  if (!executablePath) { t.skip("no Chromium"); return; }
  const { chromium } = await import("playwright-core");
  const css = await styles();
  const fixture = (words: string) => `<div style="block-size:400px"><div class="standing" data-bubbles data-kind="agent"><div class="standing-body"><div class="standing-main"><div class="standing-scroll"><div class="standing-column standing-stream">
    <div class="standing-turn"><div class="msg assistant standing-balloon"><p id="first">Checked.</p><p id="second">All is well.</p><ul class="standing-files"><li><a class="standing-file" href="#"><svg class="ui-icon" viewBox="0 0 24 24"></svg><span>${words}</span></a></li></ul></div></div>
    <div class="standing-work"><div class="standing-balloon standing-busy"><i aria-hidden="true"><b></b><b></b><b></b></i><span role="status">${words}</span></div><time>00:10</time><button type="button" class="standing-act standing-icon"><svg class="ui-icon" viewBox="0 0 24 24"></svg></button></div>
  </div></div></div></div></div></div>`;
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    for (const width of [700, 360]) {
      await page.setViewportSize({ width, height: 500 });
      for (const words of ["Reading the build log", "Searched the web: the release notes of every build tool there is ".repeat(4)]) {
        await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>${fixture(words)}</body></html>`);
        const seen = await page.evaluate(() => {
          const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
          const middle = (selector: string) => box(selector).top + box(selector).height / 2;
          return {
            bubble: middle(".standing-busy"),
            parts: [".standing-busy > i", ".standing-busy > span", ".standing-work > time", ".standing-work > button"].map((part) => [part, middle(part)] as const),
            lines: box(".standing-busy > span").height / parseFloat(getComputedStyle(document.querySelector(".standing-busy > span")!).lineHeight),
            beside: box(".standing-work > time").left > box(".standing-busy").right && box(".standing-work > button").left > box(".standing-work > time").right,
            fits: box(".standing-work > button").right <= box(".standing-stream").right,
            given: box(".standing-files a").right <= box(".standing-balloon").right - 8,
            apart: box("#second").top - box("#first").bottom,
          };
        });
        const where = `${width}px, ${words.length} letters`;
        for (const [part, middle] of seen.parts) assert.ok(Math.abs(middle - seen.bubble) <= 0.5, `${where}: ${part} is ${middle - seen.bubble}px off the middle of the bubble`);
        assert.ok(seen.lines < 1.5, `${where}: the words take ${seen.lines} lines`);
        assert.ok(seen.beside, `${where}: the time and Stop stand after the bubble, not on it`);
        assert.ok(seen.fits, `${where}: Stop stays on the screen`);
        assert.ok(seen.given, `${where}: a link stays inside its message`);
        assert.equal(seen.apart, 8, "blocks of one message keep their distance");
      }
    }
  } finally { await browser.close(); }
});

test("the answers to a request are buttons in its bubble, side by side also on a phone", async (t) => {
  const { findChromium } = await import("../../../apps/web/test/chromium.ts");
  const executablePath = await findChromium();
  if (!executablePath) { t.skip("no Chromium"); return; }
  const { chromium } = await import("playwright-core");
  const css = await styles();
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    for (const width of [1100, 390, 320]) {
      await page.setViewportSize({ width, height: 500 });
      await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><div class="standing" data-bubbles data-kind="agent"><div class="standing-body"><div class="standing-main"><div class="standing-scroll"><div class="standing-column standing-stream">
        <article class="standing-turn"><div class="msg assistant standing-balloon"><div class="standing-ask"><p class="standing-ask-what">renew the token</p></div>
          <div class="standing-replies" data-short="true"><button class="standing-reply" data-main="true">Go ahead</button><button class="standing-reply" data-skip="true">Decline</button></div></div></article>
      </div></div></div></div></div></body></html>`);
      const [bubble, words, yes, no] = await page.evaluate(() => [".standing-balloon", ".standing-ask", "[data-main]", "[data-skip]"].map((selector) => document.querySelector(selector)!.getBoundingClientRect().toJSON() as DOMRect));
      assert.ok(yes!.top >= words!.bottom && no!.bottom < bubble!.bottom && no!.right < bubble!.right, `${width}px: under the words, inside the bubble`);
      assert.deepEqual([no!.top, no!.height], [yes!.top, yes!.height], `${width}px: one row`);
      if (width < 400) assert.ok(Math.abs(yes!.width - no!.width) <= 1, `${width}px: as wide as each other`);
    }
  } finally { await browser.close(); }
});
