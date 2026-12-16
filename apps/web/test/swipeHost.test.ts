// The host gate for Polyth's own navigation swipes (swipeHost.ts): in a phone
// browser the browser owns the edge gesture, so the shell must stand down; in
// the installed app (and on a fine-pointer desktop browser) it stays on.
import test from "node:test";
import assert from "node:assert/strict";

const { hostOwnsEdgeGestures, installedPhoneApp } = await import("../src/swipeHost.ts");

// The Android app's WebView agent (`; wv)`) with the token capacitor.config.ts
// appends; its Link loopback page has no Capacitor bridge to report native.
const ANDROID_APP_UA = "Mozilla/5.0 (Linux; Android 13; 21051182G Build/TKQ1.221114.001; wv) "
  + "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.0.0 Safari/537.36 PolythMobile";
const IOS_APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 "
  + "(KHTML, like Gecko) Mobile/15E148 PolythMobile";
const CHROME_ANDROID_UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 "
  + "(KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36";
const SAFARI_IOS_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 "
  + "(KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";

test("the installed app is recognised by its user-agent token where the bridge is missing", () => {
  assert.equal(installedPhoneApp({ nativePlatform: false, userAgent: ANDROID_APP_UA }), true);
  assert.equal(installedPhoneApp({ nativePlatform: false, userAgent: IOS_APP_UA }), true);
  assert.equal(installedPhoneApp({ nativePlatform: true, userAgent: "" }), true);
});

test("a phone browser is not the installed app", () => {
  assert.equal(installedPhoneApp({ nativePlatform: false, userAgent: CHROME_ANDROID_UA }), false);
  assert.equal(installedPhoneApp({ nativePlatform: false, userAgent: SAFARI_IOS_UA }), false);
  assert.equal(installedPhoneApp({ nativePlatform: false, userAgent: `${CHROME_ANDROID_UA} NotPolythMobile` }), false);
  assert.equal(installedPhoneApp({ nativePlatform: false, userAgent: "" }), false);
});

test("the Android app keeps its swipes on a coarse pointer without a bridge", () => {
  const nativeApp = installedPhoneApp({ nativePlatform: false, userAgent: ANDROID_APP_UA });
  assert.equal(hostOwnsEdgeGestures({ nativeApp, coarsePointer: true }), false);
  const browser = installedPhoneApp({ nativePlatform: false, userAgent: CHROME_ANDROID_UA });
  assert.equal(hostOwnsEdgeGestures({ nativeApp: browser, coarsePointer: true }), true);
});

test("a coarse-pointer web browser owns the edge gesture", () => {
  assert.equal(hostOwnsEdgeGestures({ nativeApp: false, coarsePointer: true }), true);
});

test("the installed app never yields to a browser gesture", () => {
  assert.equal(hostOwnsEdgeGestures({ nativeApp: true, coarsePointer: true }), false);
  assert.equal(hostOwnsEdgeGestures({ nativeApp: true, coarsePointer: false }), false);
});

test("a fine-pointer desktop browser keeps its swipes (no competing system gesture)", () => {
  assert.equal(hostOwnsEdgeGestures({ nativeApp: false, coarsePointer: false }), false);
});
