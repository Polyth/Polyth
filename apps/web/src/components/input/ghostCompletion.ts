// Ghost completion: a suggested continuation of the draft, drawn in the
// placeholder's ink right after the field's last character. The field stays a
// plain IME-safe textarea that owns every character; nothing enters the draft
// until the person accepts. Presentation only.
//
// A layer under the field repeats its text with hidden ink (so the suggestion
// starts exactly where the text ends and wraps as the field would wrap it) and
// then draws the suggestion. Two rules keep it honest and calm:
//   - What is drawn is what an accept inserts: words that do not fit are
//     dropped, never hidden behind an ellipsis.
//   - The suggestion never changes the field's height. It may use a line the
//     field already has; it never asks for a new one.

import { placeMirrorLayer } from "./quoteMirror.ts";

export interface GhostCompletion {
  /** Offer `suffix` as the continuation of the field's current text. Returns
   *  what was drawn ("" when nothing fits or the field is not ready for it). */
  offer(suffix: string): string;
  /** The field changed or the caret moved: keep the part of the offer that is
   *  still ahead of the text (typing through it), otherwise clear. */
  sync(): void;
  clear(): void;
  /** What is drawn now, "" when nothing. */
  text(): string;
  /** The first word of what is drawn, with the space before it. */
  word(): string;
  /** Whether a point (a tap or click) lands on the drawn suggestion. */
  hit(clientX: number, clientY: number): boolean;
  destroy(): void;
}

/** Smallest height a tap target may have (the suggestion's line is lower). */
const TAP_MIN = 44;

/** A suffix as the pieces a trim removes one by one: each word with the
 *  whitespace before it. Only the first line of a suffix is ever offered. */
export function ghostPieces(suffix: string): string[] {
  const line = suffix.split("\n", 1)[0] ?? "";
  return line.match(/\s*\S+/g) ?? [];
}

/** Pieces left after a trim never end on a stray one- or two-letter word (a
 *  dangling "and", "to", "і"); a first piece that completes the word being
 *  typed is kept whatever its length. */
export function dropDanglingPieces(pieces: readonly string[]): string[] {
  const out = [...pieces];
  while (out.length > 0) {
    const last = out[out.length - 1]!;
    if (last.trim().length > 2 || (out.length === 1 && !/^\s/.test(last))) break;
    out.pop();
  }
  return out;
}

export function createGhostCompletion(field: HTMLTextAreaElement, layer: HTMLElement): GhostCompletion {
  const doc = field.ownerDocument;
  /** The field's text when the offer was made, and the whole offer. */
  let anchor = "";
  let full = "";
  let drawn: string[] = [];
  let inkEl: HTMLElement | null = null;

  const ready = () => doc.activeElement === field
    && field.selectionStart === field.value.length
    && field.selectionEnd === field.value.length;

  const clear = () => {
    full = "";
    if (drawn.length === 0 && layer.hidden) return;
    drawn = [];
    inkEl = null;
    layer.hidden = true;
    layer.replaceChildren();
  };

  const paint = (typed: HTMLElement, pieces: readonly string[]) => {
    if (pieces.length === 0) {
      inkEl = null;
      layer.replaceChildren(typed);
      return;
    }
    const ink = doc.createElement("span");
    ink.className = "composer-ghost-ink";
    const last = pieces[pieces.length - 1]!;
    const lead = /^\s*/.exec(last)![0];
    // The last word and the key hint wrap together; the space before the word
    // stays outside so the line can still break there.
    const tail = doc.createElement("span");
    tail.className = "composer-ghost-tail";
    const key = doc.createElement("kbd");
    key.className = "kbd composer-ghost-key";
    tail.append(last.slice(lead.length), key);
    ink.append(pieces.slice(0, -1).join("") + lead, tail);
    inkEl = ink;
    layer.replaceChildren(typed, ink);
  };

  const draw = (suffix: string) => {
    const pieces = ghostPieces(suffix);
    if (pieces.length === 0) return clear();
    layer.hidden = false;
    placeMirrorLayer(field, layer);
    const typed = doc.createElement("span");
    typed.className = "composer-ghost-typed";
    typed.textContent = field.value;
    paint(typed, []);
    // A draft taller than the field scrolls; the text's own height is then
    // the limit, not the field's.
    const limit = Math.max(layer.scrollHeight, layer.clientHeight) + 1;
    let fit = pieces;
    paint(typed, fit);
    while (fit.length > 0 && layer.scrollHeight > limit) {
      fit = dropDanglingPieces(fit.slice(0, -1));
      paint(typed, fit);
    }
    if (fit.length === 0) return clear();
    drawn = fit;
    layer.scrollTop = field.scrollTop;
  };

  const offer = (suffix: string) => {
    clear();
    if (!ready()) return "";
    anchor = field.value;
    full = suffix;
    draw(suffix);
    if (drawn.length === 0) full = "";
    return drawn.join("");
  };

  const sync = () => {
    if (!full) return;
    const typedThrough = field.value.startsWith(anchor) ? field.value.slice(anchor.length) : null;
    if (typedThrough === null || !ready() || !full.startsWith(typedThrough) || typedThrough.length >= full.length) return clear();
    if (typedThrough.length === 0 && drawn.length > 0) return;
    const rest = full.slice(typedThrough.length);
    drawn = [];
    anchor = field.value;
    full = rest;
    draw(rest);
    if (drawn.length === 0) full = "";
  };

  // The field grows with its text and moves when rows open around it.
  const resize = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => { if (full) { const whole = full; drawn = []; draw(whole); full = drawn.length > 0 ? whole : ""; } })
    : null;
  resize?.observe(field);
  const onScroll = () => { if (full) layer.scrollTop = field.scrollTop; };
  field.addEventListener("scroll", onScroll, { passive: true });

  return {
    offer,
    sync,
    clear,
    text: () => drawn.join(""),
    word: () => drawn[0] ?? "",
    hit(clientX, clientY) {
      if (!inkEl) return false;
      for (const rect of inkEl.getClientRects()) {
        const grow = Math.max(0, (TAP_MIN - rect.height) / 2);
        if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top - grow && clientY <= rect.bottom + grow) return true;
      }
      return false;
    },
    destroy() {
      resize?.disconnect();
      field.removeEventListener("scroll", onScroll);
      clear();
    },
  };
}
