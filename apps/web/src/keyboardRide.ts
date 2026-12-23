// Riding the software keyboard on the compositor.
//
// The phone composer is docked at the bottom of the measured app frame, so a
// keyboard that slides up has to carry it. Easing the frame itself (the html,
// body and #root heights) re-laid the whole app on the main thread every
// frame, and in this app any style change on <html> or <body> restyles every
// element (they hold the theme's ~260 custom properties): a ~270 ms stall
// (Chromium, 1× CPU) exactly when the keyboard set off, and another when it
// landed. The keyboard never stalls, so the composer fell behind it, then
// jumped to catch up — the stutter people saw.
//
// Instead the docks and, while the reader follows the tail, the transcript
// move by `transform` alone: animations the compositor (Core Animation on
// iOS) runs without the main thread, on the keyboard's own curve. The
// transcript column's lower edge always rides with its dock, so the column
// never reaches under the composer; a transcript that keeps its place (the
// reader is away from the tail) is held there by its own children riding the
// other way. A dock that slid over a still column relied on the two layers'
// paint order, and iOS WebKit painted the transcript over the composer. The
// layout changes only where nothing is moving (mobileViewport.ts):
// - a keyboard that covers more (it opens, or grows) is ridden first, and the
//   layout is committed once it has landed;
// - a keyboard that covers less (it closes, or shrinks) is committed at once,
//   and the riders glide down from where they were (FLIP).
// Every commit measures where the riders really are and glides any residual
// away, so a prediction that was off never shows as a jump. In the native app
// the frame is usually the WebView's own dynamic viewport, which its resize
// moves before any script runs: holdRidesAcrossFrame() takes that move out of
// the rides (the docks', their columns' and the columns' children's), so the
// same rides hold across it.
import { keyboardRidersLanded, landKeyboardRiders } from "./keyboardMotion.ts";
import { keyboardMotion } from "./motionPresence.ts";
import { timelineForecast } from "./timelineForecast.ts";

/** Id of the transform animations this module runs (keyboardMotion.ts leaves them alone). */
const KEYBOARD_RIDE_TRANSFORM_ID = "keyboard-ride-transform";

/** Bottom docks that carry a composer: the conversation dock and the new-chat hero dock. */
const DOCKS = ".conversation-composer-dock, .stage-new .hero-dock";
/** The transcript column of the conversation a dock belongs to, and its scroller. */
const CONTENT = ".timeline-wrap";
const SCROLLER = ".timeline";
/** The new-chat screen's body above a hero dock. An open keyboard re-places
 *  its content column (the empty state yields, styles.css), so the body
 *  glides it there with the dock; it jumped on the keyboard's first frame.
 *  The body rides, not the column: it scrolls, and would clip a column
 *  carried past its edge. */
const HERO = ".stage-new .hero > .hero-body";
/** Keyframes sampled from the keyboard's curve: linear segments are what every
 *  compositor (Core Animation included) can run without the main thread. */
const SAMPLES = 32;
const TAIL_EPSILON = 2;
const MIN_OFFSET = 0.5;
/** A residual left by a commit glides away on a short, settling curve. */
const RESIDUAL_MS = 180;

type Role = "dock" | "content" | "hero";

interface RiderState {
  el: HTMLElement;
  role: Role;
  /** The edge the ride keeps in place: a dock's composer card bottom (the
   *  dock's own height changes with the keyboard state — rows hide, the
   *  home-indicator clearance hands over — while the card is what the eye
   *  follows), the transcript's top, the hero column's top. Visual: layout +
   *  ride offset. */
  edge: number;
  /** The content rider's scroll offset when captured. */
  scrollTop: number;
}

/** The element whose lower edge a dock rides by. */
function dockAnchor(dock: HTMLElement): HTMLElement {
  return dock.querySelector<HTMLElement>(".composer-card") ?? dock;
}

export interface RideSnapshot {
  riders: RiderState[];
  /** The transcript followed its tail when captured. */
  following: boolean;
  /** Scroller geometry when captured, for the content rider's target. */
  scrollHeight: number;
  clientHeight: number;
}

