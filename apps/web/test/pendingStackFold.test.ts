// Folding the pending stack above the REAL Composer (docs/dev/ui.md "Folding
// the pending stack"): the card's tab folds every line into one spine on the
// stack's grid and opens them again from the same place, the spine names
// every hidden line in stack order, the fold is a per-device preference, Tab
// or a press on its token still takes the suggestion while folded (the rest
// of the spine opens the stack), a stack of one row never offers a
// fold, and a line's own chevron folds that line alone (Alt+click: every
// line). Measured in a real browser: these are layout facts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { browserBuildOptions, hostCssPlugin, uiFontScalePlugin } from "../buildConfig.ts";
import { layerStylesheet } from "../src/cssLayers.ts";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { findChromium } from "./chromium.ts";

const CHROME = await findChromium();
if (!CHROME && process.env.POLYTH_REQUIRE_CHROMIUM === "1") {
  throw new Error("This layout test requires an installed Chromium (set POLYTH_CHROMIUM_PATH).");
}
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const ORIGIN = "http://pending-stack-fold.test";
const SUGGESTION = "Check the zone temperatures now and compare them with the 09:20 baseline.";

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
    outdir: "/tmp/opencode/pending-stack-fold-css",
    write: false, sourcemap: false, minify: false, logLevel: "silent",
    plugins: [hostCssPlugin],
  })).outputFiles.find((file) => file.path.endsWith("/main.css"))!.text;
  const entry = `
    import { createElement as h, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { api } from "@polyth/session/web-api";
    import { PENDING_STACK_CONTAINER, PendingStackProvider, PendingStackStore } from "@polyth/web-sdk/pending-stack";
    import Composer from "./components/Composer.tsx";
    import SessionWaitsLine from "./components/SessionWaitsLine.tsx";
    import SubagentActivityDock, { SubagentBranchScope } from "./components/SubagentActivityDock.tsx";
    import AgentLiveStatusDock from "./components/AgentLiveStatusDock.tsx";
    import { resolveSessionActivity } from "./sessionActivity.ts";
    import PendingChangesBar from "../../../packages/git/widgets/PendingChangesBar.tsx";
    import * as store from "./store.ts";
    const SID = "s1";
    const OPUS = { providerID: "anthropic", modelID: "opus" };
    const params = new URLSearchParams(location.search);
    const queued = Number(params.get("queue") ?? "2");
    const files = params.get("files") === "1";
    const subagents = params.get("subagents") === "1";
    // The agent's own turn still runs, and some of its subagents have settled.
    const live = params.get("live") === "1";
    const settled = { done: Number(params.get("done") ?? "0"), failed: Number(params.get("failed") ?? "0") };
    let queue = Array.from({ length: queued }, (_, index) => ({
      id: "q" + index, sessionId: SID, position: index, text: index === 0 ? "Run the tests after this and show the diff" : "Second", delivery: "queue", createdAt: index + 1,
    }));
    api.queueList = async () => queue;
    api.listWorktrees = async () => [{ path: "/repo", branch: "master", head: "0", isMain: true }];
    api.gitBranches = async () => ({ current: "master", branches: [{ name: "master", current: true }] });
    const WAITS = params.get("waits") === "0" ? [] : [{ id: "w1", kind: "seconds", since: Date.now(), deadline: Date.now() + (3 * 60 + 26) * 60_000 + 30_000 }];
    // The status zone as the chat surface hangs it: the git package's files
    // line in its slot wrapper, then the agent's idle line with its branch.
    function Status() {
      const model = store.useActiveModel();
      return h(SubagentBranchScope, { sessionId: SID, model },
        files ? h("span", { className: "placed-mini-widget" }, h(PendingChangesBar)) : null,
        subagents ? live
          ? h(AgentLiveStatusDock, { activity: resolveSessionActivity(store.getState().sessions.find((row) => row.id === SID), model.turn, []), model })
          : h(SubagentActivityDock) : null);
    }
    function Dock() {
      const [stack] = useState(() => new PendingStackStore({ defaultFolded: params.get("phone") === "1", motion: () => params.get("motion") === "1" }));
      return h("div", { className: "focus-conversation" },
        h("div", { className: "conversation-composer-dock", [PENDING_STACK_CONTAINER]: "" },
          h(PendingStackProvider, { store: stack },
            h(SessionWaitsLine, { waits: WAITS, idle: true }),
            h(Status),
            h(Composer))));
    }
    const ticket = store.beginProjectListRequest();
    store.publishProjectList(ticket, [{ id: "p1", path: "/repo", name: "Repo", createdAt: 0 }]);
    store.activateProject("p1");
    store.setModels([{ providerID: "anthropic", modelID: "opus", name: "Opus", connected: true, harnessId: "claude", context: 200000 }]);
    const child = (id, title, status = "working") => ({
      id, projectId: "p1", parentId: SID, title, status, createdAt: Date.now() - 60_000, updatedAt: Date.now(), lastTurnAt: Date.now() - 60_000,
      attention: { questions: 0, permissions: 0, unread: 0 }, model: OPUS, resolvedHarnessId: "claude",
    });
    store.setSessions("p1", [{
      id: SID, projectId: "p1", title: "Stack", status: live ? "working" : "idle", createdAt: 1, updatedAt: 1, lastTurnAt: 1,
      attention: { questions: 0, permissions: 0, unread: 0 }, model: OPUS, resolvedHarnessId: "claude",
      promptSuggestion: ${JSON.stringify(SUGGESTION)},
      contextWindow: { limitTokens: 200000, usedTokens: 68000, source: "native", updatedAt: Date.now(), harnessId: "claude" },
    }, ...(subagents ? [child("c1", "Find the callers"), child("c2", "Run the web tests"),
      ...Array.from({ length: settled.done }, (_, index) => child("done" + index, "Settled", "idle")),
      ...Array.from({ length: settled.failed }, (_, index) => child("failed" + index, "Broken", "failed"))] : [])]);
    store.activateSession(SID);
    if (live) store.applyEvents([
      { type: "user/message", data: { text: "Review the patch" } },
      { type: "turn/started", data: { turnId: "t1", model: OPUS } },
    ].map((event, index) => ({ id: SID + "-l" + index, sessionId: SID, seq: index + 1, time: Date.now() - 28_000, v: 1, ...event })));
    if (files) {
      let seq = 0;
      const ev = (type, data) => ({ id: SID + "-e" + (++seq), sessionId: SID, seq, time: 1_700_000_000_000 + seq, type, data, v: 1 });
      store.applyEvents([
        ev("user/message", { text: "Edit" }),
        ev("turn/started", { turnId: "t1" }),
        ...["src/a.ts", "src/b.ts"].flatMap((file, index) => [
          ev("tool/call", { callId: "w" + index, tool: "write", input: { filePath: "/repo/" + file } }),
          ev("tool/result", { callId: "w" + index, tool: "write", output: "ok" }),
        ]),
        ev("turn/stopped", { reason: "end" }),
      ]);
    }
    createRoot(document.querySelector("#mount")).render(h(Dock));
    window.__ready = true;
  `;
  const js = (await build({
    ...browserBuildOptions,
    stdin: { contents: entry, resolveDir: SRC, loader: "tsx", sourcefile: "pending-stack-fold-entry.tsx" },
    format: "iife", splitting: false, external: [], outdir: "/tmp/opencode/pending-stack-fold-js",
    loader: { ".css": "empty", ".json": "json" },
    write: false, sourcemap: false, minify: true, logLevel: "silent",
  })).outputFiles.find((file) => file.path.endsWith(".js"))!.text;
  // The git package's own sheet (the shell's bundle never names a package),
  // in the `base` layer the window imports every package sheet into.
  const gitCss = layerStylesheet((await build({
    ...browserBuildOptions,
    entryPoints: [fileURLToPath(new URL("../../../packages/git/widgets/styles.css", import.meta.url))],
    outdir: "/tmp/opencode/pending-stack-fold-git-css",
    write: false, sourcemap: false, minify: false, logLevel: "silent",
    plugins: [uiFontScalePlugin],
  })).outputFiles.find((file) => file.path.endsWith(".css"))!.text, "base");
  return `<!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>${css}</style><style>${gitCss}</style>
    <script>
      const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      window.fetch = async (input) => {
        const url = String(input);
        if (url.includes("/api/prompt-history")) return reply({ items: [] });
        if (url.includes("/api/git/status")) return reply({
          isRepo: true, branch: "master", ahead: 0, behind: 0, staged: [], untracked: [], conflicted: [], clean: false,
          unstaged: ["src/a.ts", "src/b.ts"].map((path) => ({ path, status: "modified", staged: false })),
        });
        if (url.includes("/api/git/diff-stats")) return reply({ message: "not found" }, 404);
        if (url.includes("/api/git/diff")) return reply({ diff: "@@ -1 +1 @@\\n-old\\n+new" });
        return reply([]);
      };
    </script></head>
    <body><div id="root"><div class="app"><div class="app-shell"><main class="main">
      <div id="mount" style="display:flex;flex-direction:column;flex:1;min-height:0;height:100%"></div>
    </main></div></div></div>
    <script>${js.replaceAll("</script", "<\\/script")}</script>
    </body></html>`;
}

