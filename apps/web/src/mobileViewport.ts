// The single seam for visual-viewport geometry on phones.
//
// The interaction frame has two states. While the keyboard is closed it must
// cover the LAYOUT viewport (the `100vh` box); while the keyboard is open it
// must shrink to the VISUAL viewport. `window.innerHeight` is not the layout
// height on iOS WebKit: it reports the visual band, so browser chrome and the
// installed-PWA home-indicator band silently end the frame above the screen
// and leave a strip below `.app`. The layout viewport is measured from
// `document.documentElement.clientHeight`; every sticky surface (composer,
// sheets, pickers) positions against the visual viewport. This module measures
// both once per frame-ish event and publishes the result as CSS custom
// properties, so CSS never has to guess.
//
// Published on <html>:
//   --visual-vh       visible height in CSS px (use instead of 100vh/100dvh
//                     when the keyboard must not push content offscreen)
//   --visual-bottom   the mobile chain's frame height: the frame's lower edge
//                     in layout coordinates (pan offset + visible height), so
//                     the app covers the band Safari pans to while the
//                     keyboard is open
//   --visual-frame-top    top of the interaction frame in layout coordinates
//   --visual-frame-height height of the interaction frame
//   --keyboard-inset  height hidden behind the keyboard, 0 when closed
//   --visual-offset   compatibility alias of --visual-frame-top (sheets and
//                     dialogs): the pan offset while the keyboard is open, 0
//                     while it is closed
//   --layer-frame-bottom  the lower edge the app chain and every full-height
//                     layer end on: --visual-frame-bottom, plus WebKit's
//                     form-accessory band while the keyboard is open in a
//                     compact Safari frame
// and data-keyboard-frame="open" | "closed" (the frame those describe).
// Published on <body>: data-keyboard="open" | "closed", and
//   data-keyboard-source="native" while a native shell's keyboard plugin
//   supplies the inset (its WebView already ends at the keyboard), otherwise
//   "viewport", or "overlay" while a native keyboard slides over a WebView
//   that keeps its size (the iOS app); data-band="short" | "tall".
//   data-keyboard-frame is "native" while the frame is the native WebView's
//   dynamic viewport (below).
// On #root, only over an overlaid keyboard serving a docked composer:
//   --keyboard-layout, how far #root ends above the closed frame (publish()).
// On <html>, once at start in a native shell: data-native-webview.
//
// Cost model (measured, docs/dev/mobile-viewport.md "Restyle cost"): any
// style change of <html> or <body> — an inline write, a custom property, an
// attribute a rule with html/body as its subject reacts to — restyles every
// element of the app, because those two hold the theme's custom properties.
// So the cheap keyboard STATE (body attributes only descendants react to) and
// the expensive FRAME (the variables above) are published separately: while
// a native keyboard is being ridden (keyboardRide.ts) the state follows the
// keyboard at once and the frame waits until the keyboard has landed.
//
// In a native shell the WebView itself ends at the keyboard, so the frame is
// usually the dynamic viewport: the variables are then published once as
// `100dvh`/`0px` (data-keyboard-frame="native") and a WebView resize restyles
// only the boxes that use them. Pixels return only while the frame must
// differ from the WebView (a field's keyboard projected before the resize).
//
// No persistence, no user-agent sniffing, no device categories: geometry only.
import { useSyncExternalStore } from "react";
import { revealFieldInScrollers } from "./mobileFieldReveal.ts";
import { keyboardMotion, motionIsReduced } from "./motionPresence.ts";
import { keyboardMoveElapsedMs, recordNativeKeyboardMotion, syncKeyboardRiders, type NativeKeyboardMotion } from "./keyboardMotion.ts";
import { captureRide, focusRidesKeyboard, holdRidesAcrossFrame, primeKeyboardRide, releaseHeldRide, retimeKeyboardRide, rideKeyboard, type RideSnapshot } from "./keyboardRide.ts";

export interface ViewportMetrics {
  /** Visible height in CSS px (visualViewport.height, layout height as fallback). */
  height: number;
  /** Height hidden behind the on-screen keyboard, in CSS px. 0 when closed. */
  keyboardInset: number;
  /** Visual viewport top offset in CSS px. */
  offsetTop: number;
  /** True only while the keyboard is actually covering the layout viewport —
   *  i.e. the layout gap, not a visual viewport that merely sits lower in a
   *  full-height (unresized) page. */
  covering: boolean;
}

/**
 * Hidden-strip threshold. Collapsing browser chrome (Safari's toolbar) and
 * sub-pixel rounding also shrink the visual viewport by a few dozen px; only a
 * larger strip is treated as a keyboard so the composer does not twitch while
 * the user scrolls.
 */
export const KEYBOARD_MIN_INSET = 96;

/**
 * Below this visible height the band is "short": a small phone with a tall
 * keyboard, or landscape. The empty state stands down entirely there so the
 * interaction zone always fits (§43) — published as body[data-band].
 */
export const SHORT_VISUAL_BAND = 420;

/**
/** Pure geometry: how much of the layout viewport the keyboard covers. */
export function keyboardInsetFrom(
  layoutHeight: number,
  visualHeight: number,
  offsetTop: number,
): number {
  const layoutGap = Math.round(layoutHeight - visualHeight - offsetTop);
  // The keyboard is covering the layout viewport exactly when it resized it.
  // A visual viewport that merely sits lower in a full-height (unresized)
  // page — iOS Safari — is not covering it, whatever the scroll offset says.
  return layoutGap >= KEYBOARD_MIN_INSET ? layoutGap : 0;
}

/** Safari can pan the visual viewport for a focused editor instead of adding a
 * layout inset. The viewport reduction still means the keyboard is visible. */
export function keyboardOpenFrom(
  layoutHeight: number,
  visualHeight: number,
  offsetTop: number,
  textEntryFocused: boolean,
): boolean {
  return keyboardInsetFrom(layoutHeight, visualHeight, offsetTop) > 0
    || (textEntryFocused && layoutHeight - visualHeight >= KEYBOARD_MIN_INSET);
}

/** Pure projection of one measurement into the published metrics. */
export function metricsFrom(
  layoutHeight: number,
  visualHeight: number,
  offsetTop: number,
  nativeInset = 0,
): ViewportMetrics {
  const normalizedNativeInset = Number.isFinite(nativeInset) ? Math.max(0, Math.round(nativeInset)) : 0;
  return {
    height: Math.round(visualHeight),
    keyboardInset: Math.max(keyboardInsetFrom(layoutHeight, visualHeight, offsetTop), normalizedNativeInset),
    offsetTop: Math.round(offsetTop),
    covering: keyboardOpenFrom(layoutHeight, visualHeight, offsetTop, false)
      || normalizedNativeInset >= KEYBOARD_MIN_INSET,
  };
}

const INITIAL: ViewportMetrics = { height: 0, keyboardInset: 0, offsetTop: 0, covering: false };
const TEXT_ENTRY = "input, textarea, [contenteditable=\"true\"]";