interface RideTarget {
  /** Where the docks must end up relative to the layout now in place: the
   *  part of the keyboard move the layout does not reflect yet (negative = up). */
  dockOffset: number;
  /** A fresh move on the keyboard's curve, a short residual glide, or no
   *  move at all: `hold` keeps every rider where the snapshot saw it over a
   *  layout that has moved under it (a native WebView grown back under a
   *  keyboard that is still up, mobileViewport.ts), until the next ride. */
  mode: "keyboard" | "residual" | "hold";
  /** How far the keyboard has already travelled, read the moment the ride
   *  is placed: work done in between would otherwise leave it behind. */
  elapsedMs?: () => number;
  /** The layout change this ride follows restyled the whole app. Its cost is
   *  paid inside this task (the ride reads the new layout synchronously), so
   *  the glide starts on the next frame, after the stall, and is never
   *  advanced into it: an animation timed from before the stall would land at
   *  its end in one step. */
  afterCommit?: boolean;
  /** The ride waits at its start until releaseHeldRide(), then sets off from
   *  there. A native WebView growing back under a dynamic frame shows only
   *  what the page last committed at the keyboard's size until it commits at
   *  the grown one: a dock gliding down at once rode out of that frame, and
   *  the composer vanished until the commit. Released, it runs the keyboard's
   *  curve in the time the keyboard has left. */
  held?: boolean;
  /** When the keyboard set off on the timeline's clock: read with the first
   *  rider placed and shared by the rest. Read again for each, a dock and
   *  its transcript started a millisecond apart, and at the keyboard's speed
   *  the rows slid a pixel or two against the composer. */
  startTime?: number;
}

const animations = new Map<HTMLElement, Animation>();
/** The transcript columns the last ride placed, for holdRidesAcrossFrame(). */
let contentRides: ContentRide[] = [];
let residualObserver: { observer: ResizeObserver; done: () => void } | null = null;

/** Riders become compositor layers ahead of the ride: an element promoted
 *  only when its animation starts has to be painted and rasterised first, so
 *  the compositor may show the ride a frame or more late. Primed when a
 *  dock's editor is touched or focused, released once no keyboard ride can
 *  follow (not while the editor holds focus). */
export const KEYBOARD_RIDER_ATTRIBUTE = "data-keyboard-rider";
const RELEASE_AFTER_MS = 1500;
const primed = new Set<HTMLElement>();
let releaseTimer: ReturnType<typeof setTimeout> | null = null;

function prime(el: HTMLElement): void {
  if (!el.hasAttribute(KEYBOARD_RIDER_ATTRIBUTE)) el.setAttribute(KEYBOARD_RIDER_ATTRIBUTE, "");
  primed.add(el);
  scheduleRelease();
}

function scheduleRelease(): void {
  if (releaseTimer) clearTimeout(releaseTimer);
  releaseTimer = setTimeout(releaseRiders, RELEASE_AFTER_MS);
}

function releaseRiders(): void {
  releaseTimer = null;
  const active = typeof document === "undefined" ? null : document.activeElement;
  const held = [...primed].some((el) => el.isConnected && active && el.contains(active));
  if (keyboardRideActive() || held) {
    scheduleRelease();
    return;
  }
  for (const el of primed) el.removeAttribute(KEYBOARD_RIDER_ATTRIBUTE);
  primed.clear();
}

/** A touch or focus on a dock's composer: its keyboard is about to open. */
export function primeKeyboardRide(target: EventTarget | null): void {
  const dock = (target as Element | null)?.closest?.<HTMLElement>(DOCKS);
  if (!dock || !visible(dock)) return;
  prime(dock);
  const content = contentFor(dock);
  if (!content) return;
  prime(content);
  // The column and its children ride together (one of them may only hold the
  // transcript in place): primed apart, one would start a frame after the other.
  for (const child of innerOf(content)) prime(child);
}

function visible(el: HTMLElement): boolean {
  return el.isConnected && el.getClientRects().length > 0;
}

function docks(): HTMLElement[] {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return [];
  return Array.from(document.querySelectorAll<HTMLElement>(DOCKS)).filter(visible);
}

function contentFor(dock: HTMLElement): HTMLElement | null {
  if (!dock.classList.contains("conversation-composer-dock")) return null;
  const column = dock.parentElement;
  const content = column ? Array.from(column.children).find((child) => child.matches(CONTENT)) as HTMLElement | undefined : undefined;
  return content && visible(content) ? content : null;
}