async function open(query = "", phone = false): Promise<{ page: Page; context: BrowserContext }> {
  assert.ok(browser);
  const context = await browser.newContext(phone
    ? { viewport: { width: 390, height: 760 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
    : { viewport: { width: 1100, height: 760 } });
  await context.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/${query}`);
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true);
  // A running turn has no suggestion to wait for.
  await page.waitForSelector(query.includes("live=1") ? ".subagent-island" : ".composer-suggestion", { state: "attached" });
  return { page, context };
}

const TAB = ".pending-stack-tab > button";
const folded = (page: Page) => page.waitForFunction(() =>
  document.querySelector(".pending-stack-spine")?.closest(".pending-stack-spine-row")?.hasAttribute("aria-hidden") === false);

/** Where the stack's lines, the spine and the tab stand, in the card's coordinates. */
const probe = (page: Page) => page.evaluate(() => {
  const card = document.querySelector(".composer-card")!.getBoundingClientRect();
  const shown = (selector: string) => {
    const element = document.querySelector<HTMLElement>(selector);
    return Boolean(element && element.getClientRects().length > 0 && getComputedStyle(element).display !== "none");
  };
  const spine = document.querySelector<HTMLElement>(".pending-stack-spine");
  const spineShown = Boolean(spine && spine.getBoundingClientRect().height > 1
    && spine.closest(".pending-stack-spine-row")?.hasAttribute("aria-hidden") === false);
  const rect = (element: Element | null | undefined) => element ? element.getBoundingClientRect() : null;
  const firstMark = rect(spine?.querySelector(".pending-stack-mark"));
  const tabButton = document.querySelector<HTMLElement>(".pending-stack-tab > button");
  const tab = rect(tabButton?.parentElement);
  // A line's own chevron, on the trailing column whichever line is on top.
  const chevronEnd = (selector: string) => {
    const glyph = rect(document.querySelector(selector));
    return glyph && glyph.width > 0 ? card.right - glyph.right : null;
  };
  const px = (name: string) => {
    const probeEl = document.createElement("div");
    probeEl.style.position = "absolute";
    probeEl.style.inlineSize = `var(${name})`;
    document.querySelector(".composer")!.appendChild(probeEl);
    const width = probeEl.getBoundingClientRect().width;
    probeEl.remove();
    return width;
  };
  // The lowest shown line of the stack, above the card.
  const lineBottom = Math.max(...[...document.querySelectorAll<HTMLElement>(
    ".session-waits, .queue-list, .composer-suggestion, .pending-stack-spine, .subagent-island, .pending-changes-bar",
  )].filter((element) => element.getClientRects().length > 0 && element.getBoundingClientRect().height > 1
    && element.getBoundingClientRect().bottom <= card.top + 1).map((element) => element.getBoundingClientRect().bottom));
  return {
    waits: shown(".session-waits"),
    queue: shown(".queue-list"),
    suggestion: shown(".composer-suggestion"),
    spine: spineShown,
    spineHeight: rect(spine)?.height ?? 0,
    spineGlyphs: spine?.querySelectorAll(":scope > .pending-stack-row > :not(.pending-stack-token)").length ?? 0,
    tokens: [...(spine?.querySelectorAll<HTMLElement>(".pending-stack-token") ?? [])].map((token) => ({
      id: token.dataset.token,
      lead: token.hasAttribute("data-lead"),
      text: token.textContent ?? "",
    })),
    label: spine?.getAttribute("aria-label") ?? "",
    tabs: document.querySelectorAll(".pending-stack-tab").length,
    tabInCard: Boolean(tabButton?.closest(".composer-card")),
    tabExpanded: tabButton?.getAttribute("aria-expanded") ?? null,
    tabLabel: tabButton?.getAttribute("aria-label") ?? "",
    tabGlyph: tabButton?.querySelector("svg")?.getAttribute("class") ?? "",
    tabCentre: tab ? { x: tab.left + tab.width / 2 - (card.left + card.width / 2), y: tab.top + tab.height / 2 - card.top } : null,
    tabTop: tab ? tab.top : null,
    lineBottom,
    lineControls: document.querySelectorAll("[data-pending-stack] .pending-stack-fold, [data-stack-first]").length,
    markCentre: firstMark ? firstMark.left + firstMark.width / 2 - card.left : null,
    filesChevronEnd: chevronEnd(".pending-changes-bar--collapsed .ui-run-summary-chevron"),
    branchChevronEnd: chevronEnd(".subagent-island-fold-chevron"),
    stackMark: px("--composer-stack-mark"),
    stackEnd: px("--composer-stack-end"),
    pref: localStorage.getItem("polyth.composerStack.folded.v1"),
  };
});

const lit = (page: Page) => page.evaluate(() => {
  const card = document.querySelector(".composer-card")!.getBoundingClientRect();
  return [...document.querySelectorAll<HTMLElement>("[data-stack-preview]")].map((element) => {
    // The wash eases in from nothing: read where it settles.
    for (const animation of element.getAnimations()) animation.finish();
    const box = element.getBoundingClientRect();
    return {
      name: element.classList[0],
      edge: element.dataset.stackPreview,
      start: box.left - card.left,
      end: card.right - box.right,
      wash: getComputedStyle(element).backgroundColor,
      // The theme's neutral band, resolved where the line stands.
      neutral: (() => {
        const probe = element.appendChild(document.createElement("i"));
        probe.style.backgroundColor = "var(--surface-overlay-strong)";
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      })(),
      // Top corners, then bottom corners: rounded only where the run ends.
      corners: (() => {
        const style = getComputedStyle(element);
        return [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius]
          .map((value) => parseFloat(value) > 0);
      })(),
    };
  });
});

test("the card's tab folds the open stack into one spine on the stack's grid and opens it again", { skip: !CHROME }, async () => {
  const { page, context } = await open();
  try {
    await page.waitForSelector(".queue-chip[role='listitem']");
    await page.waitForSelector(TAB);
    let state = await probe(page);
    assert.equal(state.spine, false, "a desktop starts open");
    assert.ok(state.waits && state.queue && state.suggestion, "every line shows while open");
    assert.equal(state.tabs, 1, "one fold-all control");
    assert.equal(state.tabInCard, true, "it belongs to the composer card");
    assert.equal(state.lineControls, 0, "no line carries the fold-all control");
    // The edge is the card's 1px rim: the tab centres on it, within that rim.
    assert.ok(state.tabCentre && Math.abs(state.tabCentre.x) <= 0.75 && Math.abs(state.tabCentre.y) <= 1,
      `the tab centres on the card's top edge (${JSON.stringify(state.tabCentre)})`);
    assert.ok(state.tabTop !== null && state.tabTop >= state.lineBottom - 0.5,
      `the tab stands in its own lane, below the last line (${state.tabTop} vs ${state.lineBottom})`);
    assert.equal(state.tabExpanded, "true");
    assert.match(state.tabGlyph, /lucide-chevron-down/, "open, the tab's one chevron points down, onto the card");
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".pending-stack-tab svg")!).scale), "none");
    const openCentre = state.tabCentre;

    await page.click(TAB);
    await folded(page);
    state = await probe(page);
    assert.equal(state.waits || state.queue || state.suggestion, false, "every token line is folded away");
    assert.equal(state.spine, true);
    assert.ok(state.spineHeight <= 44, `the spine is one row (${state.spineHeight}px)`);
    assert.deepEqual(state.tokens.map((token) => token.id), ["waits", "queue", "suggestion"], "stack order");
    const waits = state.tokens[0]!;
    const queueToken = state.tokens[1]!;
    const lead = state.tokens[2]!;
    assert.match(waits.text, /^3h 2[67]m$/, "the timer shows its time left");
    assert.equal(queueToken.text, "2", "the queue is its count");
    assert.equal(lead.lead, true, "the suggestion speaks while no agent works");
    assert.ok(lead.text.startsWith(SUGGESTION), "the lead says its words");
    assert.match(state.label, /Queued: 2/, "the spine names every hidden line");
    assert.ok(state.markCentre !== null && Math.abs(state.markCentre - state.stackMark) <= 0.75,
      `the first mark centres on the marks' column (${state.markCentre} vs ${state.stackMark})`);
    assert.equal(state.spineGlyphs, 0, "the spine draws no chevron of its own: the tab is its fold glyph");
    assert.equal(state.tabs, 1, "the tab stays while folded");
    assert.equal(state.tabExpanded, "false");
    assert.match(state.tabGlyph, /lucide-chevron-down/, "folded, the tab keeps its one chevron");
    // Turned up by folding flat, never on its side.
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".pending-stack-tab svg")!).scale === "1 -1");
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".pending-stack-tab svg")!).rotate), "none");
    assert.match(state.tabLabel, /Queued: 2/, "folded, the tab names every hidden line too");
    assert.ok(state.tabCentre && openCentre && Math.abs(state.tabCentre.x - openCentre.x) <= 0.5 && Math.abs(state.tabCentre.y - openCentre.y) <= 0.5,
      "the tab stands in the same place folded and open");
    assert.ok(state.tabTop !== null && state.tabTop >= state.lineBottom - 0.5, "the tab stays clear of the spine");
    assert.equal(state.pref, "true", "the fold is remembered on this device");

    // Tab still takes the suggestion from a folded stack.
    await page.focus(".composer textarea");
    await page.keyboard.press("Tab");
    await page.waitForFunction((text) => (document.querySelector(".composer textarea") as HTMLTextAreaElement).value === text, SUGGESTION);
    await page.fill(".composer textarea", "");

    // A press on the folded suggestion takes it as a draft too, and the stack stays folded.
    await page.click(".pending-stack-token[data-token='suggestion'][data-use]");
    await page.waitForFunction((text) => (document.querySelector(".composer textarea") as HTMLTextAreaElement).value === text, SUGGESTION);
    assert.equal(await page.evaluate(() => document.querySelector(".pending-stack-tab > button")?.getAttribute("aria-expanded")), "false",
      "taking the suggestion does not open the stack");
    assert.equal(await page.evaluate(() => document.activeElement?.matches(".composer textarea") ?? false), true, "the editor keeps the focus");
    await page.fill(".composer textarea", "");
    await page.waitForSelector(".pending-stack-token[data-token='suggestion']");

    // The tab opens the stack again from the same place; so does the spine
    // anywhere but the suggestion.
    await page.click(TAB);
    await page.waitForSelector(".session-waits");
    state = await probe(page);
    assert.ok(state.waits && state.queue, "the tab opens the lines again");
    assert.equal(state.pref, "false");
    await page.click(TAB);
    await folded(page);
    await page.click(".pending-stack-token[data-token='waits']");
    await page.waitForFunction(() => document.querySelector(".pending-stack-tab > button")?.getAttribute("aria-expanded") === "true");
    state = await probe(page);
    assert.ok(state.waits && state.queue, "the spine opens the lines again");
  } finally {
    await context.close();
  }
});