let metrics: ViewportMetrics = INITIAL;
let started = false;
// The keyboard height the native shell last reported (where the keyboard is
// going) and the one the published frame reflects. They differ only while a
// keyboard that covers more is being ridden: the frame commits on landing.
let nativeKeyboardInset = 0;
let frameNativeInset = 0;
// iOS (KeyboardResize.Native) resizes its WebView only once the keyboard has
// finished sliding, plus 0.2 s: until then the frame is still full height and
// the docked composer sits behind the rising keyboard. A shell that says so
// lets the frame take the keyboard's final geometry from the plugin event.
let followNativeKeyboard = false;
// The keyboard-closed layout the native inset is subtracted from (largest seen
// at this width, so a measurement taken mid-resize can never shrink it).
let closedLayout: { height: number; width: number } | null = null;
// A closing native keyboard hands the frame back at once, but the plugin
// grows its WebView a moment later: until then the closed frame is projected
// from the keyboard-closed layout, as the open one is.
let closedProjectionUntil = 0;
const CLOSED_PROJECTION_MS = 1000;
// The shell never resizes its WebView for the keyboard (the iOS app since
// 2026-12-16, KeyboardResize.None): the keyboard slides over a full-height
// WebView and the page alone moves the frame, so nothing ever waits for a
// WebView resize or for a commit at a grown size. visualViewport is not read
// then: the shell's keyboard report is the only description of the keyboard.
let nativeOverlay = false;
// The last opening keyboard was ridden by a dock, so its closing is too.
let ridingDock = false;
// The keyboard serves a docked composer (set when it opens). Over an overlaid
// keyboard its frame is then committed on #root alone (`--keyboard-layout`),
// never on <html>: see publish().
let servingDock = false;
/** The `--keyboard-layout` last written on #root, in px. */
let publishedKeyboardLayout = 0;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
// A native shell's WebView is the interaction frame: KeyboardResize.Native on
// iOS and the window insets on Android end it at the keyboard. While the frame
// the measurements describe is exactly that WebView, the variables are the
// dynamic viewport itself, written once: a WebView resize then restyles only
// the boxes that use them, where a pixel write restyled every element.
let nativeFrame = false;
/** `100dvh` in CSS px at the last measurement (0 unless nativeFrame). */
let dynamicHeight = 0;
/** The dynamic frame's height when the ride a settle will commit set off
 *  (null when that ride did not start on a dynamic frame). */
let rideFrameHeight: number | null = null;
// A ridden dock's closing glide sets off before the WebView grows back: the
// height it is growing from, and the cleanup after the keyboard has landed.
let growthFrom: number | null = null;
let growthTimer: ReturnType<typeof setTimeout> | null = null;
/** Every value the frame variables were last written from: a value left out of
 *  the comparison is never rewritten while the others hold still. */
let publishedFrame: { top: number; height: number; bottom: number; vh: number; inset: number } | null = null;
/** How the frame variables were last written: measured pixels, or the
 *  dynamic viewport that a native WebView resize moves by itself. */
let publishedUnits: "px" | "dvh" | null = null;
let publishedSource: "native" | "overlay" | "viewport" | null = null;
let publishedBand: "short" | "tall" | null = null;
/** Native shell seam: grows the WebView back to its keyboard-closed size
 *  under a keyboard that is still up (setNativeWebViewGrowth). */
let growNativeWebView: (() => Promise<boolean>) | null = null;
/** A docked editor about to be blurred, waiting for that growth. */
let preGrowth: PreGrowth | null = null;
/** The WebView has grown back under a keyboard that is still up: the docks
 *  hold their place by their rides, on the keyboard-closed layout. */
let preGrown = false;
/** The editor is blurred at the latest this long after the growth was asked for. */
const PRE_GROWTH_WAIT_MS = 160;

interface PreGrowth {
  snapshot: RideSnapshot | null;
  entry: HTMLElement;
  /** The dynamic frame's height when the growth was asked for. */
  from: number;
  timer: ReturnType<typeof setTimeout> | null;
  released: boolean;
}
const listeners = new Set<() => void>();
// "Periodic jump": Safari dispatches the keyboard resize
// (shrinks visualViewport.height) and the pan that reveals a focused
// composer above it (moves visualViewport.offsetTop) as separate events. A
// shrink published from the resize alone, before its paired offset arrives,
// undershoots --visual-frame-bottom and briefly exposes the canvas below the
// composer. See the settle gate in publish() below.
let frameSettlePending = false;
let settlingFrame = false;
let fieldRevealPending = false;
let caretRefreshPending = false;
// When the software keyboard last set off downward: the focused field left
// while the keyboard covered the frame, or the keyboard state turned closed
// with no such field (its own dismiss key). 0 until a keyboard has closed.
let keyboardDismissedAt = 0;
/** The longest a full-height layer waits for a closing keyboard. */
export const KEYBOARD_CLOSE_MAX_MS = 1000;

/** Id of the inert animation that makes WebKit re-place a focused field's caret. */
export const CARET_REFRESH_ANIMATION_ID = "caret-refresh";

/** Run `callback` on the next frame; engines without rAF (fake DOMs) take a timer. */
function requestFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => callback());
  else setTimeout(callback, 16);
}

export function getViewportMetrics(): ViewportMetrics {
  return metrics;
}

/** Where the keyboard begins, in layout px from the top, or null while
 *  `visualViewport` alone describes what is visible. The keyboard the app lays
 *  over its full-height WebView is known only from the shell's report: there
 *  the visual viewport is the whole screen, or is cut late, so a surface placed
 *  by it (a menu anchored to the composer) opened under the keyboard. */
export function keyboardTopEdge(): number | null {
  if (typeof window === "undefined") return null;
  if (nativeOverlay && nativeKeyboardInset >= KEYBOARD_MIN_INSET) {
    return layoutViewportHeight(window.innerHeight) - nativeKeyboardInset;
  }
  return metrics.covering && metrics.height > 0 ? metrics.offsetTop + metrics.height : null;
}

/** The part of the layout viewport the person can see, in layout px: the
 *  visual viewport, ended where the keyboard begins. Over the app's overlaid
 *  keyboard `visualViewport` is not read, as in measure(): WebKit cuts and
 *  offsets it as the keyboard sets off while the WebView neither resizes nor
 *  pans, so a band starting at its `offsetTop` began low on the screen and a
 *  menu clamped into it landed under the keyboard. The layout viewport and
 *  the shell's keyboard report describe that screen alone. */
export function visibleViewportRect(): { top: number; bottom: number; left: number; right: number } {
  if (typeof window === "undefined") return { top: 0, bottom: 0, left: 0, right: 0 };
  const keyboardTop = keyboardTopEdge();
  const endsAt = (bottom: number) => (keyboardTop === null ? bottom : Math.min(bottom, keyboardTop));
  const visual = nativeOverlay ? null : window.visualViewport;
  if (visual) {
    return {
      top: visual.offsetTop,
      bottom: endsAt(visual.offsetTop + visual.height),
      left: visual.offsetLeft,
      right: visual.offsetLeft + visual.width,
    };
  }
  return { top: 0, bottom: endsAt(layoutViewportHeight(window.innerHeight)), left: 0, right: window.innerWidth };
}

