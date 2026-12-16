import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const widgetsDir = join(dirname(fileURLToPath(import.meta.url)), "../widgets");

/** The Coach page is the one file that carries the host's own page header
 * (navigator button on a phone, as Chat and the Agents page have it). The web
 * SDK has no package-facing seam for these three, so it imports exactly these
 * generic shell modules, the ones `apps/web/test/packageContainment.test.ts`
 * allows; everything else (project name, locale strings) comes through the
 * Coach DTO and `host.ui.locale`:
 * - `components/ui/index.ts`: `IconButton` + `MenuIcon`; the SDK icon set has no menu glyph.
 * - `components/mobile/openPhoneLayer.ts`: `openPhoneNavigator`, which takes the keyboard down first.
 * - `responsiveShell.ts`: `useShellMode`, the phone/desktop decision. */
const PAGE_HEADER_IMPORTS = [
  "components/mobile/openPhoneLayer.ts",
  "components/ui/index.ts",
  "responsiveShell.ts",
];

test("Coach widgets do not import app-private UI, except the page header's generic shell modules", () => {
  for (const name of readdirSync(widgetsDir)) {
    if (![".ts", ".tsx"].includes(extname(name))) continue;
    const source = readFileSync(join(widgetsDir, name), "utf8");
    if (name === "CoachPage.tsx") {
      const imported = [...source.matchAll(/["'](?:\.\.\/)+apps\/web\/src\/([^"']+)["']/g)].map((match) => match[1]);
      assert.deepEqual(imported.toSorted(), PAGE_HEADER_IMPORTS.toSorted());
      continue;
    }
    assert.doesNotMatch(source, /apps\/web\/src\//, `${name} imports app-private UI`);
  }
});
