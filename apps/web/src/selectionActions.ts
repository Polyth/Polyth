// Selection quick actions: pure text helpers behind the
// transcript-selection surfaces. All DOM stays in SelectionMenu.tsx and
// SelectionStrip.tsx — these are the testable bits: markdown quoting for the
// composer, a session title derived from the selection, viewport clamping for
// the floating menu, the choice between it and the touch strip, and the strip's
// place beside the words.

import { tr } from "./i18n/index.ts";

const MAX_QUOTE_CHARS = 4000;

/** Markdown-quote a transcript selection for the composer: every line gets a
 *  "> " prefix (bare ">" for blank lines so the quote stays one block), output
 *  is capped so a select-all cannot flood the draft, and a trailing blank line
 *  leaves the caret ready for the reply. The composer's quote layer draws that
 *  blank line as the band's padding and the gap below it, so the caret sits
 *  visually right under the quote. Empty selections quote to "". */
export function quoteForReply(raw: string): string {
  const text = raw.replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  const clipped = text.length > MAX_QUOTE_CHARS ? `${text.slice(0, MAX_QUOTE_CHARS)}…` : text;
  return `${clipped.split("\n").map((l) => (l.trim() ? `> ${l}` : ">")).join("\n")}\n\n`;
}

/** Session title for "new session from selection": first non-empty line, clipped. */
export function selectionTitle(raw: string, cap = 60): string {
  const first = raw.replace(/\r\n?/g, "\n").split("\n").find((l) => l.trim())?.trim() ?? "";
  if (!first) return tr("selectionActions.fromSelection");
  return first.length > cap ? `${first.slice(0, cap - 1)}…` : first;
}

/** Keep the floating menu fully inside the viewport (8px margin). */
export function clampMenuPosition(
  x: number, y: number, menuW: number, menuH: number, vw: number, vh: number,
): { x: number; y: number } {
  return {
    x: Math.max(8, Math.min(x, vw - menuW - 8)),
    y: Math.max(8, Math.min(y, vh - menuH - 8)),
  };
}

/** The fields of a keydown that decide whether it is the copy shortcut. */
export interface CopyKeyEvent {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** Cmd/Ctrl+C on any keyboard layout. On a Cyrillic layout the C key reports
 *  `key: "с"` (U+0441), so the letter alone misses it; the physical `code`
 *  fills that gap, but only when the layout produced a non-Latin letter — on
 *  Dvorak the same physical key types "j", which is not copy. */
export function isCopyShortcut(e: CopyKeyEvent): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return false;
  if (e.key.toLowerCase() === "c") return true;
  return e.code === "KeyC" && !/^[a-z]$/i.test(e.key);
}

/** A focused text field copies its own selection natively; the transcript
 *  shortcut must leave it alone. */
export function isEditableTarget(target: { tagName?: string; isContentEditable?: boolean } | null): boolean {
  if (!target) return false;
  const tag = target.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable === true;
}

/** Which selection surface a transcript selection gets. Touch and pen
 *  selections get the strip: the OS draws its own callout beside the selection,
 *  and the strip stands clear of it and of the handles.
 *  Without a pointer signal yet, the phone shell decides. */
type SelectionSurface = "strip" | "float";

export function selectionSurface(
  shellMode: "wide" | "compact" | "phone",
  pointerType: string | null,
): SelectionSurface {
  if (pointerType === "touch" || pointerType === "pen") return "strip";
  if (pointerType) return "float";
  return shellMode === "phone" ? "strip" : "float";
}

/** Room for the finger that still rests on the lower handle. */
const FINGER_ROOM = 36;
/** The OS's own strip of words, with its gap to the selection. */
const CALLOUT_ROOM = 56;
const EDGE = 8;

/** The first and the last line of a selection, in viewport pixels. */
export interface SelectionLines {
  first: { top: number };
  last: { left: number; right: number; bottom: number };
}

/** Where the strip of signs stands: under the end of the selection, clear of
 *  the finger. The OS draws its callout over the selection, or under it where
 *  there is no room above, and the strip goes past it either way. Null while
 *  the selection is scrolled out of `seen`, the conversation's own box: under
 *  its composer the words are gone, though the screen goes on. */
export function besideSelection(
  { first, last }: SelectionLines,
  strip: { width: number; height: number },
  area: { width: number; top: number; bottom: number },
  seen: { top: number; bottom: number },
  { rtl = false, callout = true }: { rtl?: boolean; /** False in an app that draws none here. */ callout?: boolean } = {},
): { x: number; y: number } | null {
  if (last.bottom < Math.max(area.top, seen.top) || first.top > Math.min(area.bottom, seen.bottom)) return null;
  const x = Math.max(EDGE, Math.min((rtl ? last.left : last.right) - strip.width / 2, area.width - strip.width - EDGE));
  const calloutUnder = callout && first.top - area.top < CALLOUT_ROOM;
  const under = last.bottom + (calloutUnder ? CALLOUT_ROOM + EDGE : FINGER_ROOM);
  if (under + strip.height <= area.bottom - EDGE) return { x, y: under };
  const over = first.top - EDGE - (callout && !calloutUnder ? CALLOUT_ROOM : 0) - strip.height;
  return { x, y: over >= area.top + EDGE ? over : area.bottom - EDGE - strip.height };
}
