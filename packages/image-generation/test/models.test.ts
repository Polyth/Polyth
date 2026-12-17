import assert from "node:assert/strict";
import test from "node:test";
import type { ModelDescriptor } from "@polyth/contracts";
import { eligibleImageModels, type ImageModelSource } from "../src/models.ts";

const row = (harnessId: string | undefined, providerID: string, modelID: string, extra: Partial<ModelDescriptor> = {}): ModelDescriptor => ({
  ...(harnessId ? { harnessId } : {}), providerID, modelID, name: modelID, capabilities: ["output:image"], ...extra,
});

function source(rows: ModelDescriptor[], can: Record<string, string[] | "throw" | "none">) {
  const asked: string[] = [];
  const value: ImageModelSource = {
    catalog: async () => rows,
    async runtime(harnessId) {
      asked.push(harnessId);
      const mode = can[harnessId];
      if (mode === "throw" || mode === undefined) return undefined;
      if (mode === "none") return {};
      return { canGenerateImage: ({ providerID, modelID }) => mode.includes(`${providerID}/${modelID}`) };
    },
  };
  return { value, asked };
}

test("only connected output:image rows the harness can address, sorted", async () => {
  const { value, asked } = source([
    row("h1", "zeta", "z-img", { name: "Zed", providerName: "Zeta" }),
    row("h1", "alpha", "b-img", { name: "Bee", providerName: "Alpha" }),
    row("h1", "alpha", "a-img", { name: "Aye", providerName: "Alpha" }),
    row("h1", "alpha", "text", { capabilities: ["input:text"] }),
    row("h1", "alpha", "off", { connected: false }),
    row("h1", "alpha", "undeclared", { capabilities: [] }),
    row(undefined, "alpha", "no-harness"),
    row("h1", "alpha", "refused-by-runtime"),
    row("h2", "q", "dead"),
    row("h3", "r", "weak"),
    row("h4", "s", "text-only", { capabilities: ["toolcall"] }),
  ], { h1: ["zeta/z-img", "alpha/b-img", "alpha/a-img", "alpha/off", "alpha/undeclared"], h2: "throw", h3: "none" });
  const models = await eligibleImageModels(value);
  assert.deepEqual(models.map((item) => `${item.harnessId}:${item.providerID}/${item.modelID}`), [
    "h1:alpha/a-img", "h1:alpha/b-img", "h1:zeta/z-img",
  ]);
  assert.equal(models[0]!.providerName, "Alpha");
  assert.deepEqual(asked.toSorted(), ["h1", "h2", "h3"]);
});

test("a missing catalog yields nothing", async () => {
  assert.deepEqual(await eligibleImageModels({ catalog: async () => undefined, runtime: async () => undefined }), []);
});