/** Subscribe to viewport geometry changes without requiring a React render. */
export function subscribeViewport(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** WebKit keeps its floating form assistant inside the keyboard frame it
 *  reports, so a compact Safari frame is extended by its height while the
 *  keyboard is open (tokens.css `--keyboard-accessory-band`). Never in a
 *  native shell, whose plugin hides the accessory and ends its WebView at the
 *  keyboard. Read once: it is a constant token, and reading <html> styles is
 *  only cheap while nothing is pending on it. */
let accessoryBandPx: number | null = null;
const COMPACT_FRAME_QUERY = "(max-width: 1024px), (max-height: 480px) and (pointer: coarse)";

function accessoryBand(covering: boolean, native: boolean): number {
  if (!covering || native || typeof document === "undefined") return 0;
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function" || !CSS.supports("-webkit-touch-callout", "none")) return 0;
  if (typeof window.matchMedia === "function" && !window.matchMedia(COMPACT_FRAME_QUERY).matches) return 0;
  if (document.body?.classList.contains("desktop-app")) return 0;
  if (accessoryBandPx === null) {
    const token = typeof getComputedStyle === "function"
      ? Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--keyboard-accessory-band"))
      : Number.NaN;
    accessoryBandPx = Number.isFinite(token) ? Math.max(0, token) : 48;
  }
  return accessoryBandPx;
}

/**
 * `state` is where the keyboard is (or is going): the body attributes and the
 * metrics React reads. `frame` is what the published frame variables
 * describe. They are the same measurement except while a native keyboard is
 * ridden, when the frame still describes the layout the ride started from.
 */
function publish(
  state: ViewportMetrics,
  frame: ViewportMetrics,
  layoutHeight: number,
  textEntryFocused: boolean,
  projected = false,
): void {
  // An overlaid keyboard serving a docked composer never reaches <html>: the
  // frame variables keep the closed frame and #root alone ends at the
  // keyboard, by `--keyboard-layout` (non-inherited, mobileViewport.css). A
  // write on <html> restyled every element (~330 ms on a long chat in
  // Chromium): at the landing the transcript was restyled and re-laid under
  // the eye (its collapsed code blocks are sized by `--visual-vh`), and on
  // the way down the composer waited for it before it set off. Nothing the
  // dock's keyboard leaves on screen reads the frame variables: popovers
  // place themselves from the metrics, sheets and layers take the keyboard
  // down before they open. Any other field keeps the published band.
  const keyboardLayout = nativeOverlay && servingDock && frame.covering ? frame.keyboardInset : 0;
  if (keyboardLayout > 0) frame = { height: Math.round(layoutHeight), keyboardInset: 0, offsetTop: 0, covering: false };
  // A small closed-state visual reduction is browser chrome, not a covered
  // layout viewport. Keep the interaction frame at the layout bottom so a
  // 50–95px chrome delta cannot become a persistent strip below `.app`.
  // When the keyboard covers the layout, the frame starts at the visual
  // viewport's pan offset and is `visualViewport.height` tall. The mobile
  // chain consumes `--visual-frame-bottom` (pan + height), so the app covers
  // the panned band Safari shows while revealing the composer; consuming the
  // height alone left the panned remainder painting the canvas. The offset is
  // `visualViewport.offsetTop`, never the document-level
  // `visualViewport.pageTop`/`window.scrollY`: a document pan would grow the
  // box past the layout viewport and create a scroll range again.
  const frameTop = frame.covering ? Math.max(0, frame.offsetTop) : 0;
  const frameHeight = frame.covering
    ? Math.max(0, frame.height)
    : Math.max(0, Math.round(layoutHeight));
  const frameBottom = frameTop + frameHeight;
  // The Capacitor shell (KeyboardResize.Native) shrinks its WebView to end at
  // the keyboard and hides WebKit's form accessory, so the WebKit accessory
  // band added to a Safari frame must not apply there: it pushed the composer
  // under the keyboard by exactly that band.
  const frameNative = nativeFrame || (frame.covering && frameNativeInset >= KEYBOARD_MIN_INSET);
  const layerBottom = frameBottom + accessoryBand(frame.covering, frameNative);
  // "overlay": a native keyboard over a WebView that keeps its size, so a
  // full-height layer takes the published band, as in a browser.
  const source = state.covering && nativeKeyboardInset >= KEYBOARD_MIN_INSET
    ? nativeOverlay ? "overlay" : "native"
    : "viewport";
  const band = state.height > 0 && state.height < SHORT_VISUAL_BAND ? "short" : "tall";
  const metricsEqual =
    state.height === metrics.height
    && state.keyboardInset === metrics.keyboardInset
    && state.offsetTop === metrics.offsetTop
    && state.covering === metrics.covering;
  const geometryEqual = publishedFrame?.top === frameTop
    && publishedFrame.height === frameHeight
    && publishedFrame.bottom === layerBottom
    && publishedFrame.vh === frame.height
    && publishedFrame.inset === frame.keyboardInset
    && frameCovering === frame.covering;
  // The native WebView's own viewport is the frame: `100dvh` describes it
  // whatever the keyboard does, so it is written once and never rewritten.
  // Checked against the measurement, so an engine whose dvh does not follow
  // its WebView keeps pixels. Never in a browser: Safari's dvh ignores the
  // keyboard, and there the pixels are the only description of the band.
  const units = nativeFrame
    && dynamicHeight > 0
    && frameTop === 0
    && layerBottom === frameBottom
    && Math.abs(frameHeight - dynamicHeight) <= 1
    && Math.abs(frame.height - dynamicHeight) <= 1
    ? "dvh" : "px";
  const frameEqual = publishedUnits === units && (units === "dvh" || geometryEqual);
  if (metricsEqual && frameEqual && geometryEqual && publishedSource === source && publishedBand === band
    && publishedKeyboardLayout === keyboardLayout) return;
  // A frame that GROWS is always safe to publish immediately: more coverage
  // never exposes the canvas. A frame that SHRINKS while a text entry is
  // focused is the one case Safari's pan-to-reveal can still be mid-flight
  // for (§ above) — the resize event alone reports the new, smaller
  // `visualViewport.height` with `offsetTop` still at its pre-pan value, so
  // `frameBottom` undershoots where the pan is about to land. Hold that
  // shrink for up to two frames (the same "let geometry settle" idiom
  // dismissKeyboard() already uses below) so the paired offset update, if one
  // is coming, is folded into the same publish instead of painting one frame
  // too high first. `settlingFrame` forces the retry through even if nothing
  // new ever arrives, so an engine that only resizes (no focused input, no
  // pan — mobileViewportResume.test.ts) still applies its shrink immediately.
  const shrinking = publishedFrame !== null && frameBottom < publishedFrame.top + publishedFrame.height;
  // A projected native frame is the keyboard's final geometry, not half of a
  // Safari resize/pan pair: nothing else is coming, so it is never held; nor
  // is a dynamic frame, which writes nothing a pan could undershoot.
  if (!settlingFrame && !projected && units === "px" && frame.covering && textEntryFocused && shrinking) {
    scheduleFrameSettle();
    return;
  }
  // A keyboard closed by its own key (no field left first) sets off now.
  if (metrics.covering && !state.covering && now() - keyboardDismissedAt > KEYBOARD_CLOSE_MAX_MS) keyboardDismissedAt = now();
  // A browser learns of its keyboard only from this resize: there is no
  // announcement to ride. Applied bare, the frame moved in one step and the
  // composer and the transcript's tail jumped a keyboard's height in a single
  // frame. Where they are is captured here and they glide to the new layout
  // below. Only where the engine purely resizes: under a Safari pan the band
  // is already placed by the pan, and a native shell rides its own keyboard.
  const glide = units === "px" && !frameEqual && !nativeFrame && !followNativeKeyboard
    && publishedFrame !== null && frameCovering !== null && frameCovering !== frame.covering
    && publishedFrame.top === 0 && frameTop === 0
    && !motionIsReduced() && (!frame.covering || focusRidesKeyboard())
    ? captureRide() : null;
  metrics = state;
  publishedSource = source;
  publishedBand = band;
  publishedFrame = { top: frameTop, height: frameHeight, bottom: layerBottom, vh: frame.height, inset: frame.keyboardInset };
  frameCovering = frame.covering;
  if (!frameEqual && units === "dvh") {
    // The same box as the pixels below, in the units the WebView moves.
    // `--keyboard-inset` is 0: the WebView already ends at the keyboard.
    publishedUnits = units;
    const root = document.documentElement;
    root.style.setProperty("--visual-vh", "100dvh");
    root.style.setProperty("--visual-frame-top", "0px");
    root.style.setProperty("--visual-frame-height", "100dvh");
    root.style.setProperty("--visual-frame-bottom", "100dvh");
    root.style.setProperty("--visual-bottom", "100dvh");
    root.style.setProperty("--layer-frame-bottom", "100dvh");
    root.style.setProperty("--keyboard-inset", "0px");
    root.style.setProperty("--visual-offset", "0px");
    root.dataset.keyboardFrame = "native";
  } else if (!frameEqual) {
    // One batch, and only when the frame really moved: every write here
    // restyles the whole app (see the cost model at the top).
    publishedUnits = units;
    const root = document.documentElement;
    root.style.setProperty("--visual-vh", `${frame.height}px`);
    root.style.setProperty("--visual-frame-top", `${frameTop}px`);
    root.style.setProperty("--visual-frame-height", `${frameHeight}px`);
    root.style.setProperty("--visual-frame-bottom", `${frameBottom}px`);
    root.style.setProperty("--visual-bottom", `${frameBottom}px`);
    root.style.setProperty("--layer-frame-bottom", `${layerBottom}px`);
    root.style.setProperty("--keyboard-inset", `${frame.keyboardInset}px`);
    // The band's top, as --visual-frame-top: a pan offset only places the
    // band while the keyboard covers the layout. iOS can report a closing
    // keyboard's full height before its pan has returned, and that leftover
    // offset held every sheet and dialog a keyboard height down the screen.
    root.style.setProperty("--visual-offset", `${frameTop}px`);
    root.dataset.keyboardFrame = frame.covering ? "open" : "closed";
  }
  if (keyboardLayout !== publishedKeyboardLayout) {
    // Restyles #root alone; its subtree is only laid out again.
    publishedKeyboardLayout = keyboardLayout;
    document.getElementById("root")?.style.setProperty("--keyboard-layout", `${keyboardLayout}px`);
  }
  // The state is cheap: only descendants of <body> react to these.
  if (document.body) {
    syncData(document.body, "keyboard", state.covering ? "open" : "closed");
    syncData(document.body, "keyboardSource", source);
    syncData(document.body, "band", band);
  }
  if (glide) rideKeyboard(glide, { dockOffset: 0, mode: "residual", afterCommit: true });
  // Layers fill this frame now, so a focused field may have fallen out of its
  // scroll container; Safari's own pan reveal already ran before this shrink.
  if (!geometryEqual && frame.covering && textEntryFocused) scheduleFieldReveal();
  // The frame or the keyboard state may have moved the focused field, and
  // iOS WebKit leaves its caret where the field was (scheduleCaretRefresh).
  if (textEntryFocused) scheduleCaretRefresh();
  if (metricsEqual) return;
  for (const listener of [...listeners]) listener();
}

let frameCovering: boolean | null = null;

/** An unchanged attribute write still queues style invalidation work. */
function syncData(element: HTMLElement, key: string, value: string): void {
  if (element.dataset[key] !== value) element.dataset[key] = value;
}

/** Bring the focused field back into view once layout has applied the frame.
 *  Coalesced: a pan animation delivers a burst of events and needs one pass. */
function scheduleFieldReveal(): void {
  if (fieldRevealPending) return;
  fieldRevealPending = true;
  requestFrame(() => {
    fieldRevealPending = false;
    const active = document.activeElement;
    if (active?.matches?.(TEXT_ENTRY)) revealFieldInScrollers(active);
  });
}

/** Make iOS WebKit re-place the focused field's caret once layout has moved
 *  the field. WebKit places the caret when the selection changes, and a
 *  layout move alone does not re-place it: it refreshes the caret on a
 *  selection change, an edit, an overflow scroll, or when an animation on the
 *  field or an ancestor finishes (WebPage::animationDidFinishForElement,
 *  since iOS 14). In Safari the keyboard state switches the phone composer
 *  from its home-indicator clearance to its 4px keyboard gap without an
 *  animation, so the caret stayed ~30px above the field, where it was focused,
 *  until the first keystroke. (The native app's composer rides the keyboard
 *  with animations, and their ends re-place it.) An empty animation on the
 *  field finishes on the next frame and WebKit re-places the caret from that
 *  frame's layout. Other engines move the caret with the layout; there it is a
 *  no-op. Coalesced like the field reveal. */
function scheduleCaretRefresh(): void {
  if (caretRefreshPending) return;
  caretRefreshPending = true;
  requestFrame(() => {
    caretRefreshPending = false;
    const active = document.activeElement;
    // Fake DOMs (tests, old engines) may lack Web Animations.
    if (!active?.matches?.(TEXT_ENTRY) || typeof active.animate !== "function") return;
    active.animate([], { duration: 0, id: CARET_REFRESH_ANIMATION_ID });
  });
}

/** The closed-state interaction frame must cover the layout viewport, not the
 *  visual band iOS WebKit reports as `window.innerHeight`. `clientHeight` is
 *  the layout viewport (the `100vh` box): it stays stable while browser
 *  toolbars move and the document stays exactly as tall as its containing
 *  block, so no scroll range can appear while the keyboard is closed. */
function layoutViewportHeight(innerHeight: number): number {
  const root = typeof document === "undefined" ? null : document.documentElement;
  const layout = root && Number.isFinite(root.clientHeight) ? root.clientHeight : 0;
  return Math.max(layout, Number.isFinite(innerHeight) ? innerHeight : 0);
}

const viewportProbes: Partial<Record<"100vh" | "100dvh", HTMLElement>> = {};

/** The height of a viewport unit box in CSS px, from a detached, off-flow
 *  probe. Returns 0 when a probe cannot be created (SSR, fake DOM). */
function viewportUnitHeight(height: "100vh" | "100dvh"): number {
  if (typeof document === "undefined" || typeof document.createElement !== "function") return 0;
  const body = document.body;
  if (!body || typeof body.appendChild !== "function") return 0;
  let probe = viewportProbes[height];
  if (!probe || !probe.isConnected) {
    probe = document.createElement("div");
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText = `position:absolute;top:0;left:-9999px;width:0;height:${height};visibility:hidden;pointer-events:none`;
    body.appendChild(probe);
    viewportProbes[height] = probe;
  }
  return probe.offsetHeight;
}

/** `100vh` is the large viewport, the only box that covers the physical screen
 *  when WebKit lets `innerHeight`/`clientHeight` stop above the Home-indicator
 *  canvas. It is never used as the frame itself on engines where it can exceed
 *  the WebView (Android Chrome); measuring it only keeps the keyboard gap
 *  honest when an engine shrinks every reported viewport. */
function largeViewportHeight(): number {
  return viewportUnitHeight("100vh");
}

/** `100dvh`, measured only in a native shell: what the frame variables would
 *  resolve to if they were published as the dynamic viewport. */
function dynamicViewportHeight(): number {
  return nativeFrame ? viewportUnitHeight("100dvh") : 0;
}

function measure(): void {
  if (typeof window === "undefined") return;
  const visual = window.visualViewport;
  const publishNow = () => {
    // Embedded WebViews may not expose visualViewport. Native keyboard events
    // still use this seam, so retain layout geometry as the browser fallback
    // instead of dropping the native inset on the floor.
    const layoutHeight = layoutViewportHeight(window.innerHeight || visual?.height || 0);
    // Keyboard detection compares against the largest box this engine can
    // paint. The frame itself keeps using the measured layout height so 100vh
    // can never outgrow a WebView that does not include browser chrome.
    const layoutReference = Math.max(layoutHeight, largeViewportHeight());
    dynamicHeight = dynamicViewportHeight();
    // Over an unresized WebView WebKit still cuts its visual viewport at the
    // keyboard the moment it sets off; read, that would commit the frame at
    // the start of a ride that commits it on landing.
    const visualHeight = nativeOverlay ? layoutHeight : visual?.height ?? layoutHeight;
    const offsetTop = nativeOverlay ? 0 : visual?.offsetTop ?? 0;
    const textEntryFocused = document.activeElement?.matches?.(TEXT_ENTRY) ?? false;
    const measuredCovering = keyboardOpenFrom(
      layoutReference,
      visualHeight,
      offsetTop,
      textEntryFocused,
    );
    const width = viewportWidth();
    const metricsFor = (inset: number) => {
      const next = metricsFrom(layoutReference, visualHeight, offsetTop, inset);
      // Capacitor's native-resize mode can make innerHeight equal the already
      // reduced WebView height, hiding the covered amount from visualViewport.
      // Its keyboard plugin supplies that missing inset; web remains geometry-only.
      next.covering = measuredCovering || inset >= KEYBOARD_MIN_INSET;
      const projected = projectedNativeHeight(layoutHeight, visualHeight, width, inset);
      if (projected !== null) next.height = projected;
      return { next, projected };
    };
    const state = metricsFor(nativeKeyboardInset);
    if (nativeKeyboardInset === 0 && !state.next.covering && state.projected === null) {
      closedLayout = closedLayout && closedLayout.width === width
        ? { width, height: Math.max(closedLayout.height, layoutHeight) }
        : { width, height: layoutHeight };
    }
    // A WebView grown back under a keyboard that is still up may report that
    // keyboard as covering its visual viewport. The layout is the grown
    // WebView's all the same: the docks hold their place over it by their
    // rides, and a frame cut to the visual viewport would lift them twice.
    const frame = preGrown
      ? { next: metricsFrom(layoutHeight, layoutHeight, 0, 0), projected: null }
      : frameNativeInset === nativeKeyboardInset ? state : metricsFor(frameNativeInset);
    // A closing keyboard's frame is the closed layout the WebView is about to
    // grow back to; the frame of an open keyboard is its own visible height.
    const frameLayoutHeight = !frame.next.covering && frame.projected !== null ? frame.projected : layoutHeight;
    publish(state.next, frame.next, frameLayoutHeight, textEntryFocused, frame.projected !== null);
  };
  // Keyboard resize and visual-viewport scroll fire as separate events on
  // Safari. Publishing each immediately keeps the dock at the visible edge —
  // except a shrink while a text entry is focused, which publish() itself
  // holds for a couple of frames in case the paired pan offset is still
  // in flight (see the settle gate there).
  publishNow();
}

function viewportWidth(): number {
  const width = typeof window === "undefined" ? 0 : window.innerWidth;
  return Number.isFinite(width) ? Math.round(width) : 0;
}

/** The visible height a pending native resize is about to leave: the
 *  keyboard-closed layout minus the plugin's keyboard height, while the
 *  WebView still has its closed size; or, for a keyboard that just closed,
 *  the closed layout itself while the WebView still has the keyboard's size.
 *  Once the shell has resized it, the measurement itself is the truth again.
 *  Null when nothing is projected. */
function projectedNativeHeight(layoutHeight: number, visualHeight: number, width: number, inset: number): number | null {
  if (!followNativeKeyboard || !closedLayout || closedLayout.width !== width) return null;
  if (inset >= KEYBOARD_MIN_INSET) {
    if (Math.abs(layoutHeight - closedLayout.height) > 2) return null;
    const projected = Math.round(closedLayout.height - inset);
    return projected > 0 && projected < Math.round(visualHeight) ? projected : null;
  }
  if (inset !== 0 || closedProjectionUntil === 0) return null;
  if (now() > closedProjectionUntil || layoutHeight >= closedLayout.height - 2) {
    closedProjectionUntil = 0;
    return null;
  }
  return Math.round(closedLayout.height);
}

const now = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** Retry a held-back shrink once Safari's paired pan offset (or its absence)
 *  has had two frames to show up, per publish()'s settle gate above. */
function scheduleFrameSettle(): void {
  if (frameSettlePending) return;
  frameSettlePending = true;
  requestFrame(() => requestFrame(() => {
    frameSettlePending = false;
    settlingFrame = true;
    measure();
    settlingFrame = false;
  }));
}

/**
 * Short-viewport conditions the shell styles by, as `body[data-viewport-short]`
 * tokens (styles.css "Short viewports"). They are media queries — the same
 * conditions, the same moment — but a height media query in a stylesheet
 * flips whenever a keyboard resizes the viewport, and every flip makes the
 * engine rebuild its rule sets (fonts, keyframes, registered properties) and
 * lay out every box again: 358 ms of layout per keyboard move on the test
 * machine, 6 ms without. Evaluated here, a flip restyles only what it styles.
 */
export const SHORT_VIEWPORT_QUERIES: Readonly<Record<string, string>> = {
  "560": "(max-height: 560px)",
  "560-compact": "(max-height: 560px) and (max-width: 480px), (max-height: 480px) and (pointer: coarse)",
};

function watchShortViewport(): void {
  if (typeof window.matchMedia !== "function") return;
  const lists = Object.entries(SHORT_VIEWPORT_QUERIES).map(([token, query]) => [token, window.matchMedia(query)] as const);
  const publishShort = () => {
    if (!document.body) return;
    syncData(document.body, "viewportShort", lists.filter(([, list]) => list.matches).map(([token]) => token).join(" "));
  };
  for (const [, list] of lists) list.addEventListener?.("change", publishShort);
  publishShort();
}

export interface MobileViewportOptions {
  /** The page runs in a native shell whose WebView ends at the keyboard (the
   *  Capacitor app): the frame may be published as its dynamic viewport. */
  nativeFrame?: boolean;
}

/**
 * Install the measurement listeners. Idempotent; safe to call before the
 * first paint and in environments without visualViewport (it falls back to
 * layout geometry and accepts a native keyboard inset when one is available).
 */
export function startMobileViewport(options: MobileViewportOptions = {}): void {
  if (started || typeof window === "undefined") return;
  started = true;
  nativeFrame = options.nativeFrame === true;
  // Set once before the first paint, so it never restyles the app later: the
  // root colour is what a native WebView shows where the page has not
  // painted yet (styles.css "band below the document").
  if (nativeFrame) document.documentElement.dataset.nativeWebview = "";
  watchShortViewport();
  measure();
  const onChange = () => {
    if (landPreGrowth()) return;
    if (!settleOnResize()) measure();
    landGrowth();
  };
  window.addEventListener("resize", onChange);
  window.addEventListener("orientationchange", onChange);
  // A restored/frozen PWA can resume with different viewport geometry without
  // delivering a resize event. Refresh the same measurement seam instead of
  // retaining a keyboard-sized frame or a stale Safari pan offset.
  window.addEventListener("pageshow", onChange);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") onChange();
  });
  document.addEventListener("focusin", onChange);
  // Noted before the measurement below can call the keyboard closed.
  document.addEventListener("focusout", noteKeyboardDismissal);
  document.addEventListener("focusout", onChange);
  const visual = window.visualViewport;
  visual?.addEventListener("resize", onChange);
  visual?.addEventListener("scroll", onChange);
  document.addEventListener("pointerdown", noteKeyboardTap, true);
  document.addEventListener("mousedown", holdKeyboardOnTap, true);
  // A touch on (or focus into) a docked composer is the keyboard's warning:
  // its riders become compositor layers before the keyboard sets off.
  const coarse = typeof window.matchMedia === "function" ? window.matchMedia("(any-pointer: coarse)") : null;
  const prime = (event: Event) => { if (coarse?.matches) primeKeyboardRide(event.target); };
  document.addEventListener("pointerdown", prime, true);
  document.addEventListener("focusin", prime, true);
  // Off the keyboard's path the card itself moves the field (the attachment
  // tray opening or closing, a strip above it): re-place the caret then too.
  const watchMoves = () => { if (coarse?.matches) watchFocusedFieldMoves(); };
  document.addEventListener("focusin", watchMoves);
  document.addEventListener("focusout", () => { requestFrame(watchMoves); });
  watchMoves();
}

