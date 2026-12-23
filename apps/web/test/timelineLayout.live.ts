// Live layout gate. Drives a real Chromium against the
// isolated synthetic runtime (timelineLayoutFixtureSetup.mjs + the shared
// fake model backend) and asserts the spec's acceptance items: centered
// reading measure with zero document overflow, reserved utility/reveal
// regions that never cover transcript content, tail clearance, a sent prompt
// at the top with its answer filling the screen below it, tail-follow and
// reader-held positions, a named keyboard-operable `Jump to latest`,
// suffix-window reveal/jump/anchor stability across reload and server restart,
// and event-log purity for every layout interaction.
//
// Kept OUTSIDE the default *.test.ts glob on purpose; run it explicitly:
//
//   node --test apps/web/test/timelineLayout.live.ts
//
// Self-booting: builds the disposable fixture, builds apps/web/dist when
// missing, and starts an isolated Polyth server on port 4463 (POLYTH_LIVE_PORT)
// whose PATH resolves `opencode` to the synthetic fake. Override with
// POLYTH_LIVE_URL to point at an externally started fixture runtime instead.
//   POLYTH_CHROMIUM_PATH   Chromium executable (well-known paths otherwise)
//   POLYTH_LIVE_ARTIFACTS  directory for screenshots
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { access, mkdir, rm } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import {
  FIXTURE_BIN, FIXTURE_DATA, FIXTURE_HOME, MANY_TURNS, OC_SEED, OC_STATE,
  PROJECT_ID, REPO_ROOT, RUN_ROOT, SESSIONS, buildTimelineLayoutFixture,
} from "./timelineLayoutFixtureSetup.mjs";

// ---- environment -----------------------------------------------------------

const SELF_BOOT = !process.env.POLYTH_LIVE_URL;
const PORT = Number(process.env.POLYTH_LIVE_PORT ?? 4463);
const BASE = (process.env.POLYTH_LIVE_URL ?? `http://127.0.0.1:${PORT}`).replace(/\/$/, "");
const ARTIFACTS = process.env.POLYTH_LIVE_ARTIFACTS ?? "/tmp/polyth-tl01-artifacts";
let streamSessionId = SESSIONS.stream;
let workSessionId = SESSIONS.work;

const CHROMIUM_CANDIDATES = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/snap/bin/chromium",
];

async function chromiumPath(): Promise<string> {
  const candidates = process.env.POLYTH_CHROMIUM_PATH
    ? [process.env.POLYTH_CHROMIUM_PATH]
    : CHROMIUM_CANDIDATES;
  for (const p of candidates) {
    try {
      await access(p, constants.X_OK);
      return p;
    } catch { /* keep looking */ }
  }
  throw new Error("No Chromium executable found; set POLYTH_CHROMIUM_PATH.");
}

// ---- fixture + server + browser lifecycle -----------------------------------

