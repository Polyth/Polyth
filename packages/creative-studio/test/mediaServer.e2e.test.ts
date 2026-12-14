// End-to-end media ingest/analysis with real FFmpeg (no Chromium needed).
// Skips cleanly when ffmpeg/ffprobe are missing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mediaAssetPaths, studioPaths } from "../src/index.ts";
import { StudioStore, type StudioRef } from "../src/server/store.ts";
import { createStudioService } from "../src/server/service.ts";
import { createStudioTools } from "../src/server/tools.ts";

const STUDIO = "7a1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const has = (command: string) => { try { execFileSync(command, ["-version"], { stdio: "ignore" }); return true; } catch { return false; } };
const skip = has("ffmpeg") && has("ffprobe") ? false : "needs ffmpeg and ffprobe";

const cwd = await mkdtemp(path.join(tmpdir(), "creative-media-"));
const outside = await mkdtemp(path.join(tmpdir(), "creative-media-outside-"));
after(async () => { await rm(cwd, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
const ref: StudioRef = { cwd, studioId: STUDIO };

function ffmpeg(args: string[]) {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-y", ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

/** 6 s 640×360: three solid shots of 2 s with a sine track and GPS-like location metadata. */
function makeVideo(file: string, extra: string[] = []) {
  ffmpeg([
    "-f", "lavfi", "-i", "color=c=0x202020:s=640x360:d=2:r=25", "-f", "lavfi", "-i", "color=c=white:s=640x360:d=2:r=25", "-f", "lavfi", "-i", "color=c=blue:s=640x360:d=2:r=25",
    "-f", "lavfi", "-i", "sine=f=440:d=6",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1[v]", "-map", "[v]", "-map", "3:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-metadata", "location=+50.45+030.52/", "-metadata", "com.apple.quicktime.location.ISO6709=+50.4500+030.5200/", ...extra, file,
  ]);
}

/** Inject an EXIF APP1 segment with the given Orientation into a JPEG. */
function withOrientation(jpeg: Buffer, orientation: number): Buffer {
  const tiff = Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
  const segment = Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
  return Buffer.concat([jpeg.subarray(0, 2), segment, jpeg.subarray(2)]);
}

const store = new StudioStore();
const service = createStudioService({ store, renderer: { chromiumPath: async () => null } as never, maxConcurrentRenders: 1 });
after(() => service.dispose());

async function settle(id: string, timeoutMs = 90_000) {
  await service.media.waitFor(ref, [id], timeoutMs);
  const state = await service.reconcile(ref);
  return state!.media!.find((asset) => asset.id === id)!;
}

test("setup", { skip }, async () => {
  await store.init(ref, { idea: "test" });
  await mkdir(path.join(cwd, "_inbox"), { recursive: true });
  makeVideo(path.join(cwd, "_inbox", "clip.mp4"));
  makeVideo(path.join(cwd, "_inbox", "plain.mp4"));
  // A rotation tag only survives a stream copy.
  ffmpeg(["-i", path.join(cwd, "_inbox", "plain.mp4"), "-c", "copy", "-metadata:s:v:0", "rotate=90", path.join(cwd, "_inbox", "rot.mp4")]);
  ffmpeg(["-f", "lavfi", "-i", "testsrc=s=320x160:d=1:r=1", "-frames:v", "1", path.join(cwd, "_inbox", "pic.png")]);
  ffmpeg(["-f", "lavfi", "-i", "testsrc=s=320x160:d=1:r=1", "-frames:v", "1", "-q:v", "3", path.join(outside, "plain.jpg")]);
  const jpeg = await readFile(path.join(outside, "plain.jpg"));
  await writeFile(path.join(cwd, "_inbox", "exif6.jpg"), withOrientation(jpeg, 6));
  await writeFile(path.join(cwd, "_inbox", "photo.heic"), "not really heic");
  await writeFile(path.join(cwd, "_inbox", "bad.mp4"), "this is not a video");
  await symlink(path.join(outside, "plain.jpg"), path.join(cwd, "_inbox", "link.jpg"));
});

let videoId = "";
test("a three-shot video is probed and analysed without location data", { skip }, async () => {
  const result = await service.media.importPaths(ref, ["_inbox/clip.mp4"]);
  assert.deepEqual(result.errors, []);
  const asset = result.assets[0]!;
  videoId = asset.id;
  assert.equal(asset.kind, "video");
  assert.equal(asset.status, "analyzing");
  const done = await settle(asset.id);
  assert.equal(done.status, "ready", done.error);
  assert.equal(done.shots, 3);
  assert.equal(done.hasAudio, true);
  assert.equal(done.width, 640);
  assert.match(done.summary ?? "", /^3 shots/);
  const analysis = (await service.media.readAnalysis(ref, asset.id))!;
  assert.equal(analysis.shots.length, 3);
  assert.ok(Math.abs(analysis.shots[0]!.end - 2) <= 0.3, `cut 1 at ${analysis.shots[0]!.end}`);
  assert.ok(Math.abs(analysis.shots[1]!.end - 4) <= 0.3, `cut 2 at ${analysis.shots[1]!.end}`);
  const paths = mediaAssetPaths(studioPaths(STUDIO).dir, asset.id);
  for (const file of [paths.thumb, paths.sheet, paths.proxy, paths.keyframe(0), paths.keyframe(1), paths.keyframe(2), paths.analysis]) {
    assert.ok((await stat(path.join(cwd, file))).size > 0, file);
  }
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", path.join(cwd, paths.proxy)], { encoding: "utf8" }));
  assert.equal(probe.streams.find((stream: { codec_type: string }) => stream.codec_type === "video").codec_name, "h264");
  assert.ok(probe.streams.some((stream: { codec_type: string }) => stream.codec_type === "audio"));
  const text = JSON.stringify(analysis) + JSON.stringify(done);
  assert.doesNotMatch(text, /50\.45|030\.52|ISO6709|location/i);
  const proxyTags = execFileSync("ffprobe", ["-v", "error", "-show_format", path.join(cwd, paths.proxy)], { encoding: "utf8" });
  assert.doesNotMatch(proxyTags, /location|50\.45/i);
  assert.ok(analysis.audio && analysis.audio.loudness > 0);
  assert.ok(analysis.curves && analysis.curves.luma.length >= 20);
});

test("a rotated video reports the swapped display size", { skip }, async () => {
  const { assets } = await service.media.importPaths(ref, ["_inbox/rot.mp4"]);
  assert.equal(assets[0]!.width, 360);
  assert.equal(assets[0]!.height, 640);
  const done = await settle(assets[0]!.id);
  assert.equal(done.status, "ready", done.error);
  assert.equal(done.width, 360);
  const proxy = path.join(cwd, mediaAssetPaths(studioPaths(STUDIO).dir, assets[0]!.id).proxy);
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", proxy], { encoding: "utf8" }));
  assert.ok(probe.streams[0].height > probe.streams[0].width, "the proxy is upright (portrait)");
});

test("photos: PNG analysed, JPEG EXIF orientation applied", { skip }, async () => {
  const { assets } = await service.media.importPaths(ref, ["_inbox/pic.png", "_inbox/exif6.jpg"]);
  const [png, jpg] = assets as [typeof assets[0], typeof assets[0]];
  assert.equal(jpg.width, 160);
  assert.equal(jpg.height, 320);
  const donePng = await settle(png.id);
  const doneJpg = await settle(jpg.id);
  assert.equal(donePng.status, "ready", donePng.error);
  assert.equal(doneJpg.status, "ready", doneJpg.error);
  assert.ok((donePng.colors?.length ?? 0) > 0);
  const size = (file: string) => {
    const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", file], { encoding: "utf8" }));
    return [probe.streams[0].width, probe.streams[0].height];
  };
  assert.deepEqual(size(path.join(cwd, mediaAssetPaths(studioPaths(STUDIO).dir, jpg.id).image)), [160, 320]);
  assert.deepEqual(size(path.join(cwd, mediaAssetPaths(studioPaths(STUDIO).dir, png.id).image)), [320, 160]);
});

test("import refuses traversal, escaping links, HEIC, junk and directories", { skip }, async () => {
  const { assets, errors } = await service.media.importPaths(ref, ["../x.mp4", "_inbox/link.jpg", "_inbox/photo.heic", "_inbox/bad.mp4", "_inbox", path.join(outside, "plain.jpg"), "_inbox/none.mp4"], { analyze: false });
  assert.equal(assets.length, 0);
  assert.equal(errors.length, 7);
  assert.match(errors[0]!.error, /escapes/);
  assert.match(errors[1]!.error, /escapes the checkout/);
  assert.match(errors[2]!.error, /HEIC|unsupported/);
  assert.match(errors[3]!.error, /could not be read/);
  assert.match(errors[4]!.error, /not a file/);
  assert.match(errors[5]!.error, /outside the checkout/);
  assert.match(errors[6]!.error, /not found/);
  const state = await store.require(ref);
  assert.ok(!(state.media ?? []).some((asset) => asset.name === "bad.mp4"));
});

test("upload streams a file, enforces kind, and remove honours scene references", { skip }, async () => {
  const asset = await service.media.upload(ref, { name: "../up load.png", stream: createReadStream(path.join(cwd, "_inbox", "pic.png")), analyze: false });
  assert.equal(asset.name, "up load.png");
  await assert.rejects(service.media.upload(ref, { name: "doc.pdf", stream: createReadStream(path.join(cwd, "_inbox", "pic.png")) }), /unsupported|HEIC/);
  await assert.rejects(service.media.upload(ref, { name: "x.heic", stream: createReadStream(path.join(cwd, "_inbox", "pic.png")) }), /JPEG/);
  await store.update(ref, (state) => {
    state.scenes.push({ id: "s1", title: "One", start: 0, end: 5, renderer: "canvas2d", description: "d", status: "planned", revision: 0, hasCode: false, media: [{ name: "a", asset: asset.id }] } as never);
    return state;
  });
  await assert.rejects(service.media.remove(ref, asset.id), /scene s1/);
  await store.update(ref, (state) => { delete state.scenes[0]!.media; return state; });
  await service.media.remove(ref, asset.id);
  assert.ok(!(await store.require(ref)).media!.some((entry) => entry.id === asset.id));
  await assert.rejects(stat(path.join(cwd, mediaAssetPaths(studioPaths(STUDIO).dir, asset.id).dir)));
});

test("frames and soundtrack", { skip }, async () => {
  const frames = await service.media.frames(ref, videoId, [0.5, 3, 5.9], { width: 320 });
  assert.equal(frames.length, 3);
  for (const frame of frames) assert.ok((await stat(path.join(cwd, frame.path))).size > 0);
  const result = await service.media.soundtrack(ref, videoId);
  assert.match(result.audio?.path ?? "", /audio\/clip\.m4a$/);
  assert.ok((result.audio?.durationSec ?? 0) > 5);
});

test("tools: import returns views and refuses a bad path", { skip }, async () => {
  const tools = createStudioTools(service);
  const run = (name: string, input: object) => tools.find((tool) => tool.descriptor.id.endsWith(`.${name}`))!.execute!({ ...input, studioId: STUDIO } as never, { cwd, sessionId: STUDIO } as never);
  assert.ok(tools.some((tool) => tool.descriptor.id.endsWith(".creative_media_soundtrack")));
  const imported = JSON.parse((await run("creative_media_import", { paths: ["_inbox/pic.png", "nope.png"], wait: true })).output);
  assert.equal(imported.imported.length, 1);
  assert.equal(imported.imported[0].status, "ready");
  assert.equal(imported.errors.length, 1);
  const analysed = JSON.parse((await run("creative_media_analyze", { assets: [videoId] })).output);
  assert.equal(analysed.assets[0].shots.length, 3);
  assert.match(analysed.assets[0].look, /creative_studio_update/);
  const state = JSON.parse((await run("creative_studio_state", {})).output);
  assert.ok(state.studio.media.length >= 3);
});

test("an interrupted analysis is reconciled, and dispose aborts a running one without a child left", { skip }, async () => {
  await store.update(ref, (state) => {
    state.media!.push({ id: "m-orphan0001", kind: "video", name: "o.mp4", file: "x", bytes: 1, addedAt: 1, status: "analyzing" });
    return state;
  });
  const state = await service.reconcile(ref);
  const orphan = state!.media!.find((asset) => asset.id === "m-orphan0001")!;
  assert.equal(orphan.status, "failed");
  assert.match(orphan.error ?? "", /interrupted/);

  // A long video keeps ffmpeg busy; dispose must kill it.
  const long = path.join(cwd, "_inbox", "long.mp4");
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=1280x720:d=200:r=30", "-t", "200", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "35", long]);
  const second = createStudioService({ store, renderer: { chromiumPath: async () => null } as never });
  const { assets } = await second.media.importPaths(ref, ["_inbox/long.mp4"]);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const before = spawnSync("pgrep", ["-f", `ffmpeg.*${assets[0]!.id}`], { encoding: "utf8" }).stdout.trim();
  assert.ok(before, "the analysis should have an ffmpeg child running");
  await second.dispose();
  const after = spawnSync("pgrep", ["-f", `ffmpeg.*${assets[0]!.id}`], { encoding: "utf8" }).stdout.trim();
  assert.equal(after, "");
  const fresh = (await store.require(ref)).media!.find((asset) => asset.id === assets[0]!.id)!;
  assert.equal(fresh.status, "failed");
});
