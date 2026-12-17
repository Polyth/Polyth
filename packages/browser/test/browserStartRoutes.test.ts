// Start-page routes: a person's own history, written by their own navigations,
// and the host's running web servers for callers who may see them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, SessionEvent, SpaceStorage } from "@polyth/contracts";
import { createBrowserArtifactStore, createBrowserService, createFakeDriver } from "@polyth/browser";
import { BROWSER_REMOTE_ACCESS, browserRoutes, mayListLocalServers } from "../src/serverEntry.ts";
import type { LocalServerFinder } from "../src/localServers.ts";
import type { RouteRequest } from "../../server/src/http.ts";

const HOME = "http://127.0.0.1:5173/";

function makeSpace() {
  const root = mkdtempSync(join(tmpdir(), "polyth-browser-start-"));
  const storage = { root, packageDir: (id: string) => join(root, "packages", id), path: (relative: string) => join(root, relative) } as SpaceStorage;
  const append = async (sessionId: string, type: string, data: JsonObject): Promise<SessionEvent> =>
    ({ sessionId, seq: 1, ts: Date.now(), type, data }) as unknown as SessionEvent;
  const browser = createBrowserService({
    driver: createFakeDriver({
      pages: {
        [HOME]: { title: "App", text: "hello" },
        [`${HOME}next`]: { title: "Next", text: "next page" },
      },
    }),
    append,
    allowedOrigins: () => ["http://127.0.0.1:5173"],
  });
  const as = (userId: string | undefined, localServers?: LocalServerFinder) => {
    const routes = browserRoutes({
      browser,
      append,
      storage,
      ...(userId ? { userId } : {}),
      ...(localServers ? { localServers } : {}),
      shotsDir: join(root, "shots"),
      artifacts: createBrowserArtifactStore(join(root, "artifacts")),
    });
    return async (method: string, path: string, body: Record<string, unknown> = {}, query = "") => {
      let status = 0;
      let payload: unknown;
      const rc = {
        req: {}, res: {},
        url: new URL(`http://x${path}${query}`),
        path, method,
        body: async () => body,
        json: (code: number, b: unknown) => { status = code; payload = b; },
      } as unknown as RouteRequest;
      await routes(rc);
      return { status, payload: payload as Record<string, unknown> };
    };
  };
  return { as };
}

type Start = { history: Array<{ url: string; title: string; visits: number }>; localServers: boolean };

