import assert from "node:assert/strict";
import test from "node:test";
import type { ToolExecutionContext } from "@polyth/contracts";
import { createImageAgentTool } from "../src/agentTool.ts";

const ctx: ToolExecutionContext = { sessionId: "s", projectId: "p", cwd: "/w", spaceId: "a" };

test("descriptor and schema bounds", () => {
  const { descriptor } = createImageAgentTool(() => ({ generate: async () => ({ output: "" }) }));
  assert.equal(descriptor.kind, "tool");
  if (descriptor.kind !== "tool") return;
  assert.equal(descriptor.id, "image-generation.generate");
  assert.equal(descriptor.name, "image_generate");
  assert.equal(descriptor.scope, "deployment");
  assert.equal(descriptor.revision, "1");
  assert.equal(descriptor.trust, "network");
  assert.equal(descriptor.mutating, true);
  const schema = descriptor.inputSchema as any;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["prompt"]);
  assert.equal(schema.properties.prompt.minLength, 1);
  assert.equal(schema.properties.prompt.maxLength, 4000);
  assert.equal(schema.properties.images.maxItems, 4);
  assert.deepEqual(schema.properties.aspect.enum, ["square", "landscape", "portrait"]);
  assert.equal(schema.properties.path.maxLength, 300);
});

test("forwards only the bounded fields and returns the runtime's JSON", async () => {
  let got: unknown;
  const tool = createImageAgentTool(() => ({
    async generate(input) {
      got = input;
      return { output: JSON.stringify({ images: [{ path: "a.png", mime: "image/png", bytes: 3 }] }), metadata: { path: "a.png" } };
    },
  }));
  const result = await tool.execute!({ prompt: "a cat", aspect: "square", images: ["x.png"], junk: 1 } as never, ctx);
  assert.deepEqual(got, { prompt: "a cat", images: ["x.png"], aspect: "square" });
  assert.equal(JSON.parse(result.output).images[0].path, "a.png");
  assert.deepEqual(result.metadata, { path: "a.png" });
});
