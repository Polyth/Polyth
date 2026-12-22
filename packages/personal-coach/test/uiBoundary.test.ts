import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const widgetsDir = join(dirname(fileURLToPath(import.meta.url)), "../widgets");

/** Icons are the package's own (`glyphs.tsx`), the window's Back and the parts come through `host.ui`,
 * the conversation from `@polyth/standing-chat`. There are no exceptions. */
test("Coach widgets do not import app-private UI", () => {
  const names = readdirSync(widgetsDir, { recursive: true, encoding: "utf8" }).filter((name) => [".ts", ".tsx"].includes(extname(name)));
  assert.ok(names.includes("CoachLinks.tsx") && names.some((name) => name.startsWith("stream/")), "every folder is read");
  for (const name of names) {
    assert.doesNotMatch(readFileSync(join(widgetsDir, name), "utf8"), /apps\/web\/src\//, `${name} imports app-private UI`);
  }
});