/** History is written after the response; wait for the expected state instead of sleeping. */
async function historyOf(
  call: ReturnType<ReturnType<typeof makeSpace>["as"]>,
  expected: number | ((history: Start["history"]) => boolean),
): Promise<Start["history"]> {
  const reached = typeof expected === "number" ? (history: Start["history"]) => history.length === expected : expected;
  for (let attempt = 0; attempt < 100; attempt++) {
    const start = (await call("GET", "/api/browser/start")).payload as unknown as Start;
    if (reached(start.history)) return start.history;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return ((await call("GET", "/api/browser/start")).payload as unknown as Start).history;
}

test("a person's own navigations become their history; an agent's do not", async () => {
  const { as } = makeSpace();
  const alice = as("alice");

  assert.deepEqual((await alice("GET", "/api/browser/start")).payload, { history: [], localServers: false });

  const created = await alice("POST", "/api/browser/sessions", { projectId: "p1", url: HOME });
  const id = String(created.payload.id);
  assert.deepEqual((await historyOf(alice, 1)).map((entry) => [entry.url, entry.title]), [[HOME, "App"]]);

  await alice("POST", `/api/browser/sessions/${id}/navigate`, { url: `${HOME}next`, actor: "agent" });
  await alice("POST", `/api/browser/sessions/${id}/navigate`, { url: HOME, actor: "user" });
  const history = await historyOf(alice, (entries) => entries[0]?.visits === 2);
  assert.deepEqual(history.map((entry) => [entry.url, entry.visits]), [[HOME, 2]], "the agent's page is not in the list");

  await alice("POST", `/api/browser/sessions/${id}/navigate`, { url: `${HOME}next`, actor: "user" });
  assert.deepEqual((await historyOf(alice, 2)).map((entry) => entry.title), ["Next", "App"]);
});

test("a navigation that did not happen is not remembered", async () => {
  const { as } = makeSpace();
  const alice = as("alice");
  const created = await alice("POST", "/api/browser/sessions", { projectId: "p1" });
  const id = String(created.payload.id);
  // An origin that is not open to this browser answers with an approval request or an error, not a visit.
  const blocked = await alice("POST", `/api/browser/sessions/${id}/navigate`, { url: "https://unlisted.example/", actor: "user" });
  assert.ok(blocked.payload.approval || blocked.payload.error, JSON.stringify(blocked.payload));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(await historyOf(alice, 0), []);
});

test("history belongs to one person: others neither read nor clear it", async () => {
  const { as } = makeSpace();
  const alice = as("alice");
  const bob = as("bob");
  const nobody = as(undefined);

  await alice("POST", "/api/browser/sessions", { projectId: "p1", url: HOME });
  await historyOf(alice, 1);

  assert.deepEqual(await historyOf(bob, 0), []);
  assert.deepEqual(await historyOf(nobody, 0), []);
  assert.deepEqual((await bob("DELETE", "/api/browser/history")).payload, { history: [] });
  assert.deepEqual((await nobody("DELETE", "/api/browser/history")).payload, { history: [] });
  assert.equal((await historyOf(alice, 1)).length, 1, "another person's clear leaves it alone");

  // Server work without a person keeps no history at all.
  await nobody("POST", "/api/browser/sessions", { projectId: "p1", url: HOME });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(await historyOf(nobody, 0), []);

  assert.deepEqual(
    (await alice("DELETE", "/api/browser/history", {}, `?url=${encodeURIComponent(HOME)}`)).payload,
    { history: [] },
  );
  assert.deepEqual(await historyOf(alice, 0), []);
});

test("local servers are listed only through the finder the caller was given", async () => {
  const { as } = makeSpace();
  let scans = 0;
  const finder: LocalServerFinder = {
    list: async () => {
      scans += 1;
      return [{ port: 3000, url: "http://localhost:3000/", title: "Grafana" }];
    },
  };

  const without = as("alice");
  assert.equal(((await without("GET", "/api/browser/start")).payload as unknown as Start).localServers, false);
  assert.equal((await without("GET", "/api/browser/local-servers")).status, 403);
  assert.equal(scans, 0);

  const allowed = as("alice", finder);
  assert.equal(((await allowed("GET", "/api/browser/start")).payload as unknown as Start).localServers, true);
  assert.equal(scans, 0, "opening the start page does not scan the host");
  assert.deepEqual((await allowed("GET", "/api/browser/local-servers")).payload, {
    servers: [{ port: 3000, url: "http://localhost:3000/", title: "Grafana" }],
  });
});

test("who may list the host's servers follows host execution", () => {
  assert.equal(mayListLocalServers({ deployment: "local-trusted", role: "owner" }), true);
  assert.equal(mayListLocalServers({ deployment: "server-trusted", role: "member" }), true);
  assert.equal(mayListLocalServers({ deployment: "server-trusted", role: "viewer" }), false);
  assert.equal(mayListLocalServers({ deployment: "multi-tenant-sandboxed", role: "owner" }), false);
});

test("paired devices reach the start-page routes through the Browser capability", () => {
  const declared = BROWSER_REMOTE_ACCESS.http.map((route) => `${route.methods.join("|")} ${route.path} ${route.mutation}`);
  assert.ok(declared.includes("GET /api/browser/start false"));
  assert.ok(declared.includes("DELETE /api/browser/history true"));
  assert.ok(declared.includes("GET /api/browser/local-servers false"));
});
