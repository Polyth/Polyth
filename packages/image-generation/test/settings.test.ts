import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_IMAGE_SETTINGS, parseImageSettings } from "../src/settings.ts";

const model = { harnessId: "opencode", providerID: "google", modelID: "gemini-image" };

test("defaults are off with no model", () => {
  assert.deepEqual(DEFAULT_IMAGE_SETTINGS, { enabled: false });
});

test("parser accepts enabled with or without a model", () => {
  assert.deepEqual(parseImageSettings({ enabled: true }), { enabled: true });
  assert.deepEqual(parseImageSettings({ enabled: true, model }), { enabled: true, model });
});

test("parser rejects malformed values and unknown keys", () => {
  const bad: unknown[] = [
    null, [], "x", {}, { enabled: "yes" },
    { enabled: true, extra: 1 },
    { enabled: true, model: "x" },
    { enabled: true, model: { ...model, extra: 1 } },
    { enabled: true, model: { ...model, modelID: "" } },
    { enabled: true, model: { ...model, providerID: "x".repeat(201) } },
    { enabled: true, model: { harnessId: "a", providerID: "b" } },
  ];
  for (const value of bad) assert.throws(() => parseImageSettings(value), { code: "invalid-input" });
  assert.equal(parseImageSettings({ enabled: false, model: { ...model, modelID: "x".repeat(200) } }).model?.modelID.length, 200);
});
