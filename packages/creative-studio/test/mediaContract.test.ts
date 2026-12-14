import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activeSceneIndices,
  applyStudioPatch,
  clipAudioSegments,
  clipSourceTime,
  createStudioState,
  effectiveDuration,
  mediaAssetPaths,
  mediaKindOf,
  mediaRequestsAt,
  parseStudioState,
  stageCriteria,
  studioPaths,
  type MediaAsset,
  type StudioState,
} from "../src/index.ts";

const SID = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
const video = (id: string, extra: Partial<MediaAsset> = {}): MediaAsset => ({
  id, kind: "video", name: `${id}.mp4`, file: `x/${id}/source.mp4`, bytes: 10, addedAt: 1, status: "ready",
  width: 1920, height: 1080, durationSec: 20, fps: 30, hasAudio: true, ...extra,
});
const photo = (id: string): MediaAsset => ({ id, kind: "image", name: `${id}.jpg`, file: `x/${id}/source.jpg`, bytes: 10, addedAt: 1, status: "ready", width: 4000, height: 3000 });

function withMedia(media: MediaAsset[], soundtrack?: "footage"): StudioState {
  const state = createStudioState(SID, { idea: "A road trip montage from my clips", ...(soundtrack ? { soundtrack } : {}) }, 1);
  return { ...state, media };
}

test("media kinds by extension; HEIC refused", () => {
  assert.equal(mediaKindOf("Clip.MOV"), "video");
  assert.equal(mediaKindOf("a.webm"), "video");
  assert.equal(mediaKindOf("photo.JPG"), "image");
  assert.equal(mediaKindOf("photo.heic"), null);
  assert.equal(mediaKindOf("song.mp3"), null);
});

test("asset paths stay inside the studio and refuse bad ids", () => {
  const paths = mediaAssetPaths(studioPaths(SID).dir, "m-abc123");
  assert.equal(paths.source("MOV"), `.polyth/creative-studio/${SID}/media/m-abc123/source.mov`);
  assert.equal(paths.source("../x"), `.polyth/creative-studio/${SID}/media/m-abc123/source.x`);
  assert.equal(paths.keyframe(3), `.polyth/creative-studio/${SID}/media/m-abc123/frames/shot-003.jpg`);
  assert.throws(() => mediaAssetPaths("d", "../etc"), /invalid media id/);
  assert.throws(() => mediaAssetPaths("d", "m-AB"), /invalid media id/);
});

test("clip source time: in, speed, hold, loop, early transition", () => {
  assert.equal(clipSourceTime({ in: 2 }, 20, 1.5), 3.5);
  assert.equal(clipSourceTime({ in: 2, speed: 2 }, 20, 1.5), 5);
  assert.equal(clipSourceTime({ in: 2, out: 4 }, 20, 10), 3.999);
  assert.equal(clipSourceTime({ in: 2, out: 4, loop: true }, 20, 3), 3);
  assert.equal(clipSourceTime({ in: 2 }, 20, -0.4), 2);
  assert.equal(clipSourceTime({}, 5, 9), 4.999);
});

test("active scenes mirror the runtime's transition rule", () => {
  const scenes = [{ start: 0, end: 4 }, { start: 4, end: 8, transition: { kind: "fade", duration: 1 } }, { start: 8, end: 12, transition: { kind: "cut", duration: 1 } }];
  assert.deepEqual(activeSceneIndices(scenes, 2), [0]);
  assert.deepEqual(activeSceneIndices(scenes, 4.5), [0, 1]);
  assert.deepEqual(activeSceneIndices(scenes, 5.5), [1]);
  assert.deepEqual(activeSceneIndices(scenes, 8.2), [2]);
  assert.deepEqual(activeSceneIndices(scenes, 99), [2]);
});

test("frame requests include the outgoing scene during a transition; images excluded", () => {
  const assets = [video("m-aaaaaa"), photo("m-bbbbbb")];
  const scenes = [
    { id: "a", start: 0, end: 4, media: [{ name: "clip", asset: "m-aaaaaa", in: 10 }] },
    { id: "b", start: 4, end: 8, transition: { kind: "fade", duration: 1 }, media: [{ name: "pic", asset: "m-bbbbbb" }, { name: "clip", asset: "m-aaaaaa" }] },
  ];
  assert.deepEqual(mediaRequestsAt(scenes, assets, 4.5).map((request) => [request.key, request.time]), [["a/clip", 14.5], ["b/clip", 0.5]]);
});

test("clip audio segments only for audible video refs", () => {
  const assets = [video("m-aaaaaa"), video("m-cccccc", { hasAudio: false }), photo("m-bbbbbb")];
  const scenes = [
    { start: 0, end: 4, media: [{ name: "a", asset: "m-aaaaaa", in: 3, volume: 1 }] },
    { start: 4, end: 10, media: [{ name: "a", asset: "m-aaaaaa" }, { name: "b", asset: "m-cccccc", volume: 1 }, { name: "c", asset: "m-bbbbbb", volume: 1 }] },
  ];
  assert.deepEqual(clipAudioSegments(scenes, assets, 9), [{ asset: "m-aaaaaa", at: 0, from: 3, duration: 4, speed: 1, volume: 1, loop: false }]);
});

