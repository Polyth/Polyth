// A phone shows one Space at a time, but its person belongs to every Space
// they joined on the server. Push registration goes to each of them, and a
// tapped notice of another Space moves the phone into that Space.
import assert from "node:assert/strict";
import test from "node:test";

const SUB = `sub_${"B".repeat(22)}`;
const TOKEN = "cd".repeat(32);
const ID = "0b9a3c2e-1f4d-4a8b-9c7e-2d5f6a7b8c9d";
const native = { mapping: false };
const registered = new Set<string>();
const calls: { method: string; path: string; space: string | undefined }[] = [];
const assigned: string[] = [];

const store = new Map<string, string>();
const location = {
  search: `?nativePushOpen=${ID}`,
  href: `http://polyth.test/?nativePushOpen=${ID}`,
  assign: (url: string) => { assigned.push(url); },
};
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  },
  location,
  history: { state: null, replaceState: () => undefined },
  window: { location, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => true },
  CapacitorCustomPlatform: { name: "ios" },
  Capacitor: {
    PluginHeaders: [{
      name: "PolythPush",
      methods: ["getStatus", "enable", "disable", "setForeground", "consumePendingOpen", "claimPendingOpen", "settlePendingOpen"]
        .map((name) => ({ name, rtype: "promise" })),
    }],
    nativePromise: async (_plugin: string, method: string) => {
      if (method === "getStatus") {
        return native.mapping
          ? { state: "enabled", subscriptionId: SUB, providerToken: TOKEN, environment: "production" }
          : { state: "disabled" };
      }
      if (method === "enable") { native.mapping = true; return { subscriptionId: SUB, providerToken: TOKEN, environment: "production" }; }
      if (method === "disable") { native.mapping = false; return { ok: true }; }
      return {};
    },
  },
  fetch: async (input: string, init: RequestInit = {}) => {
    const path = new URL(String(input), "http://polyth.test").pathname;
    const method = init.method ?? "GET";
    const space = new Headers(init.headers).get("x-polyth-space") ?? undefined;
    calls.push({ method, path, space });
    const spaces = [{ id: "main", name: "Main" }, { id: "team", name: "Team" }];
    if (path === "/api/spaces") return Response.json({ spaces, joined: [], activeSpaceId: "main", canCreate: false });
    if (path === "/api/spaces/team/activate") return Response.json({ spaces, joined: [], activeSpaceId: "team", canCreate: false });
    if (path === `/api/notifications/${ID}`) {
      // The notice is kept in the inbox of the Space its chat belongs to.
      return space === "team"
        ? Response.json({ id: ID, sessionId: "chat-9", projectId: "proj-3", ts: 1, read: false, kind: "done" })
        : Response.json({ error: "not-found" }, { status: 404 });
    }
    if (path === "/api/notifications/read") return Response.json({ unread: 0 });
    const key = space ?? "open";
    if (method === "POST") registered.add(key);
    if (method === "DELETE") registered.delete(key);
    return Response.json({ enabled: true, subscribed: registered.has(key), subscriptionId: registered.has(key) ? SUB : undefined, ok: true });
  },
});

const push = await import("../src/nativePush.ts");

const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

test("enabling registers the phone in every Space of the person", async () => {
  await push.enableNativePushForCurrentAccount();
  await settle();
  assert.ok(registered.has("open"), "the open Space, as before");
  assert.ok(registered.has("team"), "the person's other Space, by name");
  assert.ok(!registered.has("main"), "the open Space is not registered twice");
});

test("a tapped notice of another Space opens its chat in that Space", async () => {
  calls.length = 0;
  await push.openPendingNativePushAfterHydration();
  assert.deepEqual(
    calls.filter((call) => call.path === `/api/notifications/${ID}`).map((call) => call.space),
    [undefined, "team"],
    "the open Space first, then the person's other Spaces",
  );
  assert.ok(calls.some((call) => call.method === "POST" && call.path === "/api/spaces/team/activate"), "switched to the notice's Space");
  assert.equal(assigned.length, 1);
  assert.match(assigned[0]!, /proj-3/u);
  assert.match(assigned[0]!, /chat-9/u);
  assert.ok(
    calls.some((call) => call.path === "/api/notifications/read" && call.space === "team"),
    "read in the inbox that holds it",
  );
});

test("turning push off unregisters every Space", async () => {
  await push.disableNativePushForCurrentAccount();
  assert.equal(registered.size, 0);
});
