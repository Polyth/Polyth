// Revisions of the Harnesses page's autosaved records: the list (enabled and
// order) and each harness's generic control values.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { HarnessControlDescriptor, HarnessProvider, JsonValue, SpaceContext, SpaceStorage } from "@polyth/contracts";
import { bindPackageServices, createServerServiceRegistry, serverServiceKey, type ServerPackage, type ServerPackageHost } from "@polyth/plugins";
import { createHarnessRegistry } from "../src/index.ts";
import { harnessRoutes } from "../src/serverEntry.ts";

type RouteRequest = Parameters<NonNullable<ServerPackage["routes"]>>[0];
type Actor = { instanceOwner?: boolean };

const tempDirs: string[] = [];
after(async () => { await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "polyth-harness-revisions-"));
  tempDirs.push(root);
  const space = { spaceId: "space-a", spaceSlug: "space-a", userId: "user-a", role: "owner", storageDir: root } as SpaceContext;
  const storage: SpaceStorage = {
    root,
    packageDir: (packageId) => join(root, "packages", packageId),
    path: (relative) => join(root, relative),
  };
  const values: Record<string, JsonValue> = { suggest: false, mode: "follow" };
  const applied: Array<[string, string, JsonValue]> = [];
  const control = (id: string, over: Partial<HarnessControlDescriptor>): HarnessControlDescriptor => ({
    id, label: id, kind: "toggle", scope: "harness", placement: "harness-settings", applySemantics: "live", available: true, ...over,
  });
  const harnesses = createHarnessRegistry();
  const register = (id: string, priority: number, over: Partial<HarnessProvider> = {}, accountOwnerUserId?: string) => harnesses.register({
    descriptor: { id, name: id, integration: "test", priority, ...(accountOwnerUserId ? { accountOwnerUserId, autoSelect: false } : {}) },
    async probe() {
      return { harnessId: id, state: "ready", installed: true, healthy: true, authenticated: true, checkedAt: 1 };
    },
    async createRuntime() { throw new Error("runtime is not used by this test"); },
    ...over,
  } as HarnessProvider);
  register("claude", 10, {
    async discover() {
      return { controls: [
        control("suggest", { value: values.suggest! }),
        control("mode", { kind: "select", scope: "project", value: values.mode! }),
        control("locked", { value: true, available: false, unavailableReason: "managed elsewhere" }),
        control("version", { applySemantics: "read-only", value: "1" }),
        control("rebuild", { kind: "action" }),
      ] };
    },
    async applyControl(context, controlId, value) {
      if (controlId === "suggest" && typeof value !== "boolean")
        throw Object.assign(new Error("on or off"), { code: "invalid-control" });
      applied.push([context.projectId, controlId, value]);
      if (controlId !== "rebuild") values[controlId] = value;
    },
  });
  register("codex", 20);
  register("claude-ida", 5, {}, "u-ida");
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harnesses"), harnesses);
  const project = (id: string) => ({ id, path: `/${id}` });
  const host = {
    pluginId: "harness-runtime",
    services: bindPackageServices(services, "harness-runtime"),
    spaceStorage: () => storage,
    forSpace: () => ({ projects: { list: async () => [project("p1")], get: async (id: string) => project(id) }, sessions: {} }),
  } as unknown as ServerPackageHost;
  const route = harnessRoutes(host);
  const invoke = async (method: "GET" | "PUT" | "POST", path: string, body: unknown = {}, actor: Actor = { instanceOwner: true }) => {
    let status = 0;
    let responseBody: unknown;
    const url = new URL(path, "http://localhost");
    await route({
      path: url.pathname, method, url,
      space: { ...space, instanceOwner: actor.instanceOwner === true },
      principal: { kind: "ui-session" },
      body: async () => body,
      json(nextStatus: number, nextBody: unknown) { status = nextStatus; responseBody = nextBody; },
    } as unknown as RouteRequest);
    assert.equal(status, 200);
    return responseBody as Record<string, any>;
  };
  const file = (name: string) => join(root, "harnesses", name);
  const stored = async () => JSON.parse(await readFile(file("preferences.json"), "utf8")) as Record<string, any>;
  const seed = async (preferences: unknown) => {
    await mkdir(join(root, "harnesses"), { recursive: true });
    await writeFile(file("preferences.json"), JSON.stringify(preferences));
  };
  return { invoke, stored, seed, applied, values };
}

const list = (claude: boolean, codex: boolean) => ({ claude: { enabled: claude, priority: 0 }, codex: { enabled: codex, priority: 10 } });

