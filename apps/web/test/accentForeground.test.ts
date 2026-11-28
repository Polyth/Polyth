// --accent is a fill: a theme tunes it under --accent-ink, and on a dark
// appearance the macOS styles keep it deep enough for white ink, where it
// falls to ~2.3:1 as a glyph on a lifted tile. Text, icons, strokes, carets
// and outlines take --accent-text (focus outlines --focus-ring), which the
// theme holds to 4.5:1 on every reading surface (theme.test.ts). This guard
// keeps raw accent out of foreground properties in every host and package
// stylesheet.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const SKIP = new Set(["node_modules", "dist", "build", ".scratch", "test", "coverage", "target"]);

function stylesheets(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) stylesheets(path, out);
    else if (name.endsWith(".css")) out.push(path);
  }
  return out;
}

const FOREGROUND = /(?<![\w-])(color|caret-color|text-decoration-color|stroke|-webkit-text-fill-color|outline|outline-color)\s*:[^;{}]*var\(--accent(?:-hi)?\)/g;

test("no stylesheet draws raw --accent as text, an icon, a stroke or an outline", () => {
  const files = [...stylesheets(join(root, "apps")), ...stylesheets(join(root, "packages"))];
  assert.ok(files.length > 50, "found the host and package stylesheets");
  const offenders: string[] = [];
  for (const file of files) {
    const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of css.matchAll(FOREGROUND)) offenders.push(`${relative(root, file)}: ${match[0].trim()}`);
  }
  assert.deepEqual(offenders, [], "use var(--accent-text) (or var(--focus-ring) for a focus outline)");
});

test("the focus ring is the text-safe accent; the macOS and interface-look halos keep it opaque enough for 3:1", () => {
  const tokens = readFileSync(join(root, "apps/web/src/tokens.css"), "utf8");
  assert.match(tokens, /--focus-ring:\s*var\(--accent-text\);/);
  for (const [file, name] of [
    ["apps/web/src/macosTheme.css", "--macos-focus-ring"],
    ["apps/web/src/liquidGlassTheme.css", "--lg-focus-ring"],
    ["apps/web/src/shellLooks.css", "--look-focus-ring"],
  ] as const) {
    const css = readFileSync(join(root, file), "utf8");
    const values = [...css.matchAll(new RegExp(`${name}:\\s*([^;]+);`, "g"))].map((match) => match[1]!);
    assert.ok(values.length > 0, `${name} is defined`);
    for (const value of values) assert.equal(value, "color-mix(in srgb, var(--accent-text) 80%, transparent)", `${file} ${name}`);
  }
});
