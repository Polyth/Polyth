// Page snapshots: one screenshot and element list taken together, redacted and
// bounded; no pixels where a saved credential was used.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_SNAPSHOT_MAX_ELEMENTS, type BrowserSessionDto, type JsonObject } from "@polyth/contracts";
import {
  captureBrowserSnapshot,
  createBrowserArtifactStore,
  createBrowserService,
  createFakeDriver,
  type DriverPage,
} from "../src/index.ts";

// Every temporary directory this file makes is removed when it is done.
const temps: string[] = [];
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

const SECRET = "vault value+1234";
const HOME = "http://127.0.0.1:5173/";

const session: BrowserSessionDto = {
  id: "tab-1", projectId: "p", sessionId: "chat", url: HOME, title: "", status: "ready",
  revision: 7, viewport: { width: 800, height: 600 },
} as BrowserSessionDto;

const store = () => createBrowserArtifactStore(join(temp("polyth-snap-"), "artifacts"));

const button = (extra: Record<string, unknown> = {}): JsonObject =>
  ({ tag: "button", selector: "#save", bounds: { x: 10, y: 20, width: 100, height: 30 }, ...extra }) as JsonObject;

function fakePage(opts: {
  elements?: unknown[];
  /** One entry per `elements()` call; the last one repeats. */
  scrolls?: Array<{ x: number; y: number }>;
  url?: string;
  title?: string;
}) {
  const seen = { shots: 0, reads: 0 };
  const scrolls = opts.scrolls ?? [{ x: 0, y: 0 }];
  const page = {
    current: () => ({ url: opts.url ?? HOME, title: opts.title ?? "Page" }),
    async elements(max: number) {
      const scroll = scrolls[Math.min(seen.reads, scrolls.length - 1)]!;
      seen.reads += 1;
      // Each read lists where the page stood, so a stale list is visible.
      const listed = max > 0 ? opts.elements ?? [button({ name: `at ${scroll.y}` })] : [];
      return { scroll, elements: listed as JsonObject[] };
    },
    async screenshot() {
      seen.shots += 1;
      return { data: new Uint8Array([seen.shots]), mime: "image/jpeg" };
    },
  } as unknown as DriverPage;
  return { page, seen };
}

const capture = (page: DriverPage, extra: Partial<Parameters<typeof captureBrowserSnapshot>[0]> = {}) =>
  captureBrowserSnapshot({ id: "snap-1", session, page, artifacts: store(), allowScreenshot: true, ...extra });

test("a snapshot carries the tab, the viewport and a stored screenshot without its path", async () => {
  const artifacts = store();
  const { page } = fakePage({});
  const snapshot = await capture(page, { artifacts });
  assert.equal(snapshot.browserSessionId, "tab-1");
  assert.equal(snapshot.sessionId, "chat");
  assert.equal(snapshot.frameRevision, 7);
  assert.deepEqual(snapshot.viewport, { width: 800, height: 600 });
  assert.deepEqual(Object.keys(snapshot.screenshot!).sort(), ["id", "mime", "size"]);
  assert.equal(snapshot.screenshot!.id, "snap-1-snapshot");
  assert.deepEqual([...(await artifacts.read("snap-1-snapshot"))!.data], [1]);
});

test("a known secret appears nowhere: url, title or any element string", async () => {
  const escaped = "vault\\ value\\+1234";
  const { page } = fakePage({
    url: `http://user:pw@127.0.0.1:5173/reset/${encodeURIComponent(SECRET)}?t=${encodeURIComponent(SECRET)}#x`,
    title: `Welcome ${SECRET}`,
    elements: [
      button({ selector: `[data-testid="${SECRET}"]`, name: SECRET, text: `token ${SECRET}`, role: SECRET }),
      button({ selector: `#${escaped}` }),
      button({ text: `${"a".repeat(115)}${SECRET}` }),
    ],
  });
  const snapshot = await capture(page, { strictSecrets: [SECRET] });
  const wire = JSON.stringify(snapshot);
  for (const leak of ["vault value", "vault%20value", "vault\\\\ value", "user:pw", "vault\\"]) {
    assert.equal(wire.includes(leak), false, leak);
  }
  assert.match(snapshot.title, /\[redacted\]/);
  assert.equal(snapshot.elements.length, 3);
  assert.equal(snapshot.elements[1]!.selector, undefined, "an escaped secret drops the selector");
  // Cut after redaction: no half secret at the end of a long string.
  assert.equal(snapshot.elements[2]!.text!.includes("vault"), false);
});

test("a secret with line breaks is redacted in its collapsed form too", async () => {
  const { page } = fakePage({ elements: [button({ text: "line-one line-two" })] });
  const snapshot = await capture(page, { strictSecrets: ["line-one\n  line-two"] });
  assert.equal(snapshot.elements[0]!.text, "[redacted]");
});

