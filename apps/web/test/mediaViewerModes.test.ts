// Host side of `host.media.registerViewerMode`: the registry orders modes,
// refuses malformed ones and hands out a stable list between changes.
import test from "node:test";
import assert from "node:assert/strict";
import type { MediaViewerMode } from "@polyth/web-sdk";
import { askMode, mediaViewerModes, registerMediaViewerMode, subscribeMediaViewerModes } from "../src/mediaViewerModes.ts";
import { registerMarkdownFenceAction } from "../src/markdown/fenceRenderers.ts";

const mode = (id: string, extra: Partial<MediaViewerMode> = {}): MediaViewerMode => ({
  id,
  label: () => id,
  icon: () => null,
  Overlay: () => null,
  ...extra,
});

test("viewer modes are listed by order then id, as one array until the list changes", () => {
  assert.deepEqual(mediaViewerModes(), []);
  const offB = registerMediaViewerMode(mode("b", { order: 20 }));
  const offA = registerMediaViewerMode(mode("a", { order: 10 }));
  const offC = registerMediaViewerMode(mode("c", { order: 10 }));
  const listed = mediaViewerModes();
  assert.deepEqual(listed.map((entry) => entry.id), ["a", "c", "b"]);
  assert.equal(mediaViewerModes(), listed, "an unchanged list is the same snapshot");
  offA();
  assert.notEqual(mediaViewerModes(), listed);
  assert.deepEqual(mediaViewerModes().map((entry) => entry.id), ["c", "b"]);
  offB();
  offC();
  assert.deepEqual(mediaViewerModes(), []);
});

test("a malformed or duplicate mode is refused and changes nothing", () => {
  let changes = 0;
  const off = subscribeMediaViewerModes(() => { changes += 1; });
  assert.throws(() => registerMediaViewerMode(mode("bad id")), /invalid id/);
  assert.throws(() => registerMediaViewerMode(mode("keys", { shortcut: "Ctrl+C" })), /shortcut/);
  assert.throws(() => registerMediaViewerMode({ ...mode("bare"), Overlay: undefined as never }), /Overlay/);
  assert.equal(changes, 0);
  const offFirst = registerMediaViewerMode(mode("review.comment", { shortcut: "c" }));
  assert.throws(() => registerMediaViewerMode(mode("review.comment")), /already registered/);
  assert.equal(changes, 1);
  offFirst();
  offFirst();
  assert.equal(changes, 2, "a second dispose is a no-op");
  off();
});

test("an unregister from an earlier registration never removes a later one of the same id", () => {
  const offOld = registerMediaViewerMode(mode("again"));
  offOld();
  const offNew = registerMediaViewerMode(mode("again"));
  offOld();
  assert.deepEqual(mediaViewerModes().map((entry) => entry.id), ["again"]);
  offNew();
});

test("a package callback that throws answers the fallback", () => {
  const error = console.error;
  console.error = () => {};
  try {
    assert.equal(askMode(() => { throw new Error("boom"); }, false), false);
    assert.equal(askMode(() => true, false), true);
  } finally {
    console.error = error;
  }
});

test("a fence action needs something to do: run, a Layer, or both", () => {
  const base = { languages: ["page"], label: () => "x", icon: () => null };
  assert.throws(() => registerMarkdownFenceAction({ ...base, id: "nothing" }), /needs run or Layer/);
  const offLayer = registerMarkdownFenceAction({ ...base, id: "layer-only", Layer: () => null });
  const offRun = registerMarkdownFenceAction({ ...base, id: "run-only", run: () => {} });
  offLayer();
  offRun();
});
