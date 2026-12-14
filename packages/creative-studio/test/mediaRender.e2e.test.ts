// End-to-end for photos/clips in renders: real FFmpeg + headless Chromium.
// Skips (with a reason) on hosts without them; POLYTH_REQUIRE_CHROMIUM=1 makes that a failure.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { findChromiumExecutable } from "@polyth/browser/chromium";
import { studioPaths, type StudioScene, type StudioState } from "../src/index.ts";
import { mediaAssetPaths, type MediaAsset } from "../src/media.ts";
import { StudioStore } from "../src/server/store.ts";
import { createStudioService } from "../src/server/service.ts";
import { createStudioTools } from "../src/server/tools.ts";

const STUDIO = "7a1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const CLIP = "m-clip0001";
const PHOTO = "m-photo001";
const chromium = await findChromiumExecutable().catch(() => null);
const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const skip = !chromium || !hasFfmpeg ? `needs Chromium and FFmpeg (chromium=${Boolean(chromium)}, ffmpeg=${hasFfmpeg})` : false;

const cwd = await mkdtemp(path.join(tmpdir(), "creative-media-"));
after(() => rm(cwd, { recursive: true, force: true }));

const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-v", "error", ...args], { stdio: "pipe" });

/** Average colour of the frame at t seconds. */
function colourAt(file: string, t: number): [number, number, number] {
  const out = execFileSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { stdio: ["ignore", "pipe", "pipe"] });
  return [out[0]!, out[1]!, out[2]!];
}

