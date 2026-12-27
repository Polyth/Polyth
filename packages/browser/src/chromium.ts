// Chromium driver on playwright-core. Requires an already-installed Chromium
// executable (POLYTH_CHROMIUM_PATH or a well-known path); never downloads a
// browser. Isolated context: no downloads, popups, permissions, or storage
// reuse. Navigation hops run through the manager's policy guard via routing.
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import type { BrowserTarget, JsonObject } from "@polyth/contracts";
import type { BrowserDriver, DriverFrame, DriverNav, DriverPage, DriverPageEvent } from "./driver.ts";
import { isInternalBrowserUrl } from "./policy.ts";
import { accessibilityOutline } from "./axOutline.ts";
import { coveredBy, CoveredError, describeHit, pageRectHit } from "./pageProbe.ts";
import { runPageScript, type DevToolsSend } from "./pageScript.ts";
import { redactUrl } from "./redact.ts";

// The locator is the kernel's, shared with layout tests of other packages;
// this package adds playwright-core's own Chrome as the last candidate.
import { findChromiumExecutable as locateChromium } from "@polyth/kernel/chromium-executable";

export { CHROMIUM_CANDIDATE_PATHS } from "@polyth/kernel/chromium-executable";

/** playwright-core's bundled Chrome, when that file is already on disk. */
export const playwrightBundledChromium = async (): Promise<string | undefined> =>
  (await import("playwright-core")).chromium.executablePath();

/** Configured or well-known Chromium executable, or null (fallback mode).
 *  Never downloads a browser. See `@polyth/kernel/chromium-executable`. */
export const findChromiumExecutable = (env: NodeJS.ProcessEnv = process.env): Promise<string | null> =>
  locateChromium(env, playwrightBundledChromium);

/** Under the service's own action limit, so a click that is refused still says
 *  why instead of ending as a bare timeout. */
const CLICK_TIMEOUT_MS = 18_000;

/** Tallest full-page picture, in CSS px: models refuse or shrink larger ones. */
const MAX_FULL_PAGE_HEIGHT = 8_000;

export interface ChromiumDriverOptions {
  clickTimeoutMs?: number;
  /** Finds the browser again when it is gone from `executablePath`: an update
   *  or a cache cleanup may move it while this server runs. */
  locate?: () => Promise<string | null>;
}