let browser: Browser;
let serverProc: ChildProcess | undefined;
const contexts: BrowserContext[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SERVER_ENV = (): NodeJS.ProcessEnv => {
  // The ambient shell may point at a real deployment; the isolated fixture must
  // not inherit its public origin, trusted proxies or operator debug access.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.POLYTH_PUBLIC_ORIGIN;
  delete env.POLYTH_DEBUG_AGENT_ACCESS;
  delete env.POLYTH_UI_PASSWORD;
  delete env.POLYTH_UI_PASSWORD_LOCALHOST;
  delete env.POLYTH_TRUSTED_PROXIES;
  return {
    ...env,
    HOME: FIXTURE_HOME,
    XDG_CONFIG_HOME: join(FIXTURE_HOME, ".config"),
    XDG_DATA_HOME: join(FIXTURE_HOME, ".local/share"),
    OPENCODE_CONFIG_DIR: join(FIXTURE_HOME, "opencode"),
    POLYTH_DATA_DIR: FIXTURE_DATA,
    POLYTH_DEPLOYMENT_PROFILE: "local-trusted",
    POLYTH_AGENT_BETA: "1",
    // Every turn is answered by the synthetic stand-in, never a provider.
    POLYTH_AGENT_BETA_MODEL_TURNS: "1",
    HOST: "127.0.0.1",
    PORT: String(PORT),
    PATH: `${FIXTURE_BIN}:${process.env.PATH ?? ""}`,
    MSGACT_OC_SEED: OC_SEED,
    MSGACT_OC_STATE: OC_STATE,
    MSGACT_STREAM_STEP_MS: "500",
    POLYTH_FAKE_BROWSER: "1",
  };
};

const startServer = () => {
  serverProc = spawn(process.execPath, ["packages/server/src/index.ts"], {
    cwd: REPO_ROOT,
    env: SERVER_ENV(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stdout?.resume();
  serverProc.stderr?.resume();
};

const stopServer = async () => {
  if (serverProc && serverProc.exitCode === null) {
    const exited = new Promise<void>((resolve) => serverProc!.once("exit", () => resolve()));
    serverProc.kill("SIGTERM");
    await Promise.race([exited, sleep(5000)]);
    if (serverProc.exitCode === null) serverProc.kill("SIGKILL");
  }
};

const waitHealthy = async () => {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const health = await fetch(`${BASE}/api/health`).then((r) => r.json()) as { ok?: boolean };
      if (health.ok === true) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`${BASE} did not become healthy`);
    await sleep(250);
  }
};

before(async () => {
  await mkdir(ARTIFACTS, { recursive: true });
  if (SELF_BOOT) {
    await buildTimelineLayoutFixture(BASE);
    if (!existsSync(join(REPO_ROOT, "apps/web/dist/index.html"))) {
      execFileSync(process.execPath, ["apps/web/build.ts"], { cwd: REPO_ROOT, stdio: "pipe" });
    }
    startServer();
  }
  await waitHealthy();
  await waitRuntimeReady();
  streamSessionId = await createLiveSession("Streaming layout session");
  workSessionId = await createLiveSession("Live activity layout session");
  await sendMessage(streamSessionId, "Warm-up prompt before the streaming gate.");
  await waitForTurnSettled(streamSessionId, "Warm-up prompt before the streaming gate.");
  await sendMessage(workSessionId, "Warm-up prompt before the live activity gate.");
  await waitForTurnSettled(workSessionId, "Warm-up prompt before the live activity gate.");
  const pw = await import("playwright-core");
  browser = await pw.chromium.launch({
    executablePath: await chromiumPath(),
    headless: true,
    args: ["--disable-extensions", "--disable-background-networking", "--no-default-browser-check"],
  });
});

after(async () => {
  for (const c of contexts) await c.close().catch(() => {});
  await browser?.close().catch(() => {});
  await stopServer();
  await rm(RUN_ROOT, { recursive: true, force: true }).catch(() => {});
});

/** An account past its first run: a persona picked, and the shell tour (which
 *  covers the shell and holds focus) seen in this and any later version. */
const FIRST_RUN_SEED: Array<[string, string]> = [
  ["polyth.prefs", JSON.stringify({ persona: "engineer", plugins: [] })],
  ["polyth.shellIntro.v1", JSON.stringify({ seenVersion: 1_000_000 })],
];
const seedFirstRun = (context: BrowserContext) => context.addInitScript((seed) => {
  for (const [key, value] of seed) localStorage.setItem(key, value);
}, FIRST_RUN_SEED);

interface OpenOpts {
  width: number;
  height: number;
  session: string;
  ready?: string;
  clipboard?: boolean;
}

interface LivePage {
  page: Page;
  /** Uncaught page errors collected since open — must stay empty. */
  errors: string[];
}

async function openApp(opts: OpenOpts): Promise<LivePage> {
  const context = await browser.newContext({
    viewport: { width: opts.width, height: opts.height },
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  contexts.push(context);
  if (opts.clipboard) {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  }
  await seedFirstRun(context);
  await context.addInitScript(installTailProbe);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto(`${BASE}/p/${PROJECT_ID}/s/${opts.session}`, { waitUntil: "load" });
  await page.waitForSelector(".app", { timeout: 15_000 });
  await page.waitForSelector(opts.ready ?? ".composer, .timeline", { state: "visible", timeout: 15_000 });
  await page.waitForTimeout(200);
  return { page, errors };
}

async function closePage(lp: LivePage): Promise<void> {
  assert.deepEqual(lp.errors, [], `uncaught page errors: ${lp.errors.join(" | ")}`);
  await lp.page.context().close();
  const i = contexts.indexOf(lp.page.context());
  if (i >= 0) contexts.splice(i, 1);
}

type EventRow = { seq: number; time: number; type: string; data: Record<string, unknown> };
const fetchEvents = (sessionId: string): Promise<EventRow[]> =>
  fetch(`${BASE}/api/sessions/${sessionId}/events?afterSeq=0`).then((r) => r.json()) as Promise<never>;

const createLiveSession = async (title: string): Promise<string> => {
  const res = await fetch(`${BASE}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: PROJECT_ID, title }),
  });
  const body = await res.text();
  assert.equal(res.status, 200, `create ${title} failed: ${body.slice(0, 240)}`);
  const id = (JSON.parse(body) as { id?: unknown }).id;
  assert.equal(typeof id, "string", `create ${title} returned no session id`);
  return id as string;
};

const waitForTurnSettled = async (sessionId: string, prompt: string) => {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const events = await fetchEvents(sessionId);
    const promptEvent = events.findLast((event) =>
      event.type === "user/message" && event.data.text === prompt);
    if (promptEvent && events.some((event) =>
      event.seq > promptEvent.seq && event.type === "turn/stopped")) return;
    if (Date.now() > deadline) throw new Error(`turn did not settle for ${sessionId}`);
    await sleep(100);
  }
};

const waitRuntimeReady = async () => {
  const deadline = Date.now() + 45_000;
  let lastDetail = "no response";
  for (;;) {
    try {
      const res = await fetch(`${BASE}/api/models`);
      const body = await res.text();
      lastDetail = `${res.status} ${body.slice(0, 240)}`;
      if (res.ok) {
        const catalog = JSON.parse(body) as unknown;
        if (Array.isArray(catalog) && catalog.length > 0) return;
      }
    } catch (error) {
      lastDetail = String(error);
    }
    if (Date.now() > deadline) {
      throw new Error(`runtime did not become ready: ${lastDetail}`);
    }
    await sleep(250);
  }
};

const sendMessage = async (sessionId: string, text: string) => {
  // Readiness is established through a read-only catalog probe. Do not retry
  // the message POST: an interrupted mutation would have uncertain outcome.
  await waitRuntimeReady();
  const res = await fetch(`${BASE}/api/sessions/${sessionId}/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  const detail = res.status === 200 ? "" : `: ${(await res.text()).slice(0, 240)}`;
  assert.equal(res.status, 200, `send to ${sessionId} failed${detail}`);
};

/** Distance from the scroll maximum, visible row-id list, and duplicates. */
const scrollState = (page: Page) => page.evaluate(() => {
  const el = document.querySelector<HTMLElement>(".timeline")!;
  const ids = Array.from(el.querySelectorAll<HTMLElement>("[data-msg-id]")).map((n) => n.dataset.msgId ?? "");
  return {
    distance: el.scrollHeight - el.scrollTop - el.clientHeight,
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    msgCount: el.querySelectorAll(":scope > .msg").length,
    ids,
    duplicateIds: ids.filter((id, i) => ids.indexOf(id) !== i),
  };
});

/** Topmost usable-visible anchored row (mirrors captureTimelineAnchor). */
const topAnchor = (page: Page) => page.evaluate(() => {
  const el = document.querySelector<HTMLElement>(".timeline")!;
  const edge = el.getBoundingClientRect().top;
  for (const node of el.querySelectorAll<HTMLElement>("[data-msg-id]")) {
    const r = node.getBoundingClientRect();
    if (r.bottom >= edge) return { id: node.dataset.msgId ?? "", offset: r.top - edge };
  }
  return { id: "", offset: 0 };
});

/** Initial session hydration is newest-first. Wait for the saved row itself,
 * rather than guessing how long older-event backfill will take. */
const waitForAnchorRow = (page: Page, id: string) => page.waitForFunction((target) =>
  [...document.querySelectorAll<HTMLElement>(".timeline [data-msg-id]")]
    .some((node) => node.dataset.msgId === target), id, { timeout: 15_000 });

test("user message actions wrap without making the timeline horizontally pannable", async () => {
  for (const width of [390, 1280]) {
    const lp = await openApp({ width, height: width === 390 ? 844 : 900, session: SESSIONS.rich, ready: ".msg.user .msg-actions button" });
    const { page } = lp;
    const lastUser = page.locator(".timeline > .msg.user").last();
    await lastUser.scrollIntoViewIfNeeded();
    if (width > 480) await lastUser.hover();
    await page.waitForTimeout(150);

    const geometry = await page.evaluate(() => {
      const timeline = document.querySelector<HTMLElement>(".timeline")!;
      const port = timeline.getBoundingClientRect();
      const messages = Array.from(timeline.querySelectorAll<HTMLElement>(":scope > .msg.user"));
      const rows = messages.map((message) => message.querySelector<HTMLElement>(".msg-actions")!).filter(Boolean);
      const buttons = rows.flatMap((row) => Array.from(row.querySelectorAll<HTMLButtonElement>("button")));
      const outside = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        return rect.left < port.left - 1 || rect.right > port.right + 1;
      };
      return {
        buttonCount: buttons.length,
        timelineOverflow: timeline.scrollWidth - timeline.clientWidth,
        documentOverflow: document.documentElement.scrollWidth - innerWidth,
        overflowingMessages: messages.filter(outside).length,
        overflowingRows: rows.filter(outside).length,
        overflowingButtons: buttons.flatMap((button) =>
          outside(button) ? [button.getAttribute("aria-label") ?? "unnamed user action"] : []),
        nonWrappingRows: rows.filter((row) => getComputedStyle(row).flexWrap !== "wrap").length,
      };
    });

    assert.ok(geometry.buttonCount >= 3, `${width}px: expected user message actions`);
    assert.ok(geometry.timelineOverflow <= 1, `${width}px: timeline pans by ${geometry.timelineOverflow}px`);
    assert.ok(geometry.documentOverflow <= 1, `${width}px: document overflows by ${geometry.documentOverflow}px`);
    assert.equal(geometry.overflowingMessages, 0, `${width}px: user messages leave the timeline`);
    assert.equal(geometry.overflowingRows, 0, `${width}px: user action rows leave the timeline`);
    assert.deepEqual(geometry.overflowingButtons, [], `${width}px: user action buttons leave the timeline`);
    assert.equal(geometry.nonWrappingRows, 0, `${width}px: user action rows cannot wrap`);

    await page.screenshot({ path: join(ARTIFACTS, `fix_round6_user_actions_${width}.png`) });
    await closePage(lp);
  }
});

test("Compare responses leaves Project files and opens Multi-Run", async () => {
  const lp = await openApp({ width: 390, height: 844, session: SESSIONS.rich, ready: ".mobile-navigation-trigger" });
  const { page } = lp;

  await page.getByRole("button", { name: "Application" }).click();
  await page.getByRole("menuitem", { name: "Project files", exact: true }).click();
  await page.waitForSelector('.rail-fullscreen[aria-label="Project files"]', { state: "visible", timeout: 10_000 });

  await page.getByRole("button", { name: "Application" }).click();
  await page.getByRole("menuitem", { name: "Compare responses", exact: true }).click();
  await page.waitForSelector(".multirun-prompt", { state: "visible", timeout: 10_000 });
  await page.waitForTimeout(250);

  const state = await page.evaluate(() => ({
    multiRun: document.querySelector(".app.view-multirun .multirun-prompt") !== null,
    filesOpen: document.querySelector('.rail-fullscreen[aria-label="Project files"]') !== null,
    title: document.querySelector(".view-title")?.textContent?.trim() ?? "",
  }));
  assert.equal(state.multiRun, true, "Compare responses did not remain on Multi-Run");
  assert.equal(state.filesOpen, false, "Project files stayed open over Multi-Run");
  assert.match(state.title, /Multi-Run/i, `unexpected destination title "${state.title}"`);

  await page.screenshot({ path: join(ARTIFACTS, "fix_round6_compare_responses_390.png") });
  await closePage(lp);
});

test("mobile response actions wrap inside the timeline and remain operable", async () => {
  for (const width of [390, 320]) {
    const lp = await openApp({ width, height: 844, session: SESSIONS.rich, ready: ".chat-response-actions button" });
    const { page } = lp;
    await page.evaluate(() => {
      const timeline = document.querySelector<HTMLElement>(".timeline")!;
      timeline.scrollTop = timeline.scrollHeight;
    });
    await page.waitForTimeout(150);

    const geometry = await page.evaluate(() => {
      const timeline = document.querySelector<HTMLElement>(".timeline")!;
      const port = timeline.getBoundingClientRect();
      const groups = Array.from(document.querySelectorAll<HTMLElement>(".chat-response-actions"));
      const buttons = groups.flatMap((group) => Array.from(group.querySelectorAll<HTMLButtonElement>("button")));
      const overflows = buttons.flatMap((button) => {
        const rect = button.getBoundingClientRect();
        return rect.left < port.left - 1 || rect.right > port.right + 1
          ? [button.getAttribute("aria-label") ?? "unnamed response action"]
          : [];
      });
      const undersized = buttons.flatMap((button) => {
        const rect = button.getBoundingClientRect();
        return rect.width < 43.5 || rect.height < 43.5
          ? [button.getAttribute("aria-label") ?? "unnamed response action"]
          : [];
      });
      const inactive = groups.filter((actions) => {
        const style = getComputedStyle(actions);
        return style.opacity !== "1" || style.pointerEvents === "none";
      }).length;
      return {
        buttonCount: buttons.length,
        documentOverflow: document.documentElement.scrollWidth - innerWidth,
        groupOverflow: groups.some((group) => group.scrollWidth > group.clientWidth + 1),
        overflows,
        undersized,
        inactive,
      };
    });

    assert.ok(geometry.buttonCount >= 6, `${width}px: expected configured response actions`);
    assert.ok(geometry.documentOverflow <= 1, `${width}px: document overflows by ${geometry.documentOverflow}px`);
    assert.equal(geometry.groupOverflow, false, `${width}px: response action group overflows`);
    assert.deepEqual(geometry.overflows, [], `${width}px: response action buttons leave the timeline`);
    assert.deepEqual(geometry.undersized, [], `${width}px: response action touch targets are smaller than 44px`);
    assert.equal(geometry.inactive, 0, `${width}px: response actions are not touch-operable`);

    if (width === 390) {
      await page.screenshot({ path: join(ARTIFACTS, "fix_round6_assistant_actions_390.png") });
    }

    if (width === 390) {
      const action = page.getByRole("button", { name: "Start new multi-run from this answer" }).last();
      const seededAnswer = await action.evaluate((button) =>
        button.closest(".msg")?.querySelector<HTMLElement>(".bubble")?.innerText ?? "");
      await action.click();
      await page.waitForSelector(".multirun-prompt", { state: "visible" });
      assert.equal(await page.locator(".multirun-prompt").inputValue(), seededAnswer);
    }
    await closePage(lp);
  }
});

// =============================================================================
// 1. Geometry matrix (spec 9.1 item 3): centered measure, zero document
//    overflow, disjoint reserved chrome, tail clearance, pointer-center hits —
//    at required viewports plus the 125%/200% zoom CSS sizes.
// =============================================================================

test("geometry: centered measure, disjoint reserved chrome, tail clearance at all required sizes", async () => {
  const sizes: Array<[number, number, string]> = [
    [1440, 900, "1440"],
    [1024, 900, "1024"],
    [768, 900, "768"],
    [390, 844, "390"],
    [320, 844, "320"],
    [614, 720, "zoom125"],
    [384, 450, "zoom200"],
  ];
  for (const [w, h, label] of sizes) {
    const lp = await openApp({ width: w, height: h, session: SESSIONS.rich, ready: ".msg" });
    const { page } = lp;
    const ctx = `rich@${label} (${w}x${h})`;
    // Settle at the tail so the final surface geometry is measured.
    await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>(".timeline")!;
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(150);

    const g = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>(".timeline")!;
      const port = el.getBoundingClientRect();
      const clip = (r: DOMRect) => ({
        top: Math.max(r.top, port.top),
        bottom: Math.min(r.bottom, port.bottom),
        left: Math.max(r.left, port.left),
        right: Math.min(r.right, port.right),
      });
      const visible = (r: DOMRect) => {
        const c = clip(r);
        return c.bottom - c.top > 1 && c.right - c.left > 1;
      };
      const intersects = (
        a: { top: number; bottom: number; left: number; right: number },
        b: { top: number; bottom: number; left: number; right: number },
      ) => a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left;

      const contentSel = ":scope > .msg, :scope > .timeline-earlier, :scope > .turn-footer, :scope > .rewound-tail";
      const contentRects = Array.from(el.querySelectorAll<HTMLElement>(contentSel))
        .map((n) => n.getBoundingClientRect())
        .filter(visible)
        .map(clip);

      const utility = document.querySelector<HTMLElement>(".timeline-utility");
      const utilityRect = utility?.getBoundingClientRect() ?? null;
      // Chips inside the horizontally scrollable strip are clipped by it; the
      // pairwise-overlap gate compares their VISIBLE boxes.
      const utilityControls = utility
        ? Array.from(utility.querySelectorAll<HTMLElement>("button")).flatMap((n) => {
            const r = n.getBoundingClientRect();
            const strip = n.closest<HTMLElement>(".prompt-nav-items");
            const s = strip?.getBoundingClientRect();
            const rect = {
              top: r.top,
              bottom: r.bottom,
              left: s ? Math.max(r.left, s.left) : r.left,
              right: s ? Math.min(r.right, s.right) : r.right,
            };
            if (rect.right - rect.left <= 1) return [];
            return [{ name: n.getAttribute("aria-label") ?? n.textContent ?? "", rect }];
          })
        : [];
      const composer = document.querySelector<HTMLElement>(".composer")?.getBoundingClientRect() ?? null;

      // Per-message: body and footer occupy disjoint boxes.
      const bodyFooterOverlaps = Array.from(document.querySelectorAll<HTMLElement>(".timeline > .msg"))
        .map((m) => {
          const bubble = m.querySelector(":scope > .bubble")?.getBoundingClientRect();
          const meta = m.querySelector(":scope > .msg-meta")?.getBoundingClientRect();
          return bubble && meta && intersects(bubble, meta) ? 1 : 0;
        })
        .reduce((a: number, b) => a + b, 0);

      const msgs = Array.from(document.querySelectorAll<HTMLElement>(".timeline > .msg"));
      const lastBottom = contentRects.reduce((max, r) => Math.max(max, r.bottom), port.top);

      // Pointer centers of visible utility controls + persistent action entries.
      const centerMisses: string[] = [];
      const centerCheck = (n: HTMLElement, name: string) => {
        const r = n.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return;
        if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) return;
        const strip = n.closest<HTMLElement>(".prompt-nav-items");
        if (strip) {
          const s = strip.getBoundingClientRect();
          if (r.left < s.left - 1 || r.right > s.right + 1) return; // scrolled out of the strip
        }
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!(n === hit || n.contains(hit))) {
          centerMisses.push(`${name} covered by ${hit ? `${hit.tagName}.${(hit as HTMLElement).className}` : "nothing"}`);
        }
      };
      for (const n of document.querySelectorAll<HTMLElement>(".prompt-nav-item, .timeline-open, .jump-latest")) {
        centerCheck(n, n.getAttribute("aria-label") ?? n.className);
      }
      for (const n of document.querySelectorAll<HTMLElement>(".msg-actions-entry")) {
        const r = n.getBoundingClientRect();
        const c = clip(r);
        if (r.width > 0 && c.bottom - c.top >= r.height - 1) centerCheck(n, n.getAttribute("aria-label") ?? "entry");
      }

      return {
        docOverflowX: document.documentElement.scrollWidth - innerWidth,
        maxMsgWidth: msgs.reduce((max, m) => Math.max(max, m.getBoundingClientRect().width), 0),
        dirAuto: document.querySelectorAll('.timeline .bubble[dir="auto"]').length,
        utilityPresent: utility !== null,
        utilityOverlapsContent: utilityRect !== null
          && contentRects.some((r) => intersects(utilityRect, r)),
        utilityControlOverlaps: utilityControls.filter((a, i) =>
          utilityControls.some((b, j) => j > i && intersects(a.rect, b.rect))).length,
        composerOverlapsContent: composer !== null && contentRects.some((r) => intersects(composer, r)),
        bodyFooterOverlaps,
        tailClearance: port.bottom - lastBottom,
        portHeight: el.clientHeight,
        centerMisses,
        timelineName: `${el.getAttribute("role")}:${el.getAttribute("aria-label")}`,
        navName: document.querySelector(".prompt-nav")?.getAttribute("aria-label") ?? "",
        firstChipName: document.querySelector(".prompt-nav-item")?.getAttribute("aria-label") ?? "",
        openName: document.querySelector(".timeline-open")?.getAttribute("aria-label") ?? "",
      };
    });

    assert.ok(g.docOverflowX <= 1, `${ctx}: document scrolls horizontally by ${g.docOverflowX}px`);
    assert.ok(g.maxMsgWidth <= 768.5, `${ctx}: reading measure ${g.maxMsgWidth}px exceeds 768px`);
    assert.ok(g.dirAuto >= 12, `${ctx}: message bubbles missing dir=auto (${g.dirAuto})`);
    assert.ok(g.utilityPresent, `${ctx}: reserved utility region missing`);
    assert.ok(!g.utilityOverlapsContent, `${ctx}: utility region overlaps transcript content`);
    assert.equal(g.utilityControlOverlaps, 0, `${ctx}: utility controls overlap each other`);
    assert.ok(!g.composerOverlapsContent, `${ctx}: composer overlaps the last visible surface`);
    assert.equal(g.bodyFooterOverlaps, 0, `${ctx}: message body and footer boxes intersect`);
    if (h >= 560) {
      assert.ok(g.tailClearance >= 32, `${ctx}: tail clearance ${g.tailClearance}px below 32px`);
    } else {
      assert.ok(g.portHeight >= 120, `${ctx}: usable timeline height ${g.portHeight}px below 120px at 200% zoom`);
    }
    assert.deepEqual(g.centerMisses, [], `${ctx}: covered pointer centers`);
    assert.equal(g.timelineName, "region:Conversation timeline", `${ctx}: scroll root is not the named region`);
    assert.equal(g.navName, "Prompts in this session", `${ctx}: prompt nav name "${g.navName}"`);
    assert.match(g.firstChipName, /^Jump to prompt 1 of 6: /, `${ctx}: chip name "${g.firstChipName}"`);
    assert.equal(g.openName, "Open session timeline", `${ctx}: timeline entry name "${g.openName}"`);

    const state = await scrollState(page);
    assert.deepEqual(state.duplicateIds, [], `${ctx}: duplicate visible message ids`);
    if (label === "1440") await page.screenshot({ path: join(ARTIFACTS, "layout-rich-1440.png") });
    if (label === "390") await page.screenshot({ path: join(ARTIFACTS, "layout-rich-390.png") });
    if (label === "zoom200") await page.screenshot({ path: join(ARTIFACTS, "layout-rich-zoom200.png") });
    await closePage(lp);
  }
});

