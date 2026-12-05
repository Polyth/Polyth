import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { ServerPackageHost } from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";

/** A host that fails the test the moment anything of it is used. */
const untouchable = new Proxy({}, {
  get: (_target, property) => { throw new Error(`used host.${String(property)}`); },
}) as ServerPackageHost;

test("the server side only makes the package known: no routes, no data, no hooks", () => {
  const pkg = registerPackage(untouchable);
  assert.deepEqual(Object.keys(pkg), ["remoteAccess"]);
});

test("paired devices are granted no route", () => {
  assert.deepEqual(registerPackage(untouchable).remoteAccess, { routeScopes: ["visual-review"], http: [] });
});

test("the manifest points at entries that exist", () => {
  const root = new URL("../", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
    exports: Record<string, string>;
    polyth: { serverEntry: string; webEntry: string };
  };
  for (const path of [manifest.polyth.serverEntry, manifest.polyth.webEntry, ...Object.values(manifest.exports).filter((item) => !item.includes("*"))]) {
    assert.ok(existsSync(new URL(path, root)), path);
  }
});
