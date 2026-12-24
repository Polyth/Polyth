import { TIMELINE_ENTRANCE_ANIMATION_ID } from "./timelineMotionClaims.ts";

/**
 * How transcript rows travel.
 *
 * Timeline.tsx writes the canonical scroll first. Every row that write moved
 * is then translated back to the pixels the reader saw it at and glides from
 * there (FLIP). No synthetic smooth scroll runs against the reader's own, and
 * the glide is a compositor animation: a main thread busy with a streaming
 * answer's Markdown cannot make it stutter.
 *
 * One critically damped spring carries every row: a line of an answer, a tool
 * row, a sent prompt and the transcript above it. Lines arrive while the last
 * one still settles, so the next glide takes over the place and the speed the
 * rows have at that moment. A stream then reads as one even rise, not as a
 * step per line, and a critically damped spring never overshoots.
 */

/** Top-level transcript rows. An open question is a trailing card, like a
 *  pending approval: it hangs below the last row and leaves with its answer. */
export const TIMELINE_LIFT_ROW_SELECTOR =
  ".msg:not(.question-open), .activity-group, .execution-row, .task-activity, .github-conflict-card, .pkg-harnesses-switch-marker";

/** Children of the scroller that take no part in a glide: the held blank and
 *  the text only a screen reader gets. */
const NO_TRAVEL_SELECTOR = ".timeline-extent-floor, .sr-only, [hidden]";

/** Less than this is layout rounding, not movement. */
export const TIMELINE_LIFT_MIN_PX = 1;

export const TIMELINE_SETTLE_EASE = "cubic-bezier(0.2, 0.8, 0.3, 1)";

/** The spring's response: most of the way in about this long. */
const SPRING_RESPONSE_MS = 500;
const SPRING_OMEGA = (2 * Math.PI) / SPRING_RESPONSE_MS;
/** A row this close to its place has arrived. */
const SPRING_REST_PX = 0.25;
/** Keyframe times and the longest glide, in time constants (80 ms each):
 *  dense where the spring turns, sparse along its tail. */
const SPRING_KNOTS = [0, 0.4, 0.8, 1.3, 1.9, 2.6, 3.5, 4.6, 6, 8, 11];
const SPRING_SPAN_MAX = 15;

/** A row released `from` px off its place, already moving at `speed` px/ms. */
interface Glide {
  from: number;
  speed: number;
}

/** A glide of this timeline still under way. */
interface ActiveLift {
  element: HTMLElement;
  animation: Animation;
  /** Null for a timed glide and for a row leaving the view for good. */
  glide: Glide | null;
}
const activeLifts = new Map<HTMLElement, ActiveLift>();

/** A timeline carries `data-gliding` while its rows travel: they start below
 *  the line they rest on, and styles.css keeps them out of the composer's
 *  plateless lines for that long. It stays a beat after the last one, so the
 *  lines of a stream do not switch it one by one. */
const GLIDING_ATTRIBUTE = "data-gliding";
const GLIDING_BEAT_MS = 1_500;
const glidingBeats = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

export interface TimelineLiftRow {
  element: HTMLElement;
  /** Row top the reader saw, before the scroll was written. */
  top: number;
  /** The row this one arrived under. While that one still travels, the new
   *  row travels with it. */
  under?: HTMLElement;
}

interface TimelineLiftOptions {
  /** One eased glide of this length instead of the spring, for a step that
   *  something else waits for (a revert's marker and draft). */
  durationMs?: number;
  easing?: string;
  /** WAAPI id of the glide. */
  id?: string;
  /** Rows only rise. One the new layout pushed down lands at once: gliding
   *  there, it would lie over the very text that pushed it. */
  rising?: boolean;
  /** The row fades in from this opacity as it sets off. */
  fadeFrom?: number;
}

const LIFT_FADE_MS = 120;

const round = (value: number): number => Math.round(value * 1000) / 1000;
const translate = (y: number): string => `translate3d(0, ${round(y)}px, 0)`;

/** Motion switches shared with chatMotion: reduced motion, reduced data,
 *  hidden tab and the desktop low-resource profile all disable the lift. */
