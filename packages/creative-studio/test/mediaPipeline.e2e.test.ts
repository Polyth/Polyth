// The whole footage path the way an agent drives it, tools only: chat
// attachments in `_inbox/` → creative_media_import (analysis) → scenes cut on
// the detected shots → a footage-mode preview whose frames come from the
// server-made proxy. Real FFmpeg + headless Chromium; skips without them.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { findChromiumExecutable } from "@polyth/browser/chromium";
import { studioPaths } from "../src/index.ts";
import { StudioStore } from "../src/server/store.ts";
import { createStudioService } from "../src/server/service.ts";
import { createStudioTools } from "../src/server/tools.ts";

const STUDIO = "5d0b7c1e-2a3f-4b5c-9d6e-7f8091a2b3c4";
const chromium = await findChromiumExecutable().catch(() => null);
const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const skip = !chromium || !hasFfmpeg ? `needs Chromium and FFmpeg (chromium=${Boolean(chromium)}, ffmpeg=${hasFfmpeg})` : false;

const cwd = await mkdtemp(path.join(tmpdir(), "creative-pipeline-"));
after(() => rm(cwd, { recursive: true, force: true }));
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-v", "error", ...args], { stdio: "pipe" });

function colourAt(file: string, t: number): [number, number, number] {
  const out = execFileSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { stdio: ["ignore", "pipe", "pipe"] });
  return [out[0]!, out[1]!, out[2]!];
}
function maxVolume(file: string, from: number, seconds: number): number {
  const run = spawnSync("ffmpeg", ["-hide_banner", "-ss", String(from), "-t", String(seconds), "-i", file, "-vn", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
  const match = /max_volume: (-?[\d.]+|-inf) dB/.exec(run.stderr);
  assert.ok(match, run.stderr.slice(-300));
  return match[1] === "-inf" ? -Infinity : Number(match[1]);
}

test("inbox footage → import + analysis → shot-cut scenes → footage preview", { skip, timeout: 600_000 }, async () => {
  const inbox = path.join(cwd, "_inbox");
  await mkdir(inbox, { recursive: true });
  // 6 s: red, green, blue shots with a tone; plus a yellow photo.
  ff("-f", "lavfi", "-i", "color=c=red:s=640x360:r=30:d=2", "-f", "lavfi", "-i", "color=c=0x00ff00:s=640x360:r=30:d=2", "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=30:d=2",
    "-f", "lavfi", "-i", "sine=f=440:d=6:r=48000", "-filter_complex", "[0][1][2]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", "6", path.join(inbox, "a1b2-trip.mp4"));
  ff("-f", "lavfi", "-i", "color=c=yellow:s=800x600:d=1", "-frames:v", "1", path.join(inbox, "c3d4-sunset.jpg"));

  const store = new StudioStore();
  const service = createStudioService({ store, renderer: { chromiumPath: async () => chromium } });
  const tools = Object.fromEntries(createStudioTools(service).map((tool) => [tool.descriptor.kind === "tool" ? tool.descriptor.name : "", tool.execute!]));
  const call = async (name: string, input: Record<string, unknown>) =>
    JSON.parse((await tools[name]!(input as never, { sessionId: STUDIO, projectId: "p", cwd }) as { output: string }).output);
  try {
    await call("creative_studio_init", { idea: "A tiny travel edit from my clips", durationSec: 6, effort: "sketch", soundtrack: "footage" });
    const imported = await call("creative_media_import", { paths: ["_inbox/a1b2-trip.mp4", "_inbox/c3d4-sunset.jpg"] });
    const assets = (imported.imported ?? []) as Array<{ id: string; kind: string; status: string }>;
    assert.equal(assets.length, 2, JSON.stringify(imported));
    const clip = assets.find((asset) => asset.kind === "video")!;
    const photo = assets.find((asset) => asset.kind === "image")!;

    const analysis = await call("creative_media_analyze", { assets: [clip.id] });
    const entry = (analysis.assets ?? analysis.results ?? [analysis])[0] as { status?: string; shots?: Array<{ start: number; end: number; keyframe: string }>; look?: string };
    assert.equal(entry.status, "ready", JSON.stringify(analysis).slice(0, 600));
    assert.equal(entry.shots?.length, 3, JSON.stringify(entry.shots));
    assert.match(String(entry.look ?? analysis.look ?? ""), /keyframes/i);
    const green = entry.shots![1]!;

    // Cut from the analysis: the green shot, then the photo, then the blue shot with its sound.
    const update = await call("creative_studio_update", { patch: {
      scenes: [
        { id: "open", title: "Green", start: 0, end: 2, description: "The green shot from the trip clip", media: [{ name: "clip", asset: clip.id, in: green.start + 0.2 }] },
        { id: "photo", title: "Sunset", start: 2, end: 4, description: "The sunset photo, slow push-in", media: [{ name: "pic", asset: photo.id }] },
        { id: "close", title: "Blue", start: 4, end: 6, description: "The blue shot with its own sound", media: [{ name: "clip", asset: clip.id, in: 4.1, volume: 1 }] },
      ],
      media: [{ id: photo.id, description: "A flat yellow test card standing in for a sunset", tags: ["photo"] }],
    } });
    assert.ok(!update.error, JSON.stringify(update).slice(0, 400));
    const state = (await store.read({ cwd, studioId: STUDIO }))!;
    assert.equal(state.media?.find((asset) => asset.id === photo.id)?.description, "A flat yellow test card standing in for a sunset");
    assert.equal(state.scenes.length, 3);

    const job = await service.startRender({ cwd, studioId: STUDIO }, "preview");
    const done = await service.waitRender({ cwd, studioId: STUDIO }, job.id, 500_000);
    assert.equal(done?.status, "done", JSON.stringify(done));
    assert.deepEqual(done!.sceneErrors ?? [], []);
    const file = path.join(cwd, studioPaths(STUDIO).render("preview"));
    const [r1, g1, b1] = colourAt(file, 1);
    assert.ok(g1 > 150 && r1 < 100 && b1 < 100, `green at 1 s: ${[r1, g1, b1]}`);
    const [r3, g3, b3] = colourAt(file, 3);
    assert.ok(r3 > 150 && g3 > 150 && b3 < 100, `yellow at 3 s: ${[r3, g3, b3]}`);
    const [r5, g5, b5] = colourAt(file, 5);
    assert.ok(b5 > 150 && r5 < 100 && g5 < 100, `blue at 5 s: ${[r5, g5, b5]}`);
    assert.ok(maxVolume(file, 0.2, 3.4) < -50, "silent before the audible scene");
    assert.ok(maxVolume(file, 4.3, 1.4) > -25, "the clip's tone in the last scene");
  } finally {
    await service.dispose();
  }
});
