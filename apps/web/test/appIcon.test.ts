import assert from "node:assert/strict";
import test from "node:test";

// A page's tab icon follows the app-icon choice: the inline favicon of
// index.html is restored for "original", and "mono" follows the browser theme.
const attrs = new Map<string, string>([["href", "data:image/png;base64,ORIGINAL"]]);
const link = {
  getAttribute: (name: string) => attrs.get(name) ?? null,
  setAttribute: (name: string, value: string) => { attrs.set(name, value); },
};
let dark = false;
const mediaListeners: Array<() => void> = [];
const storage = new Map<string, string>();
Object.assign(globalThis, {
  document: { querySelector: (selector: string) => (selector === 'link[rel="icon"]' ? link : null) },
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  },
});
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: {
    matchMedia: () => ({
      get matches() { return dark; },
      addEventListener: (_: string, listener: () => void) => { mediaListeners.push(listener); },
    }),
  },
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const { getAppIcon, parseAppIcon, setAppIcon, startAppIcon } = await import("../src/appIcon.ts");
const { FLAT_FAVICON, MONO_INK_FAVICON, MONO_WHITE_FAVICON } = await import("../src/appIconFavicons.ts");

test("only the three known choices parse", () => {
  assert.equal(parseAppIcon("flat"), "flat");
  assert.equal(parseAppIcon("neon"), null);
  assert.equal(parseAppIcon(undefined), null);
});

test("the three tab icons are distinct PNG data URLs", () => {
  for (const url of [FLAT_FAVICON, MONO_INK_FAVICON, MONO_WHITE_FAVICON]) assert.match(url, /^data:image\/png;base64,iVBOR/);
  assert.equal(new Set([FLAT_FAVICON, MONO_INK_FAVICON, MONO_WHITE_FAVICON]).size, 3);
});

test("the favicon follows the choice, mono follows the browser theme, original comes back", async () => {
  startAppIcon();
  await settle();
  assert.equal(getAppIcon(), "original");
  assert.equal(attrs.get("href"), "data:image/png;base64,ORIGINAL");

  setAppIcon("flat");
  await settle();
  assert.equal(attrs.get("href"), FLAT_FAVICON);
  assert.equal(storage.get("polyth.appIcon.v1"), "flat");

  setAppIcon("mono");
  await settle();
  assert.equal(attrs.get("href"), MONO_INK_FAVICON);
  dark = true;
  for (const listener of mediaListeners) listener();
  await settle();
  assert.equal(attrs.get("href"), MONO_WHITE_FAVICON);

  setAppIcon("original");
  await settle();
  assert.equal(attrs.get("href"), "data:image/png;base64,ORIGINAL");
});
