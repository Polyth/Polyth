// The phone's new-chat screen keeps one margin, in a real browser with the
// real stylesheets. Reported on a 430px iPhone: everything between the header
// and the composer looked pushed to the right. Each row had its own inset (the
// app tiles started 53px from the edge with the sixth one alone on a second
// line, the agents 37px, the recent chats 26px, the header islands 16px)
// while the composer stood at 12px. They all stand on the composer's edges now.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { findChromium } from "./chromium.ts";
import { readWebStylesSync } from "./webStyles.ts";

const CHROME = await findChromium();
if (!CHROME && process.env.POLYTH_REQUIRE_CHROMIUM === "1") {
  throw new Error("This layout test requires an installed Chromium (set POLYTH_CHROMIUM_PATH).");
}

const MARGIN = 12;
const WIDTHS = [360, 375, 393, 412, 430];
const css = readWebStylesSync() + "\n" + readFileSync(resolve(import.meta.dirname, "../src/mobileViewport.css"), "utf8");

const repeat = (count: number, render: (index: number) => string) => Array.from({ length: count }, (_, index) => render(index)).join("");
// HeroApps.tsx and AgentsRow.tsx mark a row of four or more as full.
const full = (count: number) => count > 3 ? ` data-full="true"` : "";
const tiles = (count: number, labels: boolean) => `<ul class="hero-apps" data-labels="${labels}"${full(count)}>${repeat(count, (index) =>
  `<li><button type="button" class="hero-app"><span class="hero-app-tile"></span>${labels ? `<span class="hero-app-label">App ${index}</span>` : ""}</button></li>`)}</ul>`;
const NAMES = ["Scout", "Nightly release notes", "Otto", "Caretaker", "Security sentry", "Planner", "Courier"];
const faces = (names: readonly string[]) => `<div class="agents-row ui-scroll-tabs"${full(names.length)}>${names.map((name) =>
  `<button type="button" class="agent-chip agents-row-face" data-phase="idle"><span class="agent-mark"></span><span class="agents-row-name">${name}</span></button>`).join("")}</div>`;
const recent = `<div class="hero-recent" data-size="md"><ul style="--hero-recent-rows: 3">${repeat(3, (index) =>
  `<li><button type="button" class="hero-recent-row"><span class="hero-recent-status">○</span><span class="hero-recent-title">Chat ${index}</span><span class="hero-recent-time">3m</span></button></li>`)}</ul></div>`;

let browser: Browser | null = null;
before(async () => {
  if (!CHROME) return;
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    ...(process.getuid?.() === 0 ? { args: ["--no-sandbox"] } : {}),
  });
});
after(async () => { await browser?.close(); });

async function openHero({ apps = tiles(6, false), names = NAMES, dir = "ltr" }: { apps?: string; names?: readonly string[]; dir?: "ltr" | "rtl" } = {}): Promise<Page> {
  assert.ok(browser);
  const page = await browser.newPage({ viewport: { width: WIDTHS[0]!, height: 932 }, isMobile: true, hasTouch: true });
  await page.route("**/*", (route) => route.abort());
  await page.setContent(`<!doctype html><html lang="en" dir="${dir}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <style>${css}</style></head>
    <body data-keyboard="closed"><div id="root"><div class="app mode-chat view-session">
      <div class="mobile-session-floats">
        <div class="mobile-float-navigation"><button type="button"></button></div>
        <div class="mobile-float-actions"><button type="button"></button><button type="button"></button></div>
      </div>
      <div class="app-shell"><div class="workspace"><main class="main">
      <div class="stage stage-new"><div class="hero">
        <div class="hero-body customize-zone"><div class="hero-stage">
          <h2>Let’s have some fun in Polyth.</h2>
          <div class="hero-widget-host">
            <section class="hero-widget" style="order: 0">${apps}</section>
            <section class="hero-widget" style="order: 1">${faces(names)}</section>
            <section class="hero-widget" style="order: 2">${recent}</section>
          </div>
        </div></div>
        <div class="hero-dock"><div class="composer composer-chat composer-mobile composer-collapsed"><div class="composer-card"></div></div></div>
      </div></div>
    </main></div></div></div></div></body></html>`);
  return page;
}

/** How far the first and the last of them stand from the screen's sides. */
const margins = (page: Page, selector: string, lineOnly = false) => page.evaluate(({ selector, lineOnly }) => {
  const rects = [...document.querySelectorAll(selector)].map((element) => element.getBoundingClientRect());
  const line = lineOnly ? rects.filter((rect) => Math.abs(rect.top - rects[0]!.top) < 1) : rects;
  return {
    left: Math.min(...line.map((rect) => rect.left)),
    right: innerWidth - Math.max(...line.map((rect) => rect.right)),
    count: line.length,
  };
}, { selector, lineOnly });
const near = (actual: number, expected: number, message: string, slack = 0.6) =>
  assert.ok(Math.abs(actual - expected) <= slack, `${message}: ${actual.toFixed(2)}px, expected ${expected}px`);