function heroFor(dock: HTMLElement): HTMLElement | null {
  if (!dock.classList.contains("hero-dock")) return null;
  const hero = dock.parentElement?.querySelector<HTMLElement>(":scope > .hero-body");
  return hero && visible(hero) ? hero : null;
}

/** The hero body's top edge as the eye sees it: its content column's. */
function heroTop(hero: HTMLElement): number {
  return (hero.querySelector(":scope > .hero-stage") ?? hero).getBoundingClientRect().top;
}

/** How much of a move of the frame's lower edge moves the hero content: none
 *  while its body holds it at the top (an open keyboard), half while the body
 *  centres it, all of it at the bottom. */
function heroShare(hero: HTMLElement): number {
  const justify = getComputedStyle(hero).justifyContent;
  if (/\bcenter$/.test(justify)) return 0.5;
  if (/\b(flex-)?end$/.test(justify)) return 1;
  return 0;
}

function scrollerOf(content: HTMLElement): HTMLElement | null {
  return content.querySelector<HTMLElement>(SCROLLER);
}

/** What the transcript column holds (the transcript, an import notice). They
 *  ride the difference between the transcript's move and the column's. */
function innerOf(content: HTMLElement): HTMLElement[] {
  return Array.from(content.children) as HTMLElement[];
}

/** The transcript's visual top: the column's ride plus its children's. */
function contentEdge(content: HTMLElement): number {
  const inner = innerOf(content)[0];
  return content.getBoundingClientRect().top + (inner ? currentOffset(inner) : 0);
}

/** The docks that would ride: the text entry the keyboard serves sits in one. */
export function focusRidesKeyboard(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement as HTMLElement | null;
  if (!active?.closest) return false;
  const dock = active.closest<HTMLElement>(DOCKS);
  return !!dock && visible(dock) && typeof dock.animate === "function";
}

/**
 * What a keyboard that leaves is about to move, or is already moving: every
 * dock on show (a dock hangs from the frame's lower edge whichever field the
 * keyboard serves), a new-chat hero's body, and a transcript that is riding
 * or will (timelineForecast.ts): a prompt held at the top, a short answer and
 * a reader up in the history all keep their place. Not read from focus: a tap
 * on a button has already taken it from the editor everywhere but on iOS.
 */
export function keyboardRideMovers(inset: number): HTMLElement[] {
  const movers: HTMLElement[] = [];
  for (const dock of docks()) {
    movers.push(dock);
    const hero = heroFor(dock);
    if (hero) movers.push(hero);
    const content = contentFor(dock);
    const scroller = content ? scrollerOf(content) : null;
    if (!content || !scroller) continue;
    const riding = animations.has(content) || innerOf(content).some((child) => animations.has(child));
    if (riding || (inset > 0 && scroller.scrollTop > scrollAfter(scroller, inset) + TAIL_EPSILON)) movers.push(content);
  }
  return movers;
}

/**
 * Land every ride now and, for `forMs`, every ride placed later: each rider
 * jumps to where its ride ends (keyboardDip.ts hides them first). The rides
 * keep their bookkeeping, so a WebView that grows back under them and the
 * commit that follows still find them.
 */
export function landKeyboardRide(forMs: number): void {
  landKeyboardRiders(forMs);
  for (const animation of [...animations.values()]) {
    try {
      animation.finish();
    } catch {
      // Nothing to land.
    }
  }
}

/** True while any rider still has a ride (or residual glide) running. */
function keyboardRideActive(): boolean {
  for (const animation of animations.values()) if (animation.playState === "running" || animation.playState === "paused") return true;
  return false;
}

/** The rides placed with `held` wait at their start. */
let heldRide = false;
/** When the keyboard those rides wait for set off (performance.now()). */
let heldSince = 0;
/** A released ride takes at least this long, however late its release. */
const MIN_RELEASED_MS = 180;

/**
 * Set the held rides off from their start, all on one clock. The keyboard
 * went on while they waited, so they run its curve in the time it has left
 * and land with it: the same motion, a little quicker. Set off on the whole
 * curve they trailed the keyboard to the end and landed late by the wait
 * (a fifth of the slide in the app).
 */
