import { createApiTransport, type ApiTransport } from "@polyth/web-sdk";
import type { AudioAnalysis } from "../src/audio/analysis.ts";
import type { MediaAnalysis, MediaAsset, RenderJob, StudioAudio, StudioInit, StudioPatch, StudioState } from "../src/index.ts";

const BASE = "/api/creative-studio";

const qs = (values: Record<string, string | undefined>) =>
  Object.entries(values).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${encodeURIComponent(value!)}`).join("&");

export interface StudioScope { projectId: string; sessionId: string }

interface StateResponse {
  unchanged?: boolean;
  revision: string | null;
  state?: StudioState | null;
}

export interface MediaUploadHandle {
  /** Resolves with the stored asset; rejects with `AbortError` when cancelled. */
  done: Promise<{ asset: MediaAsset }>;
  abort(): void;
}

/** Upload one photo or video with byte progress. fetch cannot report upload
 * progress, so this uses XHR (same origin, same cookies as the transport). */
export function uploadMedia(scope: StudioScope, file: File, onProgress: (loaded: number, total: number) => void, xhrFactory: () => XMLHttpRequest = () => new XMLHttpRequest()): MediaUploadHandle {
  const xhr = xhrFactory();
  const done = new Promise<{ asset: MediaAsset }>((resolve, reject) => {
    xhr.open("POST", `${BASE}/media/upload?${qs({ ...scope, name: file.name })}`);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.responseType = "text";
    xhr.upload.onprogress = (event) => onProgress(event.loaded, event.lengthComputable ? event.total : file.size);
    xhr.onload = () => {
      let body: { asset?: MediaAsset; message?: unknown; error?: unknown } = {};
      try { body = JSON.parse(xhr.responseText || "{}"); } catch { /* non-JSON error page */ }
      if (xhr.status >= 200 && xhr.status < 300 && body.asset) { onProgress(file.size, file.size); resolve({ asset: body.asset }); return; }
      const message = typeof body.message === "string" ? body.message : typeof body.error === "string" ? body.error : `HTTP ${xhr.status}`;
      reject(Object.assign(new Error(message), { status: xhr.status }));
    };
    xhr.onerror = () => reject(new Error("network"));
    xhr.onabort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    xhr.send(file);
  });
  return { done, abort: () => xhr.abort() };
}

export function createStudioClient(transport: ApiTransport = createApiTransport({ readRetry: false })) {
  return {
    state: (scope: StudioScope, since?: string) =>
      transport.get<StateResponse>(`${BASE}/state?${qs({ ...scope, since })}`),
    init: (scope: StudioScope, init: StudioInit) =>
      transport.post<{ state: StudioState }>(`${BASE}/state`, { ...scope, init }),
    patch: (scope: StudioScope, patch: StudioPatch) =>
      transport.post<{ state: StudioState }>(`${BASE}/state`, { ...scope, patch }),
    analysis: (scope: StudioScope) =>
      transport.get<{ analysis: AudioAnalysis | null }>(`${BASE}/analysis?${qs({ ...scope })}`),
    scenes: (scope: StudioScope) =>
      transport.get<{ codes: Record<string, string | undefined> }>(`${BASE}/scenes?${qs({ ...scope })}`),
    analyze: (scope: StudioScope, input: { audioPath?: string; lyricsText?: string } = {}) =>
      transport.post<Record<string, unknown>>(`${BASE}/analyze`, { ...scope, ...input }),
    render: (scope: StudioScope, kind: "stills" | "preview" | "final") =>
      transport.post<{ job?: RenderJob }>(`${BASE}/render`, { ...scope, kind }),
    cancel: (scope: StudioScope) => transport.post<{ cancelled: boolean }>(`${BASE}/render/cancel`, { ...scope }),
    three: () => transport.get<{ core: string; module: string }>(`${BASE}/vendor/three`),
    mediaAnalysis: (scope: StudioScope, id: string) =>
      transport.get<{ analysis: MediaAnalysis | null }>(`${BASE}/media/analysis?${qs({ ...scope, id })}`),
    mediaRemove: (scope: StudioScope, id: string) =>
      transport.post<{ removed: boolean }>(`${BASE}/media/remove`, { ...scope, id }),
    mediaAnalyze: (scope: StudioScope, id: string, transcribe = false) =>
      transport.post<{ asset: MediaAsset }>(`${BASE}/media/analyze`, { ...scope, id, ...(transcribe ? { transcribe: true } : {}) }),
    mediaSoundtrack: (scope: StudioScope, id: string) =>
      transport.post<{ audio: StudioAudio }>(`${BASE}/media/soundtrack`, { ...scope, id }),
    uploadMedia: (scope: StudioScope, file: File, onProgress: (loaded: number, total: number) => void) =>
      uploadMedia(scope, file, onProgress),
    async upload(scope: StudioScope, file: File): Promise<{ path: string; kind: "audio" | "lyrics" }> {
      return transport.request(`${BASE}/upload?${qs({ ...scope, name: file.name })}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: file,
      });
    },
  };
}

export type StudioClient = ReturnType<typeof createStudioClient>;

/** Same-origin URL for a studio media file (stills, renders, the song). */
export function mediaUrl(scope: StudioScope, path: string, version?: string | number): string {
  return `${BASE}/media?${qs({ ...scope, path, ...(version !== undefined ? { v: String(version) } : {}) })}`;
}
