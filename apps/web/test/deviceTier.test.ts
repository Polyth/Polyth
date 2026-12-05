// Light effects (deviceTier.ts): old Android phones drop the glass blur on
// their own; the person can override it per device.
import test from "node:test";
import assert from "node:assert/strict";
import { isWeakDevice, resolveDeviceTier } from "../src/deviceTier.ts";

const S7_WEBVIEW = "Mozilla/5.0 (Linux; Android 8.0.0; SM-G930F Build/R16NW; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36";
const REDUCED_CHROME = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const DESKTOP = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

test("Android 9 and older is weak whatever it reports about itself", () => {
  assert.equal(isWeakDevice({ userAgent: S7_WEBVIEW, deviceMemory: 4, hardwareConcurrency: 8 }), true);
  assert.equal(isWeakDevice({ userAgent: S7_WEBVIEW.replace("Android 8.0.0", "Android 9") }), true);
});

test("a reduced Android user agent is judged by memory and cores", () => {
  assert.equal(isWeakDevice({ userAgent: REDUCED_CHROME, deviceMemory: 8, hardwareConcurrency: 8 }), false);
  // 6 GiB reports 4: still full effects.
  assert.equal(isWeakDevice({ userAgent: REDUCED_CHROME, deviceMemory: 4, hardwareConcurrency: 8 }), false);
  assert.equal(isWeakDevice({ userAgent: REDUCED_CHROME, deviceMemory: 2, hardwareConcurrency: 8 }), true);
  assert.equal(isWeakDevice({ userAgent: REDUCED_CHROME, deviceMemory: 8, hardwareConcurrency: 4 }), true);
  assert.equal(isWeakDevice({ userAgent: REDUCED_CHROME }), false, "no signals: full effects");
});

test("iPhones and desktops are never judged weak", () => {
  assert.equal(isWeakDevice({ userAgent: IPHONE, hardwareConcurrency: 2 }), false);
  assert.equal(isWeakDevice({ userAgent: DESKTOP, deviceMemory: 2, hardwareConcurrency: 2 }), false);
});

test("the person's choice outranks the detection", () => {
  assert.equal(resolveDeviceTier("auto", true), "lite");
  assert.equal(resolveDeviceTier("auto", false), "full");
  assert.equal(resolveDeviceTier("full", true), "full");
  assert.equal(resolveDeviceTier("lite", false), "lite");
});
