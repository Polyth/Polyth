import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVER_JOINED_SPACES, SERVER_JOINED_TRANSPORTS, type ServerPackageHost } from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";

test("the package provides the joined-Spaces service and the transports seam, and gives paired devices no route", (t) => {
  const storageDir = mkdtempSync(join(tmpdir(), "polyth-joined-entry-"));
  t.after(() => rmSync(storageDir, { recursive: true, force: true }));
  const provided = new Map<unknown, unknown>();
  const host = {
    storageDir,
    pluginId: "joined-servers",
    services: { provide: (key: unknown, value: unknown) => { provided.set(key, value); }, get: () => undefined },
  } as unknown as ServerPackageHost;
  const entry = registerPackage(host);

  assert.ok(provided.get(SERVER_JOINED_SPACES));
  assert.ok(provided.get(SERVER_JOINED_TRANSPORTS));
  // Default-deny for paired devices: a scope with no remote rules, as the Link package had for these routes.
  assert.deepEqual(entry.remoteAccess, { routeScopes: ["joined-servers"], http: [] });
});
