// A new chat with a person on the phone: the hero screen ("Chat with …"), the
// REAL Composer with its To line, and the iOS keyboard opening and closing,
// every frame scrubbed. The To line's 100% flex basis was the engaged card's
// height (the card is a column), so the morph grew the card frame after frame
// past the top of the screen with the editor under the keyboard (device report
// 2026-12-03); the To line also blinked out on the first frame, and the
// greeting jumped from the middle of the screen to the top. Now the card grows
// to its rows, the To line stays where it was, and the greeting glides with
// the keyboard both ways.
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
const KEYBOARD = 336;
const HEIGHT = 844;
const SRC = fileURLToPath(new URL("../src/", import.meta.url));

let browser: Browser | null = null;
let page: Page | null = null;
let html = "";

before(async () => {
  if (!CHROME) return;
  browser = await chromium.launch({ executablePath: CHROME, headless: true });
  page = await browser.newPage({ viewport: { width: 390, height: HEIGHT }, isMobile: true, hasTouch: true });
  html = await fixture();
});

after(async () => {
  await browser?.close();
});

async function fixture(): Promise<string> {
  const css = (await build({
    ...browserBuildOptions,
    entryPoints: [fileURLToPath(new URL("../src/main.tsx", import.meta.url))],
    outdir: "/tmp/opencode/composer-people-draft-keyboard-build",
    write: false, sourcemap: false, minify: false, logLevel: "silent",
    plugins: [hostCssPlugin],
  })).outputFiles.find((file) => file.path.endsWith("/main.css"))!.text;
  // The unsent chat is addressed to one person of the Space (team.ts reads the
  // Space's members and the accounts); no session exists yet.
  const entry = `
    import { createElement } from "react";
    import { createRoot } from "react-dom/client";
    import Composer from "./components/Composer.tsx";
    import { api } from "@polyth/session/web-api";
    import { activateProject, applyProjectUpsert, setModels, startNewSession } from "./store.ts";
    import { setNativeKeyboardInset, startMobileViewport } from "./mobileViewport.ts";
    import { refreshTeam, setNewChatPeople } from "./team.ts";
    api.listWorktrees = async () => [{ path: "/repo", branch: "master", head: "0000000", isMain: true }];
    api.gitBranches = async () => ({ current: "master", branches: [{ name: "master", current: true }] });
    api.spaces = async () => ({ spaces: [{ id: "space", name: "Home", role: "owner" }], activeSpaceId: "space", joined: [] });
    api.spaceMembers = async () => [
      { userId: "me", role: "owner", name: "Me" },
      { userId: "olena", role: "member", name: "Olena Petrenko" },
    ];
    applyProjectUpsert({ id: "polyth", path: "/projects/polyth", name: "Polyth", createdAt: 0, defaults: { isolation: "workspace" } });
    activateProject("polyth");
    setModels([{ providerID: "anthropic", modelID: "opus", name: "Opus 5.5", connected: true }]);
    startNewSession("polyth", { draft: "" });
    window.__viewport = { setNativeKeyboardInset, startMobileViewport };
    window.__ready = refreshTeam(true).then(() => setNewChatPeople(["olena"]));
    createRoot(document.querySelector(".hero-dock")).render(createElement(Composer));
  `;
  const js = (await build({
    ...browserBuildOptions,
    stdin: { contents: entry, resolveDir: SRC, loader: "tsx", sourcefile: "composer-people-draft-entry.tsx" },
    format: "iife", splitting: false, external: [], outdir: "/tmp/opencode/composer-people-draft-keyboard-js",
    write: false, sourcemap: false, minify: true, logLevel: "silent",
  })).outputFiles.find((file) => file.path.endsWith(".js"))!.text;
  const accounts = JSON.stringify({ currentAccountId: "me", accounts: [{ id: "me", name: "Me" }, { id: "olena", name: "Olena Petrenko" }] });
  return `<!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <style>${css}</style>
    <style>#keyboard { position: fixed; inset: auto 0 0; height: ${KEYBOARD}px; transform: translate3d(0, 100%, 0);
        transition: transform 250ms cubic-bezier(0.38, 0.7, 0.125, 1); }</style>
    <script>
      window.fetch = async (url) => String(url).includes("/api/auth/accounts")
        ? new Response(${JSON.stringify(accounts)}, { status: 200, headers: { "content-type": "application/json" } })
        : new Response("{}", { status: 404 });
      // The 700 ms landing fallback must not commit while frames are scrubbed.
      const setTimeoutNow = window.setTimeout.bind(window);
      window.__held = [];
      window.setTimeout = (callback, ms, ...args) => {
        if (window.__hold && ms >= 300) { window.__held.push(() => callback(...args)); return -1; }
        return setTimeoutNow(callback, ms, ...args);
      };
      window.__release = () => { window.__hold = false; for (const run of window.__held.splice(0)) run(); };
    </script></head>
    <body><div id="root"><div class="app mode-chat view-session"><div class="stage stage-new"><div class="hero">
      <div class="hero-body"><div class="hero-stage"><h2>Chat with Olena</h2><p class="team-hero-note">Only the two of you see this chat.</p></div></div>
      <div class="hero-dock"></div>
    </div></div></div></div><div id="keyboard"></div>
    <script>${js.replaceAll("</script", "<\\/script")}</script></body></html>`;
}