test("elements are capped in number and every string in length", async () => {
  const long = "x".repeat(2_000);
  const { page } = fakePage({
    elements: Array.from({ length: BROWSER_SNAPSHOT_MAX_ELEMENTS + 20 }, () =>
      button({ selector: long, name: long, text: long, role: long })),
  });
  const snapshot = await capture(page);
  assert.equal(snapshot.elements.length, BROWSER_SNAPSHOT_MAX_ELEMENTS);
  const first = snapshot.elements[0]!;
  assert.deepEqual(
    [first.selector!.length, first.name!.length, first.text!.length, first.role!.length],
    [300, 120, 120, 40],
  );
});

test("malformed elements are dropped and bounds are clamped to the viewport", async () => {
  const { page } = fakePage({
    elements: [
      null,
      "button",
      button({ tag: "BUTTON" }),
      button({ tag: "x".repeat(41) }),
      button({ tag: "<script>" }),
      button({ bounds: undefined }),
      button({ bounds: { x: Number.NaN, y: 0, width: 10, height: 10 } }),
      button({ bounds: { x: "1", y: 0, width: 10, height: 10 } }),
      button({ bounds: { x: 900, y: 0, width: 10, height: 10 } }),
      button({ tag: "a", bounds: { x: -50, y: 590, width: 2_000, height: 100 }, name: 5, value: "typed" }),
    ],
  });
  const snapshot = await capture(page);
  assert.deepEqual(snapshot.elements, [
    { selector: "#save", tag: "a", bounds: { x: 0, y: 590, width: 800, height: 10 } },
  ]);
});

test("a page that scrolls during the capture is captured again and the second result kept", async () => {
  const moved = fakePage({ scrolls: [{ x: 0, y: 0 }, { x: 0, y: 50 }, { x: 0, y: 90 }, { x: 0, y: 120 }] });
  const artifacts = store();
  const snapshot = await capture(moved.page, { artifacts });
  assert.equal(moved.seen.shots, 2, "retried exactly once, even though it moved again");
  assert.deepEqual(snapshot.scroll, { x: 0, y: 90 });
  assert.equal(snapshot.elements[0]!.name, "at 90");
  assert.deepEqual([...(await artifacts.read(snapshot.screenshot!.id))!.data], [2]);

  const still = fakePage({});
  await capture(still.page);
  assert.equal(still.seen.shots, 1);
});

test("without pixels allowed there are elements and nothing stored", async () => {
  const artifacts = store();
  const { page } = fakePage({});
  const snapshot = await capture(page, { artifacts, allowScreenshot: false });
  assert.equal(snapshot.screenshot, undefined);
  assert.equal(snapshot.elements.length, 1);
  assert.equal(await artifacts.read("snap-1-snapshot"), null);
});

test("a driver without an element list yields none and no scroll", async () => {
  const { page } = fakePage({});
  delete (page as { elements?: unknown }).elements;
  const snapshot = await capture(page);
  assert.deepEqual([snapshot.elements, snapshot.scroll], [[], { x: 0, y: 0 }]);
});

test("a bad id is refused before the page is read", async () => {
  for (const id of ["", "x".repeat(101), 7, undefined]) {
    const { page, seen } = fakePage({});
    await assert.rejects(capture(page, { id: id as string }), { code: "invalid-input" });
    assert.equal(seen.shots + seen.reads, 0);
  }
});

test("the service stops taking pixels once a Vault secret was used, and records no event", async () => {
  const events: string[] = [];
  const browser = createBrowserService({
    driver: createFakeDriver({
      pages: { [HOME]: { title: "App", scroll: { x: 0, y: 4 }, elements: [button({ text: `hi ${SECRET}` })] } },
    }),
    allowedOrigins: () => ["http://127.0.0.1:5173"],
    append: async (_sessionId, type) => { events.push(type); },
  });
  try {
    const tab = await browser.create({ projectId: "p", sessionId: "chat", url: HOME });
    events.length = 0;
    const before = await browser.captureSnapshot(tab.id, { id: "before" }, store());
    assert.ok(before.screenshot);
    assert.deepEqual(before.scroll, { x: 0, y: 4 });
    browser.protectSecret(tab.id, SECRET);
    const after = await browser.captureSnapshot(tab.id, { id: "after" }, store());
    assert.equal(after.screenshot, undefined);
    assert.equal(after.elements[0]!.text, "hi [redacted]");
    assert.deepEqual(events, []);
    await assert.rejects(browser.captureSnapshot("nope", { id: "x" }, store()), { code: "not-found" });
  } finally { await browser.closeAll(); }
});

test("an element's state is only what the contract names, and redacted", async () => {
  const { page } = fakePage({ elements: [
    button({ tag: "select", state: { selected: `Key ${SECRET}`, required: true, length: 12, raw: "typed" } }),
    button({ tag: "input", state: { value: "typed text", checked: "yes", disabled: "no" } }),
    button({ tag: "input", state: { value: "filled", checked: "mixed", expanded: false } }),
  ] });
  const { elements } = await capture(page, { strictSecrets: [SECRET] });
  assert.deepEqual(elements.map((element) => element.state), [
    { required: true, selected: "Key [redacted]" },
    undefined,
    { value: "filled", checked: "mixed", expanded: false },
  ]);
});
