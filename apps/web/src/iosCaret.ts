// Keeps the iPhone's text caret on the text it belongs to. The one owner of
// that job: nothing else pokes, hides or re-places a caret.
//
// iOS WebKit does not paint the caret with the page. It is a native view
// inside the composited layer that holds the focused field (for the phone
// composer, the glass card), so it travels with that layer. WebKit places it
// only when an editor state reaches the app process AND that state looks
// different from the last one: the caret's rectangle on the PAGE, or its
// colour (WKSelectionDrawingInfo::compare, WKContentViewInteraction.mm).
//
// A card docked at the bottom that gains a row grows upward. The text stays
// where it was on the page, the card's layer does not, and the caret rides off
// with the layer. Asking WebKit to look again changes nothing, because the
// rectangle on the page is the same as before: the caret stays off by the
// row's height, through any later request, until the text moves on the page.
// That is WebKit bug 328498: fixed upstream on 2026-11-18, but in none of the
// release branches up to safari-7626. Stepping the selection, stepping the
// value and empty animations were all tried here; none can work on its own.
//
// The colour can. When a box around the focused field changes, the caret's ink
// goes transparent, and comes back once the field has stood still. Both states
// are sent, both differ from the one before, so WebKit places the caret again
// from the settled layout. It also means a caret is never seen adrift while
// its card moves. Other engines paint the caret with the text and are left
// alone.
import { TEXT_ENTRY } from "./mobileFieldReveal.ts";

/** Id of the inert animation that has WebKit send the caret's state again. */
export const CARET_STATE_ANIMATION_ID = "caret-state";

/** Frames the field must stand still before its caret returns. The state with
 *  the clear ink leaves with the first of them; were both inks set between two
 *  frames, WebKit would see no change at all. */
const STILL_FRAMES = 3;
/** The longest wait for a field that never rests (a drifting ancestor). */
const MAX_FRAMES = 60;

/** Why the caret is hidden: the keyboard carries its dock (mobileViewport.ts
 *  says for how long), or the layout around the field is changing. */
type Hold = "keyboard" | "layout";

interface HiddenCaret {
  field: HTMLElement;
  value: string;
  priority: string;
  holds: Set<Hold>;
}

let hidden: HiddenCaret | null = null;
let keyboardTimer: ReturnType<typeof setTimeout> | null = null;
/** The field being waited on, and how long it has stood still. */
let settling: { field: HTMLElement; top: number; left: number; still: number; frames: number } | null = null;
let watched: { field: HTMLElement; observer: ResizeObserver } | null = null;

/** iOS WebKit is the engine that supports -webkit-touch-callout. */
function drawsCaretOutsidePage(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("-webkit-touch-callout", "none");
}

function focusedField(): HTMLElement | null {
  const active = typeof document === "undefined" ? null : document.activeElement as HTMLElement | null;
  return active?.matches?.(TEXT_ENTRY) ? active : null;
}

/** Engines without rAF (fake DOMs) take a timer. */
function nextFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => callback());
  else setTimeout(callback, 16);
}

/** Have WebKit send the caret's state with this frame. It does so when an
 *  animation ends on an element that holds the selection
 *  (WebPage::animationDidFinishForElement); one with no keyframes and no
 *  length ends at once and changes no style, text or selection. */
function sendCaretState(field: HTMLElement): void {
  if (typeof field.animate === "function") field.animate([], { duration: 0, id: CARET_STATE_ANIMATION_ID });
}

function hide(field: HTMLElement, hold: Hold): void {
  if (hidden && hidden.field !== field) show();
  if (hidden) {
    hidden.holds.add(hold);
    return;
  }
  hidden = {
    field,
    value: field.style.getPropertyValue("caret-color"),
    priority: field.style.getPropertyPriority("caret-color"),
    holds: new Set([hold]),
  };
  field.style.setProperty("caret-color", "transparent", "important");
  sendCaretState(field);
}

/** Drop one reason; the caret returns with the last of them. */
function drop(hold: Hold): void {
  if (hidden?.holds.delete(hold) && hidden.holds.size === 0) show();
}

function show(): void {
  if (!hidden) return;
  const { field, value, priority } = hidden;
  hidden = null;
  if (value) field.style.setProperty("caret-color", value, priority);
  else field.style.removeProperty("caret-color");
  sendCaretState(field);
}

/** The keyboard is about to carry the focused field: hide its caret for at
 *  most `forMs`. Called again, the new time replaces the old one. */
export function holdCaretForKeyboard(forMs: number): void {
  const field = focusedField();
  if (field) hide(field, "keyboard");
  if (!hidden?.holds.has("keyboard")) return;
  if (keyboardTimer) clearTimeout(keyboardTimer);
  keyboardTimer = setTimeout(releaseCaretFromKeyboard, forMs);
}

export function keyboardHoldsCaret(): boolean {
  return hidden?.holds.has("keyboard") ?? false;
}

export function releaseCaretFromKeyboard(): void {
  if (keyboardTimer) clearTimeout(keyboardTimer);
  keyboardTimer = null;
  drop("keyboard");
}

/** The layout around the focused field has changed, or is about to: place its
 *  caret again once the field stands still. Every call restarts the wait, so
 *  one motion places the caret once. */
export function placeCaret(): void {
  const field = focusedField();
  if (!field || !drawsCaretOutsidePage()) return;
  // An editor that is not a form field (CodeMirror) watches its own
  // attributes, and scrolls inside its own layer: its state is only resent.
  if (field.matches('[contenteditable="true"]')) {
    nextFrame(() => { if (focusedField() === field) sendCaretState(field); });
    return;
  }
  hide(field, "layout");
  if (settling?.field === field) {
    settling.still = 0;
    return;
  }
  const waiting = !!settling;
  const { top, left } = field.getBoundingClientRect();
  settling = { field, top, left, still: 0, frames: 0 };
  if (!waiting) nextFrame(settle);
}

function settle(): void {
  if (!settling) return;
  const { field } = settling;
  // Transforms count: a field its dock still glides is not at rest.
  const { top, left } = field.getBoundingClientRect();
  const moved = Math.abs(top - settling.top) >= 0.5 || Math.abs(left - settling.left) >= 0.5;
  settling.top = top;
  settling.left = left;
  settling.still = moved ? 0 : settling.still + 1;
  settling.frames += 1;
  if (settling.still < STILL_FRAMES && settling.frames < MAX_FRAMES && focusedField() === field) {
    nextFrame(settle);
    return;
  }
  settling = null;
  drop("layout");
}

/** Follow the focused field: a change in the size of the field or of any box
 *  around it may move the layer its caret lives in, wherever the field itself
 *  is on the page. A row that opens above the composer's text does exactly
 *  that and leaves the text in place, so the field's own position is no test. */
export function watchFocusedCaret(): void {
  const field = focusedField();
  if (watched?.field === field) return;
  watched?.observer.disconnect();
  watched = null;
  if (!field || typeof ResizeObserver !== "function" || !drawsCaretOutsidePage()) return;
  let measured = false;
  const observer = new ResizeObserver(() => {
    // The first report is the sizes as they are, not a change.
    if (measured) placeCaret();
    measured = true;
  });
  watched = { field, observer };
  for (let node: Element | null = field; node && node !== document.documentElement; node = node.parentElement) {
    observer.observe(node, { box: "border-box" });
  }
}