// =============================================================================
// 2. Empty state: one honest empty state, no phantom utilities or reveal.
// =============================================================================

test("empty session: honest empty state, no phantom nav/reveal, composer reachable", async () => {
  const lp = await openApp({ width: 1280, height: 900, session: SESSIONS.empty, ready: ".composer-input textarea" });
  const state = await lp.page.evaluate(() => ({
    // One honest empty presentation: either the hero start screen (no mounted
    // timeline) or the timeline's own explicit empty state.
    honestEmpty: document.querySelector(".timeline") === null
      || /No messages yet/.test(document.querySelector(".timeline .empty")?.textContent ?? ""),
    msgs: document.querySelectorAll(".timeline .msg").length,
    metas: document.querySelectorAll(".msg-meta").length,
    utility: document.querySelector(".timeline-utility") !== null,
    reveal: document.querySelector(".timeline-reveal") !== null,
    composer: document.querySelector(".composer-input textarea") !== null,
  }));
  assert.ok(state.honestEmpty, "no honest empty state rendered");
  assert.equal(state.msgs, 0, "phantom message rendered");
  assert.equal(state.metas, 0, "phantom message actions rendered");
  assert.equal(state.utility, false, "phantom utility region rendered");
  assert.equal(state.reveal, false, "phantom reveal region rendered");
  assert.ok(state.composer, "composer missing");
  await closePage(lp);
});

