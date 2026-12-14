import { test } from "node:test";
import assert from "node:assert/strict";
import { dominantColors, summaryWords } from "../src/media/colors.ts";
import { exifOrientation, orientationFilters, orientationSwapsAxes } from "../src/media/exif.ts";
import { parseProbe } from "../src/media/probe.ts";
import { keyframeTime, MAX_SHOTS, meanOver, parseCuts, parseSignalstats, representativeShot, sampleCurves, sheetPicks, shotRanges } from "../src/media/stats.ts";
import { mediaDisplayName, newMediaId } from "../src/media/engine.ts";
import { isMediaAssetId } from "../src/media.ts";

function exif(orientation: number, little: boolean): Uint8Array {
  const u16 = (n: number) => (little ? [n & 255, n >> 8] : [n >> 8, n & 255]);
  const u32 = (n: number) => (little ? [n & 255, (n >> 8) & 255, 0, 0] : [0, 0, (n >> 8) & 255, n & 255]);
  const tiff = [...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8), ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), 0, 0, ...u32(0)];
  const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const length = body.length + 2;
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xe1, length >> 8, length & 255, ...body, 0xff, 0xda, 0, 2]);
}

test("EXIF orientation: both byte orders, missing and junk", () => {
  for (const little of [true, false]) for (const value of [1, 2, 3, 4, 5, 6, 7, 8]) assert.equal(exifOrientation(exif(value, little)), value);
  assert.equal(exifOrientation(exif(9, true)), 1);
  assert.equal(exifOrientation(Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2])), 1);
  assert.equal(exifOrientation(Uint8Array.from([1, 2, 3])), 1);
  assert.equal(exifOrientation(new Uint8Array(0)), 1);
});

test("orientation → filters and axis swap", () => {
  assert.deepEqual(orientationFilters(1), []);
  assert.deepEqual(orientationFilters(6), ["transpose=1"]);
  assert.deepEqual(orientationFilters(3), ["hflip", "vflip"]);
  assert.deepEqual(orientationFilters(8), ["transpose=2"]);
  assert.equal(orientationSwapsAxes(6), true);
  assert.equal(orientationSwapsAxes(3), false);
});

test("dominant colours are deterministic, bounded and ordered by population", () => {
  const pixels = new Uint8Array(32 * 32 * 3);
  for (let index = 0; index < 1024; index++) {
    const red = index < 700;
    pixels.set(red ? [250, 10, 10] : [10, 10, 250], index * 3);
  }
  const first = dominantColors(pixels, 5);
  assert.deepEqual(first, dominantColors(pixels, 5));
  assert.equal(first.length, 2);
  assert.ok(Number.parseInt(first[0]!.slice(1, 3), 16) > 0xf0 && Number.parseInt(first[1]!.slice(5, 7), 16) > 0xf0, `red first, blue second: ${first.join(",")}`);
  assert.ok(first.length <= 5);
  assert.deepEqual(dominantColors(new Uint8Array(0)), []);
  assert.deepEqual(dominantColors(new Uint8Array(30).fill(128), 5), ["#808080"]);
});

test("summary words", () => {
  assert.equal(summaryWords({ kind: "video", shots: 3, luma: 0.7, motion: 0.5, hasAudio: true, speechShare: 0.4 }), "3 shots · bright · fast motion · voice-like sound (estimate)");
  assert.equal(summaryWords({ kind: "video", shots: 1, luma: 0.1, motion: 0.01, hasAudio: false }), "1 shot · dark · static · silent");
  assert.equal(summaryWords({ kind: "image", shots: 1, luma: 0.4, motion: 0, width: 100, height: 200 }), "portrait photo");
});

const videoProbe = (extra: Record<string, unknown> = {}, format: Record<string, unknown> = {}) => ({
  streams: [
    { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "30000/1001", ...extra },
    { codec_type: "audio", codec_name: "aac" },
  ],
  format: { format_name: "mov,mp4,m4a", duration: "12.5", bit_rate: "9000000", tags: { creation_time: "2026-01-02T03:04:05.000000Z", location: "+50.45+030.52/", "com.apple.quicktime.location.ISO6709": "+50.45+030.52/" }, ...format },
});

test("probe parsing keeps a whitelist and drops location tags", () => {
  const probe = parseProbe(videoProbe({ tags: { "location": "+50+30" } }), "clip.mov");
  assert.equal(probe.kind, "video");
  assert.equal(probe.width, 1920);
  assert.equal(probe.fps, 29.97);
  assert.equal(probe.durationSec, 12.5);
  assert.equal(probe.hasAudio, true);
  assert.equal(probe.creationTime, "2026-01-02T03:04:05.000000Z");
  assert.doesNotMatch(JSON.stringify(probe), /50\.45|ISO6709|location|\+50/);
});

test("probe: rotation swaps the display size (side data or tag), either sign", () => {
  const side = parseProbe(videoProbe({ side_data_list: [{ side_data_type: "Display Matrix", rotation: -90 }] }), "a.mp4");
  assert.deepEqual([side.width, side.height, side.rotation], [1080, 1920, 270]);
  const tag = parseProbe(videoProbe({ tags: { rotate: "90" } }), "a.mp4");
  assert.deepEqual([tag.width, tag.height], [1080, 1920]);
  const flip = parseProbe(videoProbe({ side_data_list: [{ rotation: 180 }] }), "a.mp4");
  assert.deepEqual([flip.width, flip.height], [1920, 1080]);
});