/** The focused field's moves that no viewport event reports. */
let fieldMoveWatch: { entry: Element; observer: ResizeObserver; top: number; left: number } | null = null;

/** Follow the focused text field while it keeps focus: when an ancestor
 *  changes size (the composer card growing an attachment row, a strip opening
 *  above it, a send emptying the tray) and that moved the field, iOS WebKit
 *  leaves the caret where the field was, sometimes above the card, until the
 *  next keystroke (scheduleCaretRefresh). A field that only resized in place
 *  keeps its caret. Without ResizeObserver it does nothing. */
export function watchFocusedFieldMoves(): void {
  const active = typeof document === "undefined" ? null : document.activeElement;
  const entry = active?.matches?.(TEXT_ENTRY) ? active : null;
  if (fieldMoveWatch?.entry === entry) return;
  fieldMoveWatch?.observer.disconnect();
  fieldMoveWatch = null;
  if (!entry || typeof ResizeObserver !== "function" || typeof entry.getBoundingClientRect !== "function") return;
  const start = entry.getBoundingClientRect();
  const watch = {
    entry,
    top: start.top,
    left: start.left,
    observer: new ResizeObserver(() => {
      if (fieldMoveWatch !== watch || document.activeElement !== entry) return;
      const rect = entry.getBoundingClientRect();
      if (Math.abs(rect.top - watch.top) < 0.5 && Math.abs(rect.left - watch.left) < 0.5) return;
      watch.top = rect.top;
      watch.left = rect.left;
      scheduleCaretRefresh();
    }),
  };
  fieldMoveWatch = watch;
  for (let node: Element | null = entry; node && node !== document.documentElement; node = node.parentElement) {
    watch.observer.observe(node);
  }
}

