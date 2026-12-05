// An engine too old for the styles (legacyEngine.ts): found by feature tests,
// offered the right update, and kept legible by turning every color-mix()
// into the color that dominates it.
import test from "node:test";
import assert from "node:assert/strict";
import { degradeColorMix, degradeStylesheetText, engineIsLegacy, engineUpdateFor } from "../src/legacyEngine.ts";

const S7_WEBVIEW = "Mozilla/5.0 (Linux; Android 8.0.0; SM-G930F Build/R16NW; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/95.0.4638.74 Mobile Safari/537.36 PolythMobile";
const PIXEL_WEBVIEW = "Mozilla/5.0 (Linux; Android 12; Pixel 5 Build/SP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/104.0.0.0 Mobile Safari/537.36";
const OLD_CHROME = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/100.0.0.0 Mobile Safari/537.36";
const OLD_DESKTOP = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/100.0.0.0 Safari/537.36";

test("the engine is judged by the features the styles use", () => {
  const supports = (missing: string) => ({ supports: (a: string, b?: string) => !`${a} ${b ?? ""}`.includes(missing) });
  assert.equal(engineIsLegacy(supports("nothing")), false);
  assert.equal(engineIsLegacy(supports("color-mix")), true);
  assert.equal(engineIsLegacy(supports("container-type")), true);
  assert.equal(engineIsLegacy(supports(":has")), true);
  assert.equal(engineIsLegacy(undefined), false, "no CSS object: nothing to judge");
});

test("the update goes to the app that draws the page", () => {
  assert.deepEqual(engineUpdateFor(S7_WEBVIEW), { app: "chrome", url: "https://play.google.com/store/apps/details?id=com.android.chrome", version: 95 });
  assert.deepEqual(engineUpdateFor(PIXEL_WEBVIEW), { app: "webview", url: "https://play.google.com/store/apps/details?id=com.google.android.webview", version: 104 });
  assert.equal(engineUpdateFor(OLD_CHROME).app, "chrome", "a browser tab is Chrome itself");
  assert.deepEqual(engineUpdateFor(OLD_DESKTOP), { app: null, url: null, version: 100 });
});

test("color-mix() becomes the color with the larger share", () => {
  assert.equal(degradeColorMix("color-mix(in srgb, var(--a) 88%, var(--b))"), "var(--a)");
  assert.equal(degradeColorMix("color-mix(in srgb, var(--a) 12%, transparent)"), "transparent");
  assert.equal(degradeColorMix("color-mix(in srgb, red, blue 70%)"), "blue");
  assert.equal(degradeColorMix("color-mix(in srgb, 30% red, blue)"), "blue");
  // A share given by a variable: the first color, which the styles lead with.
  assert.equal(degradeColorMix("color-mix(in srgb, var(--glass) var(--fill), transparent)"), "var(--glass)");
  assert.equal(degradeColorMix("color-mix(in srgb, var(--glass) calc(50% + var(--f) * 0.5), transparent)"), "var(--glass)");
});

test("nested and repeated mixes inside a whole value are all replaced", () => {
  const value = "radial-gradient(140% 140% at 50% 50%, color-mix(in srgb, var(--g) var(--r), transparent) 0%, color-mix(in srgb, color-mix(in srgb, var(--x) 90%, white) 60%, black) 100%)";
  assert.equal(degradeColorMix(value), "radial-gradient(140% 140% at 50% 50%, var(--g) 0%, var(--x) 100%)");
  assert.equal(degradeColorMix("1px solid var(--border)"), "1px solid var(--border)");
  // Another function whose name ends the same way is left alone.
  assert.equal(degradeColorMix("my-color-mix(a, b)"), "my-color-mix(a, b)");
});

test("a whole stylesheet is rewritten, feature tests and addresses kept right", () => {
  const css = [
    ".card { background: color-mix(in srgb, var(--glass) var(--fill), transparent); background-clip: padding-box; }",
    "@supports not (color: color-mix(in srgb, red 50%, blue)) { .x { color: color-mix(in srgb, var(--a) 30%, var(--b)); } }",
    "@font-face { src: url(../fonts/a.woff2), url(\"./b.woff2\"), url(/assets/c.woff2), url(\"data:image/svg+xml,url(%23n)\"); }",
  ].join("\n");
  assert.equal(degradeStylesheetText(css, "https://polyth.test/pkg/css/main.css"), [
    ".card { background: var(--glass); background-clip: padding-box; }",
    "@supports not (color: color-mix(in srgb, red 50%, blue)) { .x { color: var(--b); } }",
    "@font-face { src: url(https://polyth.test/pkg/fonts/a.woff2), url(\"https://polyth.test/pkg/css/b.woff2\"), url(/assets/c.woff2), url(\"data:image/svg+xml,url(%23n)\"); }",
  ].join("\n"));
});