test("probe refuses unsupported kinds, missing streams and long clips", () => {
  assert.throws(() => parseProbe(videoProbe(), "pic.heic"), /HEIC/);
  assert.throws(() => parseProbe({ streams: [{ codec_type: "audio" }], format: { duration: "5" } }, "a.mp4"), /no video stream/);
  assert.throws(() => parseProbe(videoProbe({}, { duration: "99999" }), "a.mp4"), /longer than/);
  assert.throws(() => parseProbe({ streams: [], format: {} }, "a.png"), /decode as an image/);
  const image = parseProbe({ streams: [{ codec_type: "video", codec_name: "png", width: 10, height: 20 }], format: { format_name: "png_pipe" } }, "a.png");
  assert.deepEqual([image.kind, image.hasAudio, image.durationSec], ["image", false, undefined]);
});

test("signalstats and cut parsing", () => {
  const stats = parseSignalstats([
    "frame:0    pts:0       pts_time:0", "lavfi.signalstats.YAVG=127.5", "lavfi.signalstats.YDIF=16", "lavfi.signalstats.SATAVG=90.5",
    "frame:1    pts:3200    pts_time:0.25", "lavfi.signalstats.YAVG=255", "lavfi.signalstats.YDIF=64", "lavfi.signalstats.SATAVG=0",
  ].join("\n"));
  assert.equal(stats.length, 2);
  assert.deepEqual([stats[0]!.t, stats[0]!.luma, stats[0]!.motion, stats[0]!.saturation], [0, 0.5, 0.5, 0.5]);
  assert.equal(stats[1]!.motion, 1);
  const cuts = parseCuts("frame:0    pts:51200   pts_time:4\nlavfi.scene_score=0.400000\nframe:1 pts:1 pts_time:9.5\nlavfi.scene_score=0.9\n");
  assert.deepEqual(cuts, [{ t: 4, score: 0.4 }, { t: 9.5, score: 0.9 }]);
});

test("shot ranges tile the clip, honour the minimum length and the cap", () => {
  assert.deepEqual(shotRanges([{ t: 2, score: 0.5 }, { t: 4, score: 0.5 }], 6), [{ start: 0, end: 2 }, { start: 2, end: 4 }, { start: 4, end: 6 }]);
  assert.deepEqual(shotRanges([{ t: 0.2, score: 1 }, { t: 3, score: 0.5 }, { t: 3.3, score: 0.6 }, { t: 5.9, score: 1 }], 6), [{ start: 0, end: 3 }, { start: 3, end: 6 }]);
  assert.deepEqual(shotRanges([], 3), [{ start: 0, end: 3 }]);
  const many = Array.from({ length: 400 }, (_, index) => ({ t: 1 + index, score: 0.3 + (index % 7) / 20 }));
  const ranges = shotRanges(many, 500);
  assert.equal(ranges.length, MAX_SHOTS);
  assert.equal(ranges[0]!.start, 0);
  assert.equal(ranges.at(-1)!.end, 500);
  for (let index = 1; index < ranges.length; index++) assert.equal(ranges[index]!.start, ranges[index - 1]!.end);
});

test("curves, means, keyframes, sheet picks, representative shot", () => {
  const curves = sampleCurves([{ t: 0, luma: 0.2, motion: 0, saturation: 0.1 }, { t: 0.5, luma: 0.6, motion: 0.4, saturation: 0.3 }], 1);
  assert.equal(curves.luma.length, 4);
  assert.deepEqual(curves.luma, [0.2, 0.2, 0.6, 0.6]);
  assert.equal(meanOver(curves.luma, 0, 0.5), 0.2);
  assert.equal(meanOver(curves.luma, 0.5, 1), 0.6);
  assert.equal(keyframeTime({ start: 2, end: 4 }), 3);
  assert.deepEqual(sheetPicks(3), [0, 1, 2]);
  const picks = sheetPicks(100, 24);
  assert.equal(picks.length, 24);
  assert.deepEqual([picks[0], picks.at(-1)], [0, 99]);
  assert.equal(representativeShot([{ start: 0, end: 9, luma: 0.02 }, { start: 9, end: 12, luma: 0.5 }, { start: 12, end: 13, luma: 0.5 }]), 1);
  assert.equal(representativeShot([{ start: 0, end: 9, luma: 0.02 }, { start: 9, end: 10, luma: 0.99 }]), 0);
});

test("media ids and display names", () => {
  for (let index = 0; index < 50; index++) assert.ok(isMediaAssetId(newMediaId()));
  assert.equal(mediaDisplayName("../../etc/pass wd.mp4"), "pass wd.mp4");
  assert.equal(mediaDisplayName("C:\\clips\\Відео 1.mov"), "Відео 1.mov");
  assert.equal(mediaDisplayName("a<b>|c.png"), "a_b_c.png");
});
