// Chat dips while its keyboard leaves for a full-height layer.
//
// Opening the Navigator or the Workspace with the keyboard up used to play
// three motions in a row on one screen: the composer and the transcript rode
// the keyboard down (the card morphing back into its row on the way), and
// only then did the layer slide in. The ride is the expensive one, and the
// person has already looked away from it.
//
// Instead, what the keyboard would move fades out as the keyboard sets off,
// is put where the slide would have taken it while it cannot be seen
// (keyboardRide.ts `landKeyboardRide`), and fades back in there. The keyboard
// then uncovers a page that is already at rest, and the layer arrives over
// it: two motions, the keyboard's and the layer's.
//
// The page must never read as emptied:
// - only what moves dips. The header stays, and so does a transcript the
//   reader has scrolled away from its tail (it keeps its place when the
//   keyboard goes);
// - what dipped is back as soon as the frame has let go of the keyboard,
//   which a native shell reports as the keyboard sets off: the gap is a few
//   frames, under a keyboard that still covers most of what changed. Where
//   the frame follows the keyboard only once it has gone (a browser's visual
//   viewport), the page comes back as the layer arrives.
import { COMPOSER_MORPH_ATTRIBUTE } from "./composerMorph.ts";
import { keyboardRideMovers, landKeyboardRide } from "./keyboardRide.ts";
import { releaseLandedKeyboardRiders } from "./keyboardMotion.ts";
import { getViewportMetrics, keyboardSettling, subscribeViewport } from "./mobileViewport.ts";
import { keyboardMotion } from "./motionPresence.ts";

/** Id of the opacity animations this module runs. */
export const KEYBOARD_DIP_ANIMATION_ID = "keyboard-dip";

/** Out is short: the movers are still travelling with the keyboard, and the
 *  eye is on the button it pressed. Back in is slower, so the page settles
 *  rather than pops. */
export const KEYBOARD_DIP_OUT_MS = 100;
export const KEYBOARD_DIP_IN_MS = 160;
/** Riders stay landed until the keyboard's slide has run out, with a margin
 *  for the commit that follows it. */
const LANDED_TAIL_MS = 150;
/** The layout that follows the frame's growth needs two frames (the
 *  transcript's own follow re-scrolls in a ResizeObserver, and the rides
 *  re-aim after it) before the page is shown on it. */
const SETTLE_MS = 34;
/** A landed composer morph hands over to its resting row within a frame or
 *  two; the page does not wait for one that never does. */
const MORPH_REST_MS = 150;
const MORPHING = `[${COMPOSER_MORPH_ATTRIBUTE}]`;
/** A frame that never lets go of the keyboard does not keep the page away. */
const RETURN_CAP_MS = 400;
const TEXT_ENTRY = "input, textarea, [contenteditable=\"true\"]";

let cancelActive: (() => void) | null = null;

function requestFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => callback());
  else setTimeout(callback, 16);
}

function keyboardHeld(): boolean {
  const metrics = getViewportMetrics();
  return metrics.covering || metrics.keyboardInset > 0;
}

/** True while a dip is under way (test seam). */
export function keyboardDipActive(): boolean {
  return cancelActive !== null;
}

/** Bring the page back at once and forget the dip (teardown, tests). */
export function cancelKeyboardDip(): void {
  cancelActive?.();
}

/**
 * Start the dip for a keyboard that is being taken down: still up, or already
 * sliding away (a tap on a button takes focus from the editor before its
 * click everywhere but on iOS, and a native shell may have reported the
 * closing keyboard by then). Does nothing without a keyboard, with no
 * composer dock on show, while a dip is already running, or when motion is
 * reduced (the layout then simply jumps, as it always has).
 */
