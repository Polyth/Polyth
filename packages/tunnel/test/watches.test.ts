import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthPrincipal, RouteRequest, SpaceContext } from "@polyth/contracts";
import { REMOTE_CAPABILITY, WATCH_COMPANION_GRANTS } from "@polyth/contracts";
import { createTunnelStore, grantsForProfile } from "../src/index.ts";
import { TunnelEventBus } from "../src/events.ts";
import { companionResolver, revokeAccountDevices, tunnelRoutes } from "../src/serverEntry.ts";
import { WATCH_CODE_MISSES, WATCH_CODE_TTL_MS, createWatchCodes } from "../src/watches.ts";
import type { TunnelWatchCodeDto, TunnelWatchesDto } from "../src/watchesDto.ts";

const spaceOf = (userId: string) =>
  ({ spaceId: "spc_a", spaceSlug: "a", userId, role: "owner", deployment: "local-trusted", storageDir: "/x" }) as SpaceContext;
const signedIn = (userId: string) =>
  ({ kind: "ui-session", sessionId: "s", rememberedDeviceId: "s", userId }) as AuthPrincipal;

function rig(t: test.TestContext, origin: string | null = "https://polyth.example.com:8443") {
  const dir = mkdtempSync(join(tmpdir(), "polyth-tunnel-watches-"));
  const path = join(dir, "tunnel.db");
  const store = createTunnelStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const clock = { now: 1_000_000 };
  const events = new TunnelEventBus();
  const codes = createWatchCodes({ now: () => clock.now });
  const resolver = companionResolver(store, {
    now: () => clock.now, codes, connected: ({ id, userId }) => events.emit("tunnel/watch-connected", { id }, userId),
    released: ({ id, userId }) => events.emit("tunnel/watch-removed", { id }, userId),
  });
  const routes = tunnelRoutes({
    store, events, host: () => null, connections: new Map(),
    status: async () => ({}), diagnostics: async () => ({}), closeDeviceSockets() {},
    publicOrigin: () => origin, watchCodes: codes,
  });
  const call = async <T = Record<string, unknown>>(method: string, route: string, userId = "usr_a", principal = signedIn(userId)) => {
    let status = 0; let body: unknown;
    const rc = {
      req: {} as never, res: {} as never, url: new URL(`http://x${route}`), path: route, method,
      ingress: { kind: "public-http", listenerId: "public", loopback: false, secure: true }, principal, space: spaceOf(userId),
      requireCapability() {}, body: async () => ({}), json(code: number, value: unknown) { status = code; body = value; },
    } as unknown as RouteRequest;
    assert.equal(await routes(rc), true);
    return { status, body: body as T };
  };
  const code = async (userId = "usr_a") => (await call<TunnelWatchCodeDto>("POST", "/api/tunnel/watches/code", userId)).body;
  const list = async (userId = "usr_a") => (await call<TunnelWatchesDto>("GET", "/api/tunnel/watches", userId)).body;
  return { path, store, clock, events, codes, resolver, call, code, list };
}

const notFound = (error: Error & { code?: string }) => error.code === "not-found";
const grantsOf = (principal: AuthPrincipal | null) => principal && "grants" in principal ? principal.grants : undefined;

test("a watch without a phone trades its one-time code for a token of its own person", async (t) => {
  const r = rig(t);
  assert.deepEqual(await r.list(), { address: "polyth.example.com:8443", codeExpiresAt: null, watches: [] });
  const issued = await r.code();
  assert.match(issued.code, /^\d{8}$/);
  assert.equal(issued.address, "polyth.example.com:8443");
  assert.equal(issued.expiresAt, r.clock.now + WATCH_CODE_TTL_MS);
  assert.equal((await r.list()).codeExpiresAt, issued.expiresAt);

  const claimed = r.resolver.claim({ code: issued.code, label: "  Serial\n\u0007watch  " });
  assert.equal(claimed?.userId, "usr_a");
  assert.equal(r.resolver.claim({ code: issued.code, label: "again" }), null, "a code works once");
  assert.equal(r.events.snapshot(0, "usr_a").events.at(-1)?.type, "tunnel/watch-connected");
  assert.equal(r.events.snapshot(0, "usr_b").events.length, 0, "nobody else hears of it");

  const principal = r.resolver.resolve(claimed!.token);
  assert.equal((principal as { userId?: string }).userId, "usr_a");
  assert.equal(principal?.kind === "access-token" && principal.tokenKind, "companion");
  assert.deepEqual(grantsOf(principal), [...WATCH_COMPANION_GRANTS], "what a watch does, nothing wider");
  assert.ok(!WATCH_COMPANION_GRANTS.includes(REMOTE_CAPABILITY.deviceFullAccess));

  const page = await r.list();
  assert.equal(page.codeExpiresAt, null);
  assert.deepEqual(page.watches.map(({ label, phone }) => ({ label, phone })), [{ label: "Serial watch", phone: undefined }]);
  assert.ok(page.watches[0]!.lastUsedAt);
  assert.ok(!JSON.stringify(page).includes("pwc_"));
  assert.ok(!readFileSync(r.path).includes(claimed!.token), "only a hash is stored");
});