export function releaseHeldRide(): void {
  if (!heldRide) return;
  heldRide = false;
  const waited = Math.max(0, performance.now() - heldSince);
  // The frame being produced, so the rides show their start on it.
  const frame = typeof document === "undefined" ? null : document.timeline?.currentTime;
  const start = typeof frame === "number" ? frame : performance.now();
  for (const animation of animations.values()) {
    if (animation.playState !== "paused") continue;
    const duration = animation.effect?.getTiming().duration;
    let from = typeof animation.currentTime === "number" ? animation.currentTime : 0;
    if (typeof duration === "number" && duration > 0 && waited > 0) {
      const left = Math.max(Math.min(duration, MIN_RELEASED_MS), duration - waited);
      animation.effect!.updateTiming({ duration: left });
      // It waits at its start; wherever it waits, it goes on from there.
      from = (from / duration) * left;
    }
    try {
      // One clock for the dock, its column and the column's children: a ride
      // that began a frame after another sheared the rows against it.
      animation.startTime = start - from;
    } catch {
      animation.play();
    }
  }
}

/** The height the scroller's content really takes. `scrollHeight` is never
 *  less than the scroller's own height, so a transcript shorter than its view
 *  (a new chat with a person, three messages) read as one that fills it: the
 *  ride then carried it up by the whole keyboard, off the top of the screen,
 *  although its rows keep their place when the frame shrinks under them. A
 *  scroller that does not overflow is measured by its last child (the rows
 *  sit in normal flow from the top) and the trailing runway after it. */
function contentExtent(scroller: HTMLElement): number {
  const { scrollHeight, clientHeight } = scroller;
  if (scrollHeight - clientHeight > TAIL_EPSILON) return scrollHeight;
  const last = scroller.lastElementChild;
  if (!last) return scrollHeight;
  const runway = scroller.ownerDocument.defaultView?.getComputedStyle?.(scroller, "::after");
  const trailing = runway ? (Number.parseFloat(runway.height) || 0) + (Number.parseFloat(runway.marginTop) || 0) : 0;
  const extent = last.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top
    + scroller.scrollTop + Math.max(0, trailing);
  return Number.isFinite(extent) ? Math.max(0, Math.min(scrollHeight, extent)) : scrollHeight;
}

/** Where every rider is right now, before the layout under it changes. */
export function captureRide(): RideSnapshot | null {
  const riders: RiderState[] = [];
  let following = false;
  let scrollHeight = 0;
  let clientHeight = 0;
  for (const dock of docks()) {
    riders.push({ el: dock, role: "dock", edge: dockAnchor(dock).getBoundingClientRect().bottom, scrollTop: 0 });
    const hero = heroFor(dock);
    if (hero) riders.push({ el: hero, role: "hero", edge: heroTop(hero), scrollTop: 0 });
    const content = contentFor(dock);
    const scroller = content ? scrollerOf(content) : null;
    if (content && scroller) {
      clientHeight = scroller.clientHeight;
      following = scroller.scrollHeight - clientHeight - scroller.scrollTop <= TAIL_EPSILON;
      scrollHeight = contentExtent(scroller);
      riders.push({ el: content, role: "content", edge: contentEdge(content), scrollTop: scroller.scrollTop });
    }
  }
  return riders.length ? { riders, following, scrollHeight, clientHeight } : null;
}

/** The scroll a transcript will have once its scrollport has grown by `inset`:
 *  its own word for it, or the browser's clamp for a scroller that has none. */
function scrollAfter(scroller: HTMLElement, inset: number): number {
  return timelineForecast(scroller, inset)
    ?? Math.min(scroller.scrollTop, Math.max(0, scroller.scrollHeight - scroller.clientHeight - inset));
}

/** How far the transcript will move when the layout under it shrinks by
 *  `-dockOffset`, so it can ride glued to the composer, or not at all. A
 *  layout still to grow by `dockOffset` (a native WebView growing back under a
 *  dynamic frame) lets it ride down with the composer the same way. */
function contentOffset(snapshot: RideSnapshot, content: RiderState, dockOffset: number): number {
  if (dockOffset === 0) return 0;
  const scroller = scrollerOf(content.el);
  const forecast = scroller ? timelineForecast(scroller, dockOffset) : null;
  if (scroller && forecast !== null) return scroller.scrollTop - forecast;
  if (dockOffset > 0) {
    const scrollMax = Math.max(0, snapshot.scrollHeight - snapshot.clientHeight - dockOffset);
    return Math.max(0, Math.min(dockOffset, content.scrollTop - scrollMax));
  }
  if (!snapshot.following) return 0;
  const shrink = -dockOffset;
  const travel = snapshot.scrollHeight - (snapshot.clientHeight - shrink) - content.scrollTop;
  return -Math.max(0, Math.min(shrink, travel));
}

