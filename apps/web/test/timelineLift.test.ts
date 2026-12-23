// How transcript rows travel (timelineLift.ts). Rows have a layout place and a
// place on screen: the two differ only by the glides running on them, which
// this file plays on a clock of its own, keyframe easing included. So the
// tests read what a reader would see, frame by frame, not the code's options.
import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import {
  adoptTimelineLift,
  captureTimelineLiftRows,
  playTimelineLeap,
  playTimelineLift,
  TIMELINE_LIFT_MIN_PX,
  timelineGlideAt,
  timelineGlideFrames,
  timelineLiftMotionDisabled,
  timelineLiftOwns,
  timelineLiftRunning,
} from "../src/timelineLift.ts";
import { TIMELINE_ENTRANCE_ANIMATION_ID } from "../src/timelineMotionClaims.ts";

const dom = new Window();
let reducedMotion = false;
Object.assign(globalThis, {
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  matchMedia: () => ({ matches: reducedMotion }),
});

// ---- a clock, a compositor and a transcript ----------------------------------

const FRAME_MS = 1000 / 60;
let clock = 0;
Object.defineProperty(dom.document, "timeline", { configurable: true, value: { get currentTime() { return clock; } } });

/** cubic-bezier(x1, y1, x2, y2) at `x`, as a browser eases a segment. */
function bezier(easing: string, x: number): number {
  if (easing === "linear") return x;
  const [x1, y1, x2, y2] = easing.match(/-?[\d.]+/g)!.map(Number) as [number, number, number, number];
  const curve = (a: number, b: number, t: number) => 3 * a * t * (1 - t) ** 2 + 3 * b * t ** 2 * (1 - t) + t ** 3;
  let low = 0;
  let high = 1;
  for (let step = 0; step < 40; step += 1) {
    const middle = (low + high) / 2;
    if (curve(x1, x2, middle) < x) low = middle;
    else high = middle;
  }
  return curve(y1, y2, (low + high) / 2);
}
const translateY = (frame: Keyframe): number =>
  Number(/translate3d\(0, (-?[\d.]+)px, 0\)/.exec(String(frame.transform))?.[1] ?? 0);
/** The offset keyframes give a row `at` ms after their start. */
function played(frames: readonly Keyframe[], duration: number, at: number, easing = "linear"): number {
  const progress = bezier(easing, Math.max(0, Math.min(1, at / duration)));
  const offsets = frames.map((frame, index) => Number(frame.offset ?? index / (frames.length - 1)));
  const next = Math.max(1, offsets.findIndex((offset) => offset >= progress));
  const from = frames[next - 1]!;
  const share = (progress - offsets[next - 1]!) / (offsets[next]! - offsets[next - 1]!);
  return translateY(from) + (translateY(frames[next]!) - translateY(from)) * bezier(String(from.easing ?? "linear"), share);
}

interface Played {
  element: HTMLElement;
  frames: Keyframe[];
  duration: number;
  easing: string;
  id: string;
  /** Null until its first frame is shown, as in a browser. */
  startTime: number | null;
  playState: "running" | "finished" | "idle";
  finish: () => void;
}
const animations: Played[] = [];
const moves = (animation: Played) => animation.frames.some((frame) => frame.transform !== undefined);
const age = (animation: Played) => clock - (animation.startTime ?? clock);
const offsetNow = (element: HTMLElement): number => animations
  .filter((animation) => animation.element === element && animation.playState === "running" && moves(animation))
  .reduce((sum, animation) => sum + played(animation.frames, animation.duration, age(animation), animation.easing), 0);

