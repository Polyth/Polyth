import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const { editedDueAt } = await import("../widgets/stream/rowActions.tsx");
const { coachLocalEpoch } = await import("../widgets/coachTime.ts");

test("editedDueAt resolves the field on the task's own day in the person's zone", () => {
  const plannedFor = coachLocalEpoch("2026-12-13", 0, "Europe/Kyiv");
  assert.equal(editedDueAt("09:15", { plannedFor }, "Europe/Kyiv"), coachLocalEpoch("2026-12-13", 9 * 60 + 15, "Europe/Kyiv"));
  assert.equal(editedDueAt("", { plannedFor }, "Europe/Kyiv"), undefined, "empty and no time: nothing to send");
  const dueAt = coachLocalEpoch("2026-12-13", 9 * 60 + 15, "Europe/Kyiv");
  assert.equal(editedDueAt("", { plannedFor, dueAt }, "Europe/Kyiv"), null, "empty on a timed task clears it");
  assert.equal(editedDueAt("09:15", { plannedFor, dueAt }, "Europe/Kyiv"), undefined, "unchanged");
});
