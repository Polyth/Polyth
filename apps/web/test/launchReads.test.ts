// The launch asks for its first screen before the app's code is there to do it.
// These tests keep the two lists of addresses the same.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1:41873/" });
Object.assign(globalThis, { window: dom as unknown as typeof globalThis & Window, document: dom.document as unknown as Document });
for (const name of ["navigator", "localStorage", "location", "HTMLElement"] as const) {
  Object.defineProperty(globalThis, name, { value: (dom as unknown as Record<string, unknown>)[name], configurable: true });
}

const asked: string[] = [];
const answers: Record<string, unknown> = {
  "/api/spaces": { spaces: [], user: { id: "usr_owner" } },
  "/api/sessions/s1": { id: "s1", projectId: "p1", title: "T", status: "idle", createdAt: 1, updatedAt: 1 },
  "/api/sessions/s1/events/forward": { events: [], cursor: 0, highWater: 0, complete: true },
  "/api/settings/client": { rev: 1, settings: {} },
  "/api/packages": { packages: [] },
  "/api/package-assets/manifest": { packages: [] },
  "/packages-manifest.json": { packages: [] },
};
(globalThis as { fetch?: unknown }).fetch = async (url: string) => {
  asked.push(String(url));
  return new Response(JSON.stringify(answers[String(url).split("?")[0]!] ?? []), { status: 200 });
};

const { dropEarlyReads } = await import("@polyth/contracts/early-reads");
const { launchReadsFor, startLaunchReads } = await import("../src/launchReads.ts");
const { api } = await import("@polyth/session/web-api");
const { openSession } = await import("../src/init.ts");
const { loadWebPackageCatalog } = await import("../src/packages/webEntries.ts");
const store = await import("../src/store.ts");

afterEach(() => { dropEarlyReads(); });

const page = (path: string) => new URL(path, "http://127.0.0.1:41873");
const paths = (path: string, remembered: { projectId: string | null; sessionId: string | null }): string[] =>
  launchReadsFor(page(path), remembered).map((read) => read.path);

test("the app takes every read of the launch instead of asking again", async () => {
  localStorage.setItem("polyth.activeProjectId", "p1");
  localStorage.setItem("polyth.activeSessionId", "s1");
  startLaunchReads();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const early = [...asked];
  assert.deepEqual(early, paths("/", { projectId: "p1", sessionId: "s1" }));

  asked.length = 0;
  await Promise.all([
    openSession("s1", { showChat: false }), api.spaces(), api.clientSettings(), api.listProjects(),
    api.gitStatus("p1"), api.packagesList(), loadWebPackageCatalog(),
  ]);
  assert.equal(store.getState().activeSessionId, "s1");
  // Once the chat is on screen its record is checked again; that is not the open's read.
  const revalidated = asked.indexOf("/api/sessions/s1");
  if (revalidated >= 0) asked.splice(revalidated, 1);
  assert.deepEqual(early.filter((path) => asked.includes(path)), [], "asked for twice");
});

test("the chat it reopens is read first", () => {
  const remembered = { projectId: "p1", sessionId: "s1" };
  const chat = ["/api/sessions/s1/events?afterSeq=0&limit=400&prefetch=1", "/api/sessions/s1"];
  assert.deepEqual(paths("/", remembered).slice(1, 3), chat);
  assert.deepEqual(paths("/p/p1", remembered).slice(1, 3), chat);
  assert.equal(paths("/p/p1/s/s2", remembered)[1], "/api/sessions/s2/events?afterSeq=0&limit=400&prefetch=1", "a link's chat wins");
});

test("a chat this launch will not open is not read", () => {
  const remembered = { projectId: "p1", sessionId: "s1" };
  const chats = (list: string[]): string[] => list.filter((path) => path.startsWith("/api/sessions/"));
  assert.deepEqual(chats(paths("/p/p2", remembered)), [], "a link to another project");
  assert.deepEqual(chats(paths("/?nativePushOpen=0b0f6b8e-5d0c-4c39-8f5e-0f4b7d5f1c11", remembered)), [], "a tapped notification");
  assert.deepEqual(chats(paths("/", { projectId: "p1", sessionId: null })), [], "New Chat");
  assert.deepEqual(paths("/", { projectId: null, sessionId: null }).filter((path) => path.includes("projectId")), []);
});

test("a page served directly does not ask for the proxy's package mirror", () => {
  const direct = launchReadsFor(new URL("https://polyth.example/"), { projectId: null, sessionId: null });
  assert.ok(!direct.some((read) => read.path.startsWith("/api/package-assets/")));
});