test("new-chat spawn status stays above the still-mounted composer", async () => {
  const lp = await openApp({ width: 1280, height: 620, session: SESSIONS.empty, ready: ".composer" });
  const { page } = lp;
  let releaseCreate = () => {};
  const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
  let finishCreateRoute = () => {};
  const createRouteDone = new Promise<void>((resolve) => { finishCreateRoute = resolve; });
  let createHeld = false;
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    createHeld = true;
    try {
      await createGate;
      await route.continue();
    } finally {
      finishCreateRoute();
    }
  });

  try {
    await page.locator(".sidebar-new-session").click();
    await page.locator("[data-composer-input]").fill("Hold the new-chat spawn layout for verification.");
    await page.locator(".composer .send").click();
    try {
      await page.waitForSelector(".agent-status-dock--status", { state: "visible", timeout: 2000 });
    } catch (error) {
      const snapshot = await page.evaluate(() => ({
        text: document.body.innerText.slice(-1000),
        hero: document.querySelector(".session-hero") !== null,
        conversation: document.querySelector(".focus-conversation") !== null,
        activeSession: location.pathname,
        composerBusy: document.querySelector(".composer")?.getAttribute("aria-busy") ?? null,
        statusCount: document.querySelectorAll(".agent-status-dock--status").length,
      }));
      throw new Error(`spawn dock did not mount: ${JSON.stringify({ ...snapshot, errors: lp.errors })}`, { cause: error });
    }
    assert.equal(createHeld, true, "the isolated session-create request was not held");

    const geometry = await page.evaluate(() => {
      const timeline = document.querySelector<HTMLElement>(".timeline")!;
      const dock = document.querySelector<HTMLElement>(".conversation-composer-dock")!;
      const status = dock.querySelector<HTMLElement>(".agent-status-dock--status")!;
      const composer = dock.querySelector<HTMLElement>(".composer")!;
      const composerCard = composer.querySelector<HTMLElement>(".composer-card")!;
      const send = composer.querySelector<HTMLButtonElement>(".send")!;
      const timelineRect = timeline.getBoundingClientRect();
      const statusRect = status.getBoundingClientRect();
      const composerRect = composerCard.getBoundingClientRect();
      return {
        statusBeforeComposer: [...dock.children].indexOf(status) < [...dock.children].indexOf(composer),
        statusAboveComposer: statusRect.bottom <= composerRect.top + 1,
        timelineAboveStatus: timelineRect.bottom <= statusRect.top + 1,
        statusLeft: statusRect.left,
        statusRight: statusRect.right,
        composerLeft: composerRect.left,
        composerRight: composerRect.right,
        composerVisible: composerRect.width > 0 && composerRect.height > 0,
        inputMounted: composer.querySelector("[data-composer-input]") !== null,
        composerBusy: composer.getAttribute("aria-busy"),
        sendDisabled: send.disabled,
        statusRole: status.getAttribute("role"),
        statusLabel: status.getAttribute("aria-label"),
      };
    });
    assert.equal(geometry.statusBeforeComposer, true, "spawn status followed the composer in DOM order");
    assert.equal(geometry.statusAboveComposer, true, "spawn status was not visually above the composer");
    assert.equal(geometry.timelineAboveStatus, true, "timeline extended underneath the spawn status");
    assert.ok(Math.abs(geometry.statusLeft - geometry.composerLeft) <= 1, `spawn status and composer left edges are not aligned (${geometry.statusLeft} vs ${geometry.composerLeft})`);
    assert.ok(Math.abs(geometry.statusRight - geometry.composerRight) <= 1, `spawn status and composer right edges are not aligned (${geometry.statusRight} vs ${geometry.composerRight})`);
    assert.equal(geometry.composerVisible, true, "composer disappeared while spawning");
    assert.equal(geometry.inputMounted, true, "composer input unmounted while spawning");
    assert.equal(geometry.composerBusy, "true", "composer did not expose its busy state");
    assert.equal(geometry.sendDisabled, true, "a second send remained enabled while spawning");
    assert.equal(geometry.statusRole, "status", "spawn dock lost its live-status semantics");
    assert.match(geometry.statusLabel ?? "", /Spawning agent/i);
    await page.screenshot({ path: join(ARTIFACTS, "new-chat-spawning-above-composer-1280.png") });
  } finally {
    releaseCreate();
    if (createHeld) await createRouteDone;
    await page.unroute("**/api/sessions");
  }

  await page.waitForSelector(".agent-status-dock--status", { state: "hidden", timeout: 15_000 });
  assert.equal(await page.locator(".composer").count(), 1, "composer did not survive session creation");
  await closePage(lp);
});

// =============================================================================
// 3. Streaming: a prompt sent here goes to the top of the reading area, its
//    answer fills the blank below it while nothing moves, and only a tail that
//    reaches the composer edge moves the view, line by line. Any gesture back
//    up hands the view to the reader, however small; they follow again by
//    coming down to the tail, by Jump to latest (keyboard-operable) or with
//    their next prompt.
// =============================================================================

/** Where the view stands: the newest prompt against the top of the reading
 *  area, and the tail against the line it rests on above the composer. */
interface TailState {
  scrollTop: number;
  distance: number;
  /** Transcript below that line; negative while there is blank above it. */
  hidden: number;
  promptTop: number;
  promptGap: number;
  reveal: boolean;
  streaming: boolean;
}
interface TailProbe {
  read: () => TailState;
  /** What every frame shows until the answer has finished, or for `ms`. */
  watch: (ms?: number) => Promise<TailState[]>;
}
type ProbedWindow = Window & { __tail: TailProbe };

/** Init script: runs in the page, self-contained. */
function installTailProbe(): void {
  const px = (value: string) => Number.parseFloat(value) || 0;
  const read = (): TailState => {
    const el = document.querySelector<HTMLElement>(".timeline")!;
    const port = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const prompt = [...el.querySelectorAll<HTMLElement>(":scope > .msg.user")].at(-1)!;
    return {
      scrollTop: el.scrollTop,
      distance: el.scrollHeight - el.scrollTop - el.clientHeight,
      hidden: el.querySelector<HTMLElement>(":scope > .timeline-extent-floor")!.getBoundingClientRect().top
        - (port.bottom - px(style.scrollPaddingBottom)),
      promptTop: prompt.getBoundingClientRect().top - port.top - px(style.scrollPaddingTop),
      promptGap: Math.min(24, px(style.rowGap)),
      reveal: document.querySelector(".timeline-reveal .jump-latest") !== null,
      streaming: document.querySelector('.msg.assistant[aria-label="Assistant response streaming"]') !== null,
    };
  };
  // After the frame's layout work, so only painted states count.
  const painted = () => new Promise<void>((resolve) => requestAnimationFrame(() => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(null);
  }));
  (window as unknown as ProbedWindow).__tail = {
    read,
    watch: async (ms) => {
      const samples: TailState[] = [];
      const started = performance.now();
      let seen = false;
      for (;;) {
        await painted();
        const now = read();
        samples.push(now);
        seen ||= now.streaming;
        const spent = performance.now() - started;
        if (ms !== undefined ? spent > ms : (seen && !now.streaming) || spent > 15_000) return samples;
      }
    },
  };
}

const readTail = (page: Page): Promise<TailState> =>
  page.evaluate(() => (window as unknown as ProbedWindow).__tail.read());
const watchTail = (page: Page, ms?: number): Promise<TailState[]> =>
  page.evaluate((limit) => (window as unknown as ProbedWindow).__tail.watch(limit), ms);

const sendFromComposer = async (page: Page, text: string) => {
  await page.fill("textarea[data-composer-input]", text);
  await page.click(".composer-chat button.send");
  await page.waitForFunction((sent) => [...document.querySelectorAll<HTMLElement>(".timeline > .msg.user")]
    .at(-1)?.textContent?.includes(sent) === true, text);
};