// Writing surfaces opt in with `data-keep-keyboard` (the composer). A touch or
// pen tap on such a surface, or on an anchored popover it opened, leaves its
// focused editor focused so the software keyboard stays open: the tap's
// compatibility mousedown (what moves focus and dismisses the keyboard) is
// cancelled while the click still dispatches, and overlay focus moves (first
// item, initial focus, return to the trigger, dismissKeyboard) yield to the
// held editor. Text fields still take focus; mouse and keyboard focus are
// unchanged. Sheets and dialogs are not covered and keep their own focus.
export const KEEP_KEYBOARD_ATTRIBUTE = "data-keep-keyboard";
const KEEP_KEYBOARD_SURFACE = `[${KEEP_KEYBOARD_ATTRIBUTE}]`;
const KEEP_KEYBOARD_TAP_TARGET = `${KEEP_KEYBOARD_SURFACE}, .ui-popover, .ui-popover-backdrop`;
/** Elements a tap gives focus to: the tap is theirs, not a control's. */
export const FOCUS_TAKING_ENTRY = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
let keyboardTap = false;

function noteKeyboardTap(event: PointerEvent): void {
  const target = event.target as Element | null;
  keyboardTap = (event.pointerType === "touch" || event.pointerType === "pen")
    && !!target?.closest?.(KEEP_KEYBOARD_TAP_TARGET);
}

