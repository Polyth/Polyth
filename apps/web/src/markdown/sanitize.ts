// URL policy for rendered Markdown. Pure and DOM-free.
// Links: http(s) + mailto + in-app #anchors. Images: http(s) or project files
// served through /api/files/raw (path revalidated server-side; an absolute
// path counts only when it lies inside a checkout of the workspace). Everything
// else — javascript:, data:, file:, vbscript:, protocol-relative — is dropped.
// The renderer never hands a local path link (absolute, relative, file://)
// to the browser: it opens in Project files (fileReference.ts
// isLocalLinkHref/parseFileLinkHref) before this policy is consulted.

const SCHEME_RE = /^\s*([a-zA-Z][a-zA-Z0-9+.-]*):/;

export function sanitizeLinkHref(href: string): string | null {
  const h = href.trim();
  if (!h) return null;
  if (h.startsWith("#")) return h;
  const m = SCHEME_RE.exec(h);
  if (!m) {
    // relative/anchor-less: allow plain relative paths (rendered as text links
    // elsewhere) but block protocol-relative //host
    if (h.startsWith("//")) return null;
    return h;
  }
  const scheme = m[1]!.toLowerCase();
  return scheme === "http" || scheme === "https" || scheme === "mailto" ? h : null;
}

const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v|ogv)$/i;

/** True when a source path (ignoring ?query/#hash) ends in a known video
 *  extension, so the renderer shows a <video> instead of a broken <img>. */
export function isVideoSource(src: string): boolean {
  const path = src.trim().split(/[?#]/, 1)[0] ?? "";
  return VIDEO_EXT_RE.test(path);
}

interface ImageSrcOptions {
  projectId?: string;
  sessionId?: string | null;
  repositoryId?: string | null;
  /** The checkouts of this workspace (see workspaceFileRoots). An absolute
   *  path inside one of them is read as that checkout's relative path. */
  roots?: readonly ImageSrcRoot[];
}

export interface ImageSrcRoot { repositoryId: string; path: string }

const pathSegments = (path: string): string[] => path.split("/").filter((part) => part !== "" && part !== ".");

/** An absolute path (or a local `file://` URL) inside a known checkout, as
 *  that checkout's relative path; the longest matching root wins. Agents
 *  often write the full path of a file they just made. Null for anything
 *  else: a path outside every checkout is never turned into a request. */
function checkoutRelative(source: string, roots: readonly ImageSrcRoot[]): { path: string; repositoryId: string } | null {
  let raw = source;
  const file = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(raw);
  if (file) {
    try { raw = decodeURI(file[1]!); } catch { return null; }
  }
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || raw.includes("\0")) return null;
  const absolute = pathSegments(raw);
  if (absolute.includes("..")) return null;
  let best: { repositoryId: string; depth: number } | undefined;
  for (const root of roots) {
    const base = pathSegments(root.path);
    if (base.length === 0 || base.length >= absolute.length) continue;
    if (!base.every((part, i) => absolute[i] === part)) continue;
    if (!best || base.length > best.depth) best = { repositoryId: root.repositoryId, depth: base.length };
  }
  return best ? { path: absolute.slice(best.depth).join("/"), repositoryId: best.repositoryId } : null;
}

/** Resolve an image source: https stays; project-relative paths are routed
 *  through the raw-file endpoint, and so is an absolute path inside one of
 *  `opts.roots`; traversal, other absolute paths and unsafe schemes are
 *  rejected. */
export function sanitizeImageSrc(src: string, opts: ImageSrcOptions = {}): string | null {
  const s = src.trim();
  if (!s) return null;
  if (s.startsWith("//")) return null;
  const inCheckout = opts.projectId && opts.roots?.length ? checkoutRelative(s, opts.roots) : null;
  const m = SCHEME_RE.exec(s);
  if (m && !inCheckout) {
    const scheme = m[1]!.toLowerCase();
    return scheme === "http" || scheme === "https" ? s : null;
  }
  // project-relative path
  if (!opts.projectId) return null;
  const clean = inCheckout ? inCheckout.path : s.replace(/^\.\//, "");
  if (clean.startsWith("/") || clean.split(/[/\\]/).includes("..")) return null;
  const repositoryId = inCheckout ? inCheckout.repositoryId : opts.repositoryId;
  let url = `/api/files/raw?projectId=${encodeURIComponent(opts.projectId)}&path=${encodeURIComponent(clean)}`;
  if (opts.sessionId) url += `&sessionId=${encodeURIComponent(opts.sessionId)}`;
  if (repositoryId) url += `&repositoryId=${encodeURIComponent(repositoryId)}`;
  return url;
}
