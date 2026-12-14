// Client side of adding photos and videos: which files are accepted before
// any byte is sent, and the upload queue with per-file progress. Pure checks
// plus one hook; the studio's server routes validate again.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  IMAGE_EXTENSIONS,
  MAX_MEDIA,
  MAX_MEDIA_IMAGE_BYTES,
  MAX_MEDIA_VIDEO_BYTES,
  mediaKindOf,
  VIDEO_EXTENSIONS,
  type MediaAssetKind,
} from "../src/media.ts";
import type { StudioClient, StudioScope } from "./client.ts";

/** `accept` for the pickers: explicit extensions, no catch-all `image/*` that would offer HEIC. */
export const MEDIA_ACCEPT = [...VIDEO_EXTENSIONS, ...IMAGE_EXTENSIONS].map((extension) => `.${extension}`).join(",");

export type FileRejection = "heic" | "unsupported" | "too-large" | "limit";
export type FileCheck = { ok: true; kind: MediaAssetKind } | { ok: false; reason: FileRejection };

/** Whether a file may be uploaded; `count` is how many files the library and the queue already hold. */
export function checkMediaFile(file: Pick<File, "name" | "size" | "type">, count = 0): FileCheck {
  if (/\.(heic|heif)$/i.test(file.name) || /^image\/hei[cf]/i.test(file.type)) return { ok: false, reason: "heic" };
  const kind = mediaKindOf(file.name);
  if (!kind) return { ok: false, reason: "unsupported" };
  if (count >= MAX_MEDIA) return { ok: false, reason: "limit" };
  if (file.size > (kind === "video" ? MAX_MEDIA_VIDEO_BYTES : MAX_MEDIA_IMAGE_BYTES)) return { ok: false, reason: "too-large" };
  return { ok: true, kind };
}

export const isMediaFile = (file: Pick<File, "name">): boolean => mediaKindOf(file.name) !== null || /\.(heic|heif)$/i.test(file.name);

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(bytes >= 100 * 1024 ** 2 ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export interface UploadItem {
  key: string;
  name: string;
  kind: MediaAssetKind;
  size: number;
  loaded: number;
  phase: "queued" | "uploading" | "failed";
  error?: string;
}
export interface Rejected { key: string; name: string; reason: FileRejection }

const PARALLEL = 2;
let nextKey = 0;

interface Options {
  client: StudioClient;
  scope: StudioScope;
  /** Files already in the library (counts toward the limit). */
  existing: number;
  /** Called after each file is stored, so the studio state refreshes. */
  onStored(): void;
  errorText(cause: unknown): string;
}

/** The upload queue of one studio. Lives above the views so a running upload
 * survives switching tabs; every XHR is aborted on unmount. */
export function useMediaUploads({ client, scope, existing, onStored, errorText }: Options) {
  const [items, setItems] = useState<UploadItem[]>([]);
  const [rejected, setRejected] = useState<Rejected[]>([]);
  const files = useRef(new Map<string, File>());
  const handles = useRef(new Map<string, { abort(): void }>());
  const itemsRef = useRef<UploadItem[]>([]);
  const alive = useRef(true);
  const latest = useRef({ client, scope, onStored, errorText });
  latest.current = { client, scope, onStored, errorText };

  const commit = (next: UploadItem[]) => { itemsRef.current = next; if (alive.current) setItems(next); };
  const patchItem = (key: string, patch: Partial<UploadItem>) => commit(itemsRef.current.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  const drop = (key: string) => { files.current.delete(key); handles.current.delete(key); commit(itemsRef.current.filter((item) => item.key !== key)); };

  const pump = useCallback(() => {
    const running = itemsRef.current.filter((item) => item.phase === "uploading").length;
    const waiting = itemsRef.current.filter((item) => item.phase === "queued").slice(0, Math.max(0, PARALLEL - running));
    for (const item of waiting) {
      const file = files.current.get(item.key);
      if (!file) continue;
      patchItem(item.key, { phase: "uploading", loaded: 0 });
      const handle = latest.current.client.uploadMedia(latest.current.scope, file, (loaded) => patchItem(item.key, { loaded }));
      handles.current.set(item.key, handle);
      handle.done.then(() => {
        drop(item.key);
        latest.current.onStored();
      }, (cause: unknown) => {
        if ((cause as { name?: string })?.name === "AbortError") { drop(item.key); }
        else patchItem(item.key, { phase: "failed", error: latest.current.errorText(cause), loaded: 0 });
        handles.current.delete(item.key);
      }).finally(() => { if (alive.current) pump(); });
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      for (const handle of handles.current.values()) handle.abort();
    };
  }, []);

  /** Queue files; returns what was refused (also kept in `rejected` for display). */
  const add = useCallback((picked: Iterable<File>): Rejected[] => {
    const refused: Rejected[] = [];
    let count = existing + itemsRef.current.length;
    const accepted: UploadItem[] = [];
    for (const file of picked) {
      const check = checkMediaFile(file, count);
      if (!check.ok) { refused.push({ key: `r${nextKey++}`, name: file.name, reason: check.reason }); continue; }
      const key = `u${nextKey++}`;
      files.current.set(key, file);
      accepted.push({ key, name: file.name, kind: check.kind, size: file.size, loaded: 0, phase: "queued" });
      count += 1;
    }
    if (refused.length) setRejected((current) => [...current, ...refused].slice(-6));
    if (accepted.length) { commit([...itemsRef.current, ...accepted]); pump(); }
    return refused;
  }, [existing, pump]);

  const cancel = useCallback((key: string) => {
    const handle = handles.current.get(key);
    if (handle) handle.abort(); else drop(key);
  }, []);
  const retry = useCallback((key: string) => { patchItem(key, { phase: "queued", ...{ error: undefined } }); pump(); }, [pump]);
  const dismissRejected = useCallback((key: string) => setRejected((current) => current.filter((item) => item.key !== key)), []);

  return { items, rejected, add, cancel, retry, dismissRejected };
}