function holdKeyboardOnTap(event: MouseEvent): void {
  const target = event.target as Element | null;
  if (!heldKeyboardEntry()) {
    // A tap elsewhere takes focus from the editor, and the keyboard with it.
    // A docked editor in the native app keeps it until the WebView has grown
    // back behind the keyboard (growBeforeRelease); the click still follows.
    const active = document.activeElement as HTMLElement | null;
    if (active?.matches?.(TEXT_ENTRY) && target?.closest && !target.closest(FOCUS_TAKING_ENTRY)
      && !active.contains(target) && growBeforeRelease(active)) event.preventDefault();
    return;
  }
  if (!target?.closest || target.closest(FOCUS_TAKING_ENTRY)) return;
  event.preventDefault();
}

/** The editor whose software keyboard the current touch interaction keeps
 *  open, or null when focus is free to move. */
export function heldKeyboardEntry(): HTMLElement | null {
  if (!keyboardTap || typeof document === "undefined") return null;
  const active = document.activeElement as HTMLElement | null;
  if (!active?.matches?.(FOCUS_TAKING_ENTRY) || !active.closest(KEEP_KEYBOARD_SURFACE)) return null;
  return active;
}

/** Overlay focus moves (first item, initial focus, return to the trigger)
 *  that would otherwise steal focus from a held editor. */
export function focusUnlessKeyboardHeld(target: HTMLElement | null | undefined): void {
  if (!heldKeyboardEntry()) target?.focus();
}

export interface NativeKeyboardOptions {
  /** The shell resizes its WebView only after the keyboard has moved (the iOS
   *  plugin waits for the slide plus 0.2 s). The page then follows the
   *  keyboard itself: a composer dock (and the transcript at its tail) rides
   *  the keyboard on the compositor (keyboardRide.ts) and the frame takes the
   *  keyboard's geometry once it has landed, so the composer travels with the
   *  keyboard instead of vanishing behind it until the resize lands. */
  followKeyboard?: boolean;
}

/** The plugin's WebView resize lands this long after a keyboard sets off
 *  (nominal 0.25 s + 0.2 s); the frame commits then, or at the latest here. */
const NATIVE_RESIZE_WAIT_MS = 700;
const SETTLE_TAIL_MS = 80;

function cancelSettle(): void {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
}

function scheduleSettle(): void {
  cancelSettle();
  const landed = keyboardMotion().duration + SETTLE_TAIL_MS;
  // No WebView resize to wait for over an overlaid keyboard: it has landed.
  settleTimer = setTimeout(settleRide, nativeOverlay ? landed : Math.max(landed, NATIVE_RESIZE_WAIT_MS));
}

/** WKWebView draws the caret as a native layer that ignores CSS transforms:
 *  while a docked composer rides the keyboard up the caret stays where the
 *  field was, then flies after it. It is hidden for the ride and a moment
 *  after the landing, when UIKit has re-placed it (scheduleCaretRefresh). */
const CARET_AFTER_LANDING_MS = 250;
let caretHold: { entry: HTMLElement; value: string; priority: string; timer: ReturnType<typeof setTimeout> | null } | null = null;

function holdCaret(forMs: number): void {
  const active = document.activeElement as HTMLElement | null;
  if (caretHold && caretHold.entry !== active) releaseCaret();
  if (!caretHold) {
    if (!active?.matches?.(TEXT_ENTRY)) return;
    caretHold = { entry: active, value: active.style.getPropertyValue("caret-color"), priority: active.style.getPropertyPriority("caret-color"), timer: null };
    active.style.setProperty("caret-color", "transparent", "important");
  }
  if (caretHold.timer) clearTimeout(caretHold.timer);
  caretHold.timer = setTimeout(releaseCaret, forMs);
}

function releaseCaret(): void {
  const hold = caretHold;
  if (!hold) return;
  caretHold = null;
  if (hold.timer) clearTimeout(hold.timer);
  if (hold.value) hold.entry.style.setProperty("caret-color", hold.value, hold.priority);
  else hold.entry.style.removeProperty("caret-color");
  scheduleCaretRefresh();
}

/** The ridden keyboard has landed: commit its frame (on a pixel frame the one
 *  restyle of the whole move, now that nothing is moving) and glide away any
 *  residual between where the riders ended and where the layout put them. */
