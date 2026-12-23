import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  matchMedia: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});
for (const name of ["Element", "HTMLElement", "MutationObserver"] as const) {
  Object.defineProperty(globalThis, name, {
    value: dom[name],
    configurable: true,
  });
}

interface RecordedAnimation {
  element: HTMLElement;
  frames: Keyframe[];
  options: KeyframeAnimationOptions;
  cancelled: boolean;
}

const recorded: RecordedAnimation[] = [];
Object.defineProperty(dom.HTMLElement.prototype, "animate", {
  configurable: true,
  value(this: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions) {
    const record: RecordedAnimation = { element: this, frames, options, cancelled: false };
    recorded.push(record);
    let finish!: () => void;
    let finishedOnce = false;
    const finished = new Promise<void>((resolve) => {
      finish = () => {
        if (finishedOnce) return;
        finishedOnce = true;
        resolve();
      };
    });
    const timer = setTimeout(finish, 0);
    const animation = {
      playState: "running",
      finished,
      cancel() {
        record.cancelled = true;
        this.playState = "idle";
        clearTimeout(timer);
        finish();
      },
    };
    void finished.then(() => {
      if (animation.playState === "running") animation.playState = "finished";
    });
    return animation as unknown as Animation;
  },
});

const rewindMotion = await import("../src/rewindMotion.ts");
const {
  beginRegenerateMotion,
  beginRestoreMotion,
  cancelRewindMotion,
  pendingRewindMotion,
  settleRewindMotion,
} = rewindMotion;
const { playTimelineLift } = await import("../src/timelineLift.ts");
const { timelineMotionClaims } = await import("../src/timelineMotionClaims.ts");

