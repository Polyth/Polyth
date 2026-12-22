import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionService, SpaceContext } from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import { createCanonicalSecurity } from "../src/canonicalSecurity.ts";
import { bindCanonicalSecurity } from "../src/runtimeSecurity.ts";
import { createProjectService } from "../src/projects.ts";
import { createSpaceGuard, createSpaceServices } from "../src/spaceScope.ts";
import { governPackageHost } from "../src/packageHostAuthority.ts";

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "polyth-said-scope-"));
  const security = createCanonicalSecurity({
    dataDir: root,
    origin: "http://127.0.0.1:4400",
    localOnly: true,
    now: () => 1_000,
  });
  security.control.transaction(() => {
    security.control.run("INSERT INTO organizations(id,name,slug) VALUES('org_home','Home','home')");
    for (const [space, name] of [["spc_home", "Home"], ["spc_work", "Work"]] as const) {
      security.control.run(
        "INSERT INTO spaces(id,org_id,name,storage_identity,kind,created_at_ms,updated_at_ms) VALUES(?,'org_home',?,?,'shared',1,1)",
        space, name, space,
      );
    }
    for (const [id, name, role, space] of [
      ["usr_ann", "Ann", "owner", "spc_home"],
      ["usr_bea", "Bea", "member", "spc_home"],
      ["usr_out", "Out", "owner", "spc_work"],
    ] as const) {
      security.control.run("INSERT INTO principals(id,kind,status) VALUES(?,'user','active')", id);
      security.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES(?,?,1,1)", id, name);
      security.control.run("INSERT INTO organization_memberships(org_id,user_id,role) VALUES('org_home',?,?)", id, id === "usr_ann" ? "owner" : "member");
      security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES(?,?,?,1)", space, id, role);
    }
    const addSession = (id: string, spaceId: string, owner: string, visibility: string) => {
      security.control.run(
        `INSERT INTO resources(id,kind,org_id,space_id,owner_principal_id,created_by,visibility,lifecycle,created_at_ms,updated_at_ms)
         VALUES(?,'session','org_home',?,?,?,?,'active',1,1)`,
        id, spaceId, owner, owner, visibility,
      );
    };
    addSession("sess_home_ann", "spc_home", "usr_ann", "space");
    addSession("sess_home_bea", "spc_home", "usr_bea", "private");
    addSession("sess_work_out", "spc_work", "usr_out", "space");
  });
  const binding = bindCanonicalSecurity(security);
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  mkdirSync(join(root, "spaces", "spc_home"), { recursive: true });
  const registry = createProjectService(dataDir);
  const calls: Array<{ method: string; query: Record<string, unknown> }> = [];
  const base = {
    async said(query: Record<string, unknown>) {
      calls.push({ method: "said", query });
      return { messages: [], before: null };
    },
    async searchSaid(query: Record<string, unknown>) {
      calls.push({ method: "searchSaid", query });
      return { hits: [], total: 0, before: null };
    },
    async saidDays(query: Record<string, unknown>) {
      calls.push({ method: "saidDays", query });
      return [];
    },
  } as unknown as SessionService;
  const services = createSpaceServices({
    registry,
    sessions: () => base,
    guard: createSpaceGuard({
      spaceOfSession: (sessionId) => security.resources.resource(sessionId)?.spaceId,
      spaceOfProject: (id) => registry.spaceOfProject(id),
    }),
  });
  const ctx = (userId: string, spaceId = "spc_home"): SpaceContext => ({
    spaceId, spaceSlug: spaceId, userId, role: userId === "usr_ann" || userId === "usr_out" ? "owner" : "member",
    deployment: "local-trusted", storageDir: join(root, "spaces", spaceId),
  });
  t.after(() => {
    binding.dispose();
    security.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { services, ctx, calls, security };
}

test("the scoped service refuses another Space's and another person's session id", async (t) => {
  const f = fixture(t);
  const ann = f.services(f.ctx("usr_ann"));
  await assert.rejects(ann.sessions.said({ sessionIds: ["sess_work_out"] }), { code: "not-found" });
  await assert.rejects(ann.sessions.searchSaid({ sessionIds: ["sess_work_out"], q: "x" }), { code: "not-found" });
  await assert.rejects(ann.sessions.saidDays({ sessionIds: ["sess_work_out"], timeZone: "UTC" }), { code: "not-found" });
  await assert.rejects(ann.sessions.said({ sessionIds: ["sess_home_bea"] }), { code: "not-found" });
  await assert.rejects(ann.sessions.searchSaid({ sessionIds: ["sess_home_bea"], q: "x" }), { code: "not-found" });
  await assert.rejects(ann.sessions.saidDays({ sessionIds: ["sess_home_bea"], timeZone: "UTC" }), { code: "not-found" });
  assert.equal(f.calls.length, 0);

  await ann.sessions.said({ sessionIds: ["sess_home_ann"] });
  await ann.sessions.searchSaid({ sessionIds: ["sess_home_ann"], q: "x" });
  await ann.sessions.saidDays({ sessionIds: ["sess_home_ann"], timeZone: "UTC" });
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((call) => call.query.spaceId === "spc_home"));
});

test("packages reach said through host.forSpace(ctx) but the raw store stays refused", async (t) => {
  const f = fixture(t);
  const rawHost = {
    forSpace: (ctx: SpaceContext) => f.services(ctx),
    store: { async said() { return { messages: [], before: null }; } },
    projects: {},
    sessions: {},
    events: {},
    runtimes: {},
  } as unknown as ServerPackageHost;
  const host = governPackageHost(rawHost);
  const ctx = f.ctx("usr_ann");
  await host.forSpace(ctx).sessions.said?.({ sessionIds: ["sess_home_ann"] });
  assert.equal(f.calls.at(-1)?.query.spaceId, "spc_home");
  await assert.rejects(async () => (host.store as unknown as { said(query: unknown): Promise<unknown> }).said({ sessionIds: ["sess_home_ann"] }), { code: "unavailable" });
});