export function timelineLiftMotionDisabled(): boolean {
  if (typeof document === "undefined") return true;
  if (document.hidden) return true;
  if (document.documentElement.dataset.reduceAnimations === "true") return true;
  if (document.body?.dataset.desktopLowResource === "true") return true;
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Where a glide is `at` ms after its release, and how fast it still goes. */
export function timelineGlideAt(glide: Glide, at: number): { offset: number; speed: number } {
  const lead = glide.speed + SPRING_OMEGA * glide.from;
  const decay = Math.exp(-SPRING_OMEGA * at);
  return {
    offset: (glide.from + lead * at) * decay,
    speed: (glide.speed - SPRING_OMEGA * lead * at) * decay,
  };
}

/** Speed is only ever carried toward the row's place, and never more than the
 *  spring can brake before it: a row turned around mid-way starts afresh. */
function glideFrom(from: number, speed: number): Glide {
  const toward = -Math.sign(from) * speed;
  return { from, speed: -Math.sign(from) * Math.min(Math.max(0, toward), SPRING_OMEGA * Math.abs(from)) };
}

/** A cubic Bézier whose handles sit at a third and two thirds of the time is
 *  a cubic Hermite curve: it leaves and meets each keyframe at the spring's
 *  own speed. A few keyframes then follow the spring without a corner at any
 *  refresh rate, and every compositor (Core Animation included) runs them. */
function segmentEasing(from: { offset: number; speed: number }, to: { offset: number; speed: number }, ms: number): string {
  const travel = to.offset - from.offset;
  if (Math.abs(travel) < 0.01) return "linear";
  const handle = (speed: number) => (speed * ms) / travel / 3;
  return `cubic-bezier(0.3333, ${round(handle(from.speed))}, 0.6667, ${round(1 - handle(to.speed))})`;
}

/** The spring as keyframes that end at `end` px off the row's layout place. */
export function timelineGlideFrames(glide: Glide, end = 0): { frames: Keyframe[]; duration: number } {
  let span = 2;
  while (span < SPRING_SPAN_MAX && Math.abs(timelineGlideAt(glide, span / SPRING_OMEGA).offset) > SPRING_REST_PX) span += 0.25;
  const duration = Math.round(span / SPRING_OMEGA);
  const times = [...SPRING_KNOTS.filter((knot) => knot < span - 0.3).map((knot) => knot / SPRING_OMEGA), duration];
  const points = times.map((at) => at === duration ? { offset: 0, speed: 0 } : timelineGlideAt(glide, at));
  const frames = points.map((point, index): Keyframe => {
    const next = points[index + 1];
    return {
      offset: times[index]! / duration,
      transform: translate(end + point.offset),
      ...(next ? { easing: segmentEasing(point, next, times[index + 1]! - times[index]!) } : {}),
    };
  });
  return { frames, duration };
}

/** The rows a glide can bring into view: everything in flow laid out within
 *  one screen of the scrollport. Rows further away cannot reach it. Layout
 *  offsets decide, so a glide still running never counts; the tops are the
 *  ones on screen. */
export function captureTimelineLiftRows(timeline: HTMLElement): TimelineLiftRow[] {
  const height = timeline.clientHeight;
  const view = timeline.scrollTop;
  const rows: TimelineLiftRow[] = [];
  for (const child of Array.from(timeline.children)) {
    if (!(child instanceof HTMLElement) || child.matches(NO_TRAVEL_SELECTOR)) continue;
    const size = child.offsetHeight;
    const top = child.offsetTop;
    if (size <= 0 || top + size <= view - height || top >= view + 2 * height) continue;
    rows.push({ element: child, top: child.getBoundingClientRect().top });
  }
  return rows;
}

/** A row that entered in the commit it glides in keeps a single transform
 *  owner: the glide carries it from where it was inserted, and its chatMotion
 *  entrance continues as an opacity-only fade. */
function runningEntrance(element: HTMLElement): { animation: Animation; opacity: number; remaining: number } | null {
  if (typeof element.getAnimations !== "function") return null;
  for (const animation of element.getAnimations()) {
    if (animation.id !== TIMELINE_ENTRANCE_ANIMATION_ID || animation.playState !== "running") continue;
    const timing = animation.effect?.getComputedTiming();
    return {
      animation,
      opacity: Number.parseFloat(getComputedStyle(element).opacity),
      remaining: Number(timing?.endTime ?? 0) - Number(timing?.localTime ?? 0),
    };
  }
  return null;
}

function fadeIn(element: HTMLElement, opacity: number, duration: number): void {
  if (!(duration > 0) || !(opacity < 1)) return;
  const fade = element.animate([{ opacity }, { opacity: 1 }], { duration, easing: "linear", fill: "both" });
  void fade.finished.catch(() => undefined).finally(() => {
    if (fade.playState === "finished") fade.cancel();
  });
}

function liftSpeed(lift: ActiveLift | undefined): number {
  if (!lift?.glide || lift.animation.playState !== "running") return 0;
  const at = Number(lift.animation.currentTime ?? 0);
  return Number.isFinite(at) ? timelineGlideAt(lift.glide, Math.max(0, at)).speed : 0;
}

function noteGliding(timeline: HTMLElement | null): void {
  if (!timeline) return;
  clearTimeout(glidingBeats.get(timeline));
  glidingBeats.delete(timeline);
  if (!timeline.hasAttribute(GLIDING_ATTRIBUTE)) timeline.setAttribute(GLIDING_ATTRIBUTE, "");
}

function restGliding(timeline: HTMLElement | null): void {
  if (!timeline || timelineLiftRunning(timeline)) return;
  clearTimeout(glidingBeats.get(timeline));
  glidingBeats.set(timeline, setTimeout(() => {
    glidingBeats.delete(timeline);
    timeline.removeAttribute(GLIDING_ATTRIBUTE);
  }, GLIDING_BEAT_MS));
}

function dropLift(element: HTMLElement): void {
  const lift = activeLifts.get(element);
  if (!lift) return;
  activeLifts.delete(element);
  lift.animation.cancel();
}

function startLift(element: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions, glide: Glide | null, clock: number | null): Animation {
  const animation = element.animate(frames, { ...options, fill: "both" });
  if (clock !== null) animation.startTime = clock;
  const lift: ActiveLift = { element, animation, glide };
  const timeline = element.parentElement;
  activeLifts.set(element, lift);
  noteGliding(timeline);
  void animation.finished.catch(() => undefined).finally(() => {
    // The row may have handed its glide on by now (adoptTimelineLift).
    if (activeLifts.get(lift.element) === lift) {
      activeLifts.delete(lift.element);
      // Release the filled end state so it cannot outrank a later entrance.
      if (animation.playState === "finished") animation.cancel();
    }
    restGliding(timeline);
  });
  return animation;
}

/** Glide rows from where the reader saw them to the layout now in place. A
 *  row already on its way there keeps its glide; one that has to go further
 *  is taken over at its visual position and speed. `onSettled` runs once
 *  every glide started here has finished, been cancelled or been taken over.
 *
 *  Only rows whose path crosses the scrollport move: one that starts and ends
 *  outside it on the same side is never seen travelling, so it lands at once.
 *  Each moving row is its own compositing layer, and touch WebKit flashes
 *  blank or misplaced tiles when many layers appear in the commit that writes
 *  the scroll: fewer layers, fewer flashes. A running transform animation is
 *  composited by itself; no will-change is written, so no layer is forced
 *  before or kept after the glide. */
export function playTimelineLift(
  rows: readonly TimelineLiftRow[],
  onSettled?: () => void,
  options: TimelineLiftOptions = {},
): boolean {
  // Everything is read, then everything is cancelled, then everything is read
  // again: row by row, each cancel would cost one more style flush.
  let takesOver = false;
  const moving = [];
  for (const row of rows) {
    const { element } = row;
    if (!element.isConnected || typeof element.animate !== "function") continue;
    // The scroll is already canonical, so the row's real travel decides, not
    // the caller's delta.
    if (Math.abs(row.top - element.getBoundingClientRect().top) < TIMELINE_LIFT_MIN_PX) continue;
    const carried = activeLifts.get(element) ?? (row.under ? activeLifts.get(row.under) : undefined);
    // One that has not shown a frame yet is simply replaced: the rest of its
    // rows still wait for that frame too.
    if (carried?.glide && !carried.animation.pending) takesOver = true;
    moving.push({ element, top: row.top, speed: liftSpeed(carried), entrance: runningEntrance(element) });
  }
  for (const { element, entrance } of moving) {
    dropLift(element);
    entrance?.animation.cancel();
  }
  // Cancelling removed every residual transform: these are layout positions.
  const placed = moving.map((row) => ({ ...row, rect: row.element.getBoundingClientRect() }));
  // The painted region, not the reading area: on phones the rows under the
  // floating island still show through its fading band.
  const timeline = placed[0]?.element.parentElement;
  const area = timeline ? timeline.getBoundingClientRect() : { top: -Infinity, bottom: Infinity };
  // A glide taken over goes on in this very frame. Started like any new
  // animation it would hold its first frame once more, a stall on every line.
  const now = typeof document === "undefined" ? null : document.timeline?.currentTime;
  const clock = takesOver && typeof now === "number" ? now : null;
  const animations: Animation[] = [];
  for (const { element, top, speed, entrance, rect } of placed) {
    if (entrance) fadeIn(element, entrance.opacity, entrance.remaining);
    const delta = top - rect.top;
    if (Math.abs(delta) < TIMELINE_LIFT_MIN_PX || (options.rising === true && delta < 0)) continue;
    if (Math.max(rect.bottom, top + rect.height) <= area.top || Math.min(rect.top, top) >= area.bottom) continue;
    if (options.fadeFrom !== undefined) fadeIn(element, options.fadeFrom, LIFT_FADE_MS);
    const id = options.id === undefined ? {} : { id: options.id };
    if (options.durationMs !== undefined) {
      animations.push(startLift(element, [{ transform: translate(delta) }, { transform: translate(0) }],
        { duration: options.durationMs, easing: options.easing ?? TIMELINE_SETTLE_EASE, ...id }, null, null));
      continue;
    }
    const glide = glideFrom(delta, speed);
    const { frames, duration } = timelineGlideFrames(glide);
    animations.push(startLift(element, frames, { duration, ...id }, glide, clock));
  }
  if (animations.length === 0) return false;
  void Promise.allSettled(animations.map((animation) => animation.finished))
    .then(() => onSettled?.());
  return true;
}

/** A move further than one screen. Flown in full it would be a blur of rows
 *  crossing the text already in place. Instead what the reader saw leaves by
 *  one screen while the new place comes in right behind it: one calm page of
 *  travel, however long the way. `left` holds the rows captured before the
 *  scroll was written; a positive `span` moves down the transcript. */
export function playTimelineLeap(timeline: HTMLElement, left: readonly TimelineLiftRow[], span: number): void {
  const area = timeline.getBoundingClientRect();
  const height = Math.abs(span);
  const arriving = captureTimelineLiftRows(timeline).map(({ element }) => element);
  const leaving = left.filter(({ element }) => element.isConnected && !arriving.includes(element));
  for (const element of [...arriving, ...leaving.map((row) => row.element)]) dropLift(element);
  const glide = glideFrom(span, 0);
  const come = timelineGlideFrames(glide);
  for (const element of arriving) {
    if (typeof element.animate !== "function") continue;
    const rect = element.getBoundingClientRect();
    if (rect.bottom <= area.top - height || rect.top >= area.bottom + height) continue;
    startLift(element, come.frames, { duration: come.duration }, glide, null);
  }
  for (const { element, top } of leaving) {
    if (typeof element.animate !== "function") continue;
    const rect = element.getBoundingClientRect();
    if (top + rect.height <= area.top || top >= area.bottom) continue;
    const go = timelineGlideFrames(glide, top - rect.top - span);
    startLift(element, go.frames, { duration: go.duration }, null, null);
  }
}

/** The optimistic prompt handed its place to the canonical row: the glide
 *  goes on under the new element, on the same clock. */
export function adoptTimelineLift(from: HTMLElement, to: HTMLElement): boolean {
  const lift = activeLifts.get(from);
  const effect = lift?.animation.effect as KeyframeEffect | null | undefined;
  if (!lift || !effect || lift.animation.playState !== "running") return false;
  activeLifts.delete(from);
  dropLift(to);
  effect.target = to;
  lift.element = to;
  activeLifts.set(to, lift);
  return true;
}

/** True while a lift owns this row's transform. An entrance that starts later
 *  may only fade the row: a second transform would replace the lift and park
 *  the row at its final place while its neighbours are still travelling. */
export function timelineLiftOwns(element: HTMLElement): boolean {
  return activeLifts.has(element);
}

/** True while any lift still moves a row of this timeline, or one of those
 *  that match `selector`. */
export function timelineLiftRunning(timeline: HTMLElement, selector?: string): boolean {
  for (const element of activeLifts.keys()) {
    if (timeline.contains(element) && (selector === undefined || element.matches(selector))) return true;
  }
  return false;
}

/** Scroll offset that carried no row: what mounted, grew or went above the
 *  reader, which Timeline.tsx answers with as much scroll so that no pixel
 *  moves (absorbLayoutAbove). Whoever reads the reader's way from the offset
 *  takes this out of it. */
const timelineShifts = new WeakMap<HTMLElement, number>();
export function timelineShift(timeline: HTMLElement): number {
  return timelineShifts.get(timeline) ?? 0;
}
export function noteTimelineShift(timeline: HTMLElement, by: number): void {
  timelineShifts.set(timeline, timelineShift(timeline) + by);
}
