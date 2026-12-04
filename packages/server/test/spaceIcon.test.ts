import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openControlPlane } from "@polyth/control-plane";
import { createControlTenancyStore } from "../../tenancy/src/controlStore.ts";
import type { RouteRequest, SpaceContext } from "@polyth/contracts";
import { spaceRoutes } from "../src/routes/spaces.ts";

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-space-route-icon-"));
  const control = openControlPlane({ directory: dir });
  t.after(() => { control.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = 1_700_000_000_000;
  control.transaction(() => {
    control.run("INSERT INTO principals(id,kind,status) VALUES('usr_owner','user','active'),('usr_alice','user','active')");
    control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES('usr_owner','Owner',?,?),('usr_alice','Alice',?,?)", now, now, now, now);
    control.run("INSERT INTO organizations(id,name,slug) VALUES('org_main','Main','org_main')");
    control.run("INSERT INTO organization_memberships(org_id,user_id,role) VALUES('org_main','usr_owner','owner'),('org_main','usr_alice','member')");
    control.run("INSERT INTO instance_roles(user_id,role) VALUES('usr_owner','owner')");
    control.run("INSERT INTO spaces(id,org_id,name,storage_identity,kind,is_default,created_at_ms,updated_at_ms) VALUES('spc_personal','org_main','Personal','spc_personal','personal',1,?,?)", now, now);
    control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES('spc_personal','usr_owner','owner',?)", now);
    control.run("UPDATE installation SET state='ready' WHERE singleton=1");
  });
  const store = createControlTenancyStore(control, { now: () => now + 1000 });
  const ctx: SpaceContext = {
    spaceId: "spc_personal",
    spaceSlug: "spc_personal",
    userId: "usr_owner",
    role: "owner",
    deployment: "server-trusted",
    storageDir: join(dir, "spaces", "spc_personal"),
  };
  const observational: string[] = [];
  const route = spaceRoutes({
    store,
    resolver: { deployment: "server-trusted", remember() {} } as never,
    audit: { record(_ctx: unknown, action: string) { observational.push(action); } } as never,
    setActiveSpaceCookie() {},
    maxSpacesPerUser: 5,
    fetchImpl: (async () => { throw new Error("no network in tests"); }) as never,
  });
  const call = async (method: string, path: string, body: Record<string, unknown> = {}, userId = "usr_owner") => {
    let status = 0;
    let payload: any;
    const rc = {
      req: { headers: {} },
      res: { setHeader() {} },
      url: new URL(`http://polyth.test${path}`),
      path,
      method,
      ingress: { kind: "public-http", loopback: true },
      principal: { kind: "ui-session", sessionId: "s", rememberedDeviceId: "d", userId },
      space: { ...ctx, userId, role: userId === "usr_owner" ? "owner" : "member" },
      body: async () => body,
      json: (code: number, value: unknown) => { status = code; payload = value; },
    } as unknown as RouteRequest;
    try {
      assert.equal(await route(rc), true);
      return { status, payload };
    } catch (cause) {
      const error = cause as { code?: string; message?: string };
      return { status: -1, payload: undefined, code: error.code, message: error.message };
    }
  };
  return { control, store, call, observational };
}

const b64 = (text: string) => `data:image/svg+xml;base64,${Buffer.from(text).toString("base64")}`;
const spaceIcon = async (call: any, id: string) => {
  const list = await call("GET", "/api/spaces");
  const found = (list.payload.spaces ?? list.payload.items ?? []).find((s: any) => s.id === id);
  return found?.icon;
};

test("a Space PATCH refuses an unsafe SVG and stores a clean one sanitized", async (t) => {
  const { store, call } = fixture(t);
  const space = store.createSpace({ name: "Icons", ownerId: "usr_owner" });
  for (const svg of [
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>",
    "<svg xmlns=\"http://www.w3.org/2000/svg\" onload=\"alert(1)\"/>",
  ]) {
    const refused = await call("PATCH", `/api/spaces/${space.id}`, { icon: b64(svg) });
    assert.equal(refused.code, "invalid-input");
  }
  assert.equal(store.requireMembership("usr_owner", space.id).space.icon, undefined);
  const ok = await call("PATCH", `/api/spaces/${space.id}`, { icon: b64("<svg xmlns=\"http://www.w3.org/2000/svg\"><circle r=\"4\" fill=\"red\"/></svg>") });
  assert.equal(ok.status, 200);
  const stored = store.requireMembership("usr_owner", space.id).space.icon!;
  assert.match(stored, /^data:image\/svg\+xml;base64,/);
  assert.match(Buffer.from(stored.split(",")[1]!, "base64").toString(), /<circle/);
  assert.equal(await spaceIcon(call, space.id), stored);
});

test("a Space PATCH refuses an oversize or non-string icon or colour", async (t) => {
  const { store, call } = fixture(t);
  const space = store.createSpace({ name: "Icons", ownerId: "usr_owner" });
  const big = b64(`<svg xmlns="http://www.w3.org/2000/svg">${" ".repeat(64 * 1024)}</svg>`);
  assert.equal((await call("PATCH", `/api/spaces/${space.id}`, { icon: big })).code, "invalid-input");
  for (const icon of [5, null, { a: 1 }, ["x"]]) {
    assert.equal((await call("PATCH", `/api/spaces/${space.id}`, { icon })).code, "invalid-input");
  }
  assert.equal((await call("PATCH", `/api/spaces/${space.id}`, { color: 7 })).code, "invalid-input");
  assert.equal((await call("POST", "/api/spaces", { name: "X", icon: 3 })).code, "invalid-input");
  assert.equal(store.requireMembership("usr_owner", space.id).space.icon, undefined);
});

test("a member without the admin role is refused like a rename, and a foreign Space looks unknown", async (t) => {
  const { store, call, observational } = fixture(t);
  const space = store.createSpace({ name: "Team", ownerId: "usr_owner" });
  store.addMember("usr_owner", space.id, "usr_alice", "member");
  const icon = "\u2605";
  const renamed = await call("PATCH", `/api/spaces/${space.id}`, { name: "Other" }, "usr_alice");
  const iconed = await call("PATCH", `/api/spaces/${space.id}`, { icon }, "usr_alice");
  assert.notEqual(renamed.status, 200);
  assert.deepEqual({ code: iconed.code, message: iconed.message }, { code: renamed.code, message: renamed.message });
  assert.equal(store.requireMembership("usr_owner", space.id).space.icon, undefined);
  // A Space alice is not a member of, against an id that exists nowhere.
  const foreign = store.createSpace({ name: "Private", ownerId: "usr_owner" });
  const known = await call("PATCH", `/api/spaces/${foreign.id}`, { icon }, "usr_alice");
  const unknown = await call("PATCH", "/api/spaces/spc_00000000-0000-4000-8000-000000000000", { icon }, "usr_alice");
  assert.deepEqual(known, unknown);
  assert.equal(store.requireMembership("usr_owner", foreign.id).space.icon, undefined);
  // The audit trail names the action only, never the icon.
  assert.ok(observational.every((entry) => typeof entry === "string" && !entry.includes("\u2605")));
});