function rect(top: number, height: number): DOMRect {
  return {
    top,
    right: 600,
    bottom: top + height,
    left: 40,
    width: 560,
    height,
    x: 40,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function timeline(): HTMLElement {
  const node = dom.document.createElement("div");
  const el = node as unknown as HTMLElement;
  el.className = "timeline";
  el.getBoundingClientRect = () => rect(0, 500);
  Object.defineProperty(el, "clientHeight", { value: 500 });
  dom.document.body.appendChild(node);
  return el;
}

function row(className: string, top: number, height = 40): HTMLElement {
  const el = dom.document.createElement("div") as unknown as HTMLElement;
  el.className = className;
  el.getBoundingClientRect = () => rect(top, height);
  Object.defineProperties(el, { offsetTop: { value: top }, offsetHeight: { value: height } });
  return el;
}

const of = (element: HTMLElement) => recorded.filter((animation) => animation.element === element);
const opacities = (animation: RecordedAnimation | undefined) => animation?.frames.map((frame) => frame.opacity);

test("revert has no click-time choreography here: the timeline owns its exit", () => {
  recorded.length = 0;
  const el = timeline();
  const marker = row("rewind-marker", 100, 32);
  el.append(marker);

  // Clicking Revert fades and captures nothing. The confirmed cut leaves in
  // place and the survivors glide in Timeline (timelineMotion.test.ts pins
  // exit → removal → glide → marker), so a confirmed marker settles nothing
  // in this module.
  assert.equal("beginRevertMotion" in rewindMotion, false);
  assert.equal(pendingRewindMotion(), null);
  assert.equal(settleRewindMotion(el, { sessionId: "s", rewindAtSeq: 2, echoIds: [] }), false);
  assert.equal(recorded.length, 0);
});

/** A prompt and its answer in view, the answer being regenerated. */
function regenerating() {
  recorded.length = 0;
  const el = timeline();
  const prompt = row("msg user", 100);
  prompt.dataset.messageSeq = "2";
  const answer = row("msg assistant", 160, 80);
  el.append(prompt, answer);
  assert.equal(beginRegenerateMotion("s", 2, el), true);
  return { el, prompt, answer };
}

test("regenerate fades the answer at once and leaves the prompt alone; its replacement moves on the timeline's glide only", () => {
  const { el, prompt, answer } = regenerating();
  assert.deepEqual(opacities(of(answer)[0]), [1, 0], "the answer leaves on the click");
  assert.deepEqual(of(prompt), [], "the prompt stays, as the replacement");

  // The server confirms the cut before the new prompt is on screen.
  const state = { sessionId: "s", rewindAtSeq: 2 };
  assert.equal(settleRewindMotion(el, { ...state, echoIds: [] }), false);
  assert.deepEqual(pendingRewindMotion(), { kind: "regenerate", sessionId: "s", atSeq: 2 });

  prompt.remove();
  answer.remove();
  const echo = row("msg user msg-pending", 84);
  echo.dataset.pendingSend = "pending-1";
  const status = row("activity-group", 140);
  el.append(echo, status);
  assert.equal(settleRewindMotion(el, { ...state, echoIds: ["pending-1"] }), true);
  assert.equal(pendingRewindMotion(), null);
  assert.deepEqual(of(echo), [], "nothing here moves or fades it");
  assert.equal(timelineMotionClaims.has(echo), true, "and it gets no entrance as a new prompt");
  assert.deepEqual(opacities(of(status)[0]), [0, 1], "whatever else is new comes in");
});

test("a regenerate that fails brings the answer back", () => {
  const { answer } = regenerating();
  cancelRewindMotion("s", 3);
  assert.equal(of(answer).length, 1, "another prompt's failure is not this one's");
  cancelRewindMotion("s", 2);
  const [exit, back] = of(answer);
  assert.equal(exit?.cancelled, true);
  assert.deepEqual(opacities(back), [0, 1]);
  assert.equal(pendingRewindMotion(), null);
});

test("a chat switched in between drops the choreography and keeps the answer", () => {
  const { el, answer } = regenerating();
  assert.equal(settleRewindMotion(el, { sessionId: "other", rewindAtSeq: null, echoIds: [] }), false);
  assert.equal(pendingRewindMotion(), null);
  assert.deepEqual(opacities(of(answer)[1]), [0, 1]);
});

/** A restore about to bring a prompt and its answer back. */
function restoring() {
  recorded.length = 0;
  const el = timeline();
  const kept = row("msg assistant", 40);
  const marker = row("rewind-marker", 100, 32);
  el.append(kept, marker);
  assert.equal(beginRestoreMotion("s", 2, el), true);
  assert.equal(recorded.length, 0, "nothing moves on the click");
  marker.remove();
  const prompt = row("msg user", 100);
  const answer = row("msg assistant", 160, 80);
  el.append(prompt, answer);
  return { el, kept, prompt, answer };
}

test("restore brings the original tail back with one short entrance; the rows that stayed do not blink", () => {
  const { el, kept, prompt, answer } = restoring();
  assert.equal(settleRewindMotion(el, { sessionId: "s", rewindAtSeq: 2, echoIds: [] }), false, "not before the cut is undone");
  assert.equal(settleRewindMotion(el, { sessionId: "s", rewindAtSeq: null, echoIds: [] }), true);
  assert.deepEqual(recorded.map(({ element }) => element), [prompt, answer]);
  assert.ok(recorded.every(({ options, frames }) => options.duration === 180 && String(frames[0]?.transform).includes("4px")));
  assert.deepEqual(of(kept), []);
});

test("a restored row the timeline already carries up only fades: a second transform would park it at the end of the way", () => {
  const { el, prompt, answer } = restoring();
  playTimelineLift([{ element: prompt, top: 180 }, { element: answer, top: 240 }]);
  recorded.length = 0;
  assert.equal(settleRewindMotion(el, { sessionId: "s", rewindAtSeq: null, echoIds: [] }), true);
  assert.deepEqual(recorded.map(({ element }) => element), [prompt, answer]);
  assert.ok(recorded.every(({ frames }) => frames.every((frame) => frame.transform === undefined)));
});
