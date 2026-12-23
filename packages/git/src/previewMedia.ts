// Which binary files Source Control can show, shared by the blob route (server)
// and the diff preview (browser). SVG is absent on purpose: Git diffs it as text.
export type PreviewMediaKind = "image" | "video" | "audio" | "pdf";

const MEDIA: Record<string, [PreviewMediaKind, string]> = {
  png: ["image", "image/png"],
  apng: ["image", "image/apng"],
  jpg: ["image", "image/jpeg"],
  jpeg: ["image", "image/jpeg"],
  gif: ["image", "image/gif"],
  webp: ["image", "image/webp"],
  avif: ["image", "image/avif"],
  bmp: ["image", "image/bmp"],
  ico: ["image", "image/x-icon"],
  mp4: ["video", "video/mp4"],
  webm: ["video", "video/webm"],
  mov: ["video", "video/quicktime"],
  mp3: ["audio", "audio/mpeg"],
  wav: ["audio", "audio/wav"],
  ogg: ["audio", "audio/ogg"],
  m4a: ["audio", "audio/mp4"],
  flac: ["audio", "audio/flac"],
  pdf: ["pdf", "application/pdf"],
};

export function previewMediaOf(path: string): { kind: PreviewMediaKind; mime: string } | null {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  const found = extension && Object.hasOwn(MEDIA, extension) ? MEDIA[extension] : undefined;
  return found ? { kind: found[0], mime: found[1] } : null;
}

/** `worktree`, `index` (stage 0), `HEAD`, or a commit id; `^` means its first parent. */
export const isBlobRevision = (rev: string): boolean => /^(worktree|index|HEAD|[0-9a-f]{4,64}\^?)$/.test(rev);
