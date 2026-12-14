import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { appIconFileName } from "../src/appIcon.ts";
import { readPngInfo } from "../../../scripts/pngRead.ts";

const desktopDir = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8")) as {
  build: { files: string[]; extraResources: Array<{ from: string; to: string }> };
};

test("the original icon keeps its per-platform file", () => {
  assert.equal(appIconFileName("original", "win32", true), "icon-win.png");
  assert.equal(appIconFileName("original", "darwin", false), "icon.png");
  assert.equal(appIconFileName("original", "linux", true), "icon.png");
});

test("the flat icon ignores the OS theme", () => {
  for (const platform of ["win32", "darwin", "linux"] as const) {
    for (const dark of [true, false]) assert.equal(appIconFileName("flat", platform, dark), "icon-flat.png");
  }
});

test("the mono icon follows the OS theme", () => {
  assert.equal(appIconFileName("mono", "linux", true), "icon-mono-white.png");
  assert.equal(appIconFileName("mono", "win32", false), "icon-mono-ink.png");
});

test("every icon the app can pick is built, shipped and 512px RGBA", () => {
  const names = new Set<string>();
  for (const variant of ["original", "flat", "mono"] as const) {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      for (const dark of [true, false]) names.add(appIconFileName(variant, platform, dark));
    }
  }
  for (const name of names) {
    assert.ok(manifest.build.files.includes(`build/${name}`), `${name} missing from build.files`);
    assert.ok(
      manifest.build.extraResources.some((entry) => entry.from === `build/${name}` && entry.to === name),
      `${name} missing from build.extraResources (a packaged app reads it from resourcesPath)`,
    );
    const info = readPngInfo(join(desktopDir, "build", name));
    assert.equal(info.colorType, 6, `${name} must be RGBA`);
    assert.equal(info.width, name === "icon-win.png" ? 256 : 512);
    assert.equal(info.height, info.width);
  }
});