test("the tab is a solid coin ringed in the card's edge, which never shows through it, in every look", { skip: !CHROME }, async () => {
  const { page, context } = await open();
  try {
    await page.waitForSelector(TAB);
    // Liquid Glass on Borderless is the default Glass appearance: the card's
    // top edge is a rim (a shadow) over its contour, and Borderless clears
    // every border but the contour.
    for (const look of ["standard", "glass", "paper", "monolith"] as const) {
      const coin = await page.evaluate((name) => {
        const html = document.documentElement;
        const body = document.body;
        if (name === "glass") {
          html.dataset.themeStyle = "liquid-glass";
          body.dataset.hideBorders = "true";
        } else {
          delete html.dataset.themeStyle;
          delete body.dataset.hideBorders;
        }
        if (name === "paper" || name === "monolith") body.dataset.shellLook = name;
        else delete body.dataset.shellLook;
        const tab = document.querySelector<HTMLElement>(".pending-stack-tab")!;
        tab.querySelector<SVGElement>("svg")!.style.visibility = "hidden";
        const style = getComputedStyle(tab);
        const box = tab.getBoundingClientRect();
        return {
          ring: style.borderTopColor,
          ringWidth: style.borderTopWidth,
          radius: getComputedStyle(tab.querySelector(".ui-icon-btn")!).borderRadius,
          box: { x: box.x, y: box.y, width: box.width, height: box.height },
        };
      }, look);
      assert.equal(coin.ringWidth, "1px", `${look}: the coin is ringed`);
      assert.notEqual(coin.ring, "rgba(0, 0, 0, 0)", `${look}: its ring is the card's edge, which stays (Borderless keeps the contour)`);
      assert.equal(coin.radius, "50%", `${look}: the press band is round, whatever radius the look gives a button`);
      // The column through the coin's middle, inside its ring and rim: one
      // even fill, no row of the card's edge behind it.
      const { x, y, width, height } = coin.box;
      const png = await page.screenshot({ clip: { x: x + width / 2 - 4, y: y + 3, width: 8, height: height - 6 } });
      const rows = await page.evaluate(async (base64) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context2d = canvas.getContext("2d")!;
        context2d.drawImage(image, 0, 0);
        const { data } = context2d.getImageData(0, 0, image.width, image.height);
        return Array.from({ length: image.height }, (_, row) => {
          let sum = 0;
          for (let column = 0; column < image.width; column++) {
            const index = (row * image.width + column) * 4;
            sum += data[index]! + data[index + 1]! + data[index + 2]!;
          }
          return sum / (3 * image.width);
        });
      }, png.toString("base64"));
      const spread = Math.max(...rows) - Math.min(...rows);
      assert.ok(spread <= 2, `${look}: nothing under the coin shows through it (rows ${rows.map((row) => row.toFixed(0)).join(" ")})`);
    }
  } finally {
    await context.close();
  }
});