test("scene media patch validates against the library and bumps the revision", () => {
  let state = withMedia([video("m-aaaaaa"), photo("m-bbbbbb")]);
  state = applyStudioPatch(state, { scenes: [{ id: "one", start: 0, end: 5 }] });
  assert.equal(state.scenes[0]!.revision, 0);
  state = applyStudioPatch(state, { scenes: [{ id: "one", media: [{ name: "clip", asset: "m-aaaaaa", in: 3, speed: 9, volume: 0.5 }] }] });
  assert.deepEqual(state.scenes[0]!.media, [{ name: "clip", asset: "m-aaaaaa", in: 3, speed: 4, volume: 0.5 }]);
  assert.equal(state.scenes[0]!.revision, 1);
  // Same media again: no revision bump.
  state = applyStudioPatch(state, { scenes: [{ id: "one", media: [{ name: "clip", asset: "m-aaaaaa", in: 3, speed: 4, volume: 0.5 }] }] });
  assert.equal(state.scenes[0]!.revision, 1);
  assert.throws(() => applyStudioPatch(state, { scenes: [{ id: "one", media: [{ name: "x", asset: "m-zzzzzz" }] }] }), /unknown media asset/);
  assert.throws(() => applyStudioPatch(state, { scenes: [{ id: "one", media: [{ name: "x", asset: "m-aaaaaa" }, { name: "x", asset: "m-bbbbbb" }] }] }), /used twice/);
  assert.throws(() => applyStudioPatch(state, { scenes: [{ id: "one", media: [{ name: "Bad Name", asset: "m-aaaaaa" }] }] }), /invalid media name/);
  // Image refs drop video-only fields.
  state = applyStudioPatch(state, { scenes: [{ id: "one", media: [{ name: "pic", asset: "m-bbbbbb", in: 4, volume: 1, fit: "contain" }] }] });
  assert.deepEqual(state.scenes[0]!.media, [{ name: "pic", asset: "m-bbbbbb", fit: "contain" }]);
  state = applyStudioPatch(state, { scenes: [{ id: "one", media: null }] });
  assert.equal(state.scenes[0]!.media, undefined);
  assert.equal(state.scenes[0]!.revision, 3);
});

test("asset notes are patchable; server facts are not", () => {
  let state = withMedia([video("m-aaaaaa")]);
  state = applyStudioPatch(state, { media: [{ id: "m-aaaaaa", description: "Drone shot over a lake at dusk", tags: ["drone", "lake"], name: "Lake" }] });
  assert.equal(state.media![0]!.description, "Drone shot over a lake at dusk");
  assert.deepEqual(state.media![0]!.tags, ["drone", "lake"]);
  assert.equal(state.media![0]!.name, "Lake");
  state = applyStudioPatch(state, { media: [{ id: "m-aaaaaa", status: "failed", durationSec: 1 } as never] });
  assert.equal(state.media![0]!.status, "ready");
  assert.equal(state.media![0]!.durationSec, 20);
  assert.throws(() => applyStudioPatch(state, { media: [{ id: "m-nope00" }] }), /unknown media asset/);
});

test("footage soundtrack: brief needs ready media instead of a song; chosen length wins", () => {
  const plain = withMedia([]);
  assert.equal(stageCriteria(plain, "brief").find((criterion) => criterion.id === "audio")?.met, false);
  let footage = withMedia([video("m-aaaaaa", { status: "analyzing" })], "footage");
  assert.equal(footage.format.soundtrack, "footage");
  assert.deepEqual(stageCriteria(footage, "brief").find((criterion) => criterion.id === "media"), { id: "media", met: false, detail: "media still analyzing or failed" });
  footage = { ...footage, media: [video("m-aaaaaa")], audio: { path: "a.mp3", durationSec: 10, analyzedAt: 1 } };
  assert.equal(stageCriteria(footage, "brief").every((criterion) => criterion.met), true);
  assert.equal(effectiveDuration({ ...footage, format: { ...footage.format, durationSec: 45 } }), 45);
  assert.equal(stageCriteria(footage, "assembly").find((criterion) => criterion.id === "audio")?.met, true);
  const back = applyStudioPatch(footage, { format: { soundtrack: "song" } });
  assert.equal(back.format.soundtrack, undefined);
});

test("media-only scenes satisfy the code criterion once their media is ready", () => {
  let state = withMedia([video("m-aaaaaa", { status: "analyzing" })]);
  state = applyStudioPatch(state, { scenes: [{ id: "one", start: 0, end: 5, media: [{ name: "clip", asset: "m-aaaaaa" }] }] });
  const production = stageCriteria(state, "production");
  assert.equal(production.find((criterion) => criterion.id === "code")?.met, true);
  assert.equal(production.find((criterion) => criterion.id === "media")?.met, false);
  state = { ...state, media: [video("m-aaaaaa")] };
  assert.equal(stageCriteria(state, "production").find((criterion) => criterion.id === "media")?.met, true);
});

test("parse keeps valid library entries and drops junk", () => {
  const state = withMedia([video("m-aaaaaa")]);
  const text = JSON.stringify({ ...state, media: [...state.media!, { id: "../x", kind: "video", file: "a" }, { id: "m-bbbbbb", kind: "audio", file: "b" }, null] });
  assert.deepEqual(parseStudioState(text).media!.map((asset) => asset.id), ["m-aaaaaa"]);
  assert.equal(parseStudioState(JSON.stringify({ ...state, media: "nope" })).media, undefined);
});
