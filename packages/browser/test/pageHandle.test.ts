import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserPageSnapshot } from "@polyth/contracts";
import { createPageHandle, snapshotFromDto } from "../widgets/pageHandle.ts";

const dto: BrowserPageSnapshot = {
  id: "s1", browserSessionId: "tab-1", projectId: "p", frameRevision: 3,
  url: "https://example.test/", title: "Example",
  viewport: { width: 800, height: 600 }, scroll: { x: 0, y: 40 }, capturedAt: "2026-01-01T00:00:00.000Z",
  screenshot: { id: "s1-snapshot", mime: "image/jpeg", size: 10 },
  elements: [{ tag: "button", selector: "#go", role: "button", name: "Go", text: "Go", bounds: { x: 1, y: 2, width: 3, height: 4 } }],
};
const artifactUrl = (id: string) => `/artifacts/${id}`;

test("a snapshot maps to the web shape", () => {
  assert.deepEqual(snapshotFromDto(dto, artifactUrl), {
    id: "s1",
    image: { url: "/artifacts/s1-snapshot", width: 800, height: 600 },
    title: "Example",
    url: "https://example.test/",
    viewport: { width: 800, height: 600 },
    scroll: { x: 0, y: 40 },
    capturedAt: "2026-01-01T00:00:00.000Z",
    elements: [{ tag: "button", selector: "#go", role: "button", name: "Go", text: "Go", rect: { x: 1, y: 2, width: 3, height: 4 } }],
    tabId: "tab-1",
  });
  const { screenshot: _none, ...textOnly } = dto;
  assert.equal(snapshotFromDto(textOnly, artifactUrl).image, null);
});

test("the handle posts a fresh id each time and rejects with the person's message", async () => {
  const posts: Array<{ path: string; method?: string; id: string }> = [];
  let ids = 0;
  let fail = false;
  const handle = createPageHandle({
    browserSessionId: "tab/1",
    request: async <T>(path: string, init?: RequestInit) => {
      if (fail) throw new Error("HTTP 404");
      posts.push({ path, method: init?.method, id: JSON.parse(String(init?.body)).id });
      return { snapshot: dto } as T;
    },
    artifactUrl,
    newId: () => `id-${++ids}`,
    errorText: (cause) => `Could not read the page: ${(cause as Error).message}`,
  });
  assert.equal(handle.id, "tab/1");
  assert.equal((await handle.snapshot()).image?.url, "/artifacts/s1-snapshot");
  await handle.snapshot();
  assert.deepEqual(posts, [
    { path: "/api/browser/sessions/tab%2F1/snapshot", method: "POST", id: "id-1" },
    { path: "/api/browser/sessions/tab%2F1/snapshot", method: "POST", id: "id-2" },
  ]);
  fail = true;
  await assert.rejects(handle.snapshot(), { message: "Could not read the page: HTTP 404" });
});