test("the tab lights every line it would fold, as one run on the card's column", { skip: !CHROME }, async () => {
  const { page, context } = await open();
  try {
    await page.waitForSelector(".queue-chip[role='listitem']");
    await page.waitForSelector(TAB);
    assert.deepEqual(await lit(page), [], "nothing is lit at rest");

    // A look forces its own radius on some lines (the suggestion's, with
    // !important): the run stays one band in the standard look and in a look.
    let shown: Awaited<ReturnType<typeof lit>> = [];
    for (const look of [null, "paper"]) {
      await page.evaluate((name) => { if (name) document.body.dataset.shellLook = name; }, look);
      await page.hover(TAB);
      shown = await lit(page);
      assert.deepEqual(shown.map((line) => line.name), ["session-waits", "queue-list", "composer-suggestion"], "every line that folds, in stack order");
      assert.deepEqual(shown.map((line) => line.edge), ["start", "mid", "end"], "one run, rounded at its ends");
      for (const line of shown) {
        assert.ok(Math.abs(line.start) <= 0.75 && Math.abs(line.end) <= 0.75,
          `${line.name} lights its box on the card's column (${line.start}, ${line.end})`);
        assert.notEqual(line.wash, "rgba(0, 0, 0, 0)", `${line.name} is washed`);
        assert.equal(line.wash, line.neutral, `${line.name} takes the neutral band, never an accent wash`);
        const top = line.edge === "start" || line.edge === "both";
        const bottom = line.edge === "end" || line.edge === "both";
        assert.deepEqual(line.corners, [top, top, bottom, bottom],
          `${line.name} (${line.edge}, look ${look ?? "standard"}) is rounded only at the run's ends, whatever radius it has of its own`);
      }
      await page.mouse.move(1, 1);
      assert.deepEqual(await lit(page), [], "the light leaves with the pointer");
    }

    await page.hover(TAB);
    await page.click(TAB);
    await folded(page);
    shown = await lit(page);
    assert.deepEqual(shown, [], "the folded lines keep no light");
    await page.mouse.move(1, 1);
    await page.hover(TAB);
    assert.deepEqual(await lit(page), [], "the folded stack's tab lights nothing: it opens");
  } finally {
    await context.close();
  }
});

