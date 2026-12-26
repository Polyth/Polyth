import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerPackageHost } from "@polyth/plugins";
import type { RouteRequest } from "../src/http.ts";
import { createRouteRegistry } from "../src/routeRegistry.ts";
import { createPackageLifecycle } from "../src/packageLifecycle.ts";
import { registerBundledPackages, registerDiscoveredPackages } from "../src/packageDiscovery.ts";
import { BUILTIN_PACKAGES } from "../src/packages.ts";
import { discoverServerPackages } from "@polyth/plugins";

const writePackage = (
  packagesDir: string,
  dirName: string,
  entrySource: string,
): void => {
  const dir = join(packagesDir, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: `@polyth/${dirName}`,
    polyth: {
      serverEntry: "./server.mjs",
      descriptor: {
        name: dirName,
        description: `${dirName} test package`,
        core: false,
        enabled: true,
        hasSettings: false,
      },
    },
  }));
  writeFileSync(join(dir, "server.mjs"), entrySource);
};

const request = (path: string): RouteRequest =>
  ({ path, method: "GET", url: new URL(`http://polyth.test${path}`) }) as unknown as RouteRequest;

const packageHost = (storageDir: string): Omit<ServerPackageHost, "pluginId"> => ({
  storageDir,
  projects: {},
  sessions: {},
  store: {},
  runtimes: { forProject: async () => { throw new Error("test runtime must stay unused"); } },
} as unknown as Omit<ServerPackageHost, "pluginId">);

test("discovered packages register lifecycle-owned routes; a broken one is isolated", async () => {
  const packagesDir = mkdtempSync(join(tmpdir(), "polyth-discovery-"));
  writePackage(packagesDir, "gadget", `
    let enabled = 0;
    export default (host) => ({
      routes: async (rc) => rc.path === "/api/gadget/" + host.pluginId,
      onEnable() { enabled += 1; },
      onDisable() { if (enabled <= 0) throw new Error("disable before enable"); enabled -= 1; },
      afterStart() { globalThis.gadgetAfterStart = enabled; },
    });
  `);
  writePackage(packagesDir, "broken", "export default () => { throw new Error('boom'); };");

  const routes = createRouteRegistry();
  const lifecycle = createPackageLifecycle(routes);
  const failures: string[] = [];
  const registered = await registerDiscoveredPackages({
    packagesDir,
    host: packageHost(packagesDir),
    lifecycle,
    routes,
    onError: (id) => failures.push(id),
  });

  assert.deepEqual(registered, ["gadget"]);
  assert.deepEqual(failures, ["broken"]);

  // Routes only answer while the package is enabled.
  assert.equal(await routes.handler(request("/api/gadget/gadget")), false);
  await lifecycle.enable("gadget");
  assert.equal(await routes.handler(request("/api/gadget/gadget")), true);
  lifecycle.serverStarted();
  assert.equal((globalThis as { gadgetAfterStart?: number }).gadgetAfterStart, 1);
  await lifecycle.disable("gadget");
  assert.equal(await routes.handler(request("/api/gadget/gadget")), false);

  // Re-enable works (hooks stay registered for the process lifetime).
  await lifecycle.enable("gadget");
  assert.equal(await routes.handler(request("/api/gadget/gadget")), true);
});

test("each package receives its own pluginId on the shared host", async () => {
  const packagesDir = mkdtempSync(join(tmpdir(), "polyth-discovery-ids-"));
  writePackage(packagesDir, "first", `
    export default (host) => ({ routes: async (rc) => rc.path === "/api/id/" + host.pluginId });
  `);
  writePackage(packagesDir, "second", `
    export default (host) => ({ routes: async (rc) => rc.path === "/api/id/" + host.pluginId });
  `);

  const routes = createRouteRegistry();
  const lifecycle = createPackageLifecycle(routes);
  const registered = await registerDiscoveredPackages({
    packagesDir,
    host: packageHost(packagesDir),
    lifecycle,
    routes,
  });
  assert.deepEqual(registered, ["first", "second"]);

  await lifecycle.enable("first");
  await lifecycle.enable("second");
  assert.equal(await routes.handler(request("/api/id/first")), true);
  assert.equal(await routes.handler(request("/api/id/second")), true);
});

test("a bundled package gets the governed host, as a discovered one does", async () => {
  // Desktop and the packaged server app register bundled packages. Handing
  // them the raw host let a package create sessions with no canonical
  // resource (an isolated agent.spawn), which then failed every session list.
  const storageDir = mkdtempSync(join(tmpdir(), "polyth-bundled-"));
  const raw = { ...packageHost(storageDir), store: { appendBatch: () => assert.fail("raw store reached") } } as unknown as Omit<ServerPackageHost, "pluginId">;
  let seen: ServerPackageHost | undefined;
  const routes = createRouteRegistry();
  const lifecycle = createPackageLifecycle(routes);
  const registered = await registerBundledPackages({
    packages: [{ id: "bundled", factory: (host) => { seen = host; return {}; } }],
    hostFor: (id) => ({ ...raw, pluginId: id }),
    lifecycle,
    routes,
  });

  assert.deepEqual(registered, ["bundled"]);
  assert.ok(seen);
  assert.equal(seen.pluginId, "bundled");
  assert.notEqual(seen.sessions, raw.sessions);
  assert.notEqual(seen.store, raw.store);
  assert.notEqual(seen.runtimes, raw.runtimes);
  // Session creation goes through the canonical system Space service.
  await assert.rejects(seen.sessions.create({ projectId: "prj_any" } as never));
  assert.throws(() => (seen!.store as unknown as { appendBatch(): void }).appendBatch(), /raw package persistence mutation is unavailable/);
});

test("every server feature package owns its discoverable descriptor", async () => {
  const packagesDir = join(import.meta.dirname, "../..");
  const discovered = await discoverServerPackages(packagesDir);
  const expected = discovered.map((pkg) => pkg.id);
  assert.ok(expected.includes("editor"), "workbench editor package is discoverable");
  assert.ok(expected.includes("opencode"), "opencode package is discoverable");
  assert.ok(expected.includes("handoff"), "handoff package is discoverable");
  assert.ok(expected.includes("recap"), "recap package is discoverable");
  assert.equal(expected.includes("backend-acp"), false,
    "the shared ACP transport library must not appear as an empty user-facing harness package");
  assert.equal(expected.length, new Set(expected).size);
  assert.deepEqual(expected, [...expected].sort());
  assert.deepEqual(
    discovered.map((pkg) => pkg.descriptor.id),
    expected,
  );
  const semanticIconKey = /^[a-z][a-z0-9-]*$/;
  for (const pkg of discovered) {
    assert.match(pkg.descriptor.icon ?? "", semanticIconKey, `${pkg.id} must own a semantic package icon key`);
  }
  for (const descriptor of BUILTIN_PACKAGES) {
    assert.match(descriptor.icon ?? "", semanticIconKey, `${descriptor.id} must own a semantic package icon key`);
  }
  const shellDescriptorIds = new Set(BUILTIN_PACKAGES.map((descriptor) => descriptor.id));
  assert.deepEqual(
    expected.filter((id) => shellDescriptorIds.has(id)),
    [],
    "feature descriptors do not remain in server composition",
  );
});
