import assert from "node:assert/strict";
import test from "node:test";
import type { SessionCacheFacts } from "@polyth/usage/session-cache";
import { autoKeepWarmUntil } from "../src/autoPolicy.ts";
import { DEFAULT_KEEP_WARM_SETTINGS, parseKeepWarmSettings } from "../src/settings.ts";

const MIN = 60_000;
const facts = (ttlMs: number | null, cachedTokens = 80_000, lastActivityAt = 1_000_000): SessionCacheFacts => ({
  health: { lastActivityAt, ttlMs, ttlBasis: "reported", cachedTokens, burn: { rewrites: 0, tokens: 0 } },
  lastRead: cachedTokens,
});

test("a 1 h cache is kept for the window counted from the last cache activity", () => {
  assert.deepEqual(autoKeepWarmUntil(120, facts(60 * MIN)), { until: 1_000_000 + 120 * MIN });
  assert.deepEqual(autoKeepWarmUntil(480, facts(60 * MIN)), { until: 1_000_000 + 480 * MIN });
});

test("a window the cache outlives by itself sends nothing", () => {
  assert.deepEqual(autoKeepWarmUntil(30, facts(60 * MIN)), { skip: "within-ttl" });
  assert.deepEqual(autoKeepWarmUntil(60, facts(60 * MIN)), { skip: "within-ttl" });
});

test("short caches are capped at ten minutes past the turn", () => {
  assert.deepEqual(autoKeepWarmUntil(120, facts(5 * MIN)), { until: 1_000_000 + 10 * MIN });
  assert.deepEqual(autoKeepWarmUntil(30, facts(5 * MIN)), { until: 1_000_000 + 10 * MIN });
  assert.deepEqual(autoKeepWarmUntil(120, facts(29 * MIN)), { skip: "within-ttl" }, "a 29 min cache outlives the 10 min cap");
  assert.deepEqual(autoKeepWarmUntil(120, facts(8 * MIN)), { until: 1_000_000 + 10 * MIN });
  assert.deepEqual(autoKeepWarmUntil(120, facts(30 * MIN)), { until: 1_000_000 + 120 * MIN }, "30 min is not short");
});

test("each reason to skip is named", () => {
  assert.deepEqual(autoKeepWarmUntil(0, facts(60 * MIN)), { skip: "off" });
  assert.deepEqual(autoKeepWarmUntil(120, null), { skip: "no-cache" });
  assert.deepEqual(autoKeepWarmUntil(120, facts(null)), { skip: "unknown-ttl" });
  assert.deepEqual(autoKeepWarmUntil(120, facts(60 * MIN, 19_999)), { skip: "small-cache" });
  assert.deepEqual(autoKeepWarmUntil(120, facts(60 * MIN, 20_000)), { until: 1_000_000 + 120 * MIN });
});

test("settings accept only the offered values and default to two hours", () => {
  assert.equal(DEFAULT_KEEP_WARM_SETTINGS.autoMinutes, 120);
  for (const autoMinutes of [0, 30, 60, 120, 240, 480]) assert.deepEqual(parseKeepWarmSettings({ autoMinutes }), { autoMinutes });
  for (const bad of [{ autoMinutes: 45 }, { autoMinutes: "120" }, { autoMinutes: -1 }, {}, null, []]) {
    assert.throws(() => parseKeepWarmSettings(bad), { code: "invalid-input" });
  }
});
