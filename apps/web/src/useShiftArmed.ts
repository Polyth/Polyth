import { useSyncExternalStore } from "react";

// One shared Shift-modifier store for every Shift+hover quick-action surface
// (session rows, the new-chat hero, the right rail, the sidebar gear). Shift
// is tracked at the window before any hover begins, so pressing Shift and
// then pointing at a row still arms it; keyup or window blur disarms, and the
// modifier state on every mouse event corrects a lost key event.
let shiftKeyDown = false;
let listening = false;
/** In a text field Shift is mostly a capital letter or Shift+Enter, so it
 *  arms only once held alone this long. The new chat's composer keeps focus,
 *  and without the hold its screen could never be edited with Shift. */
export const SHIFT_HOLD_IN_TEXT_MS = 500;
let pendingArm: ReturnType<typeof setTimeout> | null = null;
const subscribers = new Set<() => void>();

/** Fine hover-capable primary pointer — necessary but not sufficient for Shift. */
export const SHIFT_MOUSE_POINTER_QUERY = "(hover: hover) and (pointer: fine)";
/** Any touch screen, including hybrid tablets that also report pointer:fine. */
export const ANY_COARSE_POINTER_QUERY = "(any-pointer: coarse)";

const snapshot = (): boolean => shiftKeyDown;

/** Desktop Shift+hover customization needs a mouse-only pointer environment.
 *  Hybrid tablets (any-pointer:coarse + pointer:fine) and pure touch shells
 *  must not latch this mode from a virtual Shift key or stuck modifier. */
export function canArmShiftPointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia(SHIFT_MOUSE_POINTER_QUERY).matches
    && !window.matchMedia(ANY_COARSE_POINTER_QUERY).matches;
}

function isTextEditing(target: EventTarget | null): boolean {
  const element = target && "closest" in target ? target as Element : document.activeElement;
  return (element?.closest(
    "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox'], [data-composer-input]",
  ) ?? null) !== null;
}

// Chrome retroactively marks the pointer-focused element :focus-visible on
// ANY keydown — including a bare Shift — which painted a stark focus ring
// ("black borders") the instant the quick-action modifier was held. This body
// flag lets core CSS suppress that repaint for the bare-Shift hold only; any
// other key pressed during the hold clears it immediately, so Shift+Tab
// keyboard navigation keeps its ring. The ring is suppressed on the focused
// element itself (`data-shift-quiet`): a rule matching any `:focus-visible`
// below the flagged body restyled every element of the app on each Shift.
let quieted: Element | null = null;

function setBodyShiftFlag(on: boolean): void {
  if (typeof document === "undefined") return;
  if (on) {
    document.body.dataset.shiftHeld = "true";
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== quieted) {
      quieted?.removeAttribute("data-shift-quiet");
      focused.setAttribute("data-shift-quiet", "");
      quieted = focused;
    }
  } else {
    delete document.body.dataset.shiftHeld;
    quieted?.removeAttribute("data-shift-quiet");
    quieted = null;
  }
}

function cancelPendingArm(): void {
  if (pendingArm === null) return;
  clearTimeout(pendingArm);
  pendingArm = null;
}

function setKeyDown(down: boolean): void {
  setBodyShiftFlag(down);
  if (shiftKeyDown === down) return;
  shiftKeyDown = down;
  for (const notify of [...subscribers]) notify();
}

/** Another key was pressed during this Shift hold (Shift+letter, Shift+Tab):
 *  the hold is typing or navigation, so a mouse move with Shift still held
 *  must not re-arm it. Cleared once Shift is seen released. */
let holdSuppressed = false;

/** The text-field hold tells a capital letter from a deliberate Shift, but
 *  opening a chat focuses its composer, so without more it delayed every
 *  Shift+hover in the navigator (and a Shift pressed mid-wait looked like it
 *  needed another mouse move). A mouse that travelled since the last typed
 *  key or click means the hand is on the pointer: Shift then arms at once,
 *  and a move during a pending hold ends the wait. */
const POINTER_TRAVEL_PX = 3;
let pointerAnchor: { x: number; y: number } | null = null;
let pointerLast: { x: number; y: number } | null = null;
let pointerTravelled = false;

/** Typing or clicking re-anchors the pointer: until it moves again, Shift in
 *  a text field is a capital letter first. */
function anchorPointer(at: { x: number; y: number } | null = pointerLast): void {
  pointerAnchor = at;
  pointerTravelled = false;
}