type Probe = {
  __ready: Promise<void>;
  __viewport: { setNativeKeyboardInset(height: number, options?: { followKeyboard?: boolean }): void; startMobileViewport(options?: { nativeFrame?: boolean }): void };
  __hold: boolean;
  __release(): void;
  __scrub: Animation[];
  __growth: number[][];
};

type Sample = {
  state: string;
  top: number; bottom: number; height: number; keyboard: number;
  /** The To line: its label from the card's top-left corner, its height, how visible it is. */
  to: { x: number; y: number; height: number; opacity: number } | null;
  /** The greeting's top. */
  greeting: number;
};

const sample = (target: Page) => target.evaluate((): Sample => {
  const round = (value: number) => Math.round(value * 10) / 10;
  const composer = document.querySelector(".composer")!;
  const card = document.querySelector(".composer-card")!.getBoundingClientRect();
  const line = document.querySelector<HTMLElement>(".composer-card .team-to");
  const label = line?.querySelector(".team-to-label")?.getBoundingClientRect();
  return {
    state: composer.classList.contains("composer-collapsed") ? "row" : composer.classList.contains("composer-expanded") ? "card" : "?",
    top: round(card.top),
    bottom: round(card.bottom),
    height: round(card.height),
    keyboard: round(document.getElementById("keyboard")!.getBoundingClientRect().top),
    to: line && label
      ? { x: round(label.left - card.left), y: round(label.top - card.top), height: round(line.getBoundingClientRect().height), opacity: Number(getComputedStyle(line).opacity) }
      : null,
    greeting: round(document.querySelector(".hero-stage h2")!.getBoundingClientRect().top),
  };
});

/** Pause every running animation on one clock and step it through the slide
 *  (composerKeyboardMorphRide.test.ts: finished ones are left alone, and the
 *  scrubbed set is finished after). */
async function scrub(target: Page): Promise<Sample[]> {
  await target.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await target.evaluate(() => {
    const probe = window as unknown as Probe;
    probe.__scrub = document.getAnimations().filter((animation) => animation.playState !== "finished");
    for (const animation of probe.__scrub) animation.pause();
  });
  const steps: Sample[] = [];
  for (let time = 0; time <= 250; time += 25) {
    await target.evaluate((time) => {
      for (const animation of (window as unknown as Probe).__scrub) animation.currentTime = time;
    }, time);
    steps.push(await sample(target));
  }
  await target.evaluate(() => {
    for (const animation of new Set([...(window as unknown as Probe).__scrub, ...document.getAnimations()])) {
      if (animation.playState !== "idle") animation.finish();
    }
  });
  return steps;
}

/** The greeting travels from `from` to `to` — never away, never more than 40%
 *  of the way in one 25ms step (it used to cover all of it on frame 0). */