test("the Apps widget marks a row that fills a phone's line", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../src/components/mobile/HeroApps.tsx"), "utf8");
  assert.match(source, /data-full=\{apps\.length > 3 \? "true" : undefined\}/);
});

test("every row of the phone's new chat stands on the composer's edges", { skip: !CHROME }, async () => {
  const page = await openHero();
  try {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 932 });
      const at = `at ${width}px`;
      for (const [name, start, end] of [
        ["the composer", ".composer-card", ".composer-card"],
        ["the header islands", ".mobile-float-navigation", ".mobile-float-actions"],
        ["the recent chats", ".hero-recent-status", ".hero-recent-time"],
      ] as const) {
        near((await margins(page, start)).left, MARGIN, `${name} start ${at}`);
        near((await margins(page, end)).right, MARGIN, `${name} end ${at}`);
      }
      const line = await margins(page, ".hero-app-tile", true);
      assert.equal(line.count, 6, `six bare tiles share one line ${at}`);
      near(line.left, MARGIN, `the first tile ${at}`);
      near(line.right, MARGIN, `the last tile ${at}`, 1.2);

      const row = await page.evaluate(() => {
        const row = document.querySelector<HTMLElement>(".agents-row")!;
        row.scrollLeft = 0;
        const box = (element: Element) => element.getBoundingClientRect();
        const marks = [...row.querySelectorAll(".agent-mark")];
        const first = box(marks[0]!);
        const label = box(row.querySelector(".agents-row-name")!);
        const centres = marks.map((mark) => box(mark).left + box(mark).width / 2 - innerWidth);
        row.scrollLeft = row.scrollWidth;
        const last = box(marks.at(-1)!);
        const lastLabel = box([...row.querySelectorAll(".agents-row-name")].at(-1)!);
        row.scrollLeft = 0;
        return {
          first: first.left,
          last: innerWidth - last.right,
          cut: Math.min(...centres.map(Math.abs)),
          under: label.left + label.width / 2 - (first.left + first.width / 2),
          names: Math.min(label.left, innerWidth - lastLabel.right),
          page: document.scrollingElement!.scrollWidth - innerWidth,
        };
      });
      near(row.first, MARGIN, `the first agent ${at}`);
      near(row.last, MARGIN, `the last agent, scrolled to, ${at}`);
      near(row.cut, 0, `the screen edge cuts the next agent in half ${at}`, 1);
      near(row.under, 0, `a name is centred under its mark ${at}`);
      // 4px, less what a fractional scroll position rounds away.
      assert.ok(row.names >= 3.5, `names stay clear of the screen edge ${at}: ${row.names}px`);
      assert.equal(row.page, 0, `nothing widens the page ${at}`);
    }
  } finally {
    await page.close();
  }
});

test("rows that do not fill a phone's line stay balanced", { skip: !CHROME }, async () => {
  const balanced = async (page: Page, selector: string, message: string) => {
    const { left, right } = await margins(page, selector, true);
    near(left, right, message, 1.2);
    return left;
  };
  // Four names or four tiles reach both margins; three are a group in the middle.
  const four = await openHero({ apps: tiles(4, true), names: NAMES.slice(0, 4) });
  try {
    for (const width of [360, 430]) {
      await four.setViewportSize({ width, height: 932 });
      near(await balanced(four, ".hero-apps > li", `four named tiles at ${width}px`), MARGIN, `named tiles at ${width}px`);
      near(await balanced(four, ".agents-row .agent-mark", `four agents at ${width}px`), MARGIN, `four agents at ${width}px`);
    }
  } finally {
    await four.close();
  }
  const three = await openHero({ apps: tiles(3, false), names: NAMES.slice(0, 3) });
  try {
    for (const width of [360, 430]) {
      await three.setViewportSize({ width, height: 932 });
      assert.ok(await balanced(three, ".hero-app-tile", `three tiles at ${width}px`) > MARGIN * 4);
      assert.ok(await balanced(three, ".agents-row .agent-mark", `three agents at ${width}px`) > MARGIN * 2);
    }
  } finally {
    await three.close();
  }
});

test("the margin holds right to left, and for a first name wider than its mark", { skip: !CHROME }, async () => {
  const page = await openHero({ names: ["Monitoring", ...NAMES], dir: "rtl" });
  try {
    await page.setViewportSize({ width: 430, height: 932 });
    near((await margins(page, ".hero-app-tile", true)).right, MARGIN, "the first tile", 1.2);
    const first = await page.evaluate(() => {
      const mark = document.querySelector(".agents-row .agent-mark")!.getBoundingClientRect();
      const name = document.querySelector(".agents-row .agents-row-name")!.getBoundingClientRect();
      return { mark: innerWidth - mark.right, name: innerWidth - name.right };
    });
    near(first.mark, MARGIN, "the first agent");
    assert.ok(first.name >= 4, `its name is whole: ${first.name}px from the edge`);
  } finally {
    await page.close();
  }
});
