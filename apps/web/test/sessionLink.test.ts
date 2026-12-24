import test from "node:test";
import assert from "node:assert/strict";
import { chatOfAddress, parseSessionLink, sessionCopyTarget, sessionLinkUrl } from "../src/sessionLink.ts";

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

test("a chat menu copies one thing: the link where there is one, else the bare id", () => {
  assert.deepEqual(sessionCopyTarget("https://a.example.org", "p", "s"), { text: "https://a.example.org/p/p/s/s", link: true });
  assert.deepEqual(sessionCopyTarget("capacitor://localhost", "p", "s"), { text: "s", link: false });
  assert.deepEqual(sessionCopyTarget(null, "p", "s"), { text: "s", link: false });
});

test("an address names a chat wherever Polyth is served from, and only as a whole one", () => {
  for (const address of [
    "https://a.example.org/p/proj/s/c1", "http://127.0.0.1:4400/p/proj/s/c1/", "https://a.example.org/base/p/proj/s/c1",
    "https://a.example.org/?session=c1", "/p/proj/s/c1", "polyth://open/p/proj/s/c1", "polyth://open?session=c1",
  ]) assert.equal(chatOfAddress(address), "c1", address);
  assert.equal(chatOfAddress("https://a.example.org/p/x/s/%D1%87%D0%B0%D1%82"), "чат");
  for (const address of [
    "", "c1", "p/proj/s/c1", "/s/c1", "/p/proj", "https://a.example.org/p/proj", "https://a.example.org/p/proj/s/c1/files",
    "https://a.example.org/p/x/s/%zz", "http://", "//a.example.org/p/proj/s/c1",
  ]) assert.equal(chatOfAddress(address), undefined, address);
});
