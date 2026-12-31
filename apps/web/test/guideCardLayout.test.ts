// The guide cards on a phone, measured in a real browser on the real overlays
// and the shipped CSS: What's new, a package's tour and "Show me". Reported
// breakage: the footer was squeezed at the bottom edge. Its buttons were tall
// and narrow and stood on the home indicator, the waiting steps' dots were
// invisible without borders, and a phone on its side cut the text off under a
// picture that kept its full height.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { browserBuildOptions, hostCssPlugin } from "../buildConfig.ts";
import { findChromium } from "./chromium.ts";

const CHROME = await findChromium();
if (!CHROME && process.env.POLYTH_REQUIRE_CHROMIUM === "1") {
  throw new Error("This layout test requires an installed Chromium (set POLYTH_CHROMIUM_PATH).");
}
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const ORIGIN = "http://guide-card-layout.test";
/** An iPhone's home indicator. */
const SAFE_BOTTOM = 34;

let browser: Browser | null = null;
let html = "";

before(async () => {
  if (!CHROME) return;
  [browser, html] = await Promise.all([chromium.launch({ executablePath: CHROME, headless: true }), fixture()]);
});
after(async () => { await browser?.close(); });

async function fixture(): Promise<string> {
  const entry = `
    import { createElement as h, Fragment } from "react";
    import { createRoot } from "react-dom/client";
    import PackageTourOverlay from "./components/PackageTourOverlay.tsx";
    import GuideSpotlight from "./components/GuideSpotlight.tsx";
    import { registerPackageOnboarding } from "./packages/onboarding/registry.ts";
    import { openPackageTour, setPackageTourStep } from "./packages/onboarding/controller.ts";
    import { openGuideSpotlight } from "./guideSpotlight.ts";
    const showMe = [{ anchors: [], title: "A message for later", body: "Pick when it is read, then write and send as always." }];
    const step = (id, extra) => ({
      id, title: "Name your workspace", media: { kind: "pattern", pattern: "tiles" },
      body: "Choose the product name shown in the side panel and in the frame of the window.", ...extra,
    });
    const tour = (packageId, extra) => registerPackageOnboarding({ packageId, title: "General", steps: ["a", "b", "c"].map((id) => step(id, extra)) });
    tour("package", { highlight: "Product name" });
    tour("news", { where: "Agent, Memory", icon: "book", spotlight: showMe });
    window.openTour = (id, mode) => { openPackageTour(id, mode); setPackageTourStep(1); };
    window.openShowMe = () => openGuideSpotlight(showMe);
    createRoot(document.querySelector("#root")).render(h(Fragment, null, h(PackageTourOverlay), h(GuideSpotlight)));
    window.__ready = true;
  `;
  const shared = { ...browserBuildOptions, write: false as const, sourcemap: false as const, logLevel: "silent" as const };
  const [styles, script] = await Promise.all([
    build({ ...shared, entryPoints: [`${SRC}main.tsx`], outdir: "/tmp/polyth-guide-card-css", minify: false, plugins: [hostCssPlugin] }),
    build({
      ...shared, stdin: { contents: entry, resolveDir: SRC, loader: "tsx", sourcefile: "guide-card-entry.tsx" },
      format: "iife", splitting: false, external: [], outdir: "/tmp/polyth-guide-card-js", minify: true,
      loader: { ".css": "empty", ".json": "json" },
    }),
  ]);
  const css = styles.outputFiles.filter((file) => file.path.endsWith(".css")
    && (file.path.endsWith("/main.css") || file.text.includes(".shell-intro-card"))).map((file) => file.text).join("\n");
  const js = script.outputFiles.find((file) => file.path.endsWith(".js"))!.text;
  return `<!doctype html><html data-theme-style="liquid-glass"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style>
    <script>window.fetch = async () => new Response("[]", { headers: { "content-type": "application/json" } });</script></head>
    <body data-hide-borders="true"><div id="root"></div><script>${js.replaceAll("</script", "<\\/script")}</script></body></html>`;
}

const PHONE = { width: 390, height: 844 };
const PHONE_ON_ITS_SIDE = { width: 844, height: 390 };
const TABLET = { width: 834, height: 1194 };