test("the harness list has a revision: a matching save advances it, a stale one writes nothing, an old client still saves", async () => {
  const f = await fixture();
  assert.deepEqual(await f.invoke("GET", "/api/harnesses/preferences"), {
    revision: 0,
    harnesses: { claude: { enabled: true, priority: 10 }, codex: { enabled: true, priority: 20 } },
  });

  const saved = await f.invoke("PUT", "/api/harnesses/preferences", { preferences: list(true, false), expectedRevision: 0 });
  assert.equal(saved.revision, 1);
  assert.deepEqual(saved.harnesses, list(true, false));
  assert.deepEqual(saved.codex, { enabled: false, priority: 10 });

  const before = await f.stored();
  await assert.rejects(f.invoke("PUT", "/api/harnesses/preferences", { preferences: list(false, true), expectedRevision: 0 }), { code: "conflict" });
  assert.deepEqual(await f.stored(), before);
  for (const expectedRevision of [-1, 1.5, "1"]) {
    await assert.rejects(f.invoke("PUT", "/api/harnesses/preferences", { preferences: list(false, true), expectedRevision }), { code: "invalid-input" });
  }
  await assert.rejects(f.invoke("PUT", "/api/harnesses/preferences", { preferences: list(false, true), expectedRevision: 1 }, {}), { code: "forbidden" });
  assert.deepEqual(await f.stored(), before);

  assert.equal((await f.invoke("PUT", "/api/harnesses/preferences", { preferences: list(false, true) })).revision, 2);
  assert.equal((await f.invoke("GET", "/api/harnesses/preferences")).revision, 2);

  // Two writes against one revision cannot both pass.
  const race = await Promise.allSettled([true, false].map((on) =>
    f.invoke("PUT", "/api/harnesses/preferences", { preferences: list(on, on), expectedRevision: 2 })));
  assert.deepEqual(race.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
});

test("a list save keeps what it does not name: hidden and unregistered harnesses, prompts, titles", async () => {
  const f = await fixture();
  const kept = {
    "claude-ida": { enabled: false, priority: 7, systemPrompt: "Hers." },
    gone: { enabled: false, priority: 3, title: "Uninstalled" },
    codex: { enabled: false, priority: 4, color: "#112233" },
  };
  await f.seed({ ...kept, claude: { enabled: true, priority: 1, systemPrompt: "Be brief.", systemPromptRevision: 2, title: "Mine", privateSessions: true } });
  await f.invoke("PUT", "/api/harnesses/preferences", {
    preferences: { claude: { enabled: false, priority: 0 }, "claude-ida": { enabled: true, priority: 10 } },
    expectedRevision: 0,
  });
  assert.deepEqual(await f.stored(), {
    ...kept,
    claude: { enabled: false, priority: 0, systemPrompt: "Be brief.", systemPromptRevision: 2, title: "Mine", privateSessions: true },
    $list: { listRevision: 1 },
  });
});

test("a system prompt save and a list save made from earlier reads lose neither", async () => {
  const f = await fixture();
  const listRead = await f.invoke("GET", "/api/harnesses/preferences");
  const promptRead = await f.invoke("GET", "/api/harnesses/claude/system-prompt");
  await f.invoke("PUT", "/api/harnesses/claude/system-prompt", { systemPrompt: "Be brief.", expectedRevision: promptRead.revision });
  // The prompt has its own counter, so the list read above is still current.
  await f.invoke("PUT", "/api/harnesses/preferences", { preferences: list(false, true), expectedRevision: listRead.revision });
  // And the list save leaves the prompt's counter where it was.
  await f.invoke("PUT", "/api/harnesses/claude/system-prompt", { systemPrompt: "Be thorough.", expectedRevision: 1 });
  const stored = await f.stored();
  assert.deepEqual(stored.claude, { enabled: false, priority: 0, systemPrompt: "Be thorough.", systemPromptRevision: 2 });
  assert.deepEqual(stored.$list, { listRevision: 1 });
});

test("control values have a revision per scope; a stale or refused write applies nothing", async () => {
  const f = await fixture();
  const url = (scope: string, projectId = "p1") => `/api/harnesses/claude/controls?scope=${scope}&projectId=${projectId}`;
  assert.deepEqual(await f.invoke("GET", url("harness")), { values: { suggest: false, locked: true }, revision: 0 });
  assert.deepEqual(await f.invoke("GET", url("project")), { values: { mode: "follow" }, revision: 0 });

  assert.deepEqual(await f.invoke("PUT", url("harness"), { values: { suggest: true, locked: true }, expectedRevision: 0 }),
    { values: { suggest: true, locked: true }, revision: 1 });
  assert.deepEqual(f.applied, [["p1", "suggest", true]], "only what changed reaches the harness");
  // A harness-wide value is current from any project; a project's has its own counter.
  assert.deepEqual(await f.invoke("GET", url("harness", "p2")), { values: { suggest: true, locked: true }, revision: 1 });
  assert.equal((await f.invoke("GET", url("project"))).revision, 0);

  await assert.rejects(f.invoke("PUT", url("harness"), { values: { suggest: false }, expectedRevision: 0 }), { code: "conflict" });
  await assert.rejects(f.invoke("PUT", url("harness"), { values: { locked: false }, expectedRevision: 1 }), { code: "invalid-input" });
  // A control that is not declared in this scope is never applied.
  assert.equal((await f.invoke("PUT", url("harness"), { values: { mode: "plan", gone: 1 }, expectedRevision: 1 })).revision, 1);
  await assert.rejects(f.invoke("PUT", url("harness"), { values: { suggest: false }, expectedRevision: 1 }, {}), { code: "forbidden" });
  await assert.rejects(f.invoke("PUT", url("harness"), { values: [], expectedRevision: 1 }), { code: "invalid-input" });
  assert.equal(f.applied.length, 1);
  // The harness refusing a value is the caller's error, never a retried fault.
  await assert.rejects(f.invoke("PUT", url("harness"), { values: { suggest: "yes" } }), { code: "invalid-input" });
  assert.equal(f.values.suggest, true);

  // Writes without an expected revision (older clients, actions) still advance it.
  const before = (await f.invoke("GET", url("project"))).revision as number;
  const posted = await f.invoke("POST", "/api/harnesses/claude/controls/mode?projectId=p1", { value: "plan" });
  assert.equal(posted.revision, before + 1);
  assert.equal(posted.identity.id, "claude");
  await assert.rejects(f.invoke("PUT", url("project"), { values: { mode: "follow" }, expectedRevision: before }), { code: "conflict" });
  await assert.rejects(f.invoke("POST", "/api/harnesses/claude/controls/mode?projectId=p1", { value: "follow", expectedRevision: before }), { code: "conflict" });
  await assert.rejects(f.invoke("POST", "/api/harnesses/claude/controls/version?projectId=p1", { value: "2" }), { code: "conflict" });
  assert.deepEqual(await f.invoke("GET", url("project")), { values: { mode: "plan" }, revision: before + 1 });
});