test("a code is one person's, replaced by the next, short-lived and worth few guesses", async (t) => {
  const r = rig(t);
  const old = await r.code();
  const fresh = await r.code();
  const other = await r.code("usr_b");
  assert.equal(r.resolver.claim({ code: old.code, label: "" }), null);
  assert.equal(r.resolver.claim({ code: other.code, label: "" })?.userId, "usr_b");
  assert.equal(r.resolver.claim({ code: fresh.code, label: "" })?.userId, "usr_a");

  const late = await r.code();
  r.clock.now += WATCH_CODE_TTL_MS;
  assert.equal(r.resolver.claim({ code: late.code, label: "" }), null);

  const guessed = await r.code();
  for (let miss = 0; miss < WATCH_CODE_MISSES; miss += 1) assert.equal(r.resolver.claim({ code: "nope", label: "" }), null);
  assert.equal(r.resolver.claim({ code: guessed.code, label: "" }), null, "the code died with the guesses");
  assert.equal((await r.list()).codeExpiresAt, null, "and the page can tell");

  const dropped = await r.code();
  assert.equal((await r.call("DELETE", "/api/tunnel/watches/code")).status, 200);
  assert.equal(r.resolver.claim({ code: dropped.code, label: "" }), null);
});

test("a watch is removed by its own person only, and its token ends with it", async (t) => {
  const r = rig(t);
  const { token } = r.resolver.claim({ code: (await r.code()).code, label: "Mine" })!;
  const principal = r.resolver.resolve(token);
  const tokenId = principal?.kind === "access-token" ? principal.tokenId : "";
  assert.ok(r.resolver.refresh(tokenId));
  assert.equal(r.resolver.refresh(tokenId.replace("watch:", "companion:")), null);
  const { id } = (await r.list()).watches[0]!;
  assert.deepEqual((await r.list("usr_b")).watches, []);
  await assert.rejects(() => r.call("DELETE", `/api/tunnel/watches/${id}`, "usr_b"), notFound);
  assert.ok(r.resolver.resolve(token));
  assert.equal((await r.call("DELETE", `/api/tunnel/watches/${id}`)).status, 200);
  assert.equal(r.resolver.resolve(token), null);
  assert.equal(r.resolver.refresh(tokenId), null);
  await assert.rejects(() => r.call("DELETE", `/api/tunnel/watches/${id}`), notFound);
});

test("a watch that came through a phone is listed with it once it has connected", async (t) => {
  const r = rig(t);
  const phone = r.store.commitDevice({ endpointId: "ep", ownerUserId: "usr_a", label: "Phone", grants: grantsForProfile("interact"), pairedVia: "qr" });
  const token = r.store.issueCompanion(phone.id);
  assert.deepEqual((await r.list()).watches, [], "not before its first use");
  r.resolver.resolve(token);
  const [watch] = (await r.list()).watches;
  assert.equal(watch?.phone, "Phone");
  await assert.rejects(() => r.call("DELETE", `/api/tunnel/watches/${watch!.id}`), notFound, "it goes with its phone");
  r.store.revoke(phone.id);
  assert.deepEqual((await r.list()).watches, []);
});

test("removing the account forgets its watches", async (t) => {
  const r = rig(t);
  const mine = r.resolver.claim({ code: (await r.code()).code, label: "" })!;
  const theirs = r.resolver.claim({ code: (await r.code("usr_b")).code, label: "" })!;
  await revokeAccountDevices("usr_a", { store: r.store, connections: new Map(), closeDeviceSockets() {}, host: null, events: r.events });
  assert.equal(r.resolver.resolve(mine.token), null);
  assert.ok(r.resolver.resolve(theirs.token));
});

test("a phone, a token or another watch cannot make a code", async (t) => {
  const r = rig(t);
  const forbidden = (error: Error & { code?: string }) => error.code === "forbidden" || error.code === "unauthorized";
  const phone = { kind: "paired-device", deviceId: "d", connectionId: "c", transport: "relay", grants: grantsForProfile("developer"), grantRevision: 1, userId: "usr_a" } as unknown as AuthPrincipal;
  const watch = { kind: "access-token", tokenId: "watch:x:y", tokenKind: "companion", grants: [...WATCH_COMPANION_GRANTS], userId: "usr_a" } as AuthPrincipal;
  for (const principal of [phone, watch, { kind: "anonymous" } as AuthPrincipal]) {
    await assert.rejects(() => r.call("POST", "/api/tunnel/watches/code", "usr_a", principal), forbidden, principal.kind);
    await assert.rejects(() => r.call("GET", "/api/tunnel/watches", "usr_a", principal), forbidden, principal.kind);
  }
});

test("a server without a public address says so", async (t) => {
  const r = rig(t, null);
  assert.equal((await r.list()).address, null);
  assert.equal((await r.code()).address, null);
});

test("a watch gives its own connection up; no other token ends that way", async (t) => {
  const r = rig(t);
  const mine = r.resolver.claim({ code: (await r.code()).code, label: "" })!.token;
  const theirs = r.resolver.claim({ code: (await r.code("usr_b")).code, label: "" })!.token;
  r.resolver.release(`${mine.slice(0, -1)}${mine.endsWith("A") ? "B" : "A"}`);
  assert.ok(r.resolver.resolve(mine));
  r.resolver.release(mine);
  assert.equal(r.resolver.resolve(mine), null);
  assert.deepEqual((await r.list()).watches, []);
  assert.equal(r.events.snapshot(0, "usr_a").events.at(-1)?.type, "tunnel/watch-removed");
  assert.ok(r.resolver.resolve(theirs));
  r.resolver.release(mine);
  assert.equal(r.events.snapshot(0, "usr_a").events.filter((event) => event.type === "tunnel/watch-removed").length, 1);
});
