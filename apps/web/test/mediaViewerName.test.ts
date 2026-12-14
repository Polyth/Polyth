// Safe display and file names for the media viewer (mediaViewerName.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { MEDIA_NAME_MAX, safeDownloadName, safeViewerName } from "../src/mediaViewerName.ts";

test("bidi overrides, isolates and control characters are stripped", () => {
  assert.equal(safeViewerName("photo\u202Egpj.exe", "Image 1"), "photo gpj.exe");
  assert.equal(safeViewerName("a\u2066b\u2069c\u200Fd\u0007e\u0000f", "Image 1"), "a b c d e f");
  assert.equal(safeViewerName("\u202E\u2066\u0001", "Image 2"), "Image 2", "nothing left falls back");
});

test("whitespace collapses and an empty or non-string name falls back", () => {
  assert.equal(safeViewerName("  my \n\t shot   one.png ", "Image 1"), "my shot one.png");
  assert.equal(safeViewerName("", "Image 3"), "Image 3");
  assert.equal(safeViewerName(undefined, "Image 4"), "Image 4");
  assert.equal(safeViewerName(42, "Image 5"), "Image 5");
});

test("a long name is cut to the cap with an ellipsis, by characters not code units", () => {
  const long = safeViewerName("x".repeat(500), "Image 1");
  assert.equal(Array.from(long).length, MEDIA_NAME_MAX);
  assert.ok(long.endsWith("…"));
  const emoji = safeViewerName("😀".repeat(200), "Image 1");
  assert.equal(Array.from(emoji).length, MEDIA_NAME_MAX);
  assert.equal(safeViewerName("short.png", "Image 1"), "short.png");
});

test("a file name never carries path separators or reserved characters", () => {
  assert.equal(safeDownloadName("../../etc/passwd", "Image 1"), "_.._etc_passwd");
  assert.equal(safeDownloadName("C:\\temp\\a.png", "Image 1"), "C_temp_a.png");
  assert.equal(safeDownloadName("..", "Image 1"), "Image 1");
  assert.equal(safeDownloadName("evil\u202Egpj.exe", "Image 1"), "evil gpj.exe");
  assert.equal(safeDownloadName("", "Image 7"), "Image 7");
  assert.ok(!safeDownloadName("a/b\\c", "Image 1").includes("/") && !safeDownloadName("a/b\\c", "Image 1").includes("\\"));
});