test("the keyboard folds and opens the stack from the tab, and the focus stays with it", { skip: !CHROME }, async () => {
  const { page, context } = await open();
  try {
    await page.waitForSelector(TAB);
    await page.focus(TAB);
    assert.equal(await page.locator("[data-stack-preview]").count(), 3, "the keyboard's focus lights the lines too");
    await page.keyboard.press("Enter");
    await folded(page);
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest(".pending-stack-tab"))), true, "the focus stays on the tab");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector(".pending-stack-tab > button")?.getAttribute("aria-expanded") === "true");
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest(".pending-stack-tab"))), true);
    // Opened from the spine, the keyboard moves on to the tab that folds it again.
    await page.keyboard.press("Enter");
    await folded(page);
    await page.focus(".pending-stack-spine");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => Boolean(document.activeElement?.closest(".pending-stack-tab")));
  } finally {
    await context.close();
  }
});

test("opening and folding slide the whole stack as one sheet, the spine with the lines", { skip: !CHROME }, async () => {
  const { page, context } = await open("?motion=1&phone=1", true);
  try {
    await page.waitForSelector(".queue-chip[role='listitem']", { state: "attached" });
    await page.waitForSelector(".pending-stack-spine");
    // Per frame: the stack's height (the card below the dock's top), the
    // spine's box and ink, and where the queue line stands under the waits
    // line while both still show.
    const sweep = async (action: string) => {
      const { frames, leftovers } = await page.evaluate(async (selector) => {
        const dock = document.querySelector(".conversation-composer-dock")!;
        const card = document.querySelector(".composer-card")!;
        const frames: Array<{ t: number; height: number; spine: number; spineInk: number; gap: number | null }> = [];
        document.querySelector<HTMLElement>(selector)!.click();
        // Frame times on the store's own clock (the frame's timestamp): a
        // loaded machine paints late, but the motion follows these.
        let first: number | null = null;
        await new Promise<void>((resolve) => {
          const tick = (now: number) => {
            first ??= now;
            const row = document.querySelector<HTMLElement>(".pending-stack-spine-row");
            const waits = document.querySelector<HTMLElement>(".session-waits");
            const queue = document.querySelector<HTMLElement>(".queue-list");
            const both = waits && queue && waits.getClientRects().length > 0 && queue.getClientRects().length > 0
              && Number(getComputedStyle(queue).opacity) > 0.05;
            frames.push({
              t: now - first,
              height: card.getBoundingClientRect().top - dock.getBoundingClientRect().top,
              spine: row && row.getClientRects().length > 0 ? row.getBoundingClientRect().height : 0,
              spineInk: row ? Number(getComputedStyle(row).opacity) : 0,
              gap: both ? queue!.getBoundingClientRect().top - waits!.getBoundingClientRect().top : null,
            });
            if (now - first < 600) requestAnimationFrame(tick); else resolve();
          };
          requestAnimationFrame(tick);
        });
        // At rest no box keeps anything the motion wrote.
        const leftovers = [...document.querySelectorAll<HTMLElement>(".composer-notice-row, .queue-list, .composer-suggestion, .pending-stack-spine-row")]
          .filter((element) => element.getClientRects().length > 0)
          .map((element) => {
            const style = getComputedStyle(element);
            return { name: element.className.split(" ")[0], mask: style.maskImage, clip: style.clipPath, opacity: style.opacity, height: element.style.height };
          })
          .filter((box) => box.mask !== "none" || box.clip !== "none" || box.opacity !== "1" || box.height !== "");
        return { frames, leftovers };
      }, action);
      return Object.assign(frames, { leftovers });
    };
    const heights = (frames: Awaited<ReturnType<typeof sweep>>) => frames.map((frame) => `${frame.t.toFixed(0)}ms ${frame.height.toFixed(1)}`).join(", ");
    // A soft start: 40ms in, the stack has gone a fifth of its way at most
    // (a front-loaded curve had gone half, a jump at the press).
    const gentle = (frames: Awaited<ReturnType<typeof sweep>>) => {
      const travel = Math.abs(frames.at(-1)!.height - frames[0]!.height);
      for (const frame of frames) {
        if (frame.t - frames[0]!.t > 40) break;
        if (Math.abs(frame.height - frames[0]!.height) > travel * 0.2) return false;
      }
      return true;
    };

    const folded = await sweep(".pending-stack-spine");
    const start = folded[0]!;
    const end = folded.at(-1)!;
    assert.ok(start.spine > 20 && start.spineInk > 0.99, "the press's first frame still shows the folded spine, whole");
    folded.forEach((frame, index) => {
      if (index === 0) return;
      assert.ok(frame.height >= folded[index - 1]!.height - 0.5, `the stack only grows while it opens (${heights(folded)})`);
      assert.ok(frame.height <= end.height + 0.5, `no frame shows more than the open stack (${heights(folded)})`);
    });
    assert.ok(gentle(folded), `the opening starts gently, not in one jump (${heights(folded)})`);
    assert.deepEqual(folded.leftovers, [], "the open lines stand at rest after the opening: no mask, cut or fade left on them");
    const restGap = end.gap;
    assert.ok(restGap !== null && restGap > 0);
    for (const frame of folded) {
      if (frame.gap === null) continue;
      assert.ok(Math.abs(frame.gap - restGap) <= 0.5,
        `the lines rise as one sheet: none moves inside the stack (${frame.gap} vs ${restGap})`);
    }

    await page.waitForSelector(TAB);
    const fold = await sweep(TAB);
    assert.ok(fold[0]!.spine <= 1 && fold[0]!.spineInk <= 0.01,
      `the press's first frame never shows the spine at its own size under the open lines (${fold[0]!.spine}px, ink ${fold[0]!.spineInk})`);
    assert.ok(Math.abs(fold[0]!.height - end.height) <= 0.5, "nor moves the stack yet");
    fold.forEach((frame, index) => {
      if (index === 0) return;
      assert.ok(frame.height <= fold[index - 1]!.height + 0.5, `the stack only shrinks while it folds (${heights(fold)})`);
    });
    assert.ok(gentle(fold), `the fold starts gently, not in one jump (${heights(fold)})`);
    for (const frame of fold) {
      if (frame.gap === null) continue;
      assert.ok(Math.abs(frame.gap - restGap) <= 0.5,
        `the lines slide down as one sheet: none shrinks or moves inside the stack (${frame.gap} vs ${restGap})`);
    }
    assert.ok(fold.at(-1)!.spine > 20 && fold.at(-1)!.spineInk > 0.99, "the spine stands whole at the end");
    assert.deepEqual(fold.leftovers, [], "the spine stands at rest after the fold: no mask or cut left on it");
  } finally {
    await context.close();
  }
});