function trackPointer(event: PointerEvent): void {
  const at = { x: event.clientX, y: event.clientY };
  pointerLast = at;
  if (event.type === "pointerdown") {
    anchorPointer(at);
    return;
  }
  if (pointerAnchor === null) {
    pointerAnchor = at;
    return;
  }
  if (!pointerTravelled && Math.hypot(at.x - pointerAnchor.x, at.y - pointerAnchor.y) > POINTER_TRAVEL_PX) {
    pointerTravelled = true;
  }
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Fn", "OS"]);

function disarm(): void {
  cancelPendingArm();
  holdSuppressed = false;
  setKeyDown(false);
}

/** Start a bare-Shift hold: at once, or after the text-field hold. */
function beginHold(textEditing: boolean): void {
  if (!textEditing) {
    setKeyDown(true);
    return;
  }
  setKeyDown(false);
  pendingArm = setTimeout(() => {
    pendingArm = null;
    setKeyDown(true);
  }, SHIFT_HOLD_IN_TEXT_MS);
}

/** Keyboard events alone are not a reliable picture of the Shift key: a key
 *  pressed while focus sits in an iframe (a package sandbox, a ```page block,
 *  a PDF preview) or in another window never reaches this document, and a
 *  keyup can be lost the same way, leaving the mode stuck on. Every mouse
 *  event carries the real modifier state, so the pointer reconciles it: Shift
 *  seen released disarms, Shift seen held alone arms (still through the
 *  text-field hold, and not after another key turned the hold into typing). */
function syncFromPointer(event: PointerEvent): void {
  if (event.pointerType === "touch") {
    disarm();
    return;
  }
  if (event.pointerType === "mouse") trackPointer(event);
  if (!event.shiftKey) {
    holdSuppressed = false;
    if (shiftKeyDown || pendingArm !== null) disarm();
    return;
  }
  if (shiftKeyDown || holdSuppressed) return;
  if (event.pointerType !== "mouse" || event.ctrlKey || event.altKey || event.metaKey) return;
  if (pendingArm !== null) {
    // Pointing with Shift held: the text-field wait has done its job.
    if (pointerTravelled) {
      cancelPendingArm();
      setKeyDown(true);
    }
    return;
  }
  if (!canArmShiftPointer()) return;
  beginHold(isTextEditing(null) && !pointerTravelled);
}

function ensureListeners(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  // Capture phase: a component that stops a key event's propagation (a
  // picker field, the terminal search, an editor) must not hide Shift from
  // this store, or a swallowed keyup leaves the mode stuck on.
  window.addEventListener("keydown", (event) => {
    // A held Shift auto-repeats on some platforms; a repeat keeps the hold.
    if (event.key === "Shift" && event.repeat && (pendingArm !== null || shiftKeyDown)) return;
    cancelPendingArm();
    if (event.key !== "Shift") {
      if (!MODIFIER_KEYS.has(event.key)) anchorPointer();
      holdSuppressed = event.shiftKey;
      setKeyDown(false);
      return;
    }
    holdSuppressed = false;
    if (!canArmShiftPointer()) {
      setKeyDown(false);
      return;
    }
    beginHold(isTextEditing(event.target) && !pointerTravelled);
  }, true);
  window.addEventListener("keyup", (event) => {
    if (event.key !== "Shift") return;
    disarm();
  }, true);
  window.addEventListener("blur", disarm);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") disarm();
  });
  for (const type of ["pointermove", "pointerover", "pointerdown"] as const) {
    window.addEventListener(type, syncFromPointer, { capture: true, passive: true });
  }
  window.addEventListener("touchstart", disarm, { capture: true, passive: true });
  if (typeof window.matchMedia === "function") {
    for (const query of [SHIFT_MOUSE_POINTER_QUERY, ANY_COARSE_POINTER_QUERY]) {
      const list = window.matchMedia(query);
      list.addEventListener?.("change", () => {
        if (!canArmShiftPointer()) setKeyDown(false);
      });
    }
  }
}

/** True while the Shift key is held. Arms the shift-hover customization
 *  affordances (session quick actions, hero customize, rail customize). */
export function useShiftArmed(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      ensureListeners();
      subscribers.add(onChange);
      return () => { subscribers.delete(onChange); };
    },
    snapshot,
    () => false,
  );
}

/** Shift quick-edit. `enabled` lets a surface opt out without unmounting. */
export function useCustomizeActive(enabled = true): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (!enabled) return () => {};
      ensureListeners();
      subscribers.add(onChange);
      return () => { subscribers.delete(onChange); };
    },
    enabled ? snapshot : () => false,
    () => false,
  );
}