type Curve = (t: number) => number;

function cubicBezier(x1: number, y1: number, x2: number, y2: number): Curve {
  const sample = (a: number, b: number, t: number) => ((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t * t + 3 * a * t;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0;
    let hi = 1;
    let t = x;
    for (let i = 0; i < 24; i += 1) {
      const value = sample(x1, x2, t);
      if (Math.abs(value - x) < 1e-5) break;
      if (value < x) lo = t; else hi = t;
      t = (lo + hi) / 2;
    }
    return sample(y1, y2, t);
  };
}

/** The keyboard's easing as a function: the token's cubic-bezier, or the
 *  evenly spaced `linear()` stops keyboardMotion.ts samples from a spring. */
export function keyboardCurve(easing: string): Curve {
  const bezier = /^cubic-bezier\(([^)]+)\)$/.exec(easing.trim());
  if (bezier) {
    const values = bezier[1]!.split(",").map((part) => Number(part.trim()));
    if (values.length === 4 && values.every(Number.isFinite)) return cubicBezier(values[0]!, values[1]!, values[2]!, values[3]!);
  }
  const linear = /^linear\(([^)]+)\)$/.exec(easing.trim());
  if (linear) {
    const stops = linear[1]!.split(",").map((part) => Number(part.trim()));
    if (stops.length >= 2 && stops.every(Number.isFinite)) {
      return (x) => {
        if (x <= 0) return stops[0]!;
        if (x >= 1) return stops[stops.length - 1]!;
        const position = x * (stops.length - 1);
        const index = Math.floor(position);
        const fraction = position - index;
        return stops[index]! + (stops[index + 1]! - stops[index]!) * fraction;
      };
    }
  }
  if (easing.trim() === "ease-out") return cubicBezier(0, 0, 0.58, 1);
  return cubicBezier(0.38, 0.7, 0.125, 1);
}

function translate(y: number): string {
  return `translate3d(0, ${Math.round(y * 100) / 100}px, 0)`;
}

function keyframes(from: number, to: number, curve: Curve): Keyframe[] {
  const frames: Keyframe[] = [];
  for (let i = 0; i <= SAMPLES; i += 1) {
    const progress = curve(i / SAMPLES);
    const y = from + (to - from) * progress;
    frames.push({ offset: i / SAMPLES, transform: translate(y) });
  }
  return frames;
}

/** The vertical offset of one of this module's keyframes. */
function keyframeOffset(frame: ComputedKeyframe): number {
  return Number(/translate3d\(0px?,\s*(-?[\d.]+)px/.exec(String(frame.transform))?.[1] ?? NaN);
}

/** The rider's current ride offset (0 when it is not riding). A finished ride
 *  still in the map holds its end (fill): the column's children hold the
 *  rows of a reader away from the tail that way until the landing, whose
 *  commit read them as unmoved and jumped them by the keyboard's height. */
function currentOffset(el: HTMLElement): number {
  const animation = animations.get(el);
  if (!animation || animation.playState === "idle") return 0;
  const matrix = getComputedStyle(el).transform;
  if (!matrix || matrix === "none") return 0;
  const values = /matrix(3d)?\(([^)]+)\)/.exec(matrix)?.[2]?.split(",").map(Number) ?? [];
  const y = matrix.startsWith("matrix3d") ? values[13] : values[5];
  return Number.isFinite(y) ? y! : 0;
}

function stop(el: HTMLElement): void {
  const animation = animations.get(el);
  animations.delete(el);
  animation?.cancel();
}

/** Drop every ride at once (reduced motion, teardown, tests). */
export function cancelKeyboardRide(): void {
  for (const el of [...animations.keys()]) stop(el);
  contentRides = [];
  heldRide = false;
  residualObserver?.done();
  if (releaseTimer) clearTimeout(releaseTimer);
  releaseTimer = null;
  for (const el of primed) el.removeAttribute(KEYBOARD_RIDER_ATTRIBUTE);
  primed.clear();
}

