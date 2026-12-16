import assert from "node:assert/strict";
import test from "node:test";
import type { ToolExecutionContext } from "@polyth/contracts";
import { createWebSearchAgentTool } from "../src/agentTool.ts";

const context: ToolExecutionContext = {
  sessionId: "session-a",
  projectId: "project-a",
  cwd: "/workspace",
  spaceId: "space-a",
};

test("agent tool forwards only bounded search fields and returns structured metadata", async () => {
  let received: unknown;
  const tool = createWebSearchAgentTool({
    async search(_context, request) {
      received = request;
      return {
        query: "Polyth",
        provider: "exa",
        results: [{
          rank: 1,
          title: "Polyth",
          url: "https://example.com/",
          snippet: "Docs",
          publishedAt: null,
        }],
        truncated: false,
      };
    },
  });
  const result = await tool.execute?.({ query: "Polyth", count: 3, freshness: "week" }, context);
  assert.deepEqual(received, { query: "Polyth", count: 3, freshness: "week" });
  assert.deepEqual(result?.metadata, { provider: "exa", count: 1, truncated: false });
  assert.deepEqual(JSON.parse(result!.output), {
    query: "Polyth",
    provider: "exa",
    results: [{
      rank: 1,
      title: "Polyth",
      url: "https://example.com/",
      snippet: "Docs",
      publishedAt: null,
    }],
    truncated: false,
  });
  assert.equal(tool.descriptor.kind === "tool" ? tool.descriptor.name : null, "web_search");
});

test("agent tool output carries result and query pictures only when there are some", async () => {
  const base = { rank: 1, title: "Cafe", url: "https://example.com/cafe", snippet: "Good", publishedAt: null };
  const withImages = createWebSearchAgentTool({
    async search() {
      return {
        query: "cafe",
        provider: "tavily",
        results: [{ ...base, image: "https://img.example.com/cafe.jpg" }, { ...base, rank: 2 }],
        images: [{ url: "https://img.example.com/q.jpg", description: "Interior" }],
        truncated: false,
      };
    },
  });
  const result = await withImages.execute?.({ query: "cafe" }, context);
  const parsed = JSON.parse(result!.output) as { results: Array<Record<string, unknown>>; images: unknown };
  assert.equal(parsed.results[0]?.image, "https://img.example.com/cafe.jpg");
  assert.equal("image" in parsed.results[1]!, false);
  assert.deepEqual(parsed.images, [{ url: "https://img.example.com/q.jpg", description: "Interior" }]);
  assert.equal(result?.metadata?.hasImages, true);
  assert.match(withImages.descriptor.kind === "tool" ? String(withImages.descriptor.description) : "", /never invent an image URL/);

  const plain = createWebSearchAgentTool({
    async search() { return { query: "cafe", provider: "tavily", results: [base], truncated: false }; },
  });
  const plainResult = await plain.execute?.({ query: "cafe" }, context);
  assert.equal(plainResult?.output, JSON.stringify({ query: "cafe", provider: "tavily", results: [base], truncated: false }));
  assert.equal(plainResult?.metadata?.hasImages, undefined);
});