test("a phone starts folded, its tab keeps a full target off the editor, and one row never offers a fold", { skip: !CHROME }, async () => {
  const phone = await open("?phone=1", true);
  try {
    const { page } = phone;
    await folded(page);
    let state = await probe(page);
    assert.equal(state.spine, true, "a phone starts folded");
    assert.equal(state.suggestion, false);
    assert.equal(state.tabs, 1);
    // What a tap lands on along the tab's centre line, from the card's top
    // edge: the tab's target is a full --tap tall, and below it the editor.
    const hits = (from: number, to: number) => page.evaluate(([start, end]) => {
      const tab = document.querySelector(".pending-stack-tab")!.getBoundingClientRect();
      const card = document.querySelector(".composer-card")!.getBoundingClientRect();
      const x = tab.left + tab.width / 2;
      const out: Array<{ y: number; tab: boolean; on: string }> = [];
      for (let y = start!; y <= end!; y += 1) {
        const element = document.elementFromPoint(x, card.top + y);
        out.push({ y, tab: Boolean(element?.closest(".pending-stack-tab")), on: element?.className.toString().split(" ")[0] ?? "" });
      }
      return out;
    }, [from, to]);
    const tabbed = (await hits(-60, 40)).filter((hit) => hit.tab).map((hit) => hit.y);
    const reach = tabbed.length ? tabbed[tabbed.length - 1]! - tabbed[0]! + 1 : 0;
    assert.ok(reach >= 44, `the tab's target is a full tap tall (${reach}px: ${tabbed[0]}…${tabbed[tabbed.length - 1]})`);
    // The tab's lower half lies over the editor's empty top; its target
    // reaches no lower than the tab itself and stops above the editor's words.
    const editor = await page.evaluate(() => {
      const card = document.querySelector(".composer-card")!.getBoundingClientRect();
      const tab = document.querySelector(".pending-stack-tab")!.getBoundingClientRect();
      const field = document.querySelector<HTMLElement>(".composer textarea")!;
      const style = getComputedStyle(field);
      const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.35;
      return {
        tabBottom: tab.bottom - card.top,
        words: field.getBoundingClientRect().top + parseFloat(style.paddingTop) + (lineHeight - parseFloat(style.fontSize)) / 2 - card.top,
      };
    });
    const lowest = tabbed[tabbed.length - 1]!;
    assert.ok(lowest <= Math.ceil(editor.tabBottom) + 1, `the tab's target reaches no lower than the tab (${lowest} vs ${editor.tabBottom})`);
    assert.ok(lowest < editor.words, `and stops above the editor's words (${lowest} vs ${editor.words})`);

    // Open, the last line is a target of its own: the tab reaches only into
    // the room below its words (their font box, as the editor's above: the
    // line's leading under them is that room).
    await page.tap(TAB);
    await page.waitForSelector(".composer-suggestion:not([data-stack-folded])");
    state = await probe(page);
    assert.equal(state.suggestion, true);
    const words = await page.evaluate(() => {
      const card = document.querySelector(".composer-card")!.getBoundingClientRect();
      const text = document.querySelector<HTMLElement>(".composer-suggestion-text")!;
      const style = getComputedStyle(text);
      const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.35;
      return text.getBoundingClientRect().bottom - (lineHeight - parseFloat(style.fontSize)) / 2 - card.top;
    });
    const openTabbed = (await hits(-60, 40)).filter((hit) => hit.tab).map((hit) => hit.y);
    // Hits are sampled on whole pixels: the target may start in the pixel
    // row the words end in, never above it.
    assert.ok(openTabbed[0]! >= Math.floor(words), `the tab's target starts below the suggestion's words (${openTabbed[0]} vs ${words})`);
    assert.ok(openTabbed[openTabbed.length - 1]! - openTabbed[0]! + 1 >= 44, "and is still a full tap tall");
  } finally {
    await phone.context.close();
  }
  const single = await open("?queue=0&waits=0");
  try {
    await single.page.waitForSelector(".composer-suggestion");
    const state = await probe(single.page);
    assert.equal(state.tabs, 0, "nothing to fold in one row");
    assert.equal(state.spine, false);
    assert.equal(state.suggestion, true);
  } finally {
    await single.context.close();
  }
});