function play(el: HTMLElement, from: number, to: number, target: RideTarget): void {
  stop(el);
  if (Math.abs(from) < MIN_OFFSET && Math.abs(to) < MIN_OFFSET) return;
  const motion = keyboardMotion();
  const residual = target.mode === "residual";
  const duration = residual ? Math.min(RESIDUAL_MS, Math.max(motion.duration, 1)) : motion.duration;
  if (duration <= 0 || typeof el.animate !== "function") return;
  // Not the hero body: primed, it stays a layer while the editor holds focus,
  // and `will-change: transform` would make it the containing block of the
  // fixed panels inside it (the phone's Add widget sheet). Its ride starts
  // from where it is, so a late first frame shows nothing.
  if (!el.matches(HERO)) prime(el);
  const curve = residual ? keyboardCurve("ease-out") : keyboardCurve(motion.easing);
  // The ride holds its end until the next commit replaces it (fill), and is
  // cancelled the moment the layout reflects where it ended. It holds its
  // start too: a ride whose start time is a moment ahead of the frame being
  // produced showed the rider at its layout place for that frame (a closing
  // composer flashed at the bottom of the screen, behind the keyboard).
  const animation = el.animate(keyframes(from, to, curve), {
    duration,
    fill: "both",
    easing: "linear",
    id: KEYBOARD_RIDE_TRANSFORM_ID,
  });
  const elapsed = residual ? 0 : Math.max(0, Math.min(target.elapsedMs?.() ?? 0, duration));
  if (target.held) animation.pause();
  else if (!target.afterCommit && elapsed > 0) {
    target.startTime ??= performance.now() - elapsed;
    alignWithKeyboard(animation, target.startTime);
  }
  animations.set(el, animation);
  if (Math.abs(to) < MIN_OFFSET) releaseOnFinish(el, animation);
  // Landed (keyboardDip.ts): the rider is not on show and goes straight to
  // where this ride ends, holding what the layout does not reflect yet.
  if (keyboardRidersLanded()) animation.finish();
}

/** A ride that ends with no offset left has nothing to hold. */
function releaseOnFinish(el: HTMLElement, animation: Animation): void {
  animation.addEventListener("finish", () => {
    if (animations.get(el) !== animation) return;
    animations.delete(el);
    animation.cancel();
  });
}

/**
 * The frame the docks sit on moved by `delta` px (positive = down) under
 * their rides, with no commit to capture them first: a native WebView resized
 * under a dynamic-viewport frame (mobileViewport.ts). Each ride is moved the
 * other way on its own clock, so every rider stays where it is on screen and
 * goes on toward where it was heading. A dock hangs from the frame's lower
 * edge, and so does its transcript column's lower edge (it rides with the
 * dock); the column's top does not move, so its children ride the column's
 * shift back, less whatever the resize clamped out of the transcript's scroll
 * offset (a column that grows at its tail pulls the rows down).
 */
export function holdRidesAcrossFrame(delta: number): void {
  if (!Number.isFinite(delta) || Math.abs(delta) < MIN_OFFSET) return;
  for (const el of [...animations.keys()]) {
    if (el.matches(DOCKS)) shiftRide(el, -delta);
    else if (el.matches(HERO)) shiftRide(el, -delta * heroShare(el));
  }
  for (const ride of contentRides) {
    const column = ride.rider.el;
    const clock = animations.get(column) ?? innerOf(column).map((child) => animations.get(child)).find(Boolean);
    if (!column.isConnected || !clock) continue;
    const scroller = scrollerOf(column);
    const scrolled = scroller ? scroller.scrollTop - ride.scrollTop : 0;
    ride.scrollTop += scrolled;
    ride.column = { from: ride.column.from - delta, to: ride.column.to - delta };
    ride.content = { from: ride.content.from + scrolled, to: ride.content.to + scrolled };
    shiftRide(column, -delta, clock);
    for (const child of innerOf(column)) shiftRide(child, delta + scrolled, clock);
  }
}

/** Move a ride's whole track by `by` px on its own clock. A rider with no
 *  ride gets one that holds `by` on `clock`'s timing. */