const atTheTop = (state: TailState) => Math.abs(state.promptTop - state.promptGap) <= 1;

test("streaming: a sent prompt goes to the top, its answer fills the screen, then the view follows", async () => {
  const lp = await openApp({ width: 1280, height: 520, session: streamSessionId, ready: ".msg" });
  const { page } = lp;
  const before = await scrollState(page);
  assert.ok(before.distance <= 2, `not at the tail before streaming (distance ${before.distance})`);

  await sendFromComposer(page, "Stream one: start on a fresh screen.");
  const sent = await readTail(page);
  assert.ok(atTheTop(sent), `the sent prompt is not at the top: ${JSON.stringify(sent)}`);
  assert.ok(sent.hidden < 0, `no blank below the sent prompt: ${JSON.stringify(sent)}`);
  assert.ok(sent.distance <= 2, `the blank reaches past the view: ${JSON.stringify(sent)}`);

  const samples = await watchTail(page);
  const reached = samples.findIndex((sample) => sample.hidden >= -1);
  const filling = samples.slice(0, reached);
  const following = samples.slice(reached);
  assert.ok(reached > 5, `the answer never had blank to fill, or never reached the composer edge (frame ${reached} of ${samples.length})`);
  const stirred = filling.find((sample) => Math.abs(sample.scrollTop - sent.scrollTop) > 1 || !atTheTop(sample));
  assert.equal(stirred, undefined, `the view moved while the answer filled the screen: ${JSON.stringify(stirred)}`);
  // What the leaving status dock gives back at the end stays blank.
  const strayed = following.find((sample) => sample.hidden > 2 || (sample.streaming && sample.hidden < -2));
  assert.equal(strayed, undefined, `the followed tail left its line: ${JSON.stringify(strayed)}`);
  const sank = samples.findIndex((sample, index) => index > 0 && sample.scrollTop < samples[index - 1]!.scrollTop - 0.5);
  assert.equal(sank, -1, `rows moved down at frame ${sank}: ${JSON.stringify(samples.slice(Math.max(0, sank - 1), sank + 1))}`);
  assert.equal(samples.some((sample) => sample.reveal), false, "a followed view showed Jump to latest");
  await page.screenshot({ path: join(ARTIFACTS, "streaming-followed-1280.png") });

  // The end of a turn is no reason to move anything.
  const ended = await watchTail(page, 1500);
  const moved = ended.find((sample) => Math.abs(sample.scrollTop - ended[0]!.scrollTop) > 1);
  assert.equal(moved, undefined, `the ended turn moved the view: ${JSON.stringify([ended[0], moved])}`);
  assert.ok(ended.at(-1)!.distance <= 2, `the ended turn left the tail: ${JSON.stringify(ended.at(-1))}`);
  assert.deepEqual((await scrollState(page)).duplicateIds, [], "streaming duplicated a visible message id");
  assert.ok(
    await page.evaluate(() => document.querySelectorAll('.msg.assistant[aria-label^="Assistant response completed"]').length >= 1),
    "finalized assistant container lost its completed name",
  );
  await closePage(lp);
});

test("streaming: any gesture up holds the reader's place; the tail, Jump to latest and a new prompt follow again", async () => {
  const lp = await openApp({ width: 1280, height: 520, session: streamSessionId, ready: ".msg" });
  const { page } = lp;
  const box = await page.locator(".timeline").boundingBox();
  assert.ok(box, "timeline has no visible scrollport");
  const wheel = async (deltaY: number) => {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, deltaY);
    await page.waitForTimeout(150);
  };

  // --- the smallest gesture up, with blank still below the answer -----------
  await sendFromComposer(page, "Stream two: hold still when I scroll up.");
  await page.waitForSelector('.msg.assistant[aria-label="Assistant response streaming"]', { timeout: 10_000 });
  const sent = await readTail(page);
  await wheel(-40);
  const taken = await readTail(page);
  assert.ok(taken.scrollTop < sent.scrollTop - 20, `the small gesture did not move the view (${taken.scrollTop} vs ${sent.scrollTop})`);
  assert.equal(taken.reveal, false, "Jump to latest showed with the whole tail in view");
  const held = await watchTail(page, 2200);
  const drift = Math.max(...held.map((sample) => Math.abs(sample.scrollTop - taken.scrollTop)));
  assert.ok(drift <= 1, `the reader's place drifted ${drift}px while the answer grew`);
  assert.ok(held.at(-1)!.hidden > held[0]!.hidden + 40, "the answer did not grow while the reader held their place");
  // The control answers one question: is there anything below to see?
  const wrong = held.find((sample) => sample.reveal !== (sample.hidden > 2));
  assert.equal(wrong, undefined, `Jump to latest disagrees with what is hidden: ${JSON.stringify(wrong)}`);

  // --- back down to the tail: followed again ---------------------------------
  await wheel(2000);
  const back = await readTail(page);
  assert.ok(back.distance <= 2 && !back.reveal, `the reader did not get back to the tail: ${JSON.stringify(back)}`);
  const rest = await watchTail(page);
  const lost = rest.find((sample) => sample.hidden > 2);
  assert.equal(lost, undefined, `the view stopped following after the reader came back: ${JSON.stringify(lost)}`);

  // --- a longer way up, and the keyboard's way back --------------------------
  await sendFromComposer(page, "Stream three: I am reading further up.");
  await page.waitForSelector('.msg.assistant[aria-label="Assistant response streaming"]', { timeout: 10_000 });
  await wheel(-400);
  const away = await readTail(page);
  const kept = await watchTail(page);
  const slid = Math.max(...kept.map((sample) => Math.abs(sample.scrollTop - away.scrollTop)));
  assert.ok(slid <= 1, `the reader's place drifted ${slid}px while the answer grew and ended`);
  const jump = page.locator(".timeline-reveal .jump-latest");
  await jump.waitFor({ state: "visible", timeout: 5000 });
  assert.equal(await jump.getAttribute("aria-label"), "Jump to latest", "reveal control lost its accessible name");
  await page.screenshot({ path: join(ARTIFACTS, "streaming-jump-latest-1280.png") });
  await jump.focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  const after = await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".timeline")!;
    return {
      distance: el.scrollHeight - el.scrollTop - el.clientHeight,
      revealGone: document.querySelector(".timeline-reveal") === null,
      activeTag: document.activeElement?.tagName ?? "NONE",
      activeInTimeline: el.contains(document.activeElement),
    };
  });
  assert.ok(after.distance <= 2, `Jump to latest stopped ${after.distance}px short of the tail`);
  assert.ok(after.revealGone, "reveal region stayed mounted at the tail");
  assert.notEqual(after.activeTag, "BODY", "keyboard jump dropped focus to BODY");
  assert.ok(after.activeInTimeline, "focus did not move into the timeline");

  // --- from up in the history, the next prompt still goes to the top ---------
  await wheel(-300);
  await jump.waitFor({ state: "visible", timeout: 5000 });
  await sendFromComposer(page, "Stream four: back to work.");
  const next = await readTail(page);
  assert.ok(atTheTop(next), `the next prompt is not at the top: ${JSON.stringify(next)}`);
  assert.equal(next.reveal, false, "a new prompt left the reader away from its answer");
  await page.screenshot({ path: join(ARTIFACTS, "sent-prompt-at-the-top-1280.png") });
  const resumed = (await watchTail(page)).at(-1)!;
  assert.ok(resumed.distance <= 2 && Math.abs(resumed.hidden) <= 2, `the view did not follow the next answer: ${JSON.stringify(resumed)}`);
  assert.deepEqual((await scrollState(page)).duplicateIds, [], "streaming duplicated a visible message id");
  await closePage(lp);
});

test("live expanded agent action remains above the full status and composer dock", async () => {
  const lp = await openApp({ width: 1280, height: 620, session: workSessionId, ready: ".msg" });
  const { page } = lp;
  await sendMessage(workSessionId, "Run the live action visibility gate.");
  // The block never opens itself: its line names the running step. Opened, a
  // lone step shows its details at once, with no header of its own to press.
  await page.waitForSelector(".activity-group .activity-ticker-step", { state: "visible", timeout: 15_000 });
  await page.click(".activity-group.current > .ui-run-summary");
  await page.waitForSelector(".activity-group .execution-row.current.open", { state: "visible", timeout: 15_000 });
  await page.waitForTimeout(100);

  const geometry = await page.evaluate(() => {
    const timeline = document.querySelector<HTMLElement>(".timeline")!;
    const action = document.querySelector<HTMLElement>(".activity-group .execution-row.current.open")!;
    const dock = document.querySelector<HTMLElement>(".conversation-composer-dock")!;
    const port = timeline.getBoundingClientRect();
    const row = action.getBoundingClientRect();
    const dockRect = dock.getBoundingClientRect();
    return {
      dockOverlap: port.bottom - dockRect.top,
      clearance: Number.parseFloat(getComputedStyle(timeline).scrollPaddingBottom) || 0,
      actionBottomGap: port.bottom - row.bottom,
      actionIntersectsDock: row.top < dockRect.bottom && row.bottom > dockRect.top,
      distanceFromTail: timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight,
      revealVisible: document.querySelector(".timeline-reveal .jump-latest") !== null,
      statusAboveComposer: (document.querySelector<HTMLElement>(".agent-status-dock")?.getBoundingClientRect().bottom ?? Infinity)
        <= (document.querySelector<HTMLElement>(".composer")?.getBoundingClientRect().top ?? -Infinity) + 1,
    };
  });
  // The dock's plateless status line stands over the tail's clearance, no higher.
  assert.ok(geometry.dockOverlap <= geometry.clearance + 1,
    `the dock covers ${geometry.dockOverlap}px of the timeline, more than the tail's ${geometry.clearance}px clearance`);
  assert.ok(geometry.actionBottomGap >= -1, `live expanded action is ${-geometry.actionBottomGap}px below the viewport`);
  assert.equal(geometry.actionIntersectsDock, false, "live expanded action intersects the dock");
  assert.ok(geometry.distanceFromTail <= 2, `activity reflow detached tail follow by ${geometry.distanceFromTail}px`);
  assert.equal(geometry.revealVisible, false, "activity reflow mounted a phantom Jump to latest control");
  assert.equal(geometry.statusAboveComposer, true, "agent activity status is not above the composer");
  await page.screenshot({ path: join(ARTIFACTS, "live-action-above-dock-1280.png") });
  await closePage(lp);
});

