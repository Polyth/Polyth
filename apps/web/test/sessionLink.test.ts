import test from "node:test";
import assert from "node:assert/strict";
import { parseSessionLink, sessionLinkUrl } from "../src/sessionLink.ts";

test("a chat link opens back to the same project and chat", () => {
  for (const [origin, project, session] of [
    ["https://polyth.example.org", "proj-1", "sess-1"],
    ["http://127.0.0.1:4400", "p/with slash", "s?x=1&y#z"],
    ["https://host.example.org:8443", "проєкт", "abc_DEF-123"],
  ] as const) {
    const link = sessionLinkUrl(origin, project, session);
    assert.ok(link, origin);
    assert.deepEqual(parseSessionLink(link), { projectId: project, sessionId: session });
  }
});

test("a page without a web address gives no link, and a link without a chat opens none", () => {
  assert.equal(sessionLinkUrl("capacitor://localhost", "p", "s"), null);
  assert.equal(sessionLinkUrl("", "p", "s"), null);
  assert.equal(sessionLinkUrl("https://a.example.org", "", "s"), null);
  assert.equal(parseSessionLink("https://a.example.org/p/proj"), null);
  assert.equal(parseSessionLink("not a url"), null);
});