function shiftRide(el: HTMLElement, by: number, clock?: Animation): void {
  if (Math.abs(by) < MIN_OFFSET) return;
  const animation = animations.get(el);
  if (!animation) {
    const duration = clock?.effect?.getTiming().duration;
    if (!clock || typeof duration !== "number" || typeof el.animate !== "function") return;
    if (!el.matches(HERO)) prime(el);
    const held = el.animate([{ transform: translate(by) }, { transform: translate(by) }], {
      duration,
      fill: "both",
      easing: "linear",
      id: KEYBOARD_RIDE_TRANSFORM_ID,
    });
    if (clock.playState === "paused") held.pause();
    else if (typeof clock.startTime === "number") held.startTime = clock.startTime;
    animations.set(el, held);
    if (keyboardRidersLanded()) held.finish();
    return;
  }
  const effect = animation.effect as KeyframeEffect | null;
  const frames = effect?.getKeyframes?.();
  if (!effect || !frames?.length) return;
  const offsets = frames.map(keyframeOffset);
  if (!offsets.every(Number.isFinite)) return;
  effect.setKeyframes(frames.map((frame, index) => ({ offset: frame.computedOffset, transform: translate(offsets[index]! + by) })));
  if (Math.abs(offsets[offsets.length - 1]! + by) >= MIN_OFFSET) return;
  if (animation.playState === "finished") stop(el);
  else releaseOnFinish(el, animation);
}

/**
 * Start (or re-aim) the ride after the layout under the riders has changed:
 * each rider glides from where `snapshot` saw it to `target.dockOffset`
 * (docks) or to where the transcript's tail will be (content). The layout
 * change must already be applied; this reads it.
 */
export function rideKeyboard(snapshot: RideSnapshot | null, target: RideTarget): void {
  if (!snapshot) return;
  heldRide = target.held === true;
  if (heldRide) heldSince = performance.now() - Math.max(0, target.elapsedMs?.() ?? 0);
  residualObserver?.done();
  const contents: ContentRide[] = [];
  // The move of the dock a transcript column belongs to (captureRide lists
  // each column right after its dock).
  let column: Move = { from: 0, to: 0 };
  for (const rider of snapshot.riders) {
    if (rider.role === "dock") column = { from: 0, to: 0 };
    if (!rider.el.isConnected) {
      animations.delete(rider.el);
      continue;
    }
    // Read the new layout without the old ride: its offset is in `top`.
    stop(rider.el);
    const hold = target.mode === "hold";
    if (rider.role === "dock") {
      const layoutEdge = dockAnchor(rider.el).getBoundingClientRect().bottom;
      const from = rider.edge - layoutEdge;
      column = { from, to: hold ? from : target.dockOffset };
      play(rider.el, column.from, column.to, target);
    } else if (rider.role === "hero") {
      // From where it was to its new place, less the part of the frame's
      // move still to come (a dynamic frame grows back after the keyboard).
      const from = rider.edge - heroTop(rider.el);
      play(rider.el, from, hold ? from : target.dockOffset * heroShare(rider.el), target);
    } else {
      for (const child of innerOf(rider.el)) stop(child);
      const from = contentFrom(rider);
      const ride: ContentRide = {
        rider,
        column,
        content: { from, to: hold ? from : contentOffset(snapshot, rider, target.dockOffset) },
        scrollTop: scrollerOf(rider.el)?.scrollTop ?? 0,
      };
      contents.push(ride);
      startContent(ride, target);
    }
  }
  contentRides = contents;
  // Timeline's own follow re-scrolls the transcript after layout, in its
  // ResizeObserver; read the settled scroll offset after it and re-aim.
  if (contents.length && typeof ResizeObserver === "function") watchContent(contents, target);
}

interface Move { from: number; to: number }

interface ContentRide {
  rider: RiderState;
  /** The dock's move: the column's lower edge stays on the dock's top. */
  column: Move;
  /** The transcript's move; the column's children ride what the column does not. */
  content: Move;
  /** The scroll offset of the layout `content` was placed on. */
  scrollTop: number;
}

function contentFrom(rider: RiderState): number {
  const scroller = scrollerOf(rider.el);
  const layoutTop = rider.el.getBoundingClientRect().top - currentOffset(rider.el);
  const scrolled = scroller ? scroller.scrollTop - rider.scrollTop : 0;
  return rider.edge - layoutTop + scrolled;
}

function startContent({ rider, column, content }: ContentRide, target: RideTarget): void {
  play(rider.el, column.from, column.to, target);
  playInner(rider.el, content, column, target);
}

