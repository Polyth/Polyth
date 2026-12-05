// POST /api/browser/sessions/:id/snapshot passes the same gates as /context.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, SessionEvent } from "@polyth/contracts";
import {
  createBrowserArtifactStore,
  createBrowserService,
  createFakeDriver,
  createFakeProfileDriver,
  createProfileRegistry,
  newChatTabId,
  resetFakeProfileLocks,
} from "../src/index.ts";
import { BROWSER_REMOTE_ACCESS, browserRoutes } from "../src/serverEntry.ts";
import type { RouteRequest } from "../../server/src/http.ts";

// Every temporary directory this file makes is removed when it is done.
const temps: string[] = [];
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

const HOME = "http://127.0.0.1:5173/";

const makeBrowser = () => createBrowserService({
  driver: createFakeDriver({
    pages: { [HOME]: { title: "Home", elements: [{ tag: "h1", text: "Hello", bounds: { x: 0, y: 0, width: 50, height: 20 } }] } },
  }),
  allowedOrigins: () => ["http://127.0.0.1:5173"],
});

function routesFor(
  browser: ReturnType<typeof makeBrowser>,
  extra: Partial<Parameters<typeof browserRoutes>[0]> = {},
) {
  const events: string[] = [];
  const routes = browserRoutes({
    browser,
    append: async (sessionId: string, type: string, data: JsonObject): Promise<SessionEvent> => {
      events.push(type);
      return { sessionId, seq: 1, ts: 0, type, data } as unknown as SessionEvent;
    },
    shotsDir: join(temp("polyth-snaproute-shots-"), "shots"),
    artifacts: createBrowserArtifactStore(join(temp("polyth-snaproute-arts-"), "artifacts")),
    ...extra,
  });
  const call = async (path: string, body: Record<string, unknown> = {}) => {
    let status = 0;
    let payload: any;
    await routes({
      req: {}, res: {}, url: new URL(`http://x${path}`), path, method: "POST",
      body: async () => body,
      json: (code: number, value: unknown) => { status = code; payload = value; },
    } as unknown as RouteRequest);
    return { status, payload };
  };
  return { call, events };
}

const snapshotPath = (id: string) => `/api/browser/sessions/${id}/snapshot`;
const contextPath = (id: string) => `/api/browser/sessions/${id}/context`;

test("the snapshot route answers a snapshot and appends no session event", async () => {
  const browser = makeBrowser();
  try {
    const tab = await browser.create({ projectId: "p", sessionId: "chat", url: HOME });
    const { call, events } = routesFor(browser);
    const done = await call(snapshotPath(tab.id), { id: "s1" });
    assert.equal(done.status, 200);
    assert.equal(done.payload.snapshot.id, "s1");
    assert.equal(done.payload.snapshot.elements[0].text, "Hello");
    assert.ok(done.payload.snapshot.screenshot.id);
    assert.deepEqual(events, []);
    assert.equal((await call(snapshotPath(tab.id))).status, 400, "an id is required");

    browser.protectSecret(tab.id, "hunter2secret");
    const vault = await call(snapshotPath(tab.id), { id: "s2" });
    assert.equal(vault.status, 200);
    assert.equal(vault.payload.snapshot.screenshot, undefined);
    assert.equal(vault.payload.snapshot.elements.length, 1);
  } finally { await browser.closeAll(); }
});

test("a chat tab is forbidden", async () => {
  resetFakeProfileLocks();
  const profiles = createProfileRegistry({ driver: createFakeProfileDriver() });
  const chatTab = newChatTabId();
  profiles.registerTab("space:proj", chatTab, "profile-1");
  const browser = makeBrowser();
  const refused = await routesFor(browser, { profiles }).call(snapshotPath(chatTab), { id: "s" });
  assert.equal(refused.status, 403);
  assert.match(refused.payload.message, /chat-workspace-manual-only/);
});

test("a real tab of another Space, project or person is refused exactly as /context refuses it", async () => {
  const browser = makeBrowser();
  try {
    const owner = routesFor(browser, { userId: "alice", canAccess: async () => true });
    const created = await owner.call("/api/browser/sessions", { projectId: "p", sessionId: "chat", url: HOME });
    const foreign = created.payload.id as string;
    const context = { id: "c", type: "page", expectedRevision: browser.get(foreign)!.revision };
    const strangers = [
      // Another person in the same Space.
      routesFor(browser, { userId: "bob", canAccess: async () => true }),
      // A caller whose Space cannot open the tab's project or chat.
      routesFor(browser, { userId: "alice", canAccess: async (projectId, sessionId) => {
        assert.deepEqual([projectId, sessionId], ["p", "chat"]);
        return false;
      } }),
    ];
    for (const stranger of strangers) {
      const asContext = await stranger.call(contextPath(foreign), context);
      const asSnapshot = await stranger.call(snapshotPath(foreign), { id: "s" });
      const unknown = await stranger.call(snapshotPath("no-such-tab"), { id: "s" });
      assert.equal(asSnapshot.status, 404);
      assert.deepEqual(asSnapshot, asContext);
      assert.deepEqual(asSnapshot, unknown, "the answer does not show that the tab exists");
    }
    assert.equal((await owner.call(snapshotPath(foreign), { id: "s" })).status, 200);
  } finally { await browser.closeAll(); }
});

test("paired devices need the browser capability, as for /context", () => {
  const entryFor = (suffix: string) => BROWSER_REMOTE_ACCESS.http.find((entry) => entry.path === `/api/browser/sessions/:id/${suffix}`)!;
  const { path: _a, ...snapshot } = entryFor("snapshot");
  const { path: _b, ...context } = entryFor("context");
  assert.deepEqual(snapshot, context);
});
