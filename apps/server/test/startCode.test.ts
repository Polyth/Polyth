// A bundle moves every import line of its code to its own start, even one in a
// module that is loaded on request. A library the size of a compiler therefore
// needs an `import()` of its own. The same packages go into Desktop's bundle.
import test from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { serverPackagesPlugin } from "../../../scripts/server-packages-bundle.ts";
import { RUNTIME_EXTERNALS } from "../src/layout.ts";

const root = join(import.meta.dirname, "..", "..", "..");
const HUGE_BYTES = 1_000_000;

test("a bundled server reads no huge library at its start", async () => {
  const { metafile } = await build({
    entryPoints: [join(root, "apps", "server", "src", "main.ts")],
    outfile: "server.mjs",
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "bundle",
    external: [...RUNTIME_EXTERNALS],
    plugins: [serverPackagesPlugin({
      root,
      modulePath: join(root, "apps", "server", "src", "serverPackages.ts"),
      exportName: "serverAppPackages",
    })],
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const outside = Object.values(metafile.outputs)[0]!.imports.filter(({ external, path }) => external && !isBuiltin(path));
  const { resolve } = createRequire(import.meta.url);
  const huge = outside
    .filter(({ kind, path }) => kind === "import-statement" && statSync(resolve(path)).size > HUGE_BYTES)
    .map(({ path }) => path);
  assert.deepEqual(huge, []);
  assert.ok(outside.some(({ kind, path }) => kind === "dynamic-import" && path === "typescript"), "the editor still finds the compiler");
});
