// A browser engine too old for Polyth's styles.
//
// The interface is built on color-mix() (every glass and tinted surface),
// container queries (every card and bar that fits its own width) and :has().
// Chromium has all three since version 111. An older engine drops those rules
// without a word: glass bars turn transparent over the text they float above,
// a card's buttons pile up in a column. On Android this is the system WebView
// (Chrome on Android 7–9), which an old phone often never updates even though
// Google Play still offers a fresh one for every Android the app supports
// (Android 7 gets Chrome 119).
//
// So the shell checks the engine once at boot, marks <html> with
// data-legacy-engine and offers the update that fixes it for good. Until
// then the page is kept legible. A rule with color-mix(…var()…) is the worst
// case: the engine accepts it (var() defers the check) and then computes it
// to nothing, so it still outranks every fallback and the surface goes
// clear. The page's stylesheets are rewritten once, as text, with each
// color-mix() turned into the color that dominates the mix: glass comes out
// solid, a tint full strength.
// legacyEngine.css lays card actions out without container queries.
import { tr } from "./i18n/index.ts";
import { notify } from "./notify/store.ts";

const LEGACY_ENGINE_NOTIFICATION_ID = "host.legacy-engine";
const DISMISS_KEY = "polyth.legacyEngineNotice";

interface CssSupport {
  supports(property: string, value?: string): boolean;
}

/** True when the engine lacks a feature the styles rely on. Feature tests,
 *  not version numbers: the user agent may be frozen or spoofed. */
export function engineIsLegacy(css: CssSupport | undefined = globalThis.CSS): boolean {
  if (!css || typeof css.supports !== "function") return false;
  try {
    return !(
      css.supports("color", "color-mix(in srgb, red 50%, blue)")
      && css.supports("container-type", "inline-size")
      && css.supports("selector(:has(a))")
    );
  } catch {
    return false;
  }
}

export interface EngineUpdate {
  /** Which app updates the engine: the WebView itself, or Chrome, which is
   *  the WebView on Android 7–9. Null when there is nothing to install. */
  app: "webview" | "chrome" | null;
  url: string | null;
  /** Chromium major version from the user agent, when it names one. */
  version: number | null;
}

const PLAY_WEBVIEW = "https://play.google.com/store/apps/details?id=com.google.android.webview";
const PLAY_CHROME = "https://play.google.com/store/apps/details?id=com.android.chrome";

export function engineUpdateFor(userAgent: string): EngineUpdate {
  const chrome = /\bChrome\/(\d+)/.exec(userAgent);
  const version = chrome ? Number(chrome[1]) : null;
  const android = /\bAndroid (\d+)/i.exec(userAgent);
  if (!android) return { app: null, url: null, version };
  const webView = /;\s*wv\)/.test(userAgent);
  const major = Number(android[1]);
  // Android 7–9 render app pages with Chrome; Android 10 and newer with the
  // separate WebView app. A browser tab is Chrome itself either way.
  if (webView && major >= 10) return { app: "webview", url: PLAY_WEBVIEW, version };
  return { app: "chrome", url: PLAY_CHROME, version };
}

function dismissedFor(version: number | null): boolean {
  try {
    return globalThis.localStorage?.getItem(DISMISS_KEY) === String(version ?? "unknown");
  } catch {
    return false;
  }
}

function rememberDismissed(version: number | null): void {
  try {
    globalThis.localStorage?.setItem(DISMISS_KEY, String(version ?? "unknown"));
  } catch {
    // Best effort: the notice comes back on the next launch.
  }
}

const COLOR_MIX = "color-mix";

function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === "(") depth += 1;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Splits on a separator outside parentheses. */
function splitTop(text: string, separator: RegExp): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === "(") depth += 1;
    else if (c === ")") depth -= 1;
    else if (depth === 0 && separator.test(c)) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** `<color> [<percentage>]` in either order; a percentage only when literal. */
function mixPart(part: string): { color: string; weight: number | null } {
  const tokens = splitTop(part, /\s/);
  if (tokens.length < 2) return { color: part.trim(), weight: null };
  const literal = (token: string) => /^-?[\d.]+%$/.test(token) ? Number.parseFloat(token) : null;
  const first = literal(tokens[0]!);
  if (first !== null) return { color: tokens.slice(1).join(" "), weight: first };
  // The last token is the weight (a literal, var() or calc()); the rest is
  // the color.
  return { color: tokens.slice(0, -1).join(" "), weight: literal(tokens[tokens.length - 1]!) };
}

/** Replaces every color-mix() in a CSS value with the color that dominates
 *  it: the first unless the second has the larger share. A share given by a
 *  variable counts as the larger one (the styles put the main color first:
 *  `color-mix(in srgb, var(--glass) var(--glass-fill), transparent)`). */
export function degradeColorMix(value: string, fn: string = COLOR_MIX): string {
  const opener = `${fn}(`;
  let out = "";
  let from = 0;
  for (let at = value.indexOf(opener); at !== -1; at = value.indexOf(opener, from)) {
    // A longer function that ends in the same name is not this one.
    if (at > 0 && /[\w-]/.test(value[at - 1]!)) {
      out += value.slice(from, at + opener.length);
      from = at + opener.length;
      continue;
    }
    const close = closingParen(value, at + fn.length);
    if (close === -1) break;
    const [, a, b] = splitTop(value.slice(at + opener.length, close), /,/);
    let chosen = a ?? "transparent";
    if (a && b) {
      const first = mixPart(a);
      const second = mixPart(b);
      const firstShare = first.weight ?? (second.weight !== null ? 100 - second.weight : 100);
      chosen = firstShare >= 50 ? first.color : second.color;
    } else if (a) {
      chosen = mixPart(a).color;
    }
    out += value.slice(from, at) + degradeColorMix(chosen, fn);
    from = close + 1;
  }
  return out + value.slice(from);
}