function settleRide(): void {
  cancelSettle();
  preGrown = false;
  if (caretHold) holdCaret(CARET_AFTER_LANDING_MS);
  if (frameNativeInset === nativeKeyboardInset) return;
  // A dynamic frame has already followed the WebView resize that lands the
  // keyboard, under the docks' rides: they still hold where the keyboard
  // carried them, so the move the layout made is taken out of them first and
  // the snapshot reads where they are on screen.
  if (rideFrameHeight !== null && publishedUnits === "dvh") holdRidesAcrossFrame(dynamicViewportHeight() - rideFrameHeight);
  rideFrameHeight = null;
  const snapshot = captureRide();
  frameNativeInset = nativeKeyboardInset;
  // The landing is the keyboard's final geometry, never half of a Safari
  // resize/pan pair: publish() must not hold it back. Held for two frames
  // (a focused editor and a shrinking frame, after the WebView resize), the
  // residual below read the old layout and glided the composer down toward
  // it, and the frame then landed under the glide: a ~290px jump.
  settlingFrame = true;
  try {
    measure();
  } finally {
    settlingFrame = false;
  }
  rideKeyboard(snapshot, { dockOffset: 0, mode: "residual" });
}

/** The WebView took the ridden keyboard's size: that is the landing. */
function settleOnResize(): boolean {
  if (!settleTimer || frameNativeInset >= nativeKeyboardInset || !closedLayout || typeof window === "undefined") return false;
  const layoutHeight = layoutViewportHeight(window.innerHeight || window.visualViewport?.height || 0);
  if (layoutHeight > closedLayout.height - nativeKeyboardInset + 2) return false;
  settleRide();
  return true;
}

/** A closing keyboard's WebView is about to grow back under a dynamic frame:
 *  by how much (from the keyboard-closed layout, 0 when unknown). Arms
 *  landGrowth() for it and the cleanup once the keyboard has landed. */
function awaitGrowth(): number {
  cancelGrowth();
  if (!closedLayout || closedLayout.width !== viewportWidth() || dynamicHeight <= 0) return 0;
  const growth = Math.round(closedLayout.height - nativeKeyboardInset - dynamicHeight);
  if (growth <= 1) return 0;
  growthFrom = dynamicHeight;
  growthTimer = setTimeout(finishGrowth, Math.max(keyboardMotion().duration + SETTLE_TAIL_MS, CLOSED_PROJECTION_MS));
  return growth;
}

/** The WebView grew back under a closing dock's glide: the layout carries
 *  that part of the move now, so the ride no longer does. */
function landGrowth(): void {
  if (growthFrom === null || dynamicHeight <= growthFrom + 1) return;
  const grown = dynamicHeight - growthFrom;
  growthFrom = null;
  holdRidesAcrossFrame(grown);
  releaseHeldRide();
}

/** The keyboard has landed: whatever the WebView did, the docks end on the
 *  layout they are on (a WebView that never grew back leaves them a glide). */
function finishGrowth(): void {
  growthTimer = null;
  growthFrom = null;
  rideKeyboard(captureRide(), { dockOffset: 0, mode: "residual" });
}

function cancelGrowth(): void {
  if (growthTimer) clearTimeout(growthTimer);
  growthTimer = null;
  growthFrom = null;
}

/** Native shell seam: map Capacitor's keyboard height onto the same CSS
 * contract used by mobile browsers. Passing zero returns ownership to
 * visualViewport measurement. */
export function setNativeKeyboardInset(height: number, options: NativeKeyboardOptions = {}): void {
  const next = Number.isFinite(height) ? Math.max(0, Math.round(height)) : 0;
  const moved = next !== nativeKeyboardInset;
  nativeKeyboardInset = next;
  followNativeKeyboard = options.followKeyboard === true;
  if (!moved) {
    measure();
    return;
  }
  cancelGrowth();
  // The keyboard moved: a growth still awaited lands as any other from here
  // on, and a WebView already grown is the layout this move starts from.
  if (preGrowth?.timer) clearTimeout(preGrowth.timer);
  preGrowth = null;
  preGrown = false;
  // Only a keyboard serving a docked composer is ridden; any other field
  // (Settings, the navigator search, a module layer) takes the band at once.
  const opening = next > frameNativeInset;
  const ride = followNativeKeyboard && !motionIsReduced()
    && (opening ? focusRidesKeyboard() : ridingDock);
  ridingDock = ride && next > 0;
  // Whose keyboard it is is decided when it opens; it closes as it opened.
  if (opening) servingDock = focusRidesKeyboard();
  if (next === 0) servingDock = false;
  let snapshot: RideSnapshot | null = null;
  if (ride) snapshot = captureRide();
  const dynamic = publishedUnits === "dvh";
  // A closing keyboard over an unresized WebView (nativeOverlay) takes the
  // pixel-frame path below: the frame grows to the full WebView at once and
  // the riders glide down from where they were. Riding first over the
  // keyboard's frame and committing it frames later (2026-12-16) slid the
  // transcript and the composer out of that frame whenever the commit's
  // restyle came after the keyboard: on the device the top of the chat went
  // blank and the rest was cut at the keyboard's old edge (report 2026-12-17).
  if (opening && snapshot) {
    // Covering more: ride now, commit the frame once the keyboard has landed.
    scheduleSettle();
    // Released after the landing (settleRide); the cap only guards a
    // landing that never comes.
    holdCaret(KEYBOARD_CLOSE_MAX_MS + NATIVE_RESIZE_WAIT_MS);
    rideFrameHeight = dynamic ? dynamicHeight : null;
  } else {
    // Covering less (or not ridden): the frame takes it now. A pixel frame
    // is projected to the closed layout until the plugin grows the WebView
    // back; a dynamic frame grows with the WebView, and nothing is written.
    cancelSettle();
    releaseCaret();
    rideFrameHeight = null;
    frameNativeInset = next;
    closedProjectionUntil = followNativeKeyboard && next === 0 && !dynamic ? now() + CLOSED_PROJECTION_MS : 0;
  }
  measure();
  if (snapshot) {
    // A dynamic frame committed nothing, so a closing glide is aimed at where
    // the WebView about to grow back will put the docks. It waits at its
    // start until that growth lands (landGrowth takes the growth out of it
    // and sets it off): until the page commits at the grown size the WebView
    // shows only the frame it had, and a dock gliding down at once left it
    // (device report 2026-12-07: the composer vanished while the keyboard
    // closed). It trails the keyboard by that wait, as a pixel frame's does.
    const growth = !opening && dynamic && !nativeOverlay ? awaitGrowth() : 0;
    rideKeyboard(snapshot, {
      dockOffset: growth - (nativeKeyboardInset - frameNativeInset),
      mode: "keyboard",
      held: growth > 0,
      // An opening ride starts from the frame the keyboard is already on,
      // and so does a closing one on a dynamic frame (an overlaid dock's
      // keyboard included: its commit touched #root alone, so the glide
      // sets off with the keyboard); on a pixel frame the closing glide
      // starts after this commit's restyle, from where the composer was —
      // trailing the keyboard reads smoother than a jump.
      elapsedMs: () => keyboardMoveElapsedMs(),
      afterCommit: !opening && !dynamic,
    });
  }
  // The composer morph and the editor cap catch up with a moving keyboard —
  // again on the next frame for riders React starts only after this event
  // (the editor cap follows the band the Composer re-renders with).
  if (followNativeKeyboard) {
    syncKeyboardRiders();
    requestFrame(() => syncKeyboardRiders());
  }
}

/** Native shell seam: the shell keeps its WebView at full size under the
 *  keyboard (see `nativeOverlay`). */
export function setNativeKeyboardOverlay(overlay: boolean): void {
  if (nativeOverlay === overlay) return;
  nativeOverlay = overlay;
  measure();
}

