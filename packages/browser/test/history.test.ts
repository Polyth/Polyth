// The Browser start page's history: one short list per person per Space.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BROWSER_HISTORY_LIMIT,
  forgetBrowserHistory,
  historyUrl,
  readBrowserHistory,
  recordBrowserVisit,
} from "../src/history.ts";

function storage() {
  const root = mkdtempSync(join(tmpdir(), "polyth-browser-history-"));
  return { root, packageDir: (id: string) => join(root, "packages", id) };
}

test("a visit is remembered newest first, and a repeat moves to the top", async () => {
  const space = storage();
  await recordBrowserVisit(space, "alice", { url: "https://example.com/docs", title: "Docs" }, 1_000);
  await recordBrowserVisit(space, "alice", { url: "http://localhost:4400/", title: "Polyth" }, 2_000);
  await recordBrowserVisit(space, "alice", { url: "https://example.com/docs#install", title: "" }, 3_000);

  assert.deepEqual(await readBrowserHistory(space, "alice"), [
    // The fragment is not part of the address, and a visit without a title keeps the known one.
    { url: "https://example.com/docs", title: "Docs", visitedAt: 3_000, visits: 2 },
    { url: "http://localhost:4400/", title: "Polyth", visitedAt: 2_000, visits: 1 },
  ]);
});

test("one person's history is not another's, and the file is private", async () => {
  const space = storage();
  await recordBrowserVisit(space, "alice", { url: "https://alice.example/", title: "Alice" });
  await recordBrowserVisit(space, "bob", { url: "https://bob.example/", title: "Bob" });

  assert.deepEqual((await readBrowserHistory(space, "alice")).map((entry) => entry.url), ["https://alice.example/"]);
  assert.deepEqual((await readBrowserHistory(space, "bob")).map((entry) => entry.url), ["https://bob.example/"]);
  assert.deepEqual(await readBrowserHistory(space, "carol"), []);

  const dir = join(space.packageDir("browser"), "history");
  const files = readdirSync(dir);
  assert.equal(files.length, 2);
  for (const file of files) {
    assert.doesNotMatch(file, /alice|bob/, "the file name does not carry the person's id");
    if (process.platform !== "win32") assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600);
  }
});

test("addresses that must not be remembered are not", async () => {
  assert.equal(historyUrl("about:blank"), null);
  assert.equal(historyUrl("file:///etc/passwd"), null);
  assert.equal(historyUrl("javascript:alert(1)"), null);
  assert.equal(historyUrl("https://user:secret@example.com/"), null);
  assert.equal(historyUrl(`https://example.com/${"a".repeat(2_100)}`), null);
  assert.equal(historyUrl("not a url"), null);

  const space = storage();
  await recordBrowserVisit(space, "alice", { url: "https://user:secret@example.com/" });
  await recordBrowserVisit(space, "alice", { url: "about:blank" });
  assert.deepEqual(await readBrowserHistory(space, "alice"), []);
});

test("the list is bounded and concurrent visits all land", async () => {
  const space = storage();
  await Promise.all(
    Array.from({ length: BROWSER_HISTORY_LIMIT + 20 }, (_, index) =>
      recordBrowserVisit(space, "alice", { url: `https://example.com/${index}`, title: `Page ${index}` }, index + 1)),
  );
  const entries = await readBrowserHistory(space, "alice");
  assert.equal(entries.length, BROWSER_HISTORY_LIMIT);
  assert.equal(entries[0]!.url, `https://example.com/${BROWSER_HISTORY_LIMIT + 19}`);
  assert.equal(new Set(entries.map((entry) => entry.url)).size, BROWSER_HISTORY_LIMIT);
});

test("forgetting removes one address or everything, for that person only", async () => {
  const space = storage();
  await recordBrowserVisit(space, "alice", { url: "https://a.example/", title: "A" }, 1);
  await recordBrowserVisit(space, "alice", { url: "https://b.example/", title: "B" }, 2);
  await recordBrowserVisit(space, "bob", { url: "https://a.example/", title: "A" }, 3);

  assert.deepEqual((await forgetBrowserHistory(space, "alice", "https://a.example/")).map((entry) => entry.url), ["https://b.example/"]);
  assert.deepEqual((await forgetBrowserHistory(space, "alice", "https://unknown.example/")).map((entry) => entry.url), ["https://b.example/"]);
  assert.deepEqual(await forgetBrowserHistory(space, "alice"), []);
  assert.deepEqual(await readBrowserHistory(space, "alice"), []);
  assert.equal((await readBrowserHistory(space, "bob")).length, 1);
});
