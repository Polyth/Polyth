import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spaceArtifactsDir } from "../src/serverEntry.ts";

function space(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "polyth-browser-artifacts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = {
    packageDir(id: string) { const dir = join(root, "packages", id); mkdirSync(dir, { recursive: true }); return dir; },
    path: (relative: string) => join(root, relative),
  };
  return { root, storage };
}

test("captures live in the package's own Space directory", (t) => {
  const { root, storage } = space(t);
  assert.equal(spaceArtifactsDir(storage), join(root, "packages", "browser", "artifacts"));
  assert.ok(!existsSync(join(root, "browser-artifacts")));
});

test("a Space's legacy browser-artifacts folder moves once and is never merged", (t) => {
  const { root, storage } = space(t);
  mkdirSync(join(root, "browser-artifacts", "committed"), { recursive: true });
  writeFileSync(join(root, "browser-artifacts", "committed", "a.png"), "old");
  const dir = spaceArtifactsDir(storage);
  assert.equal(readFileSync(join(dir, "committed", "a.png"), "utf8"), "old");
  assert.ok(!existsSync(join(root, "browser-artifacts")));
  // A legacy folder written later (an older build) stays where it is.
  mkdirSync(join(root, "browser-artifacts"), { recursive: true });
  writeFileSync(join(root, "browser-artifacts", "b.png"), "later");
  assert.equal(spaceArtifactsDir(storage), dir);
  assert.ok(!existsSync(join(dir, "b.png")));
  assert.equal(readFileSync(join(root, "browser-artifacts", "b.png"), "utf8"), "later");
});

test("a legacy link is not followed", (t) => {
  const { root, storage } = space(t);
  const outside = mkdtempSync(join(tmpdir(), "polyth-browser-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "secret.png"), "x");
  symlinkSync(outside, join(root, "browser-artifacts"));
  const dir = spaceArtifactsDir(storage);
  assert.ok(!existsSync(join(dir, "secret.png")));
  assert.ok(existsSync(join(outside, "secret.png")));
});