// =============================================================================
// 4. Suffix window + anchors (spec 9.1 item 5): earlier reveal keeps the
//    anchored row, hidden prompt jumps grow the window, dialog jumps hand off
//    focus, and the anchor survives reload, session switch, and restart.
// =============================================================================

test("windowing: reveal keeps the anchor; hidden prompt and dialog jumps land and focus correctly", async () => {
  const lp = await openApp({ width: 1280, height: 900, session: SESSIONS.many, ready: ".timeline-earlier" });
  const { page } = lp;
  const totalRows = MANY_TURNS * 2;

  const initial = await scrollState(page);
  assert.equal(initial.msgCount, 150, `suffix window rendered ${initial.msgCount} rows`);
  assert.deepEqual(initial.duplicateIds, [], "duplicate ids in the initial window");
  const hidden = totalRows - 150;
  const earlier = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".timeline-earlier button")).map((b) => b.textContent ?? ""));
  assert.equal(earlier.length, 1, `reveal controls ${earlier.join(" | ")}`);
  assert.match(earlier[0] ?? "", new RegExp(`Show ${hidden} earlier`), `earlier reveal caption ${earlier[0]}`);

  // Hold a mid-scroll reading position, then reveal earlier rows: the anchored
  // row keeps its usable-edge offset and nothing duplicates.
  await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".timeline")!;
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    el.scrollTop = el.scrollHeight / 2;
  });
  await page.waitForTimeout(120);
  const anchorBefore = await topAnchor(page);
  assert.notEqual(anchorBefore.id, "", "no anchored row at the held position");
  // Programmatic activation: a pointer click would auto-scroll the reveal bar
  // into view first and move the reading position this assertion protects.
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>(".timeline-earlier button")!.click();
  });
  await page.waitForFunction(
    (n: number) => document.querySelectorAll(".timeline > .msg").length === n,
    totalRows, { timeout: 10_000 },
  );
  const anchorAfter = await topAnchor(page);
  const grown = await scrollState(page);
  assert.equal(anchorAfter.id, anchorBefore.id, "earlier reveal changed the anchored row");
  assert.ok(
    Math.abs(anchorAfter.offset - anchorBefore.offset) <= 1,
    `earlier reveal moved the anchored row by ${Math.abs(anchorAfter.offset - anchorBefore.offset)}px`,
  );
  assert.deepEqual(grown.duplicateIds, [], "earlier reveal duplicated a row");
  assert.equal(await page.evaluate(() => document.querySelector(".timeline-earlier") !== null), false,
    "reveal bar persists after everything is shown");

  // Hidden prompt jump from the reserved utility strip: the window grows, the
  // target lands in the scrollport, and focus stays on the invoking chip.
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(".timeline-earlier", { timeout: 15_000 });
  await page.waitForTimeout(200);
  const chip = page.locator(".prompt-nav-item").first();
  assert.match(
    (await chip.getAttribute("aria-label")) ?? "",
    new RegExp(`^Jump to prompt 1 of ${MANY_TURNS}: `),
    "first chip lost its ordered accessible name",
  );
  await chip.click();
  await page.waitForTimeout(250);
  const jumped = await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".timeline")!;
    const rows = el.querySelectorAll<HTMLElement>("[data-msg-id]");
    const first = rows[0]!;
    const r = first.getBoundingClientRect();
    const port = el.getBoundingClientRect();
    return {
      firstVisible: r.bottom > port.top && r.top < port.bottom,
      firstText: first.textContent ?? "",
      focusOnChip: document.activeElement?.classList.contains("prompt-nav-item") ?? false,
      msgCount: el.querySelectorAll(":scope > .msg").length,
    };
  });
  assert.ok(jumped.firstVisible, "hidden prompt jump did not land the target in the scrollport");
  assert.match(jumped.firstText, /Synthetic prompt 1 of /, "jump landed on the wrong row");
  assert.ok(jumped.focusOnChip, "navigator activation moved focus off the invoking chip");
  assert.ok(jumped.msgCount > 150, "hidden prompt jump did not grow the window");

  // Dialog jump: focus hands off to the target message container, never BODY.
  await page.click(".timeline-open");
  await page.waitForSelector(".timeline-dialog-prompt", { timeout: 5000 });
  await page.click(".timeline-dialog-row:nth-child(3) .timeline-dialog-prompt");
  await page.waitForTimeout(250);
  const dialogJump = await page.evaluate(() => ({
    dialogGone: document.querySelector(".timeline-dialog-prompt") === null,
    activeTag: document.activeElement?.tagName ?? "NONE",
    activeIsMsg: document.activeElement?.classList.contains("msg") ?? false,
    activeText: (document.activeElement?.textContent ?? "").slice(0, 40),
  }));
  assert.ok(dialogJump.dialogGone, "timeline dialog stayed open after the jump");
  assert.notEqual(dialogJump.activeTag, "BODY", "dialog jump dropped focus to BODY");
  assert.ok(dialogJump.activeIsMsg, `dialog jump focused ${dialogJump.activeTag} instead of the message container`);
  assert.match(dialogJump.activeText, /Synthetic prompt 3 of /, "dialog jump focused the wrong container");
  await closePage(lp);
});

test("anchors: reading position survives reload, session switch, and server restart", async () => {
  const lp = await openApp({ width: 1280, height: 900, session: SESSIONS.many, ready: ".timeline-earlier" });
  const { page } = lp;

  // Hold a position away from the tail and let the debounced anchor save run.
  await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".timeline")!;
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    el.scrollTop = el.scrollHeight / 2;
  });
  await page.waitForTimeout(450);
  const anchorBefore = await topAnchor(page);
  assert.notEqual(anchorBefore.id, "", "no anchored row before reload");

  // Direct reload restores the same row at the same usable-edge offset.
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(".timeline .msg", { timeout: 15_000 });
  await waitForAnchorRow(page, anchorBefore.id);
  const afterReload = await topAnchor(page);
  assert.equal(afterReload.id, anchorBefore.id, "reload restored a different row");
  assert.ok(
    Math.abs(afterReload.offset - anchorBefore.offset) <= 2,
    `reload moved the anchored row by ${Math.abs(afterReload.offset - anchorBefore.offset)}px`,
  );

  // Session switch away and back (same tab) keeps the stored anchor.
  await page.goto(`${BASE}/p/${PROJECT_ID}/s/${SESSIONS.rich}`, { waitUntil: "load" });
  await page.waitForSelector(".timeline .msg", { timeout: 15_000 });
  await page.goto(`${BASE}/p/${PROJECT_ID}/s/${SESSIONS.many}`, { waitUntil: "load" });
  await page.waitForSelector(".timeline .msg", { timeout: 15_000 });
  await waitForAnchorRow(page, anchorBefore.id);
  const afterSwitch = await topAnchor(page);
  assert.equal(afterSwitch.id, anchorBefore.id, "session switch lost the anchored row");
  assert.ok(
    Math.abs(afterSwitch.offset - anchorBefore.offset) <= 2,
    `session switch moved the anchored row by ${Math.abs(afterSwitch.offset - anchorBefore.offset)}px`,
  );

  // Server restart + canonical replay restores identical content and anchor.
  if (SELF_BOOT) {
    const idsBefore = (await scrollState(page)).ids;
    await stopServer();
    startServer();
    await waitHealthy();
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector(".timeline .msg", { timeout: 15_000 });
    await waitForAnchorRow(page, anchorBefore.id);
    const restarted = await scrollState(page);
    assert.deepEqual(restarted.ids, idsBefore, "server restart changed visible content or order");
    assert.deepEqual(restarted.duplicateIds, [], "server restart duplicated a row");
    const afterRestart = await topAnchor(page);
    assert.equal(afterRestart.id, anchorBefore.id, "server restart lost the anchored row");
    assert.ok(
      Math.abs(afterRestart.offset - anchorBefore.offset) <= 2,
      `server restart moved the anchored row by ${Math.abs(afterRestart.offset - anchorBefore.offset)}px`,
    );
  }
  await closePage(lp);
});

