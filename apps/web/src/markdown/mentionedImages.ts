// Image files an answer names without showing them. Agents of every size
// write "saved to shots/after.png" and stop there; the reader then sees a path
// where a picture should be. The renderer shows such files as a strip under
// the answer (MentionedImages in render.tsx). This module only finds the
// candidates; whether a file exists is the probe's question
// (mentionedImageProbe.ts). Pure and DOM-free.
import type { Block, Inline } from "./parse.ts";
import { isLocalLinkHref } from "./fileReference.ts";

export interface MentionedImage {
  /** Resolved, policy-checked URL of the file. */
  src: string;
  /** The path as the answer wrote it. */
  path: string;
  /** File name, the tile's caption. */
  name: string;
}

const IMAGE_EXT = String.raw`\.(?:png|jpe?g|gif|webp|avif|svg)`;
/** Cheap gate: most answers name no image file at all. */
const ANY_IMAGE_RE = new RegExp(`${IMAGE_EXT}(?![\\p{L}\\p{N}])`, "iu");
// A path in running text: no spaces, no glob or template characters, and not
// the tail of something longer (a URL, `~/…`, `name.png.bak`).
const PROSE_PATH_RE = new RegExp(
  String.raw`(?:file:\/\/\/?|\.{1,2}\/|\/)?[\p{L}\p{N}_@.][\p{L}\p{N}\p{M}_@.+%\-/]*` + IMAGE_EXT + String.raw`(?![\p{L}\p{N}_/\-]|\.[\p{L}\p{N}])`,
  "giu",
);
const LEFT_GLUE_RE = /[\p{L}\p{N}_@.:/\\~\-]$/u;
// A code span that is one path may hold spaces (`shots/after fix.png`).
const WHOLE_PATH_RE = new RegExp(String.raw`^(?:file:\/\/\/?|\.{1,2}\/|\/)?[^\s*?<>{}$|"'` + "`" + String.raw`\\:~][^*?<>{}$|"'` + "`" + String.raw`\\:\n]*[^/\s]` + IMAGE_EXT + "$", "iu");
/** Probing is one request per file: an answer that lists a whole asset folder
 *  does not get to start dozens. */
export const MAX_MENTIONED_IMAGES = 24;

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

function prosePaths(text: string): string[] {
  if (!ANY_IMAGE_RE.test(text)) return [];
  const out: string[] = [];
  for (const match of text.matchAll(PROSE_PATH_RE)) {
    const at = match.index ?? 0;
    if (at > 0 && LEFT_GLUE_RE.test(text.slice(0, at))) continue;
    if (baseName(match[0]).startsWith(".")) continue; // `.png` alone is an extension, not a file
    out.push(match[0]);
  }
  return out;
}

function codePaths(text: string): string[] {
  const whole = text.trim();
  if (!ANY_IMAGE_RE.test(whole)) return [];
  const paths = prosePaths(whole);
  // One name with spaces in it (`shots/after fix.png`) reads as a single
  // path; `cp in.png out.png` names two files and is not one.
  if (paths.length < 2 && /\s/.test(whole) && WHOLE_PATH_RE.test(whole)) paths.unshift(whole);
  return paths;
}

function linkPath(href: string): string | null {
  if (!isLocalLinkHref(href)) return null;
  const bare = href.trim().split(/[?#]/, 1)[0] ?? "";
  if (!new RegExp(`${IMAGE_EXT}$`, "i").test(bare)) return null;
  // A link is written URL-encoded; the file policy encodes the path itself.
  if (/^file:/i.test(bare)) return bare;
  try { return decodeURIComponent(bare); } catch { return bare; }
}

/** The image files `blocks` name in prose, code spans and local links, in
 *  reading order, without the ones the document already shows (`shown`:
 *  resolved URLs of its Markdown images) or lists in a ```ui block. Fenced
 *  code is not read: a log or a listing is not a claim about a picture. */
export function collectMentionedImages(
  blocks: readonly Block[],
  resolve: (path: string) => string | null,
  shown: Iterable<string> = [],
): MentionedImage[] {
  // The same file may be written relative once and absolute once; only the
  // second form names its checkout.
  const keyOf = (src: string): string => src.replace(/&repositoryId=[^&]*/, "");
  const taken = new Set<string>();
  for (const src of shown) taken.add(keyOf(src));
  const found: Array<{ path: string }> = [];
  const walkInline = (inline: readonly Inline[]) => {
    for (const node of inline) {
      if (node.kind === "text") for (const path of prosePaths(node.text)) found.push({ path });
      else if (node.kind === "code") for (const path of codePaths(node.text)) found.push({ path });
      else if (node.kind === "link") {
        const path = linkPath(node.href);
        if (path) found.push({ path });
      } else if ("children" in node) walkInline(node.children);
    }
  };
  const walk = (list: readonly Block[]) => {
    for (const block of list) {
      if (block.kind === "para" || block.kind === "heading") walkInline(block.inline);
      else if (block.kind === "list") for (const item of block.items) { walkInline(item.inline); if (item.blocks) walk(item.blocks); }
      else if (block.kind === "quote") walk(block.blocks);
      else if (block.kind === "table") { block.header.forEach(walkInline); for (const row of block.rows) row.forEach(walkInline); }
      else if (block.kind === "code" && block.lang.toLowerCase() === "ui") {
        // A block renders its own pictures.
        for (const path of prosePaths(block.text)) { const src = resolve(path); if (src) taken.add(keyOf(src)); }
      }
    }
  };
  walk(blocks);
  const out: MentionedImage[] = [];
  for (const { path } of found) {
    if (out.length >= MAX_MENTIONED_IMAGES) break;
    const src = resolve(path);
    if (!src || taken.has(keyOf(src))) continue;
    taken.add(keyOf(src));
    out.push({ src, path, name: baseName(path.replace(/[?#].*$/, "")) });
  }
  return out;
}