/**
 * Native shell seam: `grow` sets the WebView back to its keyboard-closed size
 * while the keyboard is still up, and resolves whether it did. With it a
 * docked composer leaves with its keyboard instead of after it: the page can
 * only paint inside the WebView, and the plugin grows the WebView back only
 * once the keyboard has set off, so a composer gliding down had nowhere to go
 * until the page had committed at the grown size (about 100 ms on a device,
 * the keyboard half way down by then). releaseKeyboard() asks for the growth
 * first, behind the keyboard, and blurs the editor when it has landed.
 */
export function setNativeWebViewGrowth(grow: (() => Promise<boolean>) | null): void {
  growNativeWebView = grow;
}

/** Blur the editor a growth was asked for, once. */
function releaseEntry(pending: PreGrowth): void {
  if (pending.timer) clearTimeout(pending.timer);
  pending.timer = null;
  if (pending.released) return;
  pending.released = true;
  // Only the editor it was asked for: focus may have moved on since.
  if (document.activeElement === pending.entry) pending.entry.blur();
}

/**
 * A docked editor is about to give up the keyboard it rides: ask the shell to
 * grow the WebView back first. True when the blur is taken over: it follows
 * the growth (landPreGrowth), or PRE_GROWTH_WAIT_MS at the latest.
 */
function growBeforeRelease(entry: HTMLElement): boolean {
  if (preGrowth) return preGrowth.entry === entry && !preGrowth.released;
  const grow = growNativeWebView;
  if (!grow || nativeOverlay || !followNativeKeyboard || publishedUnits !== "dvh" || !ridingDock || motionIsReduced()) return false;
  // Only a keyboard that has landed on a layout that carries it.
  if (nativeKeyboardInset <= 0 || frameNativeInset !== nativeKeyboardInset || settleTimer || preGrown) return false;
  if (!closedLayout || closedLayout.width !== viewportWidth() || closedLayout.height - dynamicHeight <= 1) return false;
  if (!entry.closest(".conversation-composer-dock, .stage-new .hero-dock") || !focusRidesKeyboard()) return false;
  const pending: PreGrowth = { snapshot: captureRide(), entry, from: dynamicHeight, timer: null, released: false };
  pending.timer = setTimeout(() => releaseEntry(pending), PRE_GROWTH_WAIT_MS);
  preGrowth = pending;
  const refused = () => {
    // No growth is coming: the keyboard closes as it did without the shell.
    if (preGrowth === pending) preGrowth = null;
    releaseEntry(pending);
  };
  grow().then((grown) => { if (!grown) refused(); }, refused);
  return true;
}

/**
 * The WebView grew back under a keyboard that is still up. The layout no
 * longer carries the keyboard, so the riders hold where they were by their
 * rides, and the editor is blurred: the keyboard's hide then finds the page
 * already committed at the grown size, and the riders set off with it. Should
 * the keyboard stay after all, the shell shrinks the WebView again and the
 * frame lands as it does after an opening (settleOnResize).
 */
function landPreGrowth(): boolean {
  const pending = preGrowth;
  if (!pending) return false;
  const height = dynamicViewportHeight();
  if (height <= pending.from + 1) return false;
  preGrowth = null;
  preGrown = true;
  frameNativeInset = 0;
  rideFrameHeight = height;
  measure();
  rideKeyboard(pending.snapshot, { dockOffset: -nativeKeyboardInset, mode: "hold" });
  scheduleSettle();
  releaseEntry(pending);
  return true;
}

/** Native shell seam: the keyboard's real slide for the move being reported
 *  (keyboardMotion.ts). It may arrive just before or just after the inset;
 *  either way the riders and the composer end up on the keyboard's own curve. */
export function setNativeKeyboardMotion(motion: NativeKeyboardMotion): void {
  recordNativeKeyboardMotion(motion);
  retimeKeyboardRide(() => keyboardMoveElapsedMs());
  // A longer real slide keeps the frame waiting until it has landed.
  if (settleTimer) scheduleSettle();
  syncKeyboardRiders();
}

export function useViewportMetrics(): ViewportMetrics {
  return useSyncExternalStore(
    subscribeViewport,
    getViewportMetrics,
    () => INITIAL,
  );
}

/** True while the on-screen keyboard covers part of the layout viewport. */
export function useKeyboardOpen(): boolean {
  return useViewportMetrics().covering;
}

/**
 * Close the on-screen keyboard before opening an overlay (§22): the picker
 * must never be laid out against a viewport that is about to change under it.
 * Resolves after the browser has had two frames to settle the new geometry.
 * A keep-keyboard surface (the composer) holding the keyboard for the current
 * tap is left alone: its pickers open against the keyboard-open viewport.
 */
export function dismissKeyboard(): Promise<void> {
  if (typeof document === "undefined" || heldKeyboardEntry()) return Promise.resolve();
  releaseKeyboard();
  const current = getViewportMetrics();
  if (current.keyboardInset === 0 && !current.covering) return Promise.resolve();
  return new Promise((resolve) => {
    requestFrame(() => requestFrame(() => resolve()));
  });
}

/** Blur the focused text entry, which takes the software keyboard down. Unlike
 *  dismissKeyboard() it does not yield to a keep-keyboard tap: a gesture that
 *  started over the composer (a shell swipe) still means leaving it. */
export function releaseKeyboard(): void {
  if (typeof document === "undefined") return;
  const active = document.activeElement as HTMLElement | null;
  if (active?.matches?.(TEXT_ENTRY) && !growBeforeRelease(active)) active.blur();
}

/** A text entry leaving while the keyboard covers the frame sets it off. */
function noteKeyboardDismissal(event: FocusEvent): void {
  if (!metrics.covering && metrics.keyboardInset === 0) return;
  const target = event.target as Element | null;
  const next = event.relatedTarget as Element | null;
  if (!target?.matches?.(TEXT_ENTRY) || next?.matches?.(TEXT_ENTRY)) return;
  keyboardDismissedAt = now();
}

/** True while the keyboard is up or still sliding away after it set off. */
export function keyboardSettling(): boolean {
  if (metrics.covering || metrics.keyboardInset > 0) return true;
  return keyboardDismissedAt > 0 && now() - keyboardDismissedAt < keyboardMotion().duration;
}

/**
 * Take the keyboard down and run `open` once it is gone: the full-height
 * layers (the phone Navigator) must not slide in over a keyboard that is
 * leaving, because the frame they fill and the Chat under their glass both
 * change size while it goes. Waits for the keyboard state to read closed AND
 * for the keyboard's own slide to have run out (a native shell reports a
 * closing keyboard as it sets off), then two frames for layout; never longer
 * than KEYBOARD_CLOSE_MAX_MS. With no keyboard up, `open` runs at once,
 * synchronously. Returns a cancel that drops a pending `open`.
 */
export function afterKeyboardClosed(open: () => void): () => void {
  releaseKeyboard();
  if (!keyboardSettling()) {
    open();
    return () => {};
  }
  let settled = false;
  let cancelled = false;
  let slideTimer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    settled = true;
    unsubscribe();
    clearTimeout(capTimer);
    if (slideTimer) clearTimeout(slideTimer);
  };
  const finish = () => {
    if (settled) return;
    stop();
    requestFrame(() => requestFrame(() => {
      if (!cancelled) open();
    }));
  };
  const check = () => {
    if (settled || metrics.covering || metrics.keyboardInset > 0) return;
    const remaining = keyboardDismissedAt + keyboardMotion().duration - now();
    if (remaining <= 0) {
      finish();
      return;
    }
    if (slideTimer === null) slideTimer = setTimeout(() => { slideTimer = null; check(); }, remaining);
  };
  const capTimer = setTimeout(finish, KEYBOARD_CLOSE_MAX_MS);
  const unsubscribe = subscribeViewport(check);
  check();
  return () => {
    cancelled = true;
    if (!settled) stop();
  };
}
