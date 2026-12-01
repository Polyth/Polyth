import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteRequest, SpaceContext, SpaceRole, SpaceStorage } from "@polyth/contracts";
import { createTaskTrackerManagement, type TaskTrackerVault } from "../src/management.ts";
import { taskTrackerRoutes } from "../src/serverEntry.ts";
import type { TaskTrackerManagementDto } from "../src/types.ts";
import { fakePeople } from "./peopleHost.ts";

const ADMIN = { userId: "u-admin", role: "admin" as SpaceRole };

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "tt-revisions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const people = fakePeople(root, { spc_a: ["u-ada", "u-admin", "u-other"], spc_b: ["u-ada"] });
  const secrets = new Map<string, string>();
  const vault: TaskTrackerVault = {
    putOpaque: (key, value) => { secrets.set(key, value); },
    getOpaque: (key) => secrets.get(key) ?? null,
    deleteOpaque: (key) => { secrets.delete(key); },
  };
  const storageOf = (spaceId: string): SpaceStorage => {
    const dir = join(root, "spaces", spaceId);
    return { root: dir, packageDir: (id) => join(dir, "packages", id), path: (relative) => join(dir, relative) };
  };
  /** Runs once while the tracker is answering, to interleave another write. */
  const during: { next?: () => void } = {};
  const create = () => createTaskTrackerManagement({
    storage: (space) => storageOf(space.spaceId),
    vault: () => vault,
    people: () => people,
    env: {},
    fetchImpl: (async () => {
      const run = during.next;
      delete during.next;
      run?.();
      return new Response(JSON.stringify({ fullName: "Ada T", username: "ada" }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  const management = create();
  const routes = taskTrackerRoutes({
    trackers: (request) => management.trackers(request.space),
    management,
    snapshot: async () => { throw new Error("unused"); },
    events: async () => [],
    append: async () => { throw new Error("unused"); },
    send: async () => undefined,
  });
  const space = (who: { userId?: string; role?: SpaceRole; spaceId?: string } = {}) => {
    const spaceId = who.spaceId ?? "spc_a";
    return {
      spaceId, spaceSlug: spaceId, userId: who.userId ?? "u-ada", role: who.role ?? "member",
      deployment: "local-trusted", storageDir: storageOf(spaceId).root,
    } as SpaceContext;
  };
  const call = async (
    method: string,
    path: string,
    body: Record<string, unknown> = {},
    who: { userId?: string; role?: SpaceRole; spaceId?: string } = {},
  ) => {
    const url = new URL(`http://polyth.test${path}`);
    let payload: unknown;
    try {
      await routes({
        url, path: url.pathname, method,
        space: space(who),
        principal: { kind: "ui-session" },
        body: async () => body,
        json: (_code: number, value: unknown) => { payload = value; },
      } as unknown as RouteRequest);
    } catch (error) {
      return { payload: undefined, code: (error as Error & { code?: string }).code ?? "error" };
    }
    return { payload: payload as TaskTrackerManagementDto & { revision?: number }, code: null };
  };
  return { call, create, space, management, during, people };
}

test("Space settings carry a revision and refuse a stale write", async (t) => {
  const f = fixture(t);
  const settings = "/api/task-trackers/settings";
  assert.equal((await f.call("GET", settings, {}, ADMIN)).payload?.revision, 0);

  const first = await f.call("PATCH", settings, { demo: false, expectedRevision: 0 }, ADMIN);
  assert.equal(first.payload?.revision, 1);
  assert.equal(first.payload?.preferences.demo, false);

  const stale = await f.call("PATCH", settings, { agentHandoff: false, expectedRevision: 0 }, ADMIN);
  assert.equal(stale.code, "conflict");
  const kept = await f.call("GET", settings, {}, ADMIN);
  assert.equal(kept.payload?.revision, 1);
  assert.equal(kept.payload?.preferences.agentHandoff, true, "nothing was written");

  const legacy = await f.call("PATCH", settings, { agentHandoff: false }, ADMIN);
  assert.equal(legacy.payload?.revision, 2, "an older client still writes, and the revision moves");
  assert.equal(f.create().state(f.space(ADMIN)).revision, 2, "the revision is on disk");
  assert.equal((await f.call("GET", settings, {}, { ...ADMIN, spaceId: "spc_b" })).payload?.revision, 0, "per Space");

  for (const expectedRevision of [-1, 1.5, "2", null]) {
    assert.equal((await f.call("PATCH", settings, { demo: true, expectedRevision }, ADMIN)).code, "invalid-input");
  }
  assert.equal((await f.call("PATCH", settings, { demo: true, expectedRevision: 2 })).code, "forbidden");
});

test("connecting and testing an account never move the settings revision backwards", async (t) => {
  const f = fixture(t);
  const credentials = { apiKey: "abc123", token: "t".repeat(64) };
  f.management.updatePreferences(f.space(ADMIN), { providers: { trello: false } });
  const connected = await f.management.connectTrello(f.space(ADMIN), credentials);
  assert.equal(connected.preferences.providers.trello, true);
  assert.equal(connected.revision, 2, "turning the provider on is a settings change");
  assert.equal((await f.management.connectTrello(f.space(ADMIN), credentials)).revision, 2, "nothing changed");

  f.during.next = () => { f.management.updatePreferences(f.space(ADMIN), { demo: false }, {}, 2); };
  const verified = await f.management.verify(f.space(ADMIN), "trello");
  assert.equal(verified.revision, 3);
  assert.equal(verified.preferences.demo, false, "a change made while the tracker answered survives");
  assert.equal(f.management.state(f.space(ADMIN)).revision, 3);
});

test("the service-account policy is revisioned and stays admin-only", async (t) => {
  const f = fixture(t);
  const path = "/api/task-trackers/service-policy";
  assert.deepEqual((await f.call("GET", path, {}, ADMIN)).payload, { agentsMayUseService: false, revision: 0 });
  assert.equal((await f.call("PUT", path, { agentsMayUseService: true, expectedRevision: 0 })).code, "forbidden");

  const saved = await f.call("PUT", path, { agentsMayUseService: true, expectedRevision: 0 }, ADMIN);
  assert.equal(saved.payload?.agentsMayUseService, true);
  assert.equal(saved.payload?.policyRevision, 1);
  assert.equal((await f.call("PUT", path, { agentsMayUseService: false, expectedRevision: 0 }, ADMIN)).code, "conflict");
  assert.equal(f.people.servicePolicy("spc_a", "task-trackers").agentsMayUseService, true, "nothing was written");
  assert.equal((await f.call("PUT", path, { agentsMayUseService: false, expectedRevision: -1 }, ADMIN)).code, "invalid-input");
  assert.equal((await f.call("PUT", path, { agentsMayUseService: false }, ADMIN)).payload?.policyRevision, 2);
  assert.equal((await f.call("GET", "/api/task-trackers/settings")).payload?.policyRevision, undefined, "admins only");
});

test("each own account is revisioned per Space, including changes another write causes", async (t) => {
  const f = fixture(t);
  const connect = "/api/task-trackers/connections/trello?scope=personal";
  const credentials = { apiKey: "abc123", token: "t".repeat(64) };
  const first = (await f.call("POST", connect, credentials)).payload!.personalConnections![0]!;
  assert.equal(first.enabledRevision, 1);
  const path = `/api/task-trackers/personal-connections/${first.id}/enabled`;
  const of = (data: TaskTrackerManagementDto | undefined, id: string | undefined) =>
    data?.personalConnections?.find((item) => item.id === id);

  const off = await f.call("PUT", path, { enabled: false, expectedRevision: 1 });
  assert.equal(of(off.payload, first.id)?.enabledRevision, 2);
  assert.equal((await f.call("PUT", path, { enabled: true, expectedRevision: 1 })).code, "conflict");
  assert.deepEqual(f.people.enabled("u-ada", "spc_a", "task-trackers"), [], "nothing was written");
  assert.equal(of((await f.call("GET", "/api/task-trackers/settings", {}, { spaceId: "spc_b" })).payload, first.id)?.enabledRevision, 0);
  assert.equal((await f.call("PUT", path, { enabled: true, expectedRevision: 2 }, { userId: "u-other" })).code,
    "not-found", "a foreign account id is not revealed by a revision answer");
  assert.equal((await f.call("PUT", path, { enabled: true, expectedRevision: 0.5 })).code, "invalid-input");

  // A second account turns on in place of none; turning the first back on switches it off.
  const added = await f.call("POST", connect, credentials);
  const second = added.payload!.personalConnections!.find((item) => item.id !== first.id)!;
  assert.equal(second.enabled, true);
  const swapped = await f.call("PUT", path, { enabled: true });
  assert.equal(of(swapped.payload, first.id)?.enabledRevision, 3, "an older client still writes");
  assert.equal(of(swapped.payload, second.id)?.enabled, false);
  assert.equal(of(swapped.payload, second.id)?.enabledRevision, (second.enabledRevision ?? 0) + 1);
});