test("a line's own chevron folds that line alone and lights it first; Alt+click folds or opens every such line", { skip: !CHROME }, async () => {
  const { page, context } = await open("?files=1&subagents=1&waits=0&queue=0");
  try {
    await page.evaluate(() => {
      localStorage.removeItem("polyth.git.editedFilesOpen.v1");
      localStorage.removeItem("polyth.composerStack.subagentsCompact.v1");
    });
    await page.reload();
    await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true);
    await page.waitForSelector(".pending-changes-bar--collapsed .ui-run-summary");
    await page.waitForSelector(".subagent-island-fold");
    await page.waitForSelector(TAB);
    const tabBefore = (await probe(page)).tabCentre;
    const lines = () => page.evaluate(() => ({
      filesOpen: document.querySelector(".pending-changes-bar--collapsed") === null,
      subagentsOpen: !document.querySelector(".subagent-island")!.hasAttribute("data-compact"),
      filesGlyph: document.querySelector(".pending-changes-bar--collapsed .ui-run-summary-chevron, .pending-changes-toggle svg")?.getAttribute("class") ?? "",
      prefs: [localStorage.getItem("polyth.git.editedFilesOpen.v1"), localStorage.getItem("polyth.composerStack.subagentsCompact.v1")],
    }));
    let state = await lines();
    assert.deepEqual([state.filesOpen, state.subagentsOpen], [false, true], "files start folded, the branch open");
    assert.match(state.filesGlyph, /lucide-chevron-up/, "a folded line opens up");
    // The files line is on top: its chevron keeps its own column, as the
    // branch's does; nothing steps in beside either.
    const columns = await probe(page);
    for (const [name, end] of [["files", columns.filesChevronEnd], ["branch", columns.branchChevronEnd]] as const) {
      assert.ok(end !== null && Math.abs(end - columns.stackEnd) <= 1, `the ${name} chevron ends on the trailing column (${end} vs ${columns.stackEnd})`);
    }

    // A line's chevron lights that one line, never the stack.
    await page.hover(".subagent-island-fold");
    assert.deepEqual((await lit(page)).map((line) => `${line.name}:${line.edge}`), ["subagent-island:both"], "the branch's chevron lights its own line");
    await page.mouse.move(1, 1);
    assert.deepEqual(await lit(page), [], "the light leaves with the pointer");
    await page.hover(".pending-changes-bar--collapsed .ui-run-summary");
    assert.deepEqual(await lit(page), [], "a folded line's row lights nothing: it opens");

    // Alt+click opens every line that folds on its own…
    await page.click(".pending-changes-bar--collapsed .ui-run-summary", { modifiers: ["Alt"] });
    await page.waitForSelector(".pending-changes-list");
    state = await lines();
    assert.deepEqual([state.filesOpen, state.subagentsOpen], [true, true], "Alt+click opens every line");
    assert.match(state.filesGlyph, /lucide-chevron-down/, "an open line folds down");
    // …and folds them all from any one of them.
    await page.click(".subagent-island-fold", { modifiers: ["Alt"] });
    await page.waitForSelector(".pending-changes-bar--collapsed");
    state = await lines();
    assert.deepEqual([state.filesOpen, state.subagentsOpen], [false, false], "Alt+click folds every line");
    assert.deepEqual(state.prefs, ["false", "true"], "each line remembers its own fold on this device");

    // A plain click folds or opens its own line only.
    await page.click(".subagent-island-fold");
    state = await lines();
    assert.deepEqual([state.filesOpen, state.subagentsOpen], [false, true], "a plain click opens the branch alone");
    await page.click(".pending-changes-bar--collapsed .ui-run-summary");
    await page.waitForSelector(".pending-changes-list");
    await page.click(".pending-changes-toggle");
    await page.waitForSelector(".pending-changes-bar--collapsed");
    state = await lines();
    assert.deepEqual([state.filesOpen, state.subagentsOpen], [false, true], "the files' chevron folds the files alone");

    const after = await probe(page);
    assert.equal(after.lineControls, 0, "no line carries the fold-all control");
    assert.ok(after.tabCentre && tabBefore && Math.abs(after.tabCentre.x - tabBefore.x) <= 0.5 && Math.abs(after.tabCentre.y - tabBefore.y) <= 0.5,
      "the tab holds its place while lines fold on their own");
  } finally {
    await context.close();
  }
});