function volumeIn(file: string, from: number, seconds: number): number {
  const run = spawnSync("ffmpeg", ["-hide_banner", "-ss", String(from), "-t", String(seconds), "-i", file, "-vn", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
  const match = /max_volume: (-?[\d.]+|-inf) dB/.exec(run.stderr);
  assert.ok(match, run.stderr.slice(-300));
  return match[1] === "-inf" ? -Infinity : Number(match[1]);
}

const TITLE = `export default {
  draw(ctx, f) {
    f.drawMedia(ctx, "clip", { fit: "cover" });
    ctx.fillStyle = "#ffffff"; ctx.font = "bold 40px sans-serif"; ctx.fillText("Title", 40, 80);
  }
};`;

async function setup(soundtrack: "footage" | "song") {
  const store = new StudioStore();
  const ref = { cwd, studioId: STUDIO };
  const service = createStudioService({ store, renderer: { chromiumPath: async () => chromium } });
  const tools = Object.fromEntries(createStudioTools(service).map((tool) => [tool.descriptor.kind === "tool" ? tool.descriptor.name : "", tool.execute!]));
  const call = async (name: string, input: Record<string, unknown>) => JSON.parse((await tools[name]!(input as never, { sessionId: STUDIO, projectId: "p", cwd }) as { output: string }).output);
  return { store, ref, service, call, soundtrack };
}

async function fixtures(): Promise<MediaAsset[]> {
  const studioDir = path.join(cwd, studioPaths(STUDIO).dir);
  const clip = mediaAssetPaths(studioDir, CLIP);
  const photo = mediaAssetPaths(studioDir, PHOTO);
  await mkdir(clip.dir, { recursive: true });
  await mkdir(photo.dir, { recursive: true });
  // 6 s, 30 fps: red, green, blue shots of 2 s each, with a 440 Hz tone.
  ff("-f", "lavfi", "-i", "color=c=red:s=320x240:r=30:d=2", "-f", "lavfi", "-i", "color=c=0x00ff00:s=320x240:r=30:d=2", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30:d=2",
    "-f", "lavfi", "-i", "sine=f=440:d=6:r=48000", "-filter_complex", "[0][1][2]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "15", "-c:a", "aac", "-t", "6", `${clip.dir}/source.mp4`);
  await copyFile(`${clip.dir}/source.mp4`, clip.proxy);
  ff("-f", "lavfi", "-i", "color=c=0xff8000:s=400x300:d=1", "-frames:v", "1", `${photo.dir}/source.png`);
  ff("-i", `${photo.dir}/source.png`, photo.image);
  const base = { file: "x", bytes: 1, addedAt: 1, status: "ready" as const };
  return [
    { ...base, id: CLIP, kind: "video", name: "clip.mp4", width: 320, height: 240, durationSec: 6, fps: 30, hasAudio: true },
    { ...base, id: PHOTO, kind: "image", name: "photo.png", width: 400, height: 300 },
  ];
}

function scenes(): StudioScene[] {
  const base = { status: "planned" as const, revision: 1, renderer: "canvas2d" as const, description: "d" };
  return [
    { ...base, id: "a", title: "A", start: 0, end: 2, media: [{ name: "clip", asset: CLIP, in: 2 }] },
    { ...base, id: "b", title: "B", start: 2, end: 4, media: [{ name: "photo", asset: PHOTO }] },
    { ...base, id: "c", title: "C", start: 4, end: 6, hasCode: true, media: [{ name: "clip", asset: CLIP, in: 4, volume: 1 }] },
  ];
}

const reduce = (rgb: [number, number, number]) => rgb.map((v) => (v > 170 ? "H" : v > 85 ? "M" : "L")).join("");

async function configure(ctx: Awaited<ReturnType<typeof setup>>, assets: MediaAsset[], soundtrack: "footage" | "song") {
  await ctx.call("creative_studio_init", { idea: "A short edit of a clip and a photo", durationSec: 6, effort: "sketch" });
  await ctx.store.update(ctx.ref, (state: StudioState) => {
    state.format.soundtrack = soundtrack;
    state.format.durationSec = 6;
    state.media = assets;
    state.scenes = scenes();
    state.delivery = { height: 720, fps: 24, matchSongLength: false };
    return state;
  });
  await ctx.call("creative_scene_write", { sceneId: "c", code: TITLE, renderStill: false });
  // the tool bumped nothing it should not: media refs survive
  const state = (await ctx.store.read(ctx.ref))!;
  assert.equal(state.scenes.find((scene) => scene.id === "c")!.media?.[0]?.asset, CLIP);
}

test("footage mode without a song: clips, photo, title, silent then tone, verified", { skip, timeout: 600_000 }, async () => {
  const ctx = await setup("footage");
  const assets = await fixtures();
  await configure(ctx, assets, "footage");
  try {
    // A still of a media-only scene is not blank.
    const stills = await ctx.call("creative_render", { kind: "stills" });
    assert.deepEqual(stills.errors, [], JSON.stringify(stills.errors));
    for (const scene of stills.scenes) assert.ok(scene.stats[1].mean > 0.05, `${scene.sceneId} ${JSON.stringify(scene.stats)}`);

    for (const kind of ["preview", "final"] as const) {
      const job = await ctx.service.startRender(ctx.ref, kind);
      const done = await ctx.service.waitRender(ctx.ref, job.id, 500_000);
      assert.equal(done?.status, "done", JSON.stringify(done));
      if (kind === "final") {
        assert.equal(done!.verification?.ok, true, JSON.stringify(done!.verification));
        assert.equal(done!.verification?.width, 1280);
      }
      assert.deepEqual(done!.sceneErrors ?? [], []);
      const file = path.join(cwd, studioPaths(STUDIO).render(kind));
      assert.ok((await stat(file)).size > 2000);
      assert.equal(reduce(colourAt(file, 1)), "LHL", `green at 1 s (${kind}): ${colourAt(file, 1)}`);
      assert.equal(reduce(colourAt(file, 3)), "HML", `orange at 3 s (${kind}): ${colourAt(file, 3)}`);
      const blue = colourAt(file, 5);
      assert.ok(blue[2] > 170 && blue[0] < 110 && blue[1] < 110, `blue at 5 s (${kind}): ${blue}`);
      assert.ok(volumeIn(file, 0, 3.8) < -50, `0–3.8 s silent (${kind})`);
      assert.ok(volumeIn(file, 4.2, 1.6) > -25, `4.2–5.8 s carries the tone (${kind})`);
    }
  } finally {
    await ctx.service.dispose();
  }
});

test("song mode: clip sound mixed under the song still verifies", { skip, timeout: 600_000 }, async () => {
  const ctx = await setup("song");
  const assets = await fixtures();
  const rate = 22050;
  const pcm = Buffer.alloc(rate * 6 * 2);
  for (let i = 0; i < rate * 6; i++) pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 220 * i / rate) * 0.3 * 32767), i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVE", 8); header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  await writeFile(path.join(cwd, "song.wav"), Buffer.concat([header, pcm]));
  await configure(ctx, assets, "song");
  try {
    await ctx.call("creative_audio_analyze", { audioPath: "song.wav" });
    await ctx.store.update(ctx.ref, (state: StudioState) => { state.format.soundtrack = "song"; state.delivery = { height: 360, fps: 24, matchSongLength: false }; return state; });
    const job = await ctx.service.startRender(ctx.ref, "final");
    const done = await ctx.service.waitRender(ctx.ref, job.id, 500_000);
    assert.equal(done?.status, "done", JSON.stringify(done));
    assert.equal(done!.verification?.ok, true, JSON.stringify(done!.verification));
    const file = path.join(cwd, studioPaths(STUDIO).render("final"));
    assert.ok(volumeIn(file, 0, 3.8) > -30, "the song plays under the whole video");
  } finally {
    await ctx.service.dispose();
  }
});

test("cancel leaves no ffmpeg or chromium child behind", { skip, timeout: 300_000 }, async () => {
  const ctx = await setup("footage");
  const assets = await fixtures();
  await configure(ctx, assets, "footage");
  try {
    const job = await ctx.service.startRender(ctx.ref, "final");
    for (let i = 0; i < 400 && (ctx.service.activeJobs()[0]?.framesDone ?? 0) < 20; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok((ctx.service.activeJobs()[0]?.framesDone ?? 0) >= 20, "render started");
    assert.equal(await ctx.service.cancelRender(ctx.ref, job.id), true);
    const done = await ctx.service.waitRender(ctx.ref, job.id, 30_000);
    assert.equal(done?.status, "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const children = spawnSync("pgrep", ["-P", String(process.pid)], { encoding: "utf8" }).stdout.trim();
    assert.equal(children, "", `children still alive: ${children}`);
  } finally {
    await ctx.service.dispose();
  }
});

test("preview bridge draws a transferred photo and a transferred video frame", { skip, timeout: 120_000 }, async () => {
  const { chromium: browserType } = await import("playwright-core");
  const { previewDocument, PREVIEW_CHANNEL } = await import("../widgets/preview.ts");
  const browser = await browserType.launch({ executablePath: chromium!, headless: true, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  try {
    const page = await (await browser.newContext({ viewport: { width: 640, height: 360 } })).newPage();
    await page.setContent(previewDocument(), { waitUntil: "load" });
    const result = await page.evaluate(async ({ channel }) => {
      const solid = async (colour: string, w: number, h: number) => {
        const canvas = new OffscreenCanvas(w, h);
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = colour; ctx.fillRect(0, 0, w, h);
        return createImageBitmap(canvas);
      };
      const events: string[] = [];
      window.addEventListener("message", (event) => { if (event.data?.channel === channel) events.push(String(event.data.kind)); });
      const waitFor = async (kind: string) => { for (let i = 0; i < 100 && !events.includes(kind); i++) await new Promise((r) => setTimeout(r, 50)); };
      await waitFor("loaded");
      const scene = (id: string, start: number, end: number, media: unknown) => ({ id, title: id, description: "", start, end, renderer: "canvas2d", media });
      const photo = await solid("#ff8000", 400, 300);
      const input = {
        width: 640, height: 360, duration: 4, analysis: null, palette: ["#000", "#fff"], background: "#000", typography: "", lyricsOverlay: false,
        scenes: [scene("p", 0, 2, [{ name: "photo", asset: "img" }]), scene("v", 2, 4, [{ name: "clip", asset: "vid" }])],
        media: { assets: { img: { kind: "image", width: 400, height: 300 }, vid: { kind: "video", width: 320, height: 240, durationSec: 6 } }, images: { img: photo } },
      };
      window.postMessage({ channel, kind: "init", input, t: 0 }, "*", [photo]);
      await waitFor("ready");
      const pixel = () => {
        const canvas = document.getElementById("studio-out") as HTMLCanvasElement;
        return Array.from(canvas.getContext("2d")!.getImageData(320, 180, 1, 1).data.slice(0, 3));
      };
      await new Promise((r) => setTimeout(r, 300));
      const photoPixel = pixel();
      const green = await solid("#00ff00", 320, 240);
      window.postMessage({ channel, kind: "frame", t: 3, frames: { "v/clip": green } }, "*", [green]);
      await new Promise((r) => setTimeout(r, 400));
      return { photoPixel, videoPixel: pixel(), errors: events.includes("failed") };
    }, { channel: PREVIEW_CHANNEL });
    assert.equal(result.errors, false);
    assert.ok(result.photoPixel[0]! > 230 && result.photoPixel[1]! > 100 && result.photoPixel[1]! < 160 && result.photoPixel[2]! < 30, `photo ${result.photoPixel}`);
    assert.ok(result.videoPixel[1]! > 230 && result.videoPixel[0]! < 30 && result.videoPixel[2]! < 30, `video ${result.videoPixel}`);
  } finally {
    await browser.close();
  }
});
