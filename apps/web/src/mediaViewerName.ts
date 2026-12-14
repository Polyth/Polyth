// Display and file names for the media viewer (AttachmentPreview.tsx). A name
// is attacker-controlled text (an imported or generated attachment): it is
// shown in the title, the thumbnail label and the live region, and it names
// the saved file, so it must never carry bidirectional overrides (a right-to-left
// override makes "photo<RLO>gpj.exe" read as a picture), control characters, path parts or unbounded length.
// Pure: the localized "Image N" fallback is passed in.

export const MEDIA_NAME_MAX = 120;

// C0/C1 controls, bidi embeddings/overrides/isolates (U+202A–202E, U+2066–2069),
// the implicit marks (U+200E/F, U+061C), zero-width and BOM characters, and the
// line/paragraph separators.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** A name that is safe to show: no bidi/control characters, one space between
 *  words, at most MEDIA_NAME_MAX characters (ellipsis when cut), else `fallback`. */
export function safeViewerName(raw: unknown, fallback: string): string {
  const text = typeof raw === "string" ? raw.replace(UNSAFE, " ").replace(/\s+/g, " ").trim() : "";
  if (!text) return fallback;
  const chars = Array.from(text);
  return chars.length > MEDIA_NAME_MAX ? `${chars.slice(0, MEDIA_NAME_MAX - 1).join("").trimEnd()}…` : text;
}

/** A name for the saved file: the safe display name without path separators
 *  and Windows-reserved characters, never starting with a dot-only segment. */
export function safeDownloadName(raw: unknown, fallback: string): string {
  const base = safeViewerName(raw, fallback).replace(/[\\/:*?"<>|]+/g, "_").replace(/^\.+/, "").trim();
  return base || fallback.replace(/[\\/:*?"<>|]+/g, "_");
}