test("the settled tally stands on the agent's line with its words, time and branch count", { skip: !CHROME }, async () => {
  for (const [name, query, phone] of [
    ["phone, first line", "?live=1&subagents=1&done=1&failed=1&waits=0&queue=0", true],
    ["phone, under another line", "?live=1&subagents=1&done=1&failed=1&queue=0", true],
    ["desktop", "?live=1&subagents=1&done=1&failed=1&waits=0&queue=0", false],
  ] as const) {
    const { page, context } = await open(query, phone);
    try {
      await page.waitForSelector(".subagent-island-tally-failed");
      // Where each part's text stands: its baseline, read off an empty inline
      // block set after the words.
      const baselines = await page.evaluate(() => Object.fromEntries([
        ".agent-status-dock-state", ".agent-status-dock-time", ".subagent-island-tally > span",
        ".subagent-island-tally-failed", ".subagent-island-fold-count",
      ].map((selector) => {
        const host = document.querySelector(`.subagent-island-line ${selector}`)!;
        const mark = host.appendChild(document.createElement("i"));
        mark.style.cssText = "display:inline-block;inline-size:0;block-size:0";
        const { bottom } = mark.getBoundingClientRect();
        mark.remove();
        return [selector, bottom];
      })));
      const line = baselines[".agent-status-dock-time"]!;
      for (const [selector, baseline] of Object.entries(baselines)) {
        assert.ok(Math.abs(baseline - line) <= 1, `${name}: ${selector} stands ${(baseline - line).toFixed(2)}px off the line (${JSON.stringify(baselines)})`);
      }
    } finally {
      await context.close();
    }
  }
});
