import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { atempoChain, buildAudioMix } from "../src/render/audioMix.ts";
import { STUDIO_RUNTIME_SOURCE } from "../src/render/runtime.ts";
import { clipSourceTime } from "../src/media.ts";
import type { ClipAudioSegment } from "../src/media.ts";

const segment = (patch: Partial<ClipAudioSegment>): ClipAudioSegment => ({ asset: "m-clip01", at: 0, from: 0, duration: 2, speed: 1, volume: 1, loop: false, ...patch });
const FMT = "aformat=sample_rates=48000:channel_layouts=stereo";

test("song only: one branch, no amix", () => {
  const plan = buildAudioMix({ songPath: "/s/song.mp3", footage: false, segments: [], assetFiles: {}, durationSec: 8 });
  assert.deepEqual(plan.inputs, ["/s/song.mp3"]);
  assert.equal(plan.label, "[aout]");
  assert.equal(plan.filterComplex, `[1:a]${FMT},volume=1,apad=whole_dur=8[song];[song]alimiter=limit=0.97:level=0[aout]`);
});

test("silence: anullsrc trimmed to the video length", () => {
  const plan = buildAudioMix({ footage: true, segments: [], assetFiles: {}, durationSec: 6 });
  assert.deepEqual(plan.inputs, []);
  assert.equal(plan.filterComplex, "anullsrc=r=48000:cl=stereo,atrim=duration=6[aout]");
});

test("atempo chain keeps every stage within 0.5..2", () => {
  assert.deepEqual(atempoChain(1), []);
  assert.deepEqual(atempoChain(2), ["atempo=2"]);
  assert.deepEqual(atempoChain(0.25), ["atempo=0.5", "atempo=0.5"]);
  assert.deepEqual(atempoChain(4), ["atempo=2", "atempo=2"]);
  assert.deepEqual(atempoChain(0.75), ["atempo=0.75"]);
});

test("song + two segments: speed 2 and 0.25, delays, one input per asset, amix scaled back", () => {
  const plan = buildAudioMix({
    songPath: "/s/song.mp3", footage: false,
    segments: [segment({ at: 1, from: 3, duration: 2, speed: 2, volume: 0.5 }), segment({ at: 4.5, from: 0, duration: 1, speed: 0.25, out: 0.2 })],
    assetFiles: { "m-clip01": "/m/source.mp4" }, durationSec: 8,
  });
  assert.deepEqual(plan.inputs, ["/s/song.mp3", "/m/source.mp4"]);
  assert.equal(plan.filterComplex, [
    `[1:a]${FMT},volume=1,apad=whole_dur=8[song]`,
    "[2:a]asplit=2[a2s0][a2s1]",
    `[a2s0]atrim=start=3:end=7,asetpts=PTS-STARTPTS,atempo=2,${FMT},volume=0.5,adelay=1000|1000,apad=whole_dur=8[c0]`,
    `[a2s1]atrim=start=0:end=0.2,asetpts=PTS-STARTPTS,atempo=0.5,atempo=0.5,${FMT},volume=1,adelay=4500|4500,apad=whole_dur=8[c1]`,
    "[song][c0][c1]amix=inputs=3:dropout_transition=0,volume=3,alimiter=limit=0.97:level=0[aout]",
  ].join(";"));
});

test("footage bed: the song drops to 0.35 under clip sound, stays 1 without", () => {
  const withClip = buildAudioMix({ songPath: "/s/a.mp3", footage: true, segments: [segment({})], assetFiles: { "m-clip01": "/m/c.mp4" }, durationSec: 4 });
  assert.match(withClip.filterComplex, /^\[1:a\]aformat=[^,]+,volume=0\.35,apad/);
  const bare = buildAudioMix({ songPath: "/s/a.mp3", footage: true, segments: [], assetFiles: {}, durationSec: 4 });
  assert.match(bare.filterComplex, /volume=1,apad/);
});

test("runtime clipSourceTime matches src/media.ts", () => {
  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(STUDIO_RUNTIME_SOURCE, sandbox);
  const runtime = sandbox.__studio as { clipSourceTime(ref: object, dur: number | undefined, local: number): number };
  const refs = [{}, { in: 2 }, { in: 1, out: 3 }, { in: 1, out: 3, loop: true }, { speed: 2 }, { speed: 0.25, in: 4 }, { in: 5, out: 9, speed: 3, loop: true }, { out: 100 }];
  for (const ref of refs) for (const dur of [undefined, 6, 20]) for (const local of [-1, 0, 0.4, 1.5, 3, 7.77, 50]) {
    assert.equal(runtime.clipSourceTime(ref, dur, local), clipSourceTime(ref, dur, local), JSON.stringify([ref, dur, local]));
  }
});