// =============================================================================
// 5. Event-log purity (spec 9.1 item 8): layout interactions append nothing.
// =============================================================================

test("event purity: hover, jumps, dialog, reveal, menu, copy, and reasoning append no event", async () => {
  const eventsBefore = await fetchEvents(SESSIONS.rich);
  assert.ok(eventsBefore.length > 0, "rich session has no events to compare");

  // Desktop interactions.
  {
    const lp = await openApp({ width: 1280, height: 900, session: SESSIONS.rich, ready: ".msg-meta", clipboard: true });
    const { page } = lp;
    // Prompt hover + focus preview, then a prompt jump.
    await page.hover(".prompt-nav-item");
    await page.waitForSelector(".prompt-nav-preview", { timeout: 5000 });
    await page.locator(".prompt-nav-item").first().focus();
    await page.click(".prompt-nav-item");
    // Timeline dialog open + Escape close.
    await page.click(".timeline-open");
    await page.waitForSelector(".timeline-dialog-prompt", { timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    // Scroll away, reveal Jump to latest, activate it.
    await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>(".timeline")!;
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
      el.scrollTop = 0;
    });
    await page.waitForSelector(".timeline-reveal .jump-latest", { state: "visible", timeout: 5000 });
    await page.click(".jump-latest");
    await page.waitForTimeout(150);
    // Reasoning disclosure open + close.
    const summary = page.locator(".reasoning-toggle");
    await summary.scrollIntoViewIfNeeded();
    await summary.click();
    await summary.click();
    // Copy Markdown from the hover row.
    const firstUser = ".timeline > .msg.user";
    await page.hover(firstUser);
    await page.click(`${firstUser} button[aria-label^="Copy user message as Markdown"]`);
    await page.waitForFunction(() => {
      const text = document.querySelector(".msg-live")?.textContent || "";
      return text !== "";
    }, undefined, { timeout: 5000 });
    await closePage(lp);
  }

  // Narrow menu interactions (open, internal scroll, Escape, reopen, copy).
  {
    const lp = await openApp({ width: 390, height: 844, session: SESSIONS.rich, ready: ".msg-actions-entry" });
    const { page } = lp;
    const opener = page.locator(".timeline > .msg.user .msg-actions-entry").first();
    await opener.scrollIntoViewIfNeeded();
    const box = (await opener.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForSelector(".msg-actions-popup", { state: "visible", timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
    assert.equal(await page.evaluate(() => document.querySelector(".msg-actions-popup") === null), true,
      "Escape left the menu open");
    // The open/close cycle scrolled the port to reveal the menu; re-measure
    // the opener before the second unforced center tap.
    await opener.scrollIntoViewIfNeeded();
    const box2 = (await opener.boundingBox())!;
    await page.mouse.click(box2.x + box2.width / 2, box2.y + box2.height / 2);
    await page.waitForSelector(".msg-actions-popup", { state: "visible", timeout: 5000 });
    const mdRow = page.locator('.msg-actions-popup button[aria-label^="Copy user message as Markdown"]');
    await mdRow.scrollIntoViewIfNeeded();
    const mdBox = (await mdRow.boundingBox())!;
    await page.mouse.click(mdBox.x + mdBox.width / 2, mdBox.y + mdBox.height / 2);
    await page.waitForFunction(() => {
      const text = document.querySelector(".msg-live")?.textContent || "";
      return text !== "";
    }, undefined, { timeout: 5000 });
    await closePage(lp);
  }

  const eventsAfter = await fetchEvents(SESSIONS.rich);
  assert.deepEqual(eventsAfter, eventsBefore, "a layout interaction appended or mutated session events");
});

// =============================================================================
// 6. Repair gate (verifier finding 1 + 2): at the 200% zoom CSS viewport the
//    short-height composer bar is ONE non-overlapping sequence whose groups
//    have disjoint geometry (internal horizontal scroll keeps every control
//    reachable), and the 120px timeline floor holds with EVERY reserved
//    region mounted — prompt keyboard focus and the latest-reveal region.
// =============================================================================

test("zoom200 dynamic: disjoint composer controls, reachable strip, 120px floor with reserved regions mounted", async () => {
  const lp = await openApp({ width: 384, height: 450, session: SESSIONS.rich, ready: ".msg" });
  const { page } = lp;
  await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".timeline")!;
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForTimeout(150);

  // --- composer bar geometry -------------------------------------------------
  const measureBar = () => page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>(".composer-rail")!;
    const barRect = bar.getBoundingClientRect();
    const controls = Array.from(bar.querySelectorAll<HTMLElement>("button, select"))
      .flatMap((n) => {
        const r = n.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return [];
        return [{
          name: (n.getAttribute("aria-label") ?? n.textContent ?? n.className).trim().slice(0, 48),
          rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right },
        }];
      });
    const inter = (
      a: { top: number; bottom: number; left: number; right: number },
      b: { top: number; bottom: number; left: number; right: number },
    ) => a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left;
    const overlaps: string[] = [];
    for (let i = 0; i < controls.length; i++) {
      for (let j = i + 1; j < controls.length; j++) {
        if (inter(controls[i]!.rect, controls[j]!.rect)) overlaps.push(`${controls[i]!.name} × ${controls[j]!.name}`);
      }
    }
    const groupRect = (sel: string) => {
      const g = document.querySelector(sel)?.getBoundingClientRect();
      return g ? { top: g.top, bottom: g.bottom, left: g.left, right: g.right } : null;
    };
    const selectors = groupRect(".composer-config");
    const actions = groupRect(".composer-actions");
    // Center hits for controls whose center is inside the bar's visible clip
    // (the strip scrolls; scrolled-out controls are reached by scrolling it).
    const centerMisses: string[] = [];
    for (const c of controls) {
      const x = (c.rect.left + c.rect.right) / 2;
      const y = (c.rect.top + c.rect.bottom) / 2;
      if (x < barRect.left || x > barRect.right || y < barRect.top || y > barRect.bottom) continue;
      if (x < 0 || x > innerWidth || y < 0 || y > innerHeight) continue;
      const hit = document.elementFromPoint(x, y) as HTMLElement | null;
      const el = Array.from(bar.querySelectorAll<HTMLElement>("button, select")).find((n) =>
        (n.getAttribute("aria-label") ?? n.textContent ?? n.className).trim().slice(0, 48) === c.name);
      if (el && hit && !(el === hit || el.contains(hit) || hit.contains(el))) {
        centerMisses.push(`${c.name}: covered by ${hit.tagName}.${hit.className}`);
      }
    }
    return {
      controls: controls.length,
      overlaps,
      groupsIntersect: selectors !== null && actions !== null && inter(selectors, actions),
      centerMisses,
      scrollable: bar.scrollWidth > bar.clientWidth + 1,
      scrollLeftMax: bar.scrollWidth - bar.clientWidth,
    };
  });

  const settled = await measureBar();
  assert.ok(settled.controls >= 6, `expected the full control set, found ${settled.controls}`);
  assert.deepEqual(settled.overlaps, [], "composer controls intersect at 200%");
  assert.equal(settled.groupsIntersect, false, "config and action groups share paint area");
  assert.deepEqual(settled.centerMisses, [], "visible composer control centers are covered");

  // Every control stays reachable through the internal horizontal scroll:
  // after scrolling the strip to its end, the trailing controls (Send et al)
  // are visible and their centers hit themselves.
  if (settled.scrollable) {
    await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>(".composer-rail")!;
      bar.scrollLeft = bar.scrollWidth;
    });
    await page.waitForTimeout(100);
    const scrolled = await measureBar();
    assert.deepEqual(scrolled.overlaps, [], "composer controls intersect after strip scroll");
    assert.deepEqual(scrolled.centerMisses, [], "scrolled-in composer control centers are covered");
    const sendVisible = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>(".composer-rail")!;
      const send = bar.querySelector<HTMLElement>(".send, .stop");
      if (!send) return false;
      const r = send.getBoundingClientRect();
      const b = bar.getBoundingClientRect();
      const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      return r.left >= b.left - 1 && r.right <= b.right + 1 && (send === hit || send.contains(hit));
    });
    assert.ok(sendVisible, "Send is not reachable at the end of the strip");
    await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>(".composer-rail")!;
      bar.scrollLeft = 0;
    });
  }

  // --- dynamic 120px floor ---------------------------------------------------
  const portHeight = () => page.evaluate(() => document.querySelector<HTMLElement>(".timeline")!.clientHeight);
  assert.ok(await portHeight() >= 120, `settled port ${await portHeight()}px below 120px`);

  // Keyboard focus of a prompt chip must not starve the scrollport. The chip
  // keeps its full ordered accessible name (index, total, bounded preview);
  // the visual preview adapts to the strip presentation (§2.3) here.
  const chip = page.locator(".prompt-nav-item").first();
  await chip.focus();
  await page.waitForTimeout(150);
  assert.match(
    (await chip.getAttribute("aria-label")) ?? "",
    /^Jump to prompt 1 of 6: /,
    "chip lost its ordered accessible name at 200%",
  );
  const withFocus = await portHeight();
  assert.ok(withFocus >= 120, `prompt focus reduced the port to ${withFocus}px`);
  const previewOverlap = await page.evaluate(() => {
    const preview = document.querySelector<HTMLElement>(".prompt-nav-preview");
    if (!preview) return false;
    const r = preview.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false; // no layout consumed
    const port = document.querySelector<HTMLElement>(".timeline")!.getBoundingClientRect();
    return r.top < port.bottom && r.bottom > port.top && r.left < port.right && r.right > port.left;
  });
  assert.equal(previewOverlap, false, "prompt preview paints over the scrollport at 200%");

  // Scrolling away mounts the reserved Jump to latest region: floor holds and
  // the control is visible, named, and center-hit-testable.
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur?.(); });
  await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".timeline")!;
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    el.scrollTop = 0;
  });
  await page.waitForSelector(".timeline-reveal .jump-latest", { state: "visible", timeout: 5000 });
  const withReveal = await portHeight();
  assert.ok(withReveal >= 120, `latest reveal reduced the port to ${withReveal}px`);
  const jump = await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".jump-latest")!;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    return { name: el.textContent?.trim() ?? "", selfHit: el === hit || el.contains(hit) };
  });
  assert.equal(jump.name, "Jump to latest", "reveal control lost its visible name at 200%");
  assert.ok(jump.selfHit, "Jump to latest center is covered at 200%");

  // Every reserved region at once: reveal mounted AND a chip focused.
  await chip.focus();
  await page.waitForTimeout(150);
  const withBoth = await portHeight();
  assert.ok(withBoth >= 120, `reveal + prompt focus reduced the port to ${withBoth}px`);
  await page.screenshot({ path: join(ARTIFACTS, "layout-rich-zoom200-reveal-focus.png") });

  // Keyboard activation still arrives and keeps focus off BODY at 200%.
  await page.locator(".jump-latest").focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  const after = await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".timeline")!;
    return {
      distance: el.scrollHeight - el.scrollTop - el.clientHeight,
      activeTag: document.activeElement?.tagName ?? "NONE",
    };
  });
  assert.ok(after.distance <= 2, `Jump to latest stopped ${after.distance}px short at 200%`);
  assert.notEqual(after.activeTag, "BODY", "200% keyboard jump dropped focus to BODY");
  await closePage(lp);
});