const VIEW_HEIGHT = 600;
let scroll = 0;
const boxes = new WeakMap<object, { top: number; height: number }>();
const proto = dom.HTMLElement.prototype as unknown as HTMLElement;
const box = (top: number, height: number): DOMRect =>
  ({ top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
Object.defineProperties(proto, {
  getBoundingClientRect: {
    configurable: true,
    value(this: HTMLElement) {
      const own = boxes.get(this);
      return own ? box(own.top - scroll + offsetNow(this), own.height) : box(0, VIEW_HEIGHT);
    },
  },
  offsetTop: { configurable: true, get(this: HTMLElement) { return boxes.get(this)?.top ?? 0; } },
  offsetHeight: { configurable: true, get(this: HTMLElement) { return boxes.get(this)?.height ?? 0; } },
  clientHeight: { configurable: true, get() { return VIEW_HEIGHT; } },
  scrollTop: { configurable: true, get() { return scroll; }, set(value: number) { scroll = value; } },
  getAnimations: {
    configurable: true,
    value(this: HTMLElement) {
      return animations.filter((animation) => animation.element === this && animation.playState === "running")
        .map((animation) => handles.get(animation)!);
    },
  },
  animate: {
    configurable: true,
    value(this: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions) {
      let settle!: () => void;
      const finished = new Promise<void>((resolve) => { settle = resolve; });
      const animation: Played = {
        element: this,
        frames,
        duration: Number(options.duration),
        easing: options.easing ?? "linear",
        id: options.id ?? "",
        startTime: null,
        playState: "running",
        finish() { animation.playState = "finished"; settle(); },
      };
      animations.push(animation);
      const handle = {
        id: animation.id,
        finished,
        get pending() { return animation.startTime === null; },
        get playState() { return animation.playState; },
        get currentTime() { return age(animation); },
        get startTime() { return animation.startTime; },
        set startTime(at: number | null) { animation.startTime = at; },
        effect: {
          get target() { return animation.element; },
          set target(element: HTMLElement) { animation.element = element; },
          getComputedTiming: () => ({ endTime: animation.duration, localTime: age(animation) }),
        },
        cancel() { animation.playState = "idle"; settle(); },
      };
      handles.set(animation, handle as unknown as Animation);
      return handle;
    },
  },
});
const handles = new Map<Played, Animation>();

/** The clock runs. A new glide starts with the next frame, and what has run
 *  its course is finished. */
function run(ms: number): void {
  const frame = animations.some((animation) => animation.startTime === null) ? Math.min(FRAME_MS, ms) : 0;
  clock += frame;
  for (const animation of animations) animation.startTime ??= clock;
  clock += ms - frame;
  for (const animation of animations) {
    if (animation.playState === "running" && age(animation) >= animation.duration) animation.finish();
  }
}
async function wait(ms: number): Promise<void> {
  run(ms);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function transcript(): HTMLElement {
  scroll = 0;
  animations.length = 0;
  handles.clear();
  const timeline = document.createElement("div");
  timeline.className = "timeline";
  document.body.append(timeline);
  return timeline;
}
function row(timeline: HTMLElement, top: number, height = 40, className = "msg assistant"): HTMLElement {
  const element = document.createElement("div");
  element.className = className;
  boxes.set(element, { top, height });
  timeline.append(element);
  return element;
}
const seen = (element: HTMLElement) => element.getBoundingClientRect().top;
/** The view follows by `px`, as Timeline does it: scroll first, then the glide. */
function follow(timeline: HTMLElement, px: number): void {
  const rows = captureTimelineLiftRows(timeline);
  scroll += px;
  playTimelineLift(rows, undefined, { rising: px >= 0 });
}

// ---- the spring --------------------------------------------------------------

test("a glide is most of the way in a quarter of a second and never overshoots", () => {
  const glide = { from: 100, speed: 0 };
  assert.ok(timelineGlideAt(glide, 250).offset < 20);
  assert.ok(timelineGlideAt(glide, 500).offset < 2);
  let previous = 100;
  for (let at = 1; at < 1_500; at += 1) {
    const { offset } = timelineGlideAt(glide, at);
    assert.ok(offset >= 0 && offset <= previous, `at ${at}ms`);
    previous = offset;
  }
});

test("a few keyframes follow the spring at any refresh rate, without a corner", () => {
  for (const glide of [{ from: 24, speed: 0 }, { from: 480, speed: 0 }, { from: 60, speed: -0.4 }, { from: -300, speed: 1 }]) {
    const { frames, duration } = timelineGlideFrames(glide);
    assert.ok(frames.length <= 12);
    assert.equal(translateY(frames.at(-1)!), 0, "it ends exactly on the row's place");
    const tolerance = Math.max(0.3, Math.abs(glide.from) * 0.004);
    let speed = glide.speed;
    for (let at = 1; at <= duration; at += 1) {
      const offset = played(frames, duration, at);
      assert.ok(Math.abs(offset - timelineGlideAt(glide, at).offset) <= tolerance, `${glide.from}px at ${at}ms`);
      const step = offset - played(frames, duration, at - 1);
      assert.ok(Math.abs(step - speed) < 0.012 * Math.max(4, Math.abs(glide.from)) / 4, `no jolt at ${at}ms`);
      speed = step;
    }
  }
});

test("lines that keep arriving read as one rise: each takes over the place and the speed of the last", async () => {
  const timeline = transcript();
  const line = row(timeline, 500);
  let last = seen(line);
  let fastest = 0;
  let slowest = Infinity;
  for (let frame = 0; frame < 90; frame += 1) {
    // Four lines a second, for a second and a half.
    if (frame % 15 === 0) {
      const before = seen(line);
      follow(timeline, 24);
      assert.ok(Math.abs(seen(line) - before) < 0.01, "a new line moves no pixel by itself");
    }
    await wait(FRAME_MS);
    const step = last - seen(line);
    last = seen(line);
    assert.ok(step >= -0.01, "never back down");
    if (frame > 30) {
      fastest = Math.max(fastest, step);
      slowest = Math.min(slowest, step);
    }
  }
  assert.ok(fastest < 3.2, `an even pace, ${fastest.toFixed(2)}px in the fastest frame of a 24px line`);
  assert.ok(slowest > 0.3, `without a stop between lines (${slowest.toFixed(2)}px)`);
});

test("a glide taken over goes on in the same frame, at the speed it had", async () => {
  const timeline = transcript();
  const line = row(timeline, 500);
  follow(timeline, 24);
  await wait(100);
  const before = seen(line);
  run(1);
  const at = seen(line);
  const speed = at - before;
  follow(timeline, 24);
  assert.ok(Math.abs(seen(line) - at) < 0.01, "same place");
  run(1);
  assert.ok(Math.abs(seen(line) - at - speed) < 0.02, "same speed, with no first frame held once more");
});

test("a row turned around on the way starts afresh, and no speed carries one past its place", async () => {
  const timeline = transcript();
  const line = row(timeline, 500);
  follow(timeline, 200);
  await wait(150);
  // Down again, before it got there.
  let previous = seen(line);
  assert.ok(previous > 300 && previous < 450);
  follow(timeline, -150);
  for (let frame = 0; frame < 60; frame += 1) {
    await wait(16);
    assert.ok(seen(line) >= previous - 0.01 && seen(line) <= 450.01, "only down, and no further than its place");
    previous = seen(line);
  }
  // A short way left with the speed of a long one.
  follow(timeline, 300);
  await wait(60);
  const top = seen(line);
  boxes.get(line)!.top = top - 4 + scroll;
  playTimelineLift([{ element: line, top }]);
  for (let frame = 0; frame < 40; frame += 1) {
    await wait(16);
    assert.ok(seen(line) >= top - 4.01, "it brakes before its place");
  }
});

// ---- which rows --------------------------------------------------------------

test("every kind of row in reach of the view glides, each one once, and nothing else", () => {
  const timeline = transcript();
  row(timeline, -900, 100);
  const kinds = ["tool-card execution-row", "activity-group", "task-activity", "msg user", "test-approval-card"]
    .map((className, index) => row(timeline, 100 + index * 60, 40, className));
  const nested = document.createElement("div");
  nested.className = "execution-row";
  kinds[1]!.append(nested);
  row(timeline, 400, 120, "timeline-extent-floor");
  row(timeline, 420, 1, "sr-only");
  row(timeline, 430, 40).hidden = true;
  const below = row(timeline, VIEW_HEIGHT + 40);
  row(timeline, VIEW_HEIGHT * 2 + 40);
  const rows = captureTimelineLiftRows(timeline);
  assert.deepEqual(rows.map(({ element }) => element.className), [...kinds, below].map((element) => element.className));
  assert.deepEqual(rows.map(({ top }) => top), [100, 160, 220, 280, 340, VIEW_HEIGHT + 40]);
});

test("a row nobody sees travelling lands at once; layout rounding is no movement", () => {
  const timeline = transcript();
  const line = row(timeline, 300);
  assert.equal(playTimelineLift([{ element: line, top: 300 + TIMELINE_LIFT_MIN_PX - 0.1 }]), false);
  const above = row(timeline, -300);
  assert.equal(playTimelineLift([{ element: above, top: -60 }]), false, "from above the view to further above");
  const below = row(timeline, 700);
  assert.equal(playTimelineLift([{ element: below, top: 900 }]), false, "from below it to nearer below");
  assert.equal(animations.length, 0);
  assert.equal(playTimelineLift([{ element: above, top: 20 }]), true, "one that leaves the view is seen leaving");
  assert.equal(playTimelineLift([{ element: line, top: 700 }]), true, "one that enters it is seen entering");
});

test("rows only rise: one that new text pushed down lands at once instead of lying over that text", () => {
  const timeline = transcript();
  const pushed = row(timeline, 400);
  const risen = row(timeline, 200);
  assert.equal(playTimelineLift([{ element: pushed, top: 340 }, { element: risen, top: 260 }], undefined, { rising: true }), true);
  assert.deepEqual(animations.map(({ element }) => element), [risen]);
  assert.equal(playTimelineLift([{ element: pushed, top: 340 }]), true, "a view that goes down takes its rows along");
});

test("a row that arrives under a travelling one goes along with it", async () => {
  const timeline = transcript();
  const line = row(timeline, 500);
  follow(timeline, 60);
  await wait(80);
  const next = row(timeline, 556);
  playTimelineLift([{ element: next, top: seen(line) + 56, under: line }]);
  for (let frame = 0; frame < 30; frame += 1) {
    assert.ok(Math.abs(seen(next) - seen(line) - 56) < 0.6, "at their distance the whole way");
    await wait(16);
  }
});

test("a row that has just entered keeps its fade and gives up its own small rise", () => {
  const timeline = transcript();
  const line = row(timeline, 100);
  line.animate([{ opacity: 0, transform: "translate3d(0, 8px, 0)" }, { opacity: 1, transform: "translate3d(0, 0px, 0)" }],
    { duration: 300, id: TIMELINE_ENTRANCE_ANIMATION_ID });
  line.style.opacity = "0.2";
  const entrance = animations[0]!;
  assert.equal(playTimelineLift([{ element: line, top: 108.5 }]), false);
  assert.equal(entrance.playState, "running", "a move of half a pixel leaves the entrance alone");
  assert.equal(playTimelineLift([{ element: line, top: 180 }]), true);
  assert.equal(entrance.playState, "idle");
  const [fade, glide] = animations.slice(1) as [Played, Played];
  assert.deepEqual(fade.frames, [{ opacity: 0.2 }, { opacity: 1 }], "from the opacity it had");
  assert.equal(translateY(glide.frames[0]!), 80);
  assert.equal(seen(line), 180, "and it stands where the reader saw it");
  assert.equal(line.style.willChange, "", "no layer is forced before or after the glide");
});

test("a sent prompt is solid almost at once: its fade is far shorter than its way", () => {
  const timeline = transcript();
  const prompt = row(timeline, 16, 60, "msg user");
  playTimelineLift([{ element: prompt, top: 540 }], undefined, { fadeFrom: 0.72 });
  const [fade, glide] = animations as [Played, Played];
  assert.deepEqual(fade.frames, [{ opacity: 0.72 }, { opacity: 1 }]);
  assert.ok(fade.duration * 4 < glide.duration);
  assert.ok(glide.frames.every((frame) => frame.opacity === undefined));
  assert.equal(seen(prompt), 540);
});

// ---- long ways, handover, state ------------------------------------------------

test("a way longer than the view is one page of travel, whichever way it goes", async () => {
  for (const way of [5_000, -5_000]) {
    const timeline = transcript();
    scroll = 6_000;
    const left = row(timeline, scroll + 200);
    const place = row(timeline, scroll + way + 300);
    const beyond = row(timeline, scroll + way + 1_500);
    const rows = captureTimelineLiftRows(timeline);
    assert.deepEqual(rows.map(({ element }) => element), [left]);
    scroll += way;
    playTimelineLeap(timeline, rows, Math.sign(way) * VIEW_HEIGHT);
    assert.equal(seen(left), 200, "what was on screen leaves from where it was");
    assert.equal(seen(place), 300 + Math.sign(way) * VIEW_HEIGHT, "the new place comes in one view behind it");
    assert.equal(timelineLiftOwns(beyond), false, "rows out of reach do not travel");
    for (let frame = 0; frame < 40; frame += 1) {
      assert.ok(Math.abs(seen(place) - seen(left) - 100 - Math.sign(way) * VIEW_HEIGHT) < 0.6, "both as one page");
      await wait(16);
    }
    await wait(1_000);
    assert.equal(seen(place), 300);
    assert.equal(timelineLiftRunning(timeline), false);
  }
});

test("the confirmed prompt takes over the glide of its echo without a restart", async () => {
  const timeline = transcript();
  const echo = row(timeline, 16, 60, "msg user");
  playTimelineLift([{ element: echo, top: 540 }]);
  await wait(120);
  const at = seen(echo);
  const canonical = row(timeline, 16, 60, "msg user");
  echo.remove();
  assert.equal(adoptTimelineLift(echo, canonical), true);
  assert.equal(seen(canonical), at, "same place, same clock");
  assert.equal(timelineLiftOwns(canonical), true);
  assert.equal(timelineLiftOwns(echo), false);
  assert.equal(animations.length, 1);
  await wait(1_200);
  assert.equal(seen(canonical), 16);
  assert.equal(timelineLiftOwns(canonical), false, "finished, it leaves no filled style behind");
  assert.equal(animations[0]!.playState, "idle");
  assert.equal(adoptTimelineLift(canonical, echo), false, "a prompt at rest has nothing to hand over");
});

test("what waits for a glide is told once, when all of it is over", async () => {
  const timeline = transcript();
  const near = row(timeline, 100);
  const far = row(timeline, 300);
  let settled = 0;
  playTimelineLift([{ element: near, top: 110 }, { element: far, top: 380 }], () => { settled += 1; },
    { durationMs: 280, easing: "cubic-bezier(0.2, 0.8, 0.3, 1)" });
  assert.deepEqual(animations.map(({ duration }) => duration), [280, 280], "a timed step takes the time it was given");
  await wait(200);
  assert.equal(settled, 0);
  await wait(100);
  assert.equal(settled, 1);
});

test("the timeline is marked while its rows travel, and a beat longer so a stream does not blink it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = async (ms: number) => {
    run(ms);
    for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
  };
  const timeline = transcript();
  const prompt = row(timeline, 400, 60, "msg user");
  const line = row(timeline, 500);
  const marked = () => timeline.hasAttribute("data-gliding");
  assert.equal(marked(), false);
  playTimelineLift([{ element: line, top: 540 }]);
  assert.equal(marked(), true);
  assert.equal(timelineLiftRunning(timeline), true);
  assert.equal(timelineLiftRunning(timeline, ".msg.user"), false);
  await flush(1_200);
  assert.equal(timelineLiftRunning(timeline), false);
  assert.equal(marked(), true);
  t.mock.timers.tick(1_000);
  playTimelineLift([{ element: prompt, top: 440 }]);
  assert.equal(timelineLiftRunning(timeline, ".msg.user"), true);
  t.mock.timers.tick(1_000);
  assert.equal(marked(), true, "the next line keeps it");
  await flush(1_200);
  t.mock.timers.tick(1_499);
  assert.equal(marked(), true);
  t.mock.timers.tick(1);
  assert.equal(marked(), false);
});

test("every switch that turns motion off turns the glide off", () => {
  assert.equal(timelineLiftMotionDisabled(), false);
  document.documentElement.dataset.reduceAnimations = "true";
  assert.equal(timelineLiftMotionDisabled(), true, "the app's own setting");
  delete document.documentElement.dataset.reduceAnimations;
  document.body.dataset.desktopLowResource = "true";
  assert.equal(timelineLiftMotionDisabled(), true, "the low-resource desktop profile");
  delete document.body.dataset.desktopLowResource;
  reducedMotion = true;
  assert.equal(timelineLiftMotionDisabled(), true, "the system's reduced motion");
  reducedMotion = false;
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  assert.equal(timelineLiftMotionDisabled(), true, "a hidden tab");
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  assert.equal(timelineLiftMotionDisabled(), false);
});
