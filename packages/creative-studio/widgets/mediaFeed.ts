// Live-preview media feed (parent side). The preview iframe has no network, so
// the studio surface loads the library for it: every used photo once per init
// as an ImageBitmap, and for every video request one hidden <video> on the
// asset's proxy, kept in sync with the studio clock. Per drawn frame the
// current picture of each requested clip is captured as an ImageBitmap that is
// posted (transferred) to the iframe together with the frame time.
import { studioPaths } from "../src/index.ts";
import { mediaAssetPaths, mediaRequestsAt, type MediaAsset, type MediaFrameRequest, type SceneMediaRef } from "../src/media.ts";

interface FeedScene {
  id: string;
  start: number;
  end: number;
  transition?: { kind: string; duration: number };
  media?: readonly SceneMediaRef[];
}

export interface MediaFeedOptions {
  studioId: string;
  scenes: readonly FeedScene[];
  assets: readonly MediaAsset[];
  /** Preview canvas size (photos and frames are resized to at most twice its long side). */
  width: number;
  height: number;
  mediaUrl(path: string): string;
}

export interface MediaFeed {
  /** Decoded photos used by the scenes, by asset id. */
  images(): Promise<Record<string, ImageBitmap>>;
  /** Sync the clips to `t` and capture the requested frames (caller owns the bitmaps). */
  capture(t: number, playing: boolean): Promise<Record<string, ImageBitmap>>;
  /** Pause and mute every clip (the clock stopped). */
  pause(): void;
  dispose(): void;
}

interface Entry { video: HTMLVideoElement; used: number }

const MAX_VIDEOS = 6;
const DRIFT_SEC = 0.2;

const once = (target: EventTarget, type: string, timeoutMs: number) => new Promise<void>((resolve) => {
  const done = () => { clearTimeout(timer); target.removeEventListener(type, done); resolve(); };
  const timer = setTimeout(done, timeoutMs);
  target.addEventListener(type, done, { once: true });
});

export function createMediaFeed(options: MediaFeedOptions): MediaFeed {
  const studioDir = studioPaths(options.studioId).dir;
  const entries = new Map<string, Entry>();
  const byId = new Map(options.assets.map((asset) => [asset.id, asset]));
  const refs = new Map<string, SceneMediaRef>();
  for (const scene of options.scenes) for (const ref of scene.media ?? []) refs.set(`${scene.id}/${ref.name}`, ref);
  const limit = 2 * Math.max(options.width, options.height);
  let disposed = false;
  let tick = 0;

  function entry(request: MediaFrameRequest): Entry | undefined {
    const existing = entries.get(request.key);
    if (existing) return existing;
    const asset = byId.get(request.asset);
    if (!asset) return undefined;
    if (entries.size >= MAX_VIDEOS) {
      const oldest = [...entries.entries()].sort((a, b) => a[1].used - b[1].used)[0];
      if (oldest) { release(oldest[1].video); entries.delete(oldest[0]); }
    }
    const video = document.createElement("video");
    video.playsInline = true;
    video.preload = "auto";
    video.muted = true;
    video.src = options.mediaUrl(mediaAssetPaths(studioDir, request.asset).proxy);
    video.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none";
    video.setAttribute("aria-hidden", "true");
    document.body.appendChild(video);
    const created: Entry = { video, used: 0 };
    entries.set(request.key, created);
    return created;
  }

  function release(video: HTMLVideoElement) {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
  }

  async function sync(request: MediaFrameRequest, playing: boolean): Promise<Entry | undefined> {
    const found = entry(request);
    if (!found) return undefined;
    found.used = ++tick;
    const { video } = found;
    const ref = refs.get(request.key);
    const volume = Math.min(1, Math.max(0, ref?.volume ?? 0));
    video.playbackRate = Math.min(16, Math.max(0.0625, ref?.speed ?? 1));
    video.volume = volume;
    video.muted = !(playing && volume > 0);
    if (video.readyState < 2) await once(video, "loadeddata", 1500);
    if (playing) {
      if (video.paused || Math.abs(video.currentTime - request.time) > DRIFT_SEC) video.currentTime = request.time;
      if (video.paused) void video.play().catch(() => undefined);
      return found;
    }
    if (!video.paused) video.pause();
    if (Math.abs(video.currentTime - request.time) > 0.01) {
      video.currentTime = request.time;
      await once(video, "seeked", 600);
    }
    return found;
  }

  return {
    async images() {
      const out: Record<string, ImageBitmap> = {};
      const ids = new Set(options.scenes.flatMap((scene) => (scene.media ?? []).map((ref) => ref.asset)));
      await Promise.all([...ids].map(async (id) => {
        const asset = byId.get(id);
        if (!asset || asset.kind !== "image") return;
        try {
          const response = await fetch(options.mediaUrl(mediaAssetPaths(studioDir, id).image));
          if (!response.ok) return;
          const blob = await response.blob();
          const big = Math.max(asset.width ?? 0, asset.height ?? 0) > limit;
          const k = big ? limit / Math.max(asset.width!, asset.height!) : 1;
          const bitmap = await createImageBitmap(blob, big ? { resizeWidth: Math.round(asset.width! * k), resizeHeight: Math.round(asset.height! * k), resizeQuality: "high" } : {});
          if (disposed) bitmap.close(); else out[id] = bitmap;
        } catch { /* a missing photo draws nothing; the scene shows no picture */ }
      }));
      return out;
    },
    async capture(t, playing) {
      if (disposed) return {};
      const requests = mediaRequestsAt(options.scenes, options.assets, t);
      const active = new Set(requests.map((request) => request.key));
      for (const [key, { video }] of entries) if (!active.has(key) && !video.paused) { video.pause(); video.muted = true; }
      const synced = await Promise.all(requests.map((request) => sync(request, playing)));
      const out: Record<string, ImageBitmap> = {};
      for (const [index, request] of requests.entries()) {
        const video = synced[index]?.video;
        if (disposed || !video || video.readyState < 2 || !video.videoWidth) continue;
        const k = Math.min(1, Math.max(options.width / video.videoWidth, options.height / video.videoHeight));
        try {
          out[request.key] = await createImageBitmap(video, { resizeWidth: Math.max(2, Math.round(video.videoWidth * k)), resizeHeight: Math.max(2, Math.round(video.videoHeight * k)) });
        } catch { /* decoder not ready: the runtime keeps the last frame */ }
      }
      return out;
    },
    pause() {
      for (const { video } of entries.values()) { video.pause(); video.muted = true; }
    },
    dispose() {
      disposed = true;
      for (const { video } of entries.values()) release(video);
      entries.clear();
    },
  };
}