/** `url(./x)` and `url(../x)` against the stylesheet's own address, for its
 *  text moved into a <style> on the page. */
function absolutizeUrls(text: string, baseHref: string): string {
  return text.replace(/url\(\s*(["']?)(\.{1,2}\/[^"')]*)\1\s*\)/g, (_all, quote: string, path: string) =>
    `url(${quote}${new URL(path, baseHref).href}${quote})`);
}

/** One stylesheet's text as an old engine can use it: every color-mix()
 *  replaced, relative addresses made absolute. A color-mix() inside an
 *  @supports condition is a feature test, left alone so it stays false. */
export function degradeStylesheetText(text: string, baseHref: string | null, fn: string = COLOR_MIX): string {
  const parts = text.split(/(@supports[^{]*\{)/);
  const out = parts.map((part) => part.startsWith("@supports") ? part : degradeColorMix(part, fn)).join("");
  return baseHref ? absolutizeUrls(out, baseHref) : out;
}

const PACKAGE_IMPORT = /@import\s+url\(\s*"((?:[^"\\]|\\.)*)"\s*\)\s*layer\(([\w-]+)\)\s*;/g;

const handled = new WeakSet<Element>();

async function fetchText(href: string): Promise<string | null> {
  try {
    const response = await fetch(href, { credentials: "same-origin" });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

/** A <link> stylesheet is replaced by a <style> with its rewritten text; a
 *  <style> is rewritten in place, and a package's `@import … layer(…)`
 *  (packages/webEntries.ts) is inlined into the same layer first. Reading
 *  the rules instead is not enough: a var() shorthand overridden by one of
 *  its longhands (`background: …var()…; background-clip: …`) no longer
 *  reports its own text. */
async function degradeStyleOwner(owner: Element, fn: string): Promise<void> {
  if (handled.has(owner)) return;
  handled.add(owner);
  if (owner instanceof HTMLLinkElement) {
    if (!/\bstylesheet\b/i.test(owner.rel) || !owner.href) return;
    const text = await fetchText(owner.href);
    if (text === null || !text.includes(fn)) return;
    const style = document.createElement("style");
    handled.add(style);
    if (owner.media) style.media = owner.media;
    style.textContent = degradeStylesheetText(text, owner.href, fn);
    owner.after(style);
    owner.disabled = true;
    return;
  }
  if (!(owner instanceof HTMLStyleElement)) return;
  const source = owner.textContent ?? "";
  const imports = [...source.matchAll(PACKAGE_IMPORT)];
  let text = source;
  if (imports.length) {
    const inlined = await Promise.all(imports.map(async (match) => {
      const href = new URL(match[1]!.replace(/\\(.)/g, "$1"), document.baseURI).href;
      const body = await fetchText(href);
      return body === null ? match[0] : `@layer ${match[2]} {\n${degradeStylesheetText(body, href, fn)}\n}`;
    }));
    let index = 0;
    text = source.replace(PACKAGE_IMPORT, () => inlined[index++]!);
  }
  if (!text.includes(fn) && text === source) return;
  const next = degradeStylesheetText(text, document.baseURI, fn);
  if (next !== source && owner.isConnected) owner.textContent = next;
}

function degradeDocumentStyles(fn: string): void {
  const sweep = (root: ParentNode) => {
    for (const owner of Array.from(root.querySelectorAll("link[rel~='stylesheet'], style"))) void degradeStyleOwner(owner, fn);
  };
  sweep(document);
  // Stylesheets that arrive later: a package's, a lazily loaded chunk's.
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (node instanceof HTMLLinkElement || node instanceof HTMLStyleElement) void degradeStyleOwner(node, fn);
      }
    }
  }).observe(document.head, { childList: true });
}

/** Marks <html> before the first paint and keeps the page legible; returns
 *  whether the engine is old. `fn` is for a harness that simulates an old
 *  engine under another function name. */
export function applyLegacyEngine(legacy: boolean = engineIsLegacy(), fn: string = COLOR_MIX): boolean {
  if (typeof document === "undefined" || !legacy) return false;
  document.documentElement.dataset.legacyEngine = "";
  degradeDocumentStyles(fn);
  return true;
}

/** Offers the update once per engine version: "Later" stays quiet until the
 *  engine changes (an update that still is not enough asks again). */
export function offerEngineUpdate(userAgent: string = globalThis.navigator?.userAgent ?? ""): void {
  const update = engineUpdateFor(userAgent);
  if (dismissedFor(update.version)) return;
  const url = update.url;
  notify({
    id: LEGACY_ENGINE_NOTIFICATION_ID,
    kind: "update",
    title: update.app === "webview"
      ? tr("app.legacyEngine.titleWebView")
      : update.app === "chrome"
        ? tr("app.legacyEngine.titleChrome")
        : tr("app.legacyEngine.titleBrowser"),
    body: url ? tr("app.legacyEngine.bodyStore") : tr("app.legacyEngine.bodyBrowser"),
    duration: "sticky",
    actions: [
      ...(url ? [{
        label: tr("app.legacyEngine.update"),
        primary: true,
        // In the app this leaves the WebView for Google Play (Capacitor hands
        // any outside address to the system); in a browser it opens a tab.
        run: () => { window.open(url, "_blank", "noopener"); },
      }] : []),
      { label: tr("app.legacyEngine.later"), run: () => rememberDismissed(update.version) },
    ],
  });
}