// =============================================================================
// 7. Repair gate (verifier finding 3): a delayed canonical event load presents
//    as loading — the fresh-session hero must never flash over a populated
//    session, and the timeline appears only once replay has resolved.
// =============================================================================

test("initial replay: delayed events present as loading, never the fresh-session hero", async () => {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  contexts.push(context);
  await seedFirstRun(context);
  // Record ANY fresh-session hero appearance, however brief, from document
  // start (init scripts run before <html> exists, so the document itself is
  // observed). The registry's "Loading your projects…" hero is an HONEST
  // loading representation; the prohibited flash is the fresh-SESSION hero —
  // the start screen with the hero composer.
  await context.addInitScript(() => {
    (window as unknown as { __sawHero: boolean }).__sawHero = false;
    new MutationObserver(() => {
      const hero = document.querySelector(".hero");
      if (!hero) return;
      const freshSession = hero.closest(".stage-new") !== null;
      if (freshSession) (window as unknown as { __sawHero: boolean }).__sawHero = true;
    }).observe(document, { childList: true, subtree: true });
  });
  await context.route(`**/api/sessions/${SESSIONS.rich}/events*`, async (route) => {
    await sleep(2000);
    await route.continue();
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto(`${BASE}/p/${PROJECT_ID}/s/${SESSIONS.rich}`, { waitUntil: "load" });

  // While the canonical load is unresolved: one honest loading row, no hero,
  // no phantom timeline or composer claiming a fresh session.
  await page.waitForSelector(".session-loading", { timeout: 15_000 });
  const during = await page.evaluate(() => ({
    loadingRole: document.querySelector(".session-loading")?.getAttribute("role") ?? "",
    hero: document.querySelector(".hero") !== null,
    msgs: document.querySelectorAll(".timeline .msg").length,
  }));
  assert.equal(during.loadingRole, "status", "loading row is not a status region");
  assert.equal(during.hero, false, "fresh-session hero rendered during replay");
  assert.equal(during.msgs, 0, "phantom rows rendered before replay resolved");

  // After replay resolves: the full timeline, loading gone, hero never seen.
  await page.waitForFunction(
    () => document.querySelectorAll(".timeline .msg").length >= 12,
    undefined, { timeout: 20_000 },
  );
  const after = await page.evaluate(() => ({
    sawHero: (window as unknown as { __sawHero: boolean }).__sawHero,
    loadingGone: document.querySelector(".session-loading") === null,
    utility: document.querySelector(".timeline-utility") !== null,
  }));
  assert.equal(after.sawHero, false, "fresh-session hero flashed at some point during replay");
  assert.ok(after.loadingGone, "loading row persisted after replay resolved");
  assert.ok(after.utility, "utilities missing after replay resolved");
  assert.deepEqual(errors, [], `uncaught page errors: ${errors.join(" | ")}`);
  await context.close();
  const i = contexts.indexOf(context);
  if (i >= 0) contexts.splice(i, 1);
});

// =============================================================================
// 8. Repair gate (verifier finding 4): reveal-control unmount hands focus to
//    the named timeline region; outside-press menu close restores the opener
//    while a press on another interactive control keeps its own focus.
// =============================================================================

test("reveal focus: final Show earlier hands focus to the timeline region", async () => {
  const totalRows = MANY_TURNS * 2;
  const expectRegionFocus = async (page: Page, label: string) => {
    const state = await page.evaluate(() => ({
      barGone: document.querySelector(".timeline-earlier") === null,
      activeTag: document.activeElement?.tagName ?? "NONE",
      activeName: document.activeElement?.getAttribute?.("aria-label") ?? "",
      activeIsRegion: document.activeElement?.classList.contains("timeline") ?? false,
      duplicates: (() => {
        const ids = Array.from(document.querySelectorAll<HTMLElement>(".timeline [data-msg-id]"))
          .map((n) => n.dataset.msgId ?? "");
        return ids.filter((id, i) => ids.indexOf(id) !== i);
      })(),
    }));
    assert.ok(state.barGone, `${label}: reveal bar persisted`);
    assert.notEqual(state.activeTag, "BODY", `${label}: focus dropped to BODY`);
    assert.ok(
      state.activeIsRegion && state.activeName === "Conversation timeline",
      `${label}: focus landed on ${state.activeTag} "${state.activeName}" instead of the named region`,
    );
    assert.deepEqual(state.duplicates, [], `${label}: reveal duplicated a row`);
  };

  const lp = await openApp({ width: 1280, height: 900, session: SESSIONS.many, ready: ".timeline-earlier" });
  const { page } = lp;
  await page.locator(".timeline-earlier button").first().focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    (n: number) => document.querySelectorAll(".timeline > .msg").length === n,
    totalRows, { timeout: 10_000 },
  );
  await expectRegionFocus(page, "final Show earlier");
  await closePage(lp);
});

test("narrow action menu: outside press restores the opener; interactive targets keep their own focus", async () => {
  const lp = await openApp({ width: 390, height: 844, session: SESSIONS.rich, ready: ".msg-actions-entry" });
  const { page } = lp;
  const opener = page.locator(".timeline > .msg.user .msg-actions-entry").first();

  const openMenu = async () => {
    await opener.scrollIntoViewIfNeeded();
    const box = (await opener.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForSelector(".msg-actions-popup", { state: "visible", timeout: 5000 });
    await page.waitForTimeout(150);
  };

  // Outside press on inert transcript content: the menu closes and the OPENER
  // regains focus — matching Escape and action activation.
  await openMenu();
  const bubble = (await page.locator(".timeline > .msg.user .bubble").first().boundingBox())!;
  await page.mouse.click(bubble.x + 8, bubble.y + 8);
  await page.waitForFunction(() => document.querySelector(".msg-actions-popup") === null, undefined, { timeout: 5000 });
  await page.waitForTimeout(250); // the restore runs after the press's default focus handling
  const restored = await page.evaluate(() => ({
    tag: document.activeElement?.tagName ?? "NONE",
    name: document.activeElement?.getAttribute?.("aria-label") ?? "",
    isEntry: document.activeElement?.classList.contains("msg-actions-entry") ?? false,
  }));
  assert.ok(
    restored.isEntry && /^Actions for user message sent /.test(restored.name),
    `outside press left focus on ${restored.tag} "${restored.name}" instead of the opener`,
  );

  // A press on another interactive control (the composer textarea) closes the
  // menu and KEEPS that control's own focus — no steal, no composer trap.
  await openMenu();
  await page.click(".composer-input textarea");
  await page.waitForFunction(() => document.querySelector(".msg-actions-popup") === null, undefined, { timeout: 5000 });
  await page.waitForTimeout(250);
  const kept = await page.evaluate(() => document.activeElement?.tagName ?? "NONE");
  assert.equal(kept, "TEXTAREA", "outside press on the composer stole its focus back to the opener");
  await closePage(lp);
});