function assertGlides(steps: Sample[], from: number, to: number, what: string) {
  const total = Math.abs(to - from);
  assert.ok(total > 100, `the greeting has somewhere to go ${what} (${from} → ${to})`);
  assert.ok(Math.abs(steps[0]!.greeting - from) <= 1, `the greeting starts where it was ${what} (${from} vs ${steps[0]!.greeting})`);
  assert.ok(Math.abs(steps.at(-1)!.greeting - to) <= 1, `and ends where it settles ${what} (${to} vs ${steps.at(-1)!.greeting})`);
  for (const [index, step] of steps.entries()) {
    if (!index) continue;
    const previous = steps[index - 1]!.greeting;
    assert.ok(Math.abs(step.greeting - to) <= Math.abs(previous - to) + 0.5, `the greeting travels ${what}, never away (step ${index})`);
    assert.ok(Math.abs(step.greeting - previous) <= total * 0.4 + 1,
      `the greeting never jumps ${what} (step ${index}: ${Math.abs(step.greeting - previous).toFixed(1)} of ${total.toFixed(1)}px)`);
  }
}

test("a new chat with a person engages its card on the keyboard without growing past the screen", { skip: !CHROME }, async () => {
  await peopleDraftPath("people-draft-keyboard", false);
});

test("on the native app's dynamic frame the same path, and the WebView growing back moves nothing", { skip: !CHROME }, async () => {
  await peopleDraftPath("people-draft-keyboard-dynamic", true);
});