/** The column's children: the transcript's move less the column's, on the
 *  same curve and clock, so a transcript that keeps its place stays still
 *  while the column's lower edge rides up and down with the composer. */
function playInner(column: HTMLElement, content: Move, columnMove: Move, target: RideTarget, startTime?: CSSNumberish | null): void {
  const clock = typeof startTime === "number" ? startTime : animations.get(column)?.startTime;
  for (const child of innerOf(column)) {
    play(child, content.from - columnMove.from, content.to - columnMove.to, target);
    const ride = animations.get(child);
    if (ride && typeof clock === "number") ride.startTime = clock;
  }
}

function watchContent(contents: ContentRide[], target: RideTarget): void {
  let finished = false;
  const observer = new ResizeObserver(() => {
    if (finished) return;
    for (const ride of contents) {
      const { rider, column, content } = ride;
      if (!rider.el.isConnected) continue;
      const from = contentFrom(rider);
      // Re-aim only when Timeline's follow moved the transcript under it.
      if (Math.abs(from - content.from) < MIN_OFFSET) continue;
      ride.content = { from, to: target.mode === "hold" ? from : content.to };
      ride.scrollTop = scrollerOf(rider.el)?.scrollTop ?? ride.scrollTop;
      // The re-aimed ride keeps the clock the first one was set on; the
      // column keeps riding with its dock.
      const inner = innerOf(rider.el)[0];
      const startTime = animations.get(rider.el)?.startTime ?? (inner ? animations.get(inner)?.startTime : null);
      playInner(rider.el, ride.content, column, target, startTime);
    }
    done();
  });
  const done = () => {
    if (finished) return;
    finished = true;
    observer.disconnect();
    if (residualObserver?.observer === observer) residualObserver = null;
  };
  residualObserver = { observer, done };
  for (const { rider } of contents) {
    const scroller = scrollerOf(rider.el);
    if (scroller) observer.observe(scroller);
  }
  // Nothing resized: nothing re-scrolled either.
  nextFrame(() => nextFrame(done));
}

/** Put the ride where the keyboard is, on every frame from now on. A
 *  `currentTime` set inside a task is measured against the last frame's
 *  timeline time, so a new animation would show the keyboard's position of a
 *  frame or two ago; a start time on the clock the timeline runs on
 *  (`performance.now()`) does not. */
function alignWithKeyboard(animation: Animation, startTime: number): void {
  try {
    animation.startTime = startTime;
  } catch {
    animation.currentTime = Math.max(0, performance.now() - startTime);
  }
}

function nextFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => callback());
  else setTimeout(callback, 16);
}

/** Re-time running keyboard rides to a newly reported keyboard curve, and
 *  catch them up with how far the keyboard has travelled (read per ride). */
export function retimeKeyboardRide(elapsedMs: () => number): void {
  // A landed ride is at its end; a longer curve would set it moving again.
  if (keyboardRidersLanded()) return;
  // One clock for every ride caught up.
  let retimed: number | undefined;
  for (const [el, animation] of [...animations]) {
    const effect = animation.effect as KeyframeEffect | null;
    const frames = effect?.getKeyframes?.();
    if (!effect || !frames || frames.length < 2) continue;
    const from = keyframeOffset(frames[0]!);
    const to = keyframeOffset(frames[frames.length - 1]!);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    const motion = keyboardMotion();
    if (motion.duration <= 0) continue;
    // Only full keyboard rides follow the keyboard's curve; residual glides keep theirs.
    if ((effect.getTiming().duration as number) <= RESIDUAL_MS && motion.duration > RESIDUAL_MS) continue;
    effect.setKeyframes(keyframes(from, to, keyboardCurve(motion.easing)));
    effect.updateTiming({ duration: motion.duration });
    const current = typeof animation.currentTime === "number" ? animation.currentTime : 0;
    const elapsed = elapsedMs();
    // A held ride sets off from its start when released; the report says
    // when the keyboard it waits for really set off.
    if (heldRide) {
      if (elapsed > 0) heldSince = performance.now() - elapsed;
    } else if (elapsed > current) {
      retimed ??= performance.now() - Math.min(elapsed, motion.duration);
      alignWithKeyboard(animation, retimed);
    }
    animations.set(el, animation);
  }
}