export function createChromiumDriver(executablePath: string, driverOptions: ChromiumDriverOptions = {}): BrowserDriver {
  const clickTimeoutMs = driverOptions.clickTimeoutMs ?? CLICK_TIMEOUT_MS;
  let path = executablePath;
  // Lazy import: the package loads and typechecks even where playwright-core
  // is pruned; the driver is only constructed when an executable exists.
  let browserP: Promise<import("playwright-core").Browser> | null = null;
  const launch = async (): Promise<import("playwright-core").Browser> => {
    if (!browserP) {
      const pending = import("playwright-core").then(async (pw) => {
        const start = (): Promise<import("playwright-core").Browser> => pw.chromium.launch({
          executablePath: path,
          headless: true,
          args: ["--disable-extensions", "--disable-background-networking", "--no-default-browser-check"],
        });
        if (!driverOptions.locate || await access(path, constants.X_OK).then(() => true, () => false)) return start();
        const found = await driverOptions.locate().catch(() => null);
        if (!found) {
          throw Object.assign(new Error(
            `Polyth's browser engine is gone from ${path} and no other one was found on this machine. `
            + "Install Chromium or set POLYTH_CHROMIUM_PATH, then try again.",
          ), { code: "unavailable" });
        }
        path = found;
        return start();
      });
      browserP = pending;
      // A rejected launch must not poison every later open attempt. Likewise,
      // a disconnected Chromium process is no longer an owned live authority
      // and the next open must launch a replacement process.
      void pending.then((browser) => {
        browser.on("disconnected", () => {
          if (browserP === pending) browserP = null;
        });
      }, () => {
        if (browserP === pending) browserP = null;
      });
    }
    return browserP;
  };

  return {
    engine: "chromium",
    async close() {
      const active = browserP;
      browserP = null;
      if (active) {
        try { await (await active).close(); } catch { /* already gone */ }
      }
    },
    async open(opts) {
      const browser = await launch();
      const context = await browser.newContext({
        viewport: { width: opts.width, height: opts.height },
        deviceScaleFactor: opts.deviceScaleFactor,
        colorScheme: opts.colorScheme,
        acceptDownloads: false,
        javaScriptEnabled: true,
        serviceWorkers: "block",
      });
      // Popups (target=_blank) navigate the main tab instead of opening a second
      // window. The "page" event also fires for the initial page while
      // newPage() is still pending, so compare against a ref set once it resolves.
      let mainPage: import("playwright-core").Page | null = null;
      let refreshTitle = async (): Promise<void> => {};
      context.on("page", (extra) => {
        if (!mainPage || extra === mainPage) return;
        void (async () => {
          let target = extra.url();
          try {
            await extra.waitForURL((u) => u.toString() !== "about:blank", { timeout: 5000 });
            target = extra.url();
          } catch { /* timed out or navigated away */ }
          try { await extra.close(); } catch { /* already gone */ }
          if (target.startsWith("http://") || target.startsWith("https://")) {
            try {
              await mainPage!.goto(target, { waitUntil: "domcontentloaded" });
              await refreshTitle();
            } catch { /* policy or load failure */ }
          }
        })();
      });
      const page = await context.newPage();
      mainPage = page;
      const listeners = new Set<(ev: DriverPageEvent) => void>();
      const frameCbs = new Set<(frame: DriverFrame) => void>();
      let screencastOn = false;
      let cdp: import("playwright-core").CDPSession | null = null;
      let blockedNavigation: Error | null = null;

      // Playwright's route.continue() follows subresource redirects without
      // re-entering the route handler. CDP Fetch response-stage interception
      // is the only reliable place to validate the Location before Chromium
      // opens the next hop.
      const installHopGuard = async (): Promise<void> => {
        try {
          const session = await context.newCDPSession(page);
          let mainFrameId: string | undefined;
          try {
            await session.send("Page.enable");
            const tree = await session.send("Page.getFrameTree") as { frameTree: { frame: { id: string } } };
            mainFrameId = tree.frameTree.frame.id;
          } catch { /* page may already be closing */ }
          session.on("Page.frameNavigated", (event: { frame: { id: string; parentId?: string } }) => {
            if (!event.frame.parentId) mainFrameId = event.frame.id;
          });
          session.on("Fetch.requestPaused", (event: {
            requestId: string;
            request: { url: string };
            resourceType?: string;
            frameId?: string;
            responseStatusCode?: number;
            responseHeaders?: Array<{ name: string; value: string }>;
          }) => {
            void (async () => {
              const status = event.responseStatusCode;
              if (!(status && status >= 300 && status < 400)) {
                await session.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => {});
                return;
              }
              const location = event.responseHeaders?.find((header) => header.name.toLowerCase() === "location")?.value;
              if (!location) {
                await session.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => {});
                return;
              }
              let next: string;
              try { next = new URL(location, event.request.url).href; } catch {
                await session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => {});
                return;
              }
              const topLevel = event.resourceType === "Document"
                && Boolean(event.frameId && mainFrameId && event.frameId === mainFrameId);
              try {
                if (next.startsWith("http://") || next.startsWith("https://")) {
                  if (topLevel) await opts.guardNavigation(next);
                  else if (opts.guardNetworkEgress) await opts.guardNetworkEgress(next);
                  else throw new Error("network egress guard unavailable");
                } else if (!isInternalBrowserUrl(next)) {
                  throw new Error(`scheme ${new URL(next).protocol} is not allowed`);
                }
                await session.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => {});
              } catch (error) {
                if (topLevel) blockedNavigation = error as Error;
                emit({ kind: topLevel ? "navigation" : "network", url: redactUrl(next), message: `blocked: ${String((error as Error).message ?? error)}` });
                await session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => {});
              }
            })();
          });
          await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] });
          page.on("close", () => { void session.detach().catch(() => {}); });
        } catch (error) {
          // Without response-stage interception, Playwright's route.continue
          // can follow a redirect without re-entering the route handler. A
          // controlled context must refuse to start rather than run with that
          // redirect gap.
          throw error;
        }
      };
      try {
        await installHopGuard();
      } catch (error) {
        await context.close().catch(() => {});
        throw error;
      }
      const emit = (ev: DriverPageEvent) => { for (const l of [...listeners]) l(ev); };

      // Policy on every HTTP hop in every page, including redirects, nested
      // frames and popups. A context route is required here; a page route
      // would leave popup and iframe requests outside the controlled boundary.
      await context.route("**/*", async (route) => {
        const req = route.request();
        const networkUrl = /^https?:\/\//i.test(req.url());
        if (!networkUrl) {
          await route.continue();
          return;
        }
        let topLevel = false;
        if (req.isNavigationRequest()) {
          try {
            const frame = req.frame();
            topLevel = !frame || frame.parentFrame() === null;
          } catch { topLevel = true; }
        }
        try {
          let requestPage: import("playwright-core").Page | null = null;
          try { requestPage = req.frame()?.page() ?? null; } catch { /* unattached popup */ }
          // The response-stage hop guard is attached to the resident page.
          // Popup documents are closed after discovery, so deny their nested
          // requests before route.continue() could follow an unguarded
          // redirect in that short window.
          if (!topLevel && requestPage && requestPage !== page) {
            throw new Error("popup subresources are blocked in the controlled browser");
          }
          if (topLevel && (() => {
            try { return req.frame()?.page() !== page; } catch { return true; }
          })()) {
            await opts.guardNavigation(req.url());
            // Fetch one hop so Chromium cannot follow a redirect before the
            // next destination has passed the same top-level policy guard.
            const response = await route.fetch({ maxRedirects: 0, timeout: 10_000 });
            const location = response.headers()["location"];
            if (location) {
              const next = new URL(location, req.url()).href;
              await opts.guardNavigation(next);
            }
            await route.fulfill({ response });
          } else if (topLevel) {
            await opts.guardNavigation(req.url());
            await route.continue();
          } else {
            if (!opts.guardNetworkEgress) throw new Error("network egress guard unavailable");
            await opts.guardNetworkEgress(req.url());
            await route.continue();
          }
        } catch (err) {
          if (topLevel) blockedNavigation = err as Error;
          emit({ kind: topLevel ? "navigation" : "network", url: redactUrl(req.url()), message: `blocked: ${String((err as Error).message)}` });
          await route.abort("blockedbyclient");
        }
      });
      if (typeof context.routeWebSocket !== "function") {
        await context.close().catch(() => {});
        throw new Error("WebSocket interception unavailable in controlled browser");
      }
      await context.routeWebSocket("**/*", async (webSocket) => {
          try {
            const raw = new URL(webSocket.url());
            if (raw.protocol === "ws:") raw.protocol = "http:";
            else if (raw.protocol === "wss:") raw.protocol = "https:";
            else throw new Error(`scheme ${raw.protocol} is not allowed`);
            if (!opts.guardNetworkEgress) throw new Error("network egress guard unavailable");
            await opts.guardNetworkEgress(raw.href);
            webSocket.connectToServer();
          } catch (error) {
            emit({ kind: "network", url: redactUrl(webSocket.url()), message: `blocked: ${String((error as Error).message)}` });
            await webSocket.close({ code: 1008, reason: "blocked by browser policy" }).catch(() => {});
          }
      });
      page.on("console", (msg) => emit({ kind: "console", level: msg.type(), message: msg.text() }));
      page.on("pageerror", (e) => emit({ kind: "console", level: "error", message: String(e) }));
      page.on("download", (dl) => {
        emit({ kind: "download-blocked", url: redactUrl(dl.url()), message: "downloads are blocked" });
        void dl.cancel().catch(() => {});
      });
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) emit({ kind: "navigation", url: redactUrl(frame.url()) });
      });
      page.on("crash", () => emit({ kind: "crash", message: "page crashed" }));

      const nav = (): DriverNav => ({ url: page.url(), title: lastTitle });
      let lastTitle = "";
      refreshTitle = async (): Promise<void> => {
        try { lastTitle = await page.title(); } catch { /* navigating */ }
      };

      const isContextClosed = (error: unknown): boolean => {
        const msg = String(error ?? "").toLowerCase();
        return msg.includes("closed") || msg.includes("target page") || msg.includes("context");
      };

      const wrapContextError = (error: unknown): Error => {
        if (!(error instanceof CoveredError) && isContextClosed(error)) {
          return Object.assign(new Error("browser context has closed"), { code: "context-closed" });
        }
        return error as Error;
      };

      const locate = (target: BrowserTarget) => {
        if ("selector" in target) return page.locator(target.selector).first();
        if ("text" in target) {
          return page.getByText(target.text, {
            ...(target.exact !== undefined ? { exact: target.exact } : {}),
          }).first();
        }
        if ("role" in target) {
          return page.getByRole(target.role as Parameters<typeof page.getByRole>[0], {
            ...(target.name !== undefined ? { name: target.name } : {}),
            ...(target.exact !== undefined ? { exact: target.exact } : {}),
          }).first();
        }
        return null;
      };

      // Not Playwright's ariaSnapshot: it prints what fields hold, passwords too.
      const outline = async (root: ReturnType<typeof page.locator> | null, text: string, maxChars?: number): Promise<string> => {
        const session = await context.newCDPSession(page);
        const key = "__polythOutlineRoot";
        try {
          let rootObjectId: string | undefined;
          if (root) {
            // The one way from a Playwright locator to a DevTools object.
            await root.evaluate((node, name) => { (globalThis as Record<string, unknown>)[name] = node; }, key, { timeout: 2_000 });
            const held = await session.send("Runtime.evaluate", {
              expression: `(() => { const node = globalThis.${key}; delete globalThis.${key}; return node; })()`, objectGroup: "polyth-outline",
            });
            rootObjectId = held.result.objectId;
            if (!rootObjectId) return "";
          }
          return await accessibilityOutline(session.send.bind(session) as Parameters<typeof accessibilityOutline>[0], {
            ...(rootObjectId ? { rootObjectId } : {}),
            text, pageUrl: page.url(), objectGroup: "polyth-outline", ...(maxChars ? { maxChars } : {}),
          });
        } finally {
          // Ends the session's object group with it.
          await session.detach().catch(() => {});
        }
      };

      const driverPage: DriverPage = {
        async goto(url) {
          blockedNavigation = null;
          try {
            await page.goto(url, { waitUntil: "domcontentloaded" });
          } catch (error) {
            if (blockedNavigation) throw blockedNavigation;
            throw wrapContextError(error);
          }
          if (blockedNavigation) {
            const failure = blockedNavigation;
            blockedNavigation = null;
            throw failure;
          }
          await refreshTitle();
          return nav();
        },
        async back() {
          try {
            await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => null);
            await refreshTitle();
            return nav();
          } catch (error) {
            throw wrapContextError(error);
          }
        },
        async forward() {
          try {
            await page.goForward({ waitUntil: "domcontentloaded" }).catch(() => null);
            await refreshTitle();
            return nav();
          } catch (error) {
            throw wrapContextError(error);
          }
        },
        async reload() {
          try {
            await page.reload({ waitUntil: "domcontentloaded" });
            await refreshTitle();
            return nav();
          } catch (error) {
            throw wrapContextError(error);
          }
        },
        async stop() {
          // CDP "Page.stopLoading" equivalent: best effort via escape key nav abort
          await page.evaluate(() => window.stop()).catch(() => {});
        },
        async click(target) {
          try {
            const loc = locate(target);
            if (loc) {
              await loc.click({ timeout: clickTimeoutMs }).catch(async (error: unknown) => {
                // Playwright names the covering tag deep in a log that also
                // quotes field values; say it first, and say only that.
                if (!/intercepts pointer events/.test(String(error))) throw error;
                const box = await loc.evaluate(pageRectHit, undefined, { timeout: 1_000 }).catch(() => null);
                if (!box?.cover) throw error;
                throw new CoveredError(`Timeout ${clickTimeoutMs}ms exceeded: ${coveredBy(box)}`);
              });
            }
            else if ("point" in target) { await page.mouse.click(target.point.x, target.point.y); }
            await refreshTitle();
            return await page.evaluate(describeHit, { focusedOnly: true }) as JsonObject;
          } catch (error) {
            throw wrapContextError(error);
          }
        },
        async point(point) {
          return await page.evaluate(describeHit, { x: point.x, y: point.y }) as JsonObject;
        },
        async type(target, text, submit) {
          try {
            const loc = locate(target);
            if (loc) {
              await loc.fill(text);
              if (submit) await loc.press("Enter");
            } else if ("point" in target) {
              await page.mouse.click(target.point.x, target.point.y);
              await page.keyboard.type(text);
              if (submit) await page.keyboard.press("Enter");
            }
            await refreshTitle();
          } catch (error) {
            throw wrapContextError(error);
          }
        },
        async insertText(text) {
          try {
            if (text) await page.keyboard.insertText(text);
          } catch (error) {
            throw wrapContextError(error);
          }
        },
        async press(key) {
          try {
            await page.keyboard.press(key);
            return await page.evaluate(describeHit, { focusedOnly: true }) as JsonObject;
          } catch (error) {
            throw wrapContextError(error);
          }
        },
        async textRange(start, end) {
          return page.evaluate(({ a, b }) => {
            const caret = (x: number, y: number): Range | null => {
              const doc = document as Document & {
                caretRangeFromPoint?: (x: number, y: number) => Range | null;
                caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
              };
              if (typeof doc.caretRangeFromPoint === "function") return doc.caretRangeFromPoint(x, y);
              const pos = doc.caretPositionFromPoint?.(x, y);
              if (!pos) return null;
              const range = document.createRange();
              range.setStart(pos.offsetNode, pos.offset);
              range.collapse(true);
              return range;
            };
            const startRange = caret(a.x, a.y);
            const endRange = caret(b.x, b.y);
            if (!startRange || !endRange) return { quote: "" };
            const range = document.createRange();
            try {
              range.setStart(startRange.startContainer, startRange.startOffset);
              range.setEnd(endRange.startContainer, endRange.startOffset);
            } catch {
              return { quote: "" };
            }
            if (range.collapsed) {
              try {
                range.setStart(endRange.startContainer, endRange.startOffset);
                range.setEnd(startRange.startContainer, startRange.startOffset);
              } catch {
                return { quote: "" };
              }
            }
            const quote = range.toString().replace(/\s+/g, " ").trim().slice(0, 4_000);
            const rect = range.getBoundingClientRect();
            return {
              quote,
              ...(quote && rect.width + rect.height > 0
                ? {
                  rect: {
                    x: Math.round(rect.x),
                    y: Math.round(rect.y),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                  },
                }
                : {}),
            };
          }, { a: start, b: end });
        },
        async scroll(x, y, target) {
          const loc = target ? locate(target) : null;
          if (loc) await loc.scrollIntoViewIfNeeded();
          else await page.mouse.wheel(x, y);
        },
        async select(target, value) {
          const loc = locate(target);
          if (loc) await loc.selectOption(value);
        },
        async wait(condition, value, timeoutMs) {
          if (condition === "network-idle") await page.waitForLoadState("networkidle", { timeout: timeoutMs ?? 10_000 });
          else if (condition === "selector" && value) await page.waitForSelector(value, { timeout: timeoutMs ?? 10_000 });
        },
        async resize(viewport) {
          try {
            await page.setViewportSize(viewport);
          } catch (error) {
            throw wrapContextError(error);
          }
        },
        async emulateColorScheme(colorScheme) {
          await page.emulateMedia({ colorScheme });
        },
        async inspect(selector) {
          const loc = page.locator(selector).first();
          await loc.waitFor({ state: "attached" });
          return loc.evaluate((element, queriedSelector) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return {
              selector: queriedSelector,
              tag: element.tagName.toLowerCase(),
              text: (element.textContent ?? "").trim().slice(0, 500),
              rect: {
                x: Math.round(rect.x),
                y: Math.round(rect.y),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              },
              styles: {
                display: style.display,
                position: style.position,
                color: style.color,
                backgroundColor: style.backgroundColor,
                fontFamily: style.fontFamily,
                fontSize: style.fontSize,
                fontWeight: style.fontWeight,
                lineHeight: style.lineHeight,
                margin: style.margin,
                padding: style.padding,
                border: style.border,
                borderRadius: style.borderRadius,
                opacity: style.opacity,
                overflow: style.overflow,
              },
            };
          }, selector);
        },
        async targetRect(target) {
          if ("point" in target) {
            return { x: target.point.x, y: target.point.y, width: 1, height: 1 };
          }
          const loc = locate(target);
          if (!loc) return null;
          const box = await loc.boundingBox();
          if (!box) return null;
          return {
            x: Math.round(box.x),
            y: Math.round(box.y),
            width: Math.round(box.width),
            height: Math.round(box.height),
          };
        },
        async screenshot(options) {
          const wished = options?.quality;
          const quality = typeof wished === "number" && Number.isFinite(wished) ? Math.min(100, Math.max(1, Math.round(wished))) : 60;
          const picture = (data: Buffer, note?: string) => ({ data: new Uint8Array(data), mime: "image/jpeg", ...(note ? { note } : {}) });
          if (options?.selector) {
            return picture(await page.locator(options.selector).first().screenshot({ type: "jpeg", quality, timeout: 10_000 }));
          }
          if (!options?.fullPage) return picture(await page.screenshot({ type: "jpeg", quality }));
          const size = await page.evaluate(() => ({
            width: window.innerWidth,
            height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
          }));
          const height = Math.min(size.height, MAX_FULL_PAGE_HEIGHT);
          return picture(
            await page.screenshot({ type: "jpeg", quality, fullPage: true, clip: { x: 0, y: 0, width: size.width, height } }),
            height < size.height ? `The page is ${size.height}px tall; the picture has its first ${height}px. Capture the rest by selector.` : undefined,
          );
        },
        async evaluate(script, options) {
          const session = await context.newCDPSession(page);
          try {
            return await runPageScript(session.send.bind(session) as DevToolsSend, script, options);
          } catch (error) {
            throw (error as { code?: string }).code ? error : wrapContextError(error);
          } finally {
            await session.detach().catch(() => {});
          }
        },
        async startScreencast(options) {
          if (screencastOn) await driverPage.stopScreencast?.();
          screencastOn = true;
          try {
            const session = await context.newCDPSession(page);
            cdp = session;
            // Wire the listener before starting the stream. Keep the session
            // in the closure so a late frame from an old hide/show generation
            // can never be acknowledged on, or published through, a new CDP
            // session.
            session.on("Page.screencastFrame", (params: {
              data: string;
              metadata?: { deviceWidth?: number; deviceHeight?: number };
              sessionId: number;
            }) => {
              void session.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
              if (!screencastOn || cdp !== session) return;
              for (const cb of [...frameCbs]) cb({
                data: new Uint8Array(Buffer.from(params.data, "base64")),
                mime: "image/jpeg",
                ...(params.metadata?.deviceWidth ? { width: params.metadata.deviceWidth } : {}),
                ...(params.metadata?.deviceHeight ? { height: params.metadata.deviceHeight } : {}),
              });
            });
            await session.send("Page.startScreencast", {
              format: "jpeg",
              quality: options.quality,
              maxWidth: options.maxWidth,
              maxHeight: options.maxHeight,
              everyNthFrame: 1,
            });
          } catch (error) {
            screencastOn = false;
            cdp = null;
            throw error;
          }
        },
        async stopScreencast() {
          screencastOn = false;
          const active = cdp;
          cdp = null;
          if (active) {
            try { await active.send("Page.stopScreencast"); } catch { /* page already gone */ }
            try { await active.detach(); } catch { /* session already gone */ }
          }
        },
        onFrame(cb) {
          frameCbs.add(cb);
          return () => { frameCbs.delete(cb); };
        },
        async screenshotClip(clip) {
          const safe = {
            x: Math.max(0, Math.floor(clip.x)),
            y: Math.max(0, Math.floor(clip.y)),
            width: Math.max(1, Math.floor(clip.width)),
            height: Math.max(1, Math.floor(clip.height)),
          };
          const data = await page.screenshot({ type: "jpeg", quality: 70, clip: safe });
          return { data: new Uint8Array(data), mime: "image/jpeg" };
        },
        async elements(max) {
          return await page.evaluate(describeHit, { snapshot: { max } }) as unknown as {
            scroll: { x: number; y: number };
            elements: JsonObject[];
          };
        },
        async queryRegion(region) {
          return await page.evaluate(describeHit, { region }) as unknown as {
            elements: import("@polyth/contracts").BrowserContextElementSummary[];
            text: string;
          };
        },
        async layoutViewport() {
          return await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
        },
        async observe(selector, options) {
          await refreshTitle();
          // innerText excludes input values, so passwords cannot leak this way.
          const root = selector ? page.locator(selector).first() : page.locator("body");
          const text = await root.innerText().catch(() => "");
          return { url: page.url(), title: lastTitle, text, accessibilityDigest: await outline(selector ? root : null, text, options?.maxAccessibilityChars).catch(() => "") };
        },
        current: nav,
        onEvent(cb) {
          listeners.add(cb);
          return () => { listeners.delete(cb); };
        },
        async close() {
          listeners.clear();
          screencastOn = false;
          const active = cdp;
          cdp = null;
          if (active) {
            try { await active.send("Page.stopScreencast"); } catch { /* page already gone */ }
            try { await active.detach(); } catch { /* page already gone */ }
          }
          frameCbs.clear();
          // context teardown wipes cookies/storage/temp state for this session
          await context.close().catch(() => {});
        },
      };
      return driverPage;
    },
  };
}