async function peopleDraftPath(host: string, nativeFrame: boolean): Promise<void> {
  assert.ok(page);
  await page.setViewportSize({ width: 390, height: HEIGHT });
  await page.route(`http://${host}.test/**`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`http://${host}.test/`);
  await page.evaluate(() => (window as unknown as Probe).__ready);
  await page.evaluate((nativeFrame) => (window as unknown as Probe).__viewport.startMobileViewport({ nativeFrame }), nativeFrame);
  await page.waitForTimeout(300);
  await page.evaluate(() => { for (const animation of document.getAnimations()) animation.finish(); });

  const rest = await sample(page);
  assert.equal(rest.state, "row", "a fresh phone composer rests as one row");
  assert.ok(rest.to && rest.to.opacity === 1, "the resting row shows who the chat is for");
  assert.ok(HEIGHT - rest.bottom <= 12, `the composer sits at the bottom of the screen (${rest.bottom})`);

  // A tap: the editor takes focus and keyboardWillShow follows at once.
  await page.evaluate((KEYBOARD) => {
    const probe = window as unknown as Probe;
    probe.__hold = true;
    document.querySelector<HTMLTextAreaElement>(".composer textarea")!.focus();
    document.getElementById("keyboard")!.style.transform = "translate3d(0, 0, 0)";
    probe.__viewport.setNativeKeyboardInset(KEYBOARD, { followKeyboard: true });
  }, KEYBOARD);
  const opening = await scrub(page);
  const engaged = opening.at(-1)!;
  assert.ok(engaged.height >= rest.height + 20 && engaged.height <= rest.height + 80,
    `the card settles at its rows (${rest.height} → ${engaged.height}px)`);
  for (const [index, step] of opening.entries()) {
    assert.equal(step.state, "card", `the row engages at once (step ${index})`);
    assert.ok(step.top >= 0, `at ${index * 25}ms the card stays on the screen (top ${step.top})`);
    assert.ok(step.height <= engaged.height + 0.5, `at ${index * 25}ms the card is never taller than it settles (${step.height} > ${engaged.height})`);
    if (index) assert.ok(step.height >= opening[index - 1]!.height - 0.5, `the card only grows (step ${index})`);
    const gap = step.keyboard - step.bottom;
    assert.ok(gap >= 0 && gap <= 12, `at ${index * 25}ms the card rides just above the keyboard (gap ${gap}px)`);
    // The To line is on screen in both states: it neither blinks nor moves.
    assert.ok(step.to, `the To line is laid out (step ${index})`);
    assert.equal(step.to.opacity, 1, `at ${index * 25}ms the To line stays visible`);
    assert.equal(step.to.height, rest.to!.height, `at ${index * 25}ms the To line keeps its height`);
    assert.ok(Math.abs(step.to.x - rest.to!.x) <= 0.5 && Math.abs(step.to.y - rest.to!.y) <= 1.5,
      `at ${index * 25}ms the To line keeps its place in the card (${step.to.x},${step.to.y} vs ${rest.to!.x},${rest.to!.y})`);
  }
  assertGlides(opening, rest.greeting, engaged.greeting, "up");

  // The WebView takes the keyboard's size after the slide.
  await page.evaluate(() => { document.getElementById("keyboard")!.style.display = "none"; });
  await page.setViewportSize({ width: 390, height: HEIGHT - KEYBOARD });
  await page.waitForTimeout(300);
  await page.evaluate(() => (window as unknown as Probe).__release());
  await page.waitForTimeout(100);
  const landed = await sample(page);
  assert.ok(Math.abs(landed.bottom - engaged.bottom) <= 1 && Math.abs(landed.greeting - engaged.greeting) <= 1,
    `the landing moves nothing (${engaged.bottom}/${engaged.greeting} → ${landed.bottom}/${landed.greeting})`);

  // A tap on the screen rests the composer, the editor blurs and
  // keyboardWillHide follows; a dynamic frame grows back only after the slide.
  await page.evaluate(() => {
    const probe = window as unknown as Probe;
    probe.__hold = true;
    const keyboard = document.getElementById("keyboard")!;
    keyboard.style.transition = "none";
    keyboard.style.display = "";
    keyboard.style.transform = "translate3d(0, 0, 0)";
    keyboard.getBoundingClientRect();
    keyboard.style.transition = "";
    document.querySelector(".hero-body")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    (document.activeElement as HTMLElement | null)?.blur();
    keyboard.style.transform = "translate3d(0, 100%, 0)";
    probe.__viewport.setNativeKeyboardInset(0, { followKeyboard: true });
  });
  if (!nativeFrame) await page.setViewportSize({ width: 390, height: HEIGHT });
  // The last step is the morph's paused end, which no longer holds the card.
  const closing = (await scrub(page)).slice(0, -1);
  assertGlides(closing, engaged.greeting, rest.greeting, "down");
  for (const [index, step] of closing.entries()) {
    assert.ok(step.to && step.to.opacity === 1, `closing, the To line stays visible (step ${index})`);
  }
  if (nativeFrame) {
    await page.evaluate(() => {
      const frames: number[][] = [];
      const record = () => {
        frames.push([
          document.querySelector(".hero-stage h2")!.getBoundingClientRect().top,
          document.querySelector(".composer-card")!.getBoundingClientRect().bottom,
        ]);
        if (frames.length < 8) requestAnimationFrame(record);
      };
      window.addEventListener("resize", record, { once: true });
      (window as unknown as Probe).__growth = frames;
    });
    await page.setViewportSize({ width: 390, height: HEIGHT });
    await page.waitForTimeout(300);
    const growth = await page.evaluate(() => (window as unknown as Probe).__growth);
    assert.ok(growth.length >= 6, `the growth was sampled (${growth.length} frames)`);
    for (const [index, [greeting, bottom]] of growth.entries()) {
      assert.ok(Math.abs(greeting! - rest.greeting) <= 1 && Math.abs(bottom! - rest.bottom) <= 1,
        `growth frame ${index} keeps the greeting and the card where they rest (${greeting}/${bottom} vs ${rest.greeting}/${rest.bottom})`);
    }
  }
  await page.evaluate(() => (window as unknown as Probe).__release());
  await page.waitForTimeout(300);
  await page.evaluate(() => { for (const animation of document.getAnimations()) animation.finish(); });
  const rested = await sample(page);
  assert.equal(rested.state, "row");
  assert.ok(Math.abs(rested.height - rest.height) <= 1 && Math.abs(rested.bottom - rest.bottom) <= 1,
    `the row is back where it rested (${rest.bottom}/${rest.height} → ${rested.bottom}/${rested.height})`);
  assert.ok(Math.abs(rested.greeting - rest.greeting) <= 1, `and so is the greeting (${rest.greeting} → ${rested.greeting})`);
}