async function withPage(viewport: { width: number; height: number }, touch: boolean, run: (page: Page) => Promise<void>): Promise<void> {
  assert.ok(browser);
  const context = await browser.newContext({
    viewport, reducedMotion: "reduce", ...(touch ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}),
  });
  try {
    await context.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: "text/html", body: html }));
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/`);
    await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true);
    if (touch) await page.evaluate((px) => document.documentElement.style.setProperty("--safe-area-inset-bottom", `${px}px`), SAFE_BOTTOM);
    await run(page);
  } finally {
    await context.close();
  }
}

async function openTour(page: Page, id: "package" | "news") {
  await page.evaluate((id) => (window as unknown as { openTour(id: string, mode: string): void })
    .openTour(id, id === "news" ? "news" : "preview"), id);
  await page.waitForSelector(".package-tour");
  return page.evaluate(() => {
    const card = document.querySelector<HTMLElement>(".package-tour")!;
    const rect = (selector: string) => card.querySelector(selector)!.getBoundingClientRect();
    const buttons = [...card.querySelectorAll<HTMLElement>(".package-tour-actions .ui-btn")];
    const body = card.querySelector<HTMLElement>(".package-tour-body")!;
    const first = card.querySelector(".package-tour-dot") ?? card.querySelector(".package-tour-count")!;
    const waiting = card.querySelector(".package-tour-dot:not(.active)");
    return {
      lowestButton: Math.max(...[...card.querySelectorAll("button")].map((button) => button.getBoundingClientRect().bottom)),
      sizes: [...new Set(buttons.map((button) => /ui-btn--(sm|md|lg)/.exec(button.className)?.[1]))],
      start: first.getBoundingClientRect().left - rect("h2").left,
      end: rect("h2").right - buttons.at(-1)!.getBoundingClientRect().right,
      hiddenText: body.scrollHeight - body.clientHeight,
      picture: rect(".package-tour-media").height,
      waitingDot: waiting && getComputedStyle(waiting).backgroundColor,
      plainTile: getComputedStyle(card.querySelector(".art-tile:not(.art-accent)")!).fill,
      ring: getComputedStyle(card).outlineStyle,
      focused: document.activeElement === card,
    };
  });
}

test("a guide's footer clears the home indicator and keeps the text's column", { skip: !CHROME }, async () => {
  for (const id of ["package", "news"] as const) {
    await withPage(PHONE, true, async (page) => {
      const card = await openTour(page, id);
      assert.ok(card.lowestButton <= PHONE.height - SAFE_BOTTOM + 0.5, `${id}: a button ends at ${card.lowestButton}, on the home indicator`);
      assert.deepEqual(card.sizes, ["md"], `${id}: a small button is tall and narrow under a finger`);
      assert.ok(Math.abs(card.start) <= 0.5, `${id}: the footer starts ${card.start}px off the text`);
      assert.ok(Math.abs(card.end) <= 0.5, `${id}: the footer ends ${card.end}px off the text`);
    });
  }
});

test("a tablet's guide has normal buttons too", { skip: !CHROME }, async () => {
  await withPage(TABLET, true, async (page) => {
    assert.deepEqual((await openTour(page, "package")).sizes, ["md"]);
  });
});

test("without borders the waiting steps and the drawing's plain marks stay visible", { skip: !CHROME }, async () => {
  await withPage(PHONE, true, async (page) => {
    const card = await openTour(page, "package");
    for (const color of [card.waitingDot, card.plainTile]) assert.notEqual(color, "rgba(0, 0, 0, 0)");
    assert.equal(card.focused, true);
    assert.equal(card.ring, "none", "the card holds the focus as a landmark, a theme's ring stays off it");
  });
});

test("on a short screen the picture gives way and the text stays whole", { skip: !CHROME }, async () => {
  await withPage(PHONE_ON_ITS_SIDE, true, async (page) => {
    const card = await openTour(page, "package");
    assert.ok(card.hiddenText <= 1, `${card.hiddenText}px of the text is cut off`);
    assert.ok(card.picture < 168, `the picture kept ${card.picture}px`);
  });
  await withPage({ width: 1280, height: 800 }, false, async (page) => {
    const card = await openTour(page, "package");
    assert.equal(card.picture, 168, "a desktop window shows the whole picture");
    assert.deepEqual(card.sizes, ["sm"]);
  });
});

test("a floating guide card carries no home indicator gap inside", { skip: !CHROME }, async () => {
  await withPage(PHONE, true, async (page) => {
    await page.evaluate(() => (window as unknown as { openShowMe(): void }).openShowMe());
    await page.waitForSelector(".guide-spotlight[data-measured]");
    const gap = await page.evaluate(() => document.querySelector(".shell-intro-card")!.getBoundingClientRect().bottom
      - document.querySelector(".shell-intro-primary")!.getBoundingClientRect().bottom);
    assert.ok(gap <= 16, `${gap}px of empty card under its buttons`);
  });
});