export function dipChatUnderKeyboard(): void {
  if (typeof document === "undefined" || cancelActive || !keyboardSettling()) return;
  const slide = keyboardMotion().duration;
  if (slide <= 0) return;
  const movers = keyboardRideMovers(getViewportMetrics().keyboardInset)
    .filter((el) => typeof el.animate === "function");
  if (!movers.length) return;

  let landed = false;
  let faded = false;
  let releasedAt: number | null = null;
  let settling = false;
  let returning = false;
  let done = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (callback: () => void, ms: number): void => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      callback();
    }, ms);
    timers.add(timer);
  };
  // Held at 0 until the way back replaces it; opacity alone, so the rides
  // (transforms on the same elements) are not disturbed. Linear out and an
  // eased way back: the dip turns at its lowest point instead of resting there.
  const out = movers.map((el) => el.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: KEYBOARD_DIP_OUT_MS,
    easing: "linear",
    fill: "forwards",
    id: KEYBOARD_DIP_ANIMATION_ID,
  }));
  let back: Animation[] = [];

  const finish = (): void => {
    if (done) return;
    done = true;
    cancelActive = null;
    unsubscribe();
    document.removeEventListener("focusin", onFocus, true);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const animation of [...out, ...back]) animation.cancel();
  };

  const comeBack = (duration = KEYBOARD_DIP_IN_MS): void => {
    if (returning || done) return;
    returning = true;
    back = movers.filter((el) => el.isConnected).map((el) => el.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration,
      easing: "ease-out",
      id: KEYBOARD_DIP_ANIMATION_ID,
    }));
    // The way back outranks the hold (it was created later), so dropping the
    // hold cannot show a frame at full opacity.
    for (const animation of out) animation.cancel();
    later(finish, duration + 34);
  };

  /** Out of sight, and the frame let go of the keyboard long enough ago for
   *  its layout to be in: the page comes back where it now rests. A native
   *  shell lets go as the keyboard sets off, so this is usually the moment
   *  the fade-out ends and the page is never held away. */
  const settle = (): void => {
    if (returning || done) return;
    if (keyboardHeld()) {
      releasedAt = null;
      return;
    }
    releasedAt ??= performance.now();
    if (!faded || settling) return;
    const wait = SETTLE_MS - (performance.now() - releasedAt);
    if (wait <= 0) {
      comeBack();
      return;
    }
    settling = true;
    later(() => {
      settling = false;
      settle();
    }, wait);
  };

  /** Out of sight: everything the keyboard moves goes to its end. A landed
   *  composer morph presents its resting row from its `finish` event, a frame
   *  or two later, and until then the card it no longer holds stands at its
   *  full height: the page stays away until the morph has let go. On a main
   *  thread that is busy (the keyboard's commit) that is the difference
   *  between a longer dip and a page fading in on the wrong layout. */
  const land = (): void => {
    if (landed || done) return;
    landed = true;
    landKeyboardRide(slide + LANDED_TAIL_MS);
    const landedAt = performance.now();
    const rested = (): void => {
      if (done || faded) return;
      const morphing = movers.some((el) => el.isConnected && (el.matches(MORPHING) || el.querySelector(MORPHING) !== null));
      if (morphing && performance.now() - landedAt < MORPH_REST_MS) {
        requestFrame(rested);
        return;
      }
      faded = true;
      settle();
    };
    requestFrame(rested);
  };

  /** A keyboard coming back up rides as usual, under a page that is there. */
  const onFocus = (event: FocusEvent): void => {
    if (!(event.target as Element | null)?.matches?.(TEXT_ENTRY)) return;
    releaseLandedKeyboardRiders();
    comeBack(KEYBOARD_DIP_OUT_MS);
  };

  cancelActive = finish;
  const unsubscribe = subscribeViewport(settle);
  settle();
  document.addEventListener("focusin", onFocus, true);
  out[0]!.addEventListener("finish", land);
  // A page that is not being painted fires no animation events.
  later(land, KEYBOARD_DIP_OUT_MS + 80);
  later(() => {
    land();
    faded = true;
    comeBack();
  }, slide + RETURN_CAP_MS);
}
