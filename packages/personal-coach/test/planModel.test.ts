import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { measureProgress, cadenceLabel } = await import("../widgets/planModel.ts");

test("progress is direction-aware and clamped; cadence lists days Monday first", () => {
  assert.equal(measureProgress({ baseline: 90, target: 80, current: 85 }), 50);
  assert.equal(measureProgress({ baseline: 8, target: 20, current: 14 }), 50);
  assert.equal(measureProgress({ baseline: 8, target: 20, current: 30 }), 100);
  assert.equal(measureProgress({ baseline: 90, target: 80, current: 95 }), 0);
  assert.equal(measureProgress({ baseline: 8, target: 20 }), 0);
  assert.equal(cadenceLabel({ kind: "weekly", days: [5, 1, 3] }), "Mon, Wed, Fri");
  assert.equal(cadenceLabel({ kind: "weekly", days: [1, 2, 3, 4, 5] }), "Weekdays");
  assert.equal(cadenceLabel({ kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6] }), "Every day");
});
