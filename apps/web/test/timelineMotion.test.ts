// Chat timeline motion contract, mounted for real: store → reduce → Timeline
// over happy-dom with a small layout model (a 600px scroller whose direct rows
// stack with a 16px gap). The model gives the follow engine real geometry to
// decide on and FLIP deltas to measure; WAAPI is recorded, never rendered.
//
// Pins the one rule of timelineFollow.ts: a prompt the reader sends goes to
// the top of the reading area and stays there while its answer fills the view
// below it; once the answer reaches the composer edge the view follows it line
// by line; a turn that ends, a row that folds and a status dock that leaves
// lower nothing; any move back up hands the view to the reader until they come
// back. A confirmed revert fades its rows in place (same DOM), then one commit
// removes them and the survivors glide, and only then do the marker and the
// restored draft appear. Opening a chat: a saved reading position is the first
// painted position; a detached reader's row survives late layout and the
// earlier-history host leaving; a live session and an idle one both land with
// their tail on the composer edge. A long session's sliding window and a tall
// live fold never lift the live tail out of the reading area.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type { JsonObject, SessionEvent } from "@polyth/contracts";
import { Window } from "happy-dom";
import { api } from "@polyth/session/web-api";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  location: dom.location,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  PointerEvent: dom.PointerEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MutationObserver: dom.MutationObserver,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: dom.sessionStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// A media query list matches when any of its queries does; happy-dom wants all
// of them, which no viewport can give the phone shell's.
const matchOne = dom.matchMedia.bind(dom);
Object.defineProperty(dom, "matchMedia", {
  configurable: true,
  value: (media: string) => {
    const queries = media.split(",").map((query) => matchOne(query));
    return {
      media,
      get matches() { return queries.some((query) => query.matches); },
      addEventListener() {},
      removeEventListener() {},
    };
  },
});
// Per spec, `toggle(token, force)` that changes nothing writes no attribute and
// queues no mutation; happy-dom queues one, which would loop the timeline's
// class observer through every refresh.
const tokenList = Object.getPrototypeOf(dom.document.createElement("div").classList) as DOMTokenList;
const toggleToken = tokenList.toggle;
tokenList.toggle = function toggle(this: DOMTokenList, token: string, force?: boolean) {
  if (force !== undefined && this.contains(token) === force) return force;
  return toggleToken.call(this, token, force);
};

// ---- layout model ------------------------------------------------------------

const VIEW_HEIGHT = 600;
const ROW_GAP = 16;
const PAD_TOP = 24;
const PAD_BOTTOM = 40;
/** The line of a block that opens it. */
const ROW_LINE = 44;
/** The text of a prompt the test wants taller than the view. */
let tallPrompt = "";
/** How tall an open question is. */
let questionHeight = 0;
/** Where the prompt bookmark floating over the top of the view ends. */
let bookmarkBottom = 0;
/** Blocks of an answer that a test lays out itself, as tall as it says. */
const blockHeights = new Map<Element, number>();
/** Where `el` stands in its row, by the laid-out blocks it is, holds or is in. */
function inRow(el: Element): { row: HTMLElement; top: number; height: number } | null {
  const row = blockHeights.size === 0 ? null : el.closest<HTMLElement>(".timeline > *");
  if (!row || row === el) return null;
  let [top, height, reached] = [0, 0, false];
  for (const [block, own] of blockHeights) {
    if (!row.contains(block)) continue;
    if (el.contains(block) || block.contains(el)) { height += own; reached = true; }
    else if (!reached) top += own;
  }
  return reached ? { row, top, height } : null;
}
const scrollTops = new WeakMap<object, number>();
// What the scrollport gains when the status dock leaves or the composer gets
// shorter (the conversation surface stays), and what the keyboard takes from
// the surface and the scrollport alike (negative).
const viewportHeight = (el: HTMLElement) => {
  const surface = el.closest<HTMLElement>(".focus-conversation");
  return VIEW_HEIGHT + cssPx(el, "--test-viewport-growth") + (surface ? cssPx(surface, "--test-keyboard") : 0)
    + cssPx(surface?.querySelector<HTMLElement>(".conversation-composer-dock") ?? el, "--test-dock-growth");
};

function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}
function cssPx(el: HTMLElement, name: string): number {
  return Number.parseFloat(el.style.getPropertyValue(name)) || 0;
}
function rowHeight(row: HTMLElement): number {
  if (row.classList.contains("sr-only") || row.hasAttribute("hidden")) return 0;
  // Late layout (an image or code block settling) in a row the test grows.
  if (row.classList.contains("test-late-growth")) return 40 + rowHeightBase(row);
  return rowHeightBase(row) + (row.classList.contains("test-fractional-tall") ? 0.7
    : row.classList.contains("test-fractional-short") ? 0.3 : 0);
}
function rowHeightBase(row: HTMLElement): number {
  let blocks = 0;
  for (const [block, own] of blockHeights) if (row.contains(block)) blocks += own;
  if (blocks > 0) return blocks;
  if (row.matches(".timeline-earlier")) return 36;
  // A block the reader opened, when the test asks: a step's details, or a wall.
  if (row.matches(".activity-group")) return ROW_LINE + (row.classList.contains("test-tall-row") ? 356 : row.classList.contains("test-open-row") ? 120 : 0);
  if (row.matches(".execution-row, .task-activity")) return 40;
  if (row.matches(".msg.user")) return tallPrompt !== "" && (row.textContent ?? "").includes(tallPrompt) ? 900 : 60;
  if (row.matches(".msg.assistant")) return 40 + 20 * Math.ceil((row.textContent ?? "").length / 60);
  if (row.matches(".question-open")) return questionHeight;
  if (row.matches(".rewind-marker")) return 32;
  if (row.matches(".test-approval-card")) return 180;
  return 0;
}
function layout(timeline: HTMLElement): { tops: Map<Element, number>; contentBottom: number; scrollHeight: number } {
  const tops = new Map<Element, number>();
  // As in styles.css, the top runway carries the under-touch hold as its
  // block-start margin: negative while rows wait beyond the scroll origin.
  let cursor = PAD_TOP + cssPx(timeline, "--timeline-touch-hold");
  let placed = false;
  for (const child of Array.from(timeline.children) as HTMLElement[]) {
    if (child.classList.contains("timeline-extent-floor")) continue;
    const height = rowHeight(child);
    if (height <= 0) continue;
    if (placed) cursor += ROW_GAP;
    tops.set(child, cursor);
    cursor += height;
    placed = true;
  }
  const scrollHeight = cursor + cssPx(timeline, "--timeline-extent-floor") + PAD_BOTTOM
    + cssPx(timeline, "--timeline-turn-sheet-space");
  return { tops, contentBottom: cursor, scrollHeight: Math.max(scrollHeight, viewportHeight(timeline)) };
}
/** Every scrollTop write on a timeline, to prove a first frame has no detour. */
const scrollWrites: number[] = [];
/** Chromium at scale 1 rounds CSSOM scroll pixels; shrinking extent clamps them. */
function scrollTopOf(el: HTMLElement): number {
  const raw = scrollTops.get(el) ?? 0;
  if (!el.classList.contains("timeline")) return raw;
  const clamped = Math.max(0, Math.min(raw, Math.round(layout(el).scrollHeight) - viewportHeight(el)));
  scrollTops.set(el, clamped);
  return clamped;
}
const proto = dom.HTMLElement.prototype as unknown as HTMLElement;
Object.defineProperty(proto, "clientHeight", {
  configurable: true,
  get(this: HTMLElement) {
    if (this.classList.contains("focus-conversation")) return VIEW_HEIGHT + cssPx(this, "--test-keyboard");
    return this.classList.contains("timeline") ? viewportHeight(this) : 0;
  },
});
Object.defineProperty(proto, "scrollHeight", {
  configurable: true,
  get(this: HTMLElement) { return this.classList.contains("timeline")
      ? Math.round(layout(this).scrollHeight) + (this.classList.contains("test-transform-overflow") ? 160 : 0) : 0; },
});
Object.defineProperty(proto, "scrollTop", {
  configurable: true,
  get(this: HTMLElement) { return scrollTopOf(this); },
  set(this: HTMLElement, value: number) {
    scrollTops.set(this, Math.round(value));
    const clamped = scrollTopOf(this);
    if (this.classList.contains("timeline")) scrollWrites.push(clamped);
  },
});
// Layout offsets inside the scroller: content coordinates, scroll-independent.
Object.defineProperty(proto, "offsetTop", {
  configurable: true,
  get(this: HTMLElement) {
    const timeline = this.parentElement;
    if (!timeline?.classList.contains("timeline")) return inRow(this)?.top ?? 0;
    // The floor's negative margin cancels its gap: it starts at the content end.
    const { tops, contentBottom } = layout(timeline);
    return this.classList.contains("timeline-extent-floor") ? contentBottom : tops.get(this) ?? 0;
  },
});
Object.defineProperty(proto, "offsetHeight", {
  configurable: true,
  get(this: HTMLElement) {
    return this.parentElement?.classList.contains("timeline") ? rowHeight(this) : inRow(this)?.height ?? 0;
  },
});
// A row is what the offsets inside it are measured from (styles.css).
Object.defineProperty(proto, "offsetParent", {
  configurable: true,
  get(this: HTMLElement) {
    if (blockHeights.size === 0) return undefined;
    return this.parentElement?.classList.contains("timeline") ? this.parentElement : inRow(this)?.row;
  },
});
Object.defineProperty(proto, "getBoundingClientRect", {
  configurable: true,
  value(this: HTMLElement) {
    if (this.classList.contains("timeline")) return rect(0, viewportHeight(this));
    if (this.classList.contains("prompt-island")) return rect(0, bookmarkBottom);
    const timeline = this.parentElement;
    if (timeline?.classList.contains("timeline")) {
      const { tops, contentBottom } = layout(timeline);
      const scrollTop = scrollTopOf(timeline);
      if (this.classList.contains("timeline-extent-floor")) {
        return rect(contentBottom - scrollTop, cssPx(timeline, "--timeline-extent-floor"));
      }
      const top = tops.get(this);
      if (top !== undefined) return rect(top - scrollTop, rowHeight(this));
    }
    const block = this.hasAttribute("aria-expanded") ? this.closest<HTMLElement>(".activity-group") : null;
    if (block?.parentElement?.classList.contains("timeline")) return rect(block.getBoundingClientRect().top, ROW_LINE);
    const inside = inRow(this);
    if (inside) return rect(inside.row.getBoundingClientRect().top + inside.top, inside.height);
    return rect(0, 0);
  },
});

interface RecordedAnimation {
  /** The row it moves now: a glide can be handed on (KeyframeEffect.target). */
  element: HTMLElement;
  frames: Keyframe[];
  duration: number;
  cancelled: boolean;
}
const recorded: RecordedAnimation[] = [];
Object.defineProperty(proto, "animate", {
  configurable: true,
  value(this: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions) {
    const record: RecordedAnimation = { element: this, frames, duration: Number(options.duration ?? 0), cancelled: false };
    recorded.push(record);
    let settle!: () => void;
    const finished = new Promise<void>((resolve) => { settle = resolve; });
    const timer = setTimeout(() => {
      animation.playState = "finished";
      settle();
    }, record.duration);
    const animation = {
      id: options.id ?? "",
      playState: "running",
      finished,
      effect: {
        get target() { return record.element; },
        set target(element: HTMLElement) { record.element = element; },
        getComputedTiming: () => ({ endTime: record.duration, localTime: 0 }),
      },
      cancel() {
        clearTimeout(timer);
        record.cancelled = true;
        animation.playState = "idle";
        settle();
      },
    };
    return animation as unknown as Animation;
  },
});
const shiftAt = (frame: Keyframe | undefined) =>
  Number(/translate3d\(0, (-?[\d.]+)px/.exec(String(frame?.transform))?.[1] ?? Number.NaN);
/** Vertical start offset of a FLIP (negative: the row travels down). */
const travel = (animation: RecordedAnimation) => shiftAt(animation.frames[0]);
/** How far a row really goes: one leaving the view for good ends off its place. */
const journey = (animation: RecordedAnimation) => travel(animation) - shiftAt(animation.frames.at(-1));

// ---- app under test -----------------------------------------------------------

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Timeline } = await import("../src/components/Timeline.tsx");
const {
  activateProject,
  activateSession,
  applyEvent,
  applyEvents,
  beginPendingSend,
  getState,
  reduceSessionModel,
  setSessions,
  useStore,
} = await import("../src/store.ts");
const { drainComposerReplacement } = await import("../src/composerInsert.ts");
const { getUiSettings, setUiSettings } = await import("../src/uiPrefs.ts");
const { loadOlderEvents } = await import("../src/init.ts");
const { registerSlot } = await import("../src/slots.ts");
const { PHONE_OPENING_ROWS, TIMELINE_AHEAD_SCREENS, TIMELINE_AUTO_CHUNK, TIMELINE_FILL_MS } = await import("../src/timelineWindow.ts");
const { restoreScrollDelta } = await import("../src/timelineAnchor.ts");
const { timelineShift } = await import("../src/timelineLift.ts");
const { requestConversationReveal } = await import("../src/conversationReveal.ts");

// As in styles.css, the surface publishes its tail clearance (the bottom
// runway without the blank below a prompt) as the scroller's bottom scroll
// padding, and the gap between rows.
const clearanceRule = document.createElement("style");
clearanceRule.textContent = `.timeline { scroll-padding-bottom: ${PAD_BOTTOM}px; row-gap: ${ROW_GAP}px; }`;
document.head.appendChild(clearanceRule);
/** The composer edge the tail rests on: the visible bottom less the clearance. */
const REST_LINE = VIEW_HEIGHT - PAD_BOTTOM;
/** Where a sent prompt rests: a row's gap below the top of the reading area. */
const PROMPT_TOP = ROW_GAP;

const PROJECT = "timeline-motion";
const REWIND_EXIT_MS = 220;
const REWIND_GLIDE_MS = 280;
/** Longer than anything a turn end could still have coming. */
const TURN_END_WAIT_MS = 420;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const LONG = "A settled synthetic answer that wraps across several lines of the reading column. ".repeat(4);

api.queueList = async () => [];

interface SeedTools {
  event: (type: string, data: JsonObject) => SessionEvent;
  turn: (n: number, prompt: string, answer?: string) => SessionEvent[];
}
let sessionSeq = 0;
/** Mount a session. `seed` events are in the store before the first render,
 *  like a cached or hydrated session being opened; `anchor` is its saved
 *  reading position. */
async function mountTimeline(options: {
  seed?: (tools: SeedTools) => SessionEvent[];
  anchor?: (seeded: SessionEvent[]) => { id: string | null; offset: number; atBottom: boolean };
  live?: boolean;
} = {}) {
  const sessionId = `timeline-motion-${++sessionSeq}`;
  let seq = 0;
  const surface = document.createElement("div");
  surface.className = "focus-conversation";
  const host = document.createElement("div");
  const dock = document.createElement("div");
  dock.className = "conversation-composer-dock";
  surface.append(host, dock);
  document.body.appendChild(surface);
  const root = createRoot(host);
  const event = (type: string, data: JsonObject): SessionEvent => {
    seq += 1;
    return { id: `ev-${sessionId}-${seq}`, sessionId, seq, time: Date.now(), type, data, v: 1 } as SessionEvent;
  };
  const LiveTimeline = () => {
    const events = useStore((state) => state.events[sessionId]);
    return createElement(Timeline, { model: reduceSessionModel(sessionId, events ?? []) });
  };
  const render = () => options.live ? root.render(createElement(LiveTimeline)) : root.render(createElement(Timeline, {
    model: reduceSessionModel(sessionId, getState().events[sessionId] ?? []),
  }));
  const push = async (...events: SessionEvent[]) => {
    await act(async () => {
      for (const ev of events) applyEvent(ev);
      render();
    });
  };
  const turn = (n: number, prompt: string, answer = LONG) => {
    const user = event("user/message", { text: prompt });
    return [
      user,
      event("turn/started", { turnId: `${sessionId}-t${n}` }),
      event("assistant/message", { partId: `${sessionId}-p${n}`, text: answer }),
      event("turn/stopped", { turnId: `${sessionId}-t${n}`, reason: "completed" }),
    ];
  };
  /** A prompt sent from this chat's composer: its echo first, then the
   *  admission, with whatever the agent did by then. */
  const send = async (text: string, ...after: Array<[type: string, data: JsonObject]>) => {
    await act(async () => { beginPendingSend({ sessionId, text, attachments: [] }); });
    await push();
    await push(event("user/message", { text }), event("turn/started", { turnId: `sent-${seq}` }),
      ...after.map(([type, data]) => event(type, data)));
  };
  const seeded = options.seed?.({ event, turn }) ?? [];
  const anchor = options.anchor?.(seeded);
  if (anchor) sessionStorage.setItem(`polyth.timelineAnchor.${sessionId}`, JSON.stringify(anchor));
  scrollWrites.length = 0;
  await act(async () => {
    activateProject(PROJECT);
    setSessions(PROJECT, [{ id: sessionId, projectId: PROJECT, title: "Motion", status: "idle", createdAt: 1, updatedAt: 1 }]);
    activateSession(sessionId);
    for (const ev of seeded) applyEvent(ev);
    render();
  });
  const timeline = () => host.querySelector<HTMLElement>(".timeline")!;
  return {
    sessionId,
    event,
    push,
    send,
    turn,
    timeline,
    prompt: () => [...timeline().querySelectorAll<HTMLElement>(":scope > .msg.user")].at(-1)!,
    promptTop: () => [...timeline().querySelectorAll<HTMLElement>(":scope > .msg.user")].at(-1)!.getBoundingClientRect().top,
    tops: () => [...timeline().querySelectorAll<HTMLElement>(":scope > .msg")].map((row) => row.getBoundingClientRect().top),
    /** Blank below a prompt at the top, and blank held over a fold. */
    runway: () => cssPx(timeline(), "--timeline-turn-sheet-space"),
    floor: () => cssPx(timeline(), "--timeline-extent-floor"),
    maxScrollTop: () => timeline().scrollHeight - timeline().clientHeight,
    /** Show another chat in this same mounted Timeline, as a chat switch does. */
    async show(id: string) {
      await act(async () => {
        activateSession(id);
        root.render(createElement(Timeline, { model: reduceSessionModel(id, getState().events[id] ?? []) }));
      });
    },
    /** Replace the Timeline with another surface; the open chat stays as it is. */
    async hide() {
      await act(async () => root.render(null));
    },
    async scrollUpTo(top: number) {
      const el = timeline();
      await act(async () => {
        el.dispatchEvent(new dom.WheelEvent("wheel", { deltaY: -120, bubbles: true }) as unknown as Event);
        el.scrollTop = top;
        el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
        await sleep(260);
      });
    },
    async wait(ms: number) {
      await act(async () => { await sleep(ms); });
    },
    async cleanup() {
      await act(async () => {
        activateSession(null);
        setSessions(PROJECT, []);
      });
      await act(async () => root.unmount());
      surface.remove();
    },
  };
}

test("while following, a live step swaps in its block's own line: the transcript never moves", async () => {
  const t = await mountTimeline();
  try {
    await t.push(...t.turn(1, "Seed prompt one."), ...t.turn(2, "Seed prompt two."));
    await t.push(t.event("user/message", { text: "Run the tools." }), t.event("turn/started", { turnId: "live" }));
    await t.push(t.event("tool/call", { callId: "c1", tool: "list", input: { path: "." } }));
    const block = () => [...t.timeline().querySelectorAll<HTMLElement>(":scope > .activity-group")].at(-1)!;
    const entry = () => block().querySelector<HTMLElement>(".activity-ticker")?.dataset.tickerEntry;
    const first = entry();
    assert.ok(first && first !== "summary", "the working block names its step in its own line");
    const scrollTop = t.timeline().scrollTop;
    const blockTop = block().getBoundingClientRect().top;
    const before = recorded.length;
    await t.push(t.event("tool/result", { callId: "c1", tool: "list", output: "README.md" }));
    await t.push(t.event("tool/call", { callId: "c2", tool: "read", input: { path: "README.md" } }));
    for (let elapsed = 0; elapsed < 1_200; elapsed += 150) {
      await t.wait(150);
      assert.equal(t.timeline().scrollTop, scrollTop, "no scroll while the line swaps");
      assert.equal(block().getBoundingClientRect().top, blockTop, "the block keeps its place");
    }
    assert.notEqual(entry(), first, "the newest step took the line");
    assert.equal(t.timeline().children.length > 0 && t.timeline().querySelector(".activity-live-stage") === null, true,
      "no live row exists beside the block");
    assert.equal(t.floor(), 0, "nothing folded, so no blank is held");
    assert.equal(recorded.slice(before).filter((animation) => Math.abs(travel(animation)) > 0).length, 0,
      "no row travels");
  } finally {
    await t.cleanup();
  }
});

test("an ungrouped tool on screen stays still while actions land below it, then glides with the transcript", async () => {
  const previous = getUiSettings();
  setUiSettings({ actionGrouping: "ungrouped", thinkingDisplayMode: "expanded" });
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "Seed one."), ...turn(2, "Seed two.")] });
  try {
    await t.push(t.event("user/message", { text: "Inspect files." }), t.event("turn/started", { turnId: "tools" }));
    await t.push(t.event("tool/call", { callId: "first", tool: "read", input: { path: "a.ts" } }));
    await t.wait(300);
    const row = t.timeline().querySelector<HTMLElement>(":scope > .execution-row")!;
    assert.ok(row);
    let glided = false;
    for (let call = 0; call < 12 && !glided; call += 1) {
      const top = row.getBoundingClientRect().top;
      const scrollTop = t.timeline().scrollTop;
      const before = recorded.length;
      await t.push(t.event("tool/call", { callId: `next-${call}`, tool: "read", input: { path: `b${call}.ts` } }));
      const moved = t.timeline().scrollTop - scrollTop;
      if (moved === 0) {
        assert.equal(row.getBoundingClientRect().top, top, "a row lands below without moving the rows above it");
        continue;
      }
      assert.ok(moved > 0, "the view only ever follows down the transcript");
      if (moved < 24) continue;
      const lift = recorded.slice(before).find((animation) => animation.element === row);
      assert.ok(lift, "an existing standalone tool is included in the shared lift");
      assert.equal(travel(lift), top - row.getBoundingClientRect().top, "the row starts at its previous pixels, not a snapped position");
      assert.ok(travel(lift) > 0);
      glided = true;
    }
    assert.ok(glided, "the tail reached the composer edge and the view followed it");
  } finally {
    await t.cleanup();
    setUiSettings(previous);
  }
});

test("a sent prompt goes to the top; its answer fills the view below it, then the view follows line by line", async () => {
  const t = await mountTimeline();
  try {
    await t.push(...t.turn(1, "Seed prompt one."), ...t.turn(2, "Seed prompt two."));
    await t.wait(20);
    await t.send("Answer at length.");
    assert.equal(t.promptTop(), PROMPT_TOP, "the prompt stands at the top of the reading area");
    const first = t.event("assistant/chunk", { partId: "answer", text: "First words." });
    await t.push(first);
    const landed = t.timeline().scrollTop;
    const answer = t.timeline().querySelector<HTMLElement>(`:scope > .msg.assistant[data-message-seq="${first.seq}"]`)!;
    assert.ok(answer, "the streamed answer row is mounted");
    assert.equal(t.promptTop(), PROMPT_TOP, "the first words move nothing");
    assert.equal(answer.getBoundingClientRect().top, t.prompt().getBoundingClientRect().bottom + ROW_GAP, "they land right under the prompt");
    const tops: number[] = [];
    let text = "First words.";
    let grownAfterBottom = 0;
    for (let step = 0; step < 80 && grownAfterBottom < 4; step += 1) {
      const delta = " More streamed words for the growing answer.";
      text += delta;
      await t.push(t.event("assistant/chunk", { partId: "answer", text: delta }));
      const row = answer.getBoundingClientRect();
      const scrollTop = t.timeline().scrollTop;
      if (scrollTop === landed) {
        // Rows above have not moved: the prose is still filling the view.
        assert.ok(row.bottom <= REST_LINE + 0.5, `the prose grew past the edge without follow (${row.bottom})`);
      } else {
        // The view moves only to keep the reached tail on the composer edge.
        grownAfterBottom += 1;
        assert.ok(Math.abs(row.bottom - REST_LINE) <= 0.5, `the growing tail stays on the composer edge (${row.bottom})`);
      }
      tops.push(scrollTop);
    }
    assert.ok(tops.filter((top) => top === landed).length > 10, "most of the view filled before anything moved");
    assert.ok(grownAfterBottom > 0, "the answer grew past the composer edge");
    assert.ok(tops.every((top, index) => index === 0 || top >= tops[index - 1]!), `follow never moved down: ${tops.join(", ")}`);
    // The canonical final message re-stamps the row's event seq. It is still
    // the same row, so it moves nothing.
    const beforeFinal = t.timeline().scrollTop;
    await t.push(t.event("assistant/message", { partId: "answer", text }));
    assert.ok(answer.isConnected, "the final message keeps the streamed row");
    assert.equal(t.timeline().scrollTop, beforeFinal, "the final message moves nothing");
    // A long answer ends on the composer edge: the turn end has nothing to glide.
    const before = recorded.length;
    await t.push(t.event("turn/stopped", { turnId: "live", reason: "completed" }));
    await t.wait(TURN_END_WAIT_MS);
    assert.equal(t.runway() + t.floor(), 0, "no blank under a long answer");
    assert.equal(t.timeline().scrollTop, beforeFinal);
    assert.equal(recorded.length, before, "no extra motion after a long answer");
  } finally {
    await t.cleanup();
  }
});

test("a turn that ends moves nothing, and the next prompt goes to the top from there", async () => {
  const t = await mountTimeline();
  try {
    await t.push(...t.turn(1, "Seed prompt one."), ...t.turn(2, "Seed prompt two."));
    await t.wait(20);
    await t.send("Short answer please.", ["assistant/message", { partId: "short-a", text: "Done." }]);
    const resting = t.timeline().scrollTop;
    const restingRows = t.tops();
    assert.equal(t.promptTop(), PROMPT_TOP);
    assert.ok(t.runway() > 0, "a short answer sits under its prompt with the blank below");
    assert.equal(resting, t.maxScrollTop(), "the view ends exactly there: nothing below to scroll into");
    let before = recorded.length;
    await t.push(t.event("turn/stopped", { turnId: "a", reason: "completed" }));
    await t.wait(TURN_END_WAIT_MS);
    assert.equal(t.timeline().scrollTop, resting, "the reader's position is kept");
    assert.equal(resting, t.maxScrollTop());
    assert.deepEqual(t.tops(), restingRows, "no row moved when the turn ended");
    assert.equal(recorded.slice(before).length, 0, "no glide, up or down");

    // The next prompt leaves right after the end of the turn.
    await t.push(t.event("user/message", { text: "From another device." }), t.event("turn/started", { turnId: "b" }));
    await t.push(t.event("assistant/message", { partId: "short-b", text: "Also done." }));
    await t.push(t.event("turn/stopped", { turnId: "b", reason: "completed" }));
    assert.equal(t.timeline().scrollTop, resting, "a prompt nobody sent here, with room to spare, moves nothing");
    before = recorded.length;
    await act(async () => { beginPendingSend({ sessionId: t.sessionId, text: "Right after the end.", attachments: [] }); });
    await t.push();
    assert.equal(t.promptTop(), PROMPT_TOP, "the new prompt takes the top on the very commit that shows it");
    await t.wait(TURN_END_WAIT_MS);
    assert.equal(t.promptTop(), PROMPT_TOP);
    const glides = recorded.slice(before).map(travel).filter((offset) => !Number.isNaN(offset));
    assert.ok(glides.length > 0 && glides.every((offset) => offset > 0), `everything rises, nothing comes back down (${glides.join(", ")})`);
  } finally {
    await t.cleanup();
  }
});

for (const previousTurn of [false, true]) for (const reducedMotion of [false, true]) for (const growingViewport of [false, true]) {
test(`a short answer (${previousTurn ? "after another turn" : "first in its chat"}, motion ${reducedMotion ? "off" : "on"}${growingViewport ? ", the status dock leaves" : ""}) stays in place when the turn ends`, async () => {
  document.documentElement.dataset.reduceAnimations = String(reducedMotion);
  const t = await mountTimeline({ seed: previousTurn ? ({ turn }) => turn(1, "Earlier prompt.") : undefined });
  try {
    await t.wait(20);
    await t.send("Short prompt.", ["assistant/message", { partId: "short-answer", text: "Done." }]);
    await t.wait(20);
    const beforeEnd = t.timeline().scrollTop;
    const rowsBeforeEnd = t.tops();
    if (previousTurn) {
      assert.equal(t.promptTop(), PROMPT_TOP, "the prompt stands at the top");
      assert.ok(beforeEnd > 0 && t.runway() > 0, "over the blank that must survive completion");
    } else {
      assert.equal(beforeEnd, 0, "the first prompt of a chat already stands there");
      assert.equal(t.runway(), 0, "and needs no blank");
    }

    const before = recorded.length;
    // In the real surface the working-status dock leaves in the same commit.
    if (growingViewport) t.timeline().style.setProperty("--test-viewport-growth", "52px");
    await t.push(t.event("turn/stopped", { turnId: "short", reason: "completed" }));
    await t.wait(TURN_END_WAIT_MS);

    assert.equal(t.timeline().scrollTop, beforeEnd, "ending a short turn does not scroll the transcript");
    assert.deepEqual(t.tops(), rowsBeforeEnd, "ending a short turn does not lower every message");
    assert.equal(recorded.slice(before).length, 0, "and nothing glides");
    // A later observer refresh must not undo the position.
    await act(async () => { t.timeline().classList.add("test-idle-refresh"); });
    assert.equal(t.timeline().scrollTop, beforeEnd);
  } finally {
    await t.cleanup();
    delete document.documentElement.dataset.reduceAnimations;
  }
});
}

for (const next of ["a new prompt", "the reader's scroll", "a longer answer"] as const) {
test(`the blank under a short answer gives way to late layout and to ${next}, and lowers no row`, async () => {
  document.documentElement.dataset.reduceAnimations = "true";
  const t = await mountTimeline({ seed: ({ turn }) => turn(1, "Earlier prompt.") });
  try {
    await t.send("Short prompt.", ["assistant/message", { partId: "short-answer", text: "Done." }]);
    const beforeEnd = t.timeline().scrollTop;
    await t.push(t.event("turn/stopped", { turnId: "short", reason: "completed" }));
    const blank = t.runway();
    assert.ok(blank > 0);
    const answer = [...t.timeline().querySelectorAll<HTMLElement>(":scope > .msg.assistant")].at(-1)!;
    await act(async () => { answer.classList.add("test-late-growth"); });
    assert.equal(t.runway(), blank - 40, "late answer growth consumes the blank");
    assert.equal(t.timeline().scrollTop, beforeEnd, "late growth below the reader does not lower the rows");

    if (next === "the reader's scroll") {
      const scrollTo = async (top: number) => {
        await act(async () => {
          const el = t.timeline();
          el.dispatchEvent(new dom.WheelEvent("wheel", { deltaY: top - el.scrollTop, bubbles: true }) as unknown as Event);
          el.scrollTop = top;
          el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
        });
      };
      await scrollTo(0);
      // The whole transcript stays visible: a control there would only hide
      // itself on tap without moving anything.
      assert.equal(t.timeline().parentElement!.querySelector(".jump-latest") !== null, false,
        "nothing hidden below: no Jump to latest");
      await t.wait(260);
      assert.equal(t.timeline().scrollTop, 0, "the reader stays where they scrolled to");
      await scrollTo(t.maxScrollTop());
      await t.wait(260);
      assert.equal(t.promptTop(), PROMPT_TOP, "the prompt is back in its place, with its blank");
      assert.equal(t.runway(), blank - 40);
      return;
    }
    if (next === "a new prompt") {
      await t.send("Continue.");
      assert.equal(t.promptTop(), PROMPT_TOP, "the new prompt takes the top");
    } else {
      await t.push(t.event("assistant/message", { partId: "short-answer", text: LONG.repeat(4) }));
      assert.ok(layout(t.timeline()).contentBottom + PAD_BOTTOM > VIEW_HEIGHT);
      assert.equal(t.timeline().scrollTop, t.maxScrollTop(), "an overflowing chat follows its real tail");
      assert.equal(answer.getBoundingClientRect().bottom, REST_LINE);
      assert.equal(t.runway(), 0, "a longer answer needs no blank");
    }
    assert.equal(t.floor(), 0, "nothing else is held");
  } finally {
    await t.cleanup();
    delete document.documentElement.dataset.reduceAnimations;
  }
});
}

test("revert: in-place exit, then removal and one glide, then marker and draft", async () => {
  const t = await mountTimeline();
  const originalRewind = api.rewind;
  const originalPreview = api.previewRewindFiles;
  try {
    const seeded = [...t.turn(1, "First prompt."), ...t.turn(2, "Second prompt."), ...t.turn(3, "Third prompt to revert.")];
    await t.push(...seeded);
    const promptSeq = seeded[8]!.seq;
    const answerSeq = seeded[10]!.seq;
    const el = t.timeline();
    assert.equal(el.scrollTop, t.maxScrollTop(), "following at the tail");
    const prompt = el.querySelector<HTMLElement>(`:scope > .msg.user[data-message-seq="${promptSeq}"]`)!;
    const answer = el.querySelector<HTMLElement>(`:scope > .msg.assistant[data-message-seq="${answerSeq}"]`)!;
    assert.ok(prompt && answer);

    let respond!: (event: SessionEvent) => void;
    const requested: number[] = [];
    api.rewind = (_id: string, atSeq: number) => {
      requested.push(atSeq);
      return new Promise<SessionEvent>((resolve) => { respond = resolve; });
    };
    // No file would change: the rollback stays the instant, dialog-free one.
    api.previewRewindFiles = async () => ({ available: false, reason: "no-changes", turnRunning: false, restore: [], keep: [] });
    const before = recorded.length;
    await act(async () => {
      el.querySelector<HTMLButtonElement>(`[data-revert-seq="${promptSeq}"]`)!.click();
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    assert.deepEqual(requested, [promptSeq]);
    assert.equal(document.querySelector(".rewind-files"), null, "no files dialog when nothing on disk changes");
    assert.equal(el.querySelector(".rewind-leaving"), null, "nothing fades before the server confirms");
    assert.equal(recorded.length, before, "nothing moves before the server confirms");

    // The WS confirmation lands first; the request resolves during the exit.
    const marker = t.event("session/rewound", { atSeq: promptSeq });
    await t.push(marker);
    assert.equal(el.querySelector(`:scope > .msg.user[data-message-seq="${promptSeq}"]`), prompt, "the prompt row kept its DOM node");
    assert.equal(el.querySelector(`:scope > .msg.assistant[data-message-seq="${answerSeq}"]`), answer, "the answer row kept its DOM node");
    assert.ok(prompt.classList.contains("rewind-leaving") && answer.classList.contains("rewind-leaving"), "the whole cut leaves together");
    assert.equal(el.querySelector(".rewind-marker"), null, "the marker waits for the exit");
    const exitTop = el.scrollTop;
    await act(async () => { respond(marker); });
    assert.equal(drainComposerReplacement(), undefined, "the draft waits for the glide");

    await t.wait(REWIND_EXIT_MS + 30);
    assert.ok(!prompt.isConnected && !answer.isConnected, "one commit removed the cut");
    assert.equal(el.querySelector(".rewind-marker"), null, "the marker waits for the glide");
    assert.ok(el.scrollTop < exitTop, "the canonical scroll moved to the new tail");
    const glide = recorded.slice(before).filter((animation) => animation.duration === REWIND_GLIDE_MS);
    assert.ok(glide.length > 0 && glide.every((animation) => travel(animation) < 0), "the survivors glide down together");
    assert.equal(drainComposerReplacement(), undefined, "the draft still waits for the glide");

    await t.wait(REWIND_GLIDE_MS + 60);
    assert.ok(el.querySelector(".rewind-marker"), "the marker appears after the glide");
    assert.equal(drainComposerReplacement(), "Third prompt to revert.", "the draft is restored after the glide");
  } finally {
    api.rewind = originalRewind;
    api.previewRewindFiles = originalPreview;
    await t.cleanup();
  }
});

test("revert with changed files: one dialog decides, files restore or conversation only", async () => {
  const t = await mountTimeline();
  const originalRewind = api.rewind;
  const originalPreview = api.previewRewindFiles;
  try {
    const seeded = [...t.turn(1, "First prompt."), ...t.turn(2, "Prompt that edited files.")];
    await t.push(...seeded);
    const promptSeq = seeded.find((event) => event.type === "user/message" && (event.data as { text?: string }).text === "Prompt that edited files.")!.seq;
    const el = t.timeline();
    const calls: Array<{ atSeq: number; files?: string }> = [];
    api.rewind = async (_id: string, atSeq: number, options?: { files?: "restore" | "keep" }) => {
      calls.push({ atSeq, ...(options?.files ? { files: options.files } : {}) });
      return t.event("session/rewound", { atSeq, ...(options?.files === "restore" ? { files: { mode: "restored", restored: 1, kept: 0 } } : {}) });
    };
    api.previewRewindFiles = async () => ({
      available: true,
      turnRunning: false,
      restore: [{ path: "src/a.ts", kind: "modified", additions: 3, deletions: 1 }],
      keep: [{ path: "src/b.ts", reason: "changed-after" }],
    });

    await act(async () => { el.querySelector<HTMLButtonElement>(`[data-revert-seq="${promptSeq}"]`)!.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    assert.deepEqual(calls, [], "nothing rolls back before the person decides");
    const dialog = document.querySelector<HTMLElement>(".rewind-files");
    assert.ok(dialog, "the files dialog opens");
    assert.ok(dialog.textContent?.includes("src/") && dialog.textContent?.includes("a.ts"), "the file to restore is listed");
    const primary = document.querySelector<HTMLButtonElement>(".rewind-files-primary");
    assert.ok(primary, "the restore decision is offered");
    await act(async () => { primary.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    assert.deepEqual(calls, [{ atSeq: promptSeq, files: "restore" }]);
  } finally {
    api.rewind = originalRewind;
    api.previewRewindFiles = originalPreview;
    await t.cleanup();
  }
});

test("an answered question stays in the chat and its answer reverts like a prompt", async () => {
  const t = await mountTimeline();
  const originalRewind = api.rewind;
  try {
    const user = t.event("user/message", { text: "Set up the project." });
    const started = t.event("turn/started", { turnId: `${t.sessionId}-q` });
    const before = t.event("assistant/message", { partId: `${t.sessionId}-before`, text: "One question first." });
    const asked = t.event("question/asked", {
      requestId: "que-db",
      questions: [{ id: "db", prompt: "Which database?", options: [{ value: "pg", label: "Postgres" }, { value: "my", label: "MySQL" }] }],
    });
    await t.push(user, started, before, asked);
    const el = t.timeline();
    assert.equal(el.querySelector(".question-record"), null, "the open stepper owns a pending question");
    const open = el.querySelector<HTMLElement>(`:scope > .msg.question-open[data-message-seq="${asked.seq}"]`);
    assert.ok(open, "the open question is a row of the conversation, not a dock beside it");

    const answered = t.event("question/answered", { requestId: "que-db", answers: { db: "pg" } });
    const after = t.event("assistant/message", { partId: `${t.sessionId}-after`, text: "Using Postgres." });
    await t.push(answered, after, t.event("turn/stopped", { turnId: `${t.sessionId}-q`, reason: "completed" }));
    const record = el.querySelector<HTMLElement>(`:scope > .question-record[data-message-seq="${asked.seq}"]`)!;
    const reply = el.querySelector<HTMLElement>(`:scope > .msg.user.question-answer[data-message-seq="${answered.seq}"]`)!;
    assert.ok(record && reply, "question and answer stay in the conversation");
    assert.match(record.textContent ?? "", /Which database\?/);
    assert.match(reply.textContent ?? "", /Postgres/);
    const rows = [...el.children];
    assert.ok(rows.indexOf(record) < rows.indexOf(reply), "the answer follows its question");

    let respond!: (event: SessionEvent) => void;
    const requested: number[] = [];
    api.rewind = (_id: string, atSeq: number) => {
      requested.push(atSeq);
      return new Promise<SessionEvent>((resolve) => { respond = resolve; });
    };
    await act(async () => {
      el.querySelector<HTMLButtonElement>(`[data-revert-seq="${answered.seq}"]`)!.click();
    });
    assert.deepEqual(requested, [answered.seq], "the cut starts at the answer");

    const marker = t.event("session/rewound", { atSeq: answered.seq });
    await t.push(marker);
    assert.ok(reply.isConnected && reply.classList.contains("rewind-leaving"), "the answer plays the cut's exit");
    assert.equal(record.classList.contains("rewind-leaving"), false, "the question stays");
    await act(async () => { respond(marker); });

    await t.wait(REWIND_EXIT_MS + REWIND_GLIDE_MS + 90);
    assert.ok(!reply.isConnected, "the answer left");
    assert.ok(record.isConnected, "the question kept its row");
    assert.match(record.querySelector(".question-record-status")?.textContent ?? "", /Answer reverted/);
    assert.ok(el.querySelector(".rewind-marker"), "the cut marker appears");
    assert.equal(drainComposerReplacement(), "> Which database?\nPostgres", "the answer returns to the composer");
  } finally {
    api.rewind = originalRewind;
    await t.cleanup();
  }
});

test("an open question is answered in place and hands its row to the record", async () => {
  const t = await mountTimeline();
  const originalAnswer = api.answerQuestion;
  try {
    const asked = t.event("question/asked", {
      requestId: "que-stack",
      questions: [
        { id: "db", prompt: "Which database?", options: [{ value: "pg", label: "Postgres", description: "Relational" }, { value: "my", label: "MySQL" }] },
        { id: "extras", type: "multi", allowOther: true, prompt: "Which extras?", options: [{ value: "cache", label: "Cache" }] },
      ],
    });
    await t.push(t.event("user/message", { text: "Set it up." }), t.event("turn/started", { turnId: "q2" }), asked);
    const el = t.timeline();
    // The stepper hands its row to the record at the click and takes it back
    // after a failure, so it is found again each time.
    const open = () => el.querySelector<HTMLElement>(`:scope > .msg.question-open[data-message-seq="${asked.seq}"]`);
    const row = { querySelector: (s: string) => open()!.querySelector(s), querySelectorAll: (s: string) => open()!.querySelectorAll(s) } as HTMLElement;
    assert.ok(open(), "the stepper renders inside the timeline scrollport");
    assert.equal(document.querySelector(".question-cards"), null, "no separate question dock");
    assert.match(row.querySelector(".question-progress")?.textContent ?? "", /1.*2/);
    assert.match(row.querySelector(".question-prompt")?.textContent ?? "", /Which database\?/);
    assert.match(row.querySelector(".question-option-desc")?.textContent ?? "", /Relational/);

    const next = () => [...row.querySelectorAll<HTMLButtonElement>(".question-actions button")].at(-1)!;
    await act(async () => { row.querySelector<HTMLInputElement>('input[type="radio"]')!.click(); });
    assert.ok(row.querySelector(".question-option.selected"), "the chosen option is marked");
    await act(async () => { next().click(); });
    assert.match(row.querySelector(".question-prompt")?.textContent ?? "", /Which extras\?/);
    assert.equal(row.querySelectorAll(".question-tab.done").length, 1, "the answered step is marked done");

    // Ticking "Other" opens its field; an empty Other is not an answer.
    const boxes = () => [...row.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    await act(async () => { boxes().at(-1)!.click(); });
    assert.ok(row.querySelector(".question-other-input"), "Other reveals its text field");
    assert.equal(next().disabled, true, "an empty Other cannot be submitted");
    await act(async () => { boxes()[0]!.click(); });
    assert.equal(next().disabled, false);

    const sent: JsonObject[] = [];
    let fail = true;
    api.answerQuestion = async (_id: string, _req: string, answers: JsonObject) => {
      sent.push(answers);
      if (fail) throw new Error("offline");
      return undefined as never;
    };
    await act(async () => { next().click(); });
    await t.wait(10);
    assert.deepEqual(sent.at(-1), { db: "pg", extras: ["cache"] }, "the blank Other entry is not sent");
    assert.ok(row.querySelector(".question-error[role=alert]"), "a failed send says so in the card");
    assert.equal(next().disabled, false, "the card is usable again after a failure");

    fail = false;
    await act(async () => { next().click(); });
    await t.wait(10);
    assert.equal(sent.length, 2);
    assert.equal(open(), null, "the stepper leaves at the click");
    assert.match(el.querySelector(`:scope > .question-record[data-message-seq="${asked.seq}"] + .question-answer`)?.textContent ?? "", /Postgres.*Cache/,
      "the answer shows before the server confirms it");

    await t.push(t.event("question/answered", { requestId: "que-stack", answers: { db: "pg", extras: ["cache"] } }));
    assert.equal(el.querySelector(".msg.question-open"), null, "the stepper leaves once the answer is canonical");
    assert.ok(el.querySelector(`:scope > .question-record[data-message-seq="${asked.seq}"]`), "the record takes the row");
  } finally {
    api.answerQuestion = originalAnswer;
    await t.cleanup();
  }
});

// ---- opening an existing chat (packet A3) ---------------------------------------

test("a saved reading position is the first painted position: no intermediate scrollTop", async () => {
  const t = await mountTimeline({
    seed: ({ turn }) => [
      ...turn(1, "Opening prompt one."), ...turn(2, "Opening prompt two."),
      ...turn(3, "Opening prompt three."), ...turn(4, "Opening prompt four."),
    ],
    // The reader had prompt two's row 12px below the top of the reading area.
    anchor: (seeded) => ({ id: seeded[4]!.id, offset: 12, atBottom: false }),
  });
  try {
    const anchored = t.timeline().querySelector<HTMLElement>(`[data-msg-id="ev-${t.sessionId}-5"]`)!;
    assert.ok(anchored, "the anchored row is in the first window");
    assert.equal(anchored.getBoundingClientRect().top, 12, "the row is exactly where the reader left it");
    const landed = t.timeline().scrollTop;
    assert.ok(scrollWrites.length > 0 && scrollWrites.every((top) => top === landed),
      `the first frame took no detour: ${scrollWrites.join(", ")}`);
  } finally {
    await t.cleanup();
  }
});

test("a detached reader's row stays put through late layout above it and the earlier-history host leaving", async () => {
  // History starts at seq 3: the server still advertises earlier events.
  const t = await mountTimeline({
    seed: ({ event, turn }) => {
      event("session/created", { title: "Motion" });
      event("session/renamed", { title: "Motion" });
      return [
        ...turn(1, "Reader prompt one."), ...turn(2, "Reader prompt two."),
        ...turn(3, "Reader prompt three."), ...turn(4, "Reader prompt four."),
      ];
    },
  });
  try {
    const el = t.timeline();
    assert.ok(el.querySelector(":scope > .timeline-earlier"), "the earlier-history host is mounted");
    // The reader scrolls up, deliberately, into the middle of the transcript.
    await act(async () => {
      el.dispatchEvent(new dom.WheelEvent("wheel", { deltaY: -120, bubbles: true }) as unknown as Event);
      el.scrollTop = 180;
      el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
    });
    const rows = [...el.querySelectorAll<HTMLElement>(":scope > .msg")];
    const reading = rows.find((row) => row.getBoundingClientRect().bottom > 0)!;
    const top = reading.getBoundingClientRect().top;
    const above = rows[0]!;
    assert.notEqual(above, reading, "a row above the reader can still settle");

    // Late layout above the reader: a code block / image settles 40px taller.
    await act(async () => { above.classList.add("test-late-growth"); });
    assert.equal(reading.getBoundingClientRect().top, top, "late growth above did not move the reader's row");

    // The whole history is now cached: the host leaves above the reader.
    await t.push(
      { id: `ev-${t.sessionId}-1`, sessionId: t.sessionId, seq: 1, time: Date.now(), type: "session/created", data: { title: "Motion" }, v: 1 } as SessionEvent,
      { id: `ev-${t.sessionId}-2`, sessionId: t.sessionId, seq: 2, time: Date.now(), type: "session/renamed", data: { title: "Motion" }, v: 1 } as SessionEvent,
    );
    assert.equal(el.querySelector(":scope > .timeline-earlier"), null, "the host left once nothing earlier remains");
    assert.equal(reading.getBoundingClientRect().top, top, "the host leaving did not move the reader's row");
  } finally {
    await t.cleanup();
  }
});

/** A live chat opened on its newest events only: the turn's prompt and the
 *  settled turns before it are older history the background backfill brings
 *  later. Returns that history and mounts the tail. */
async function mountLiveTail() {
  let older: SessionEvent[] = [];
  const t = await mountTimeline({
    seed: ({ event, turn }) => {
      older = [
        event("session/created", { title: "Motion" }),
        ...turn(1, "Settled one."), ...turn(2, "Settled two."), ...turn(3, "Settled three."),
        event("user/message", { text: "The long live turn." }),
      ];
      const tail = [event("turn/started", { turnId: "open-long" })];
      for (let step = 1; step <= 6; step += 1) {
        tail.push(
          event("tool/call", { callId: `long-c${step}`, tool: "list", input: { path: "." } }),
          event("tool/result", { callId: `long-c${step}`, tool: "list", output: "README.md" }),
          event("assistant/message", { partId: `long-p${step}`, text: LONG }),
        );
      }
      return tail;
    },
  });
  return { t, older };
}

test("history that lands with an open live turn's prompt moves, lifts and mounts nothing", async () => {
  const { t, older } = await mountLiveTail();
  try {
    const el = t.timeline();
    assert.ok(el.scrollTop > 0, "the tail overflows the view");
    assert.ok(el.querySelector(":scope > .timeline-earlier"), "earlier history is advertised");
    const rows = () => [...el.querySelectorAll<HTMLElement>(":scope > .msg")];
    const count = rows().length;
    const visible = rows().filter((row) => row.getBoundingClientRect().bottom > 0);
    const tops = visible.map((row) => row.getBoundingClientRect().top);
    const scrollTop = el.scrollTop;
    const before = recorded.length;
    // The backfill: older events, the live turn's prompt among them.
    await act(async () => { applyEvents(older); });
    await t.push();
    await t.wait(40);
    const lifts = recorded.slice(before).filter((animation) => Number.isFinite(travel(animation)));
    assert.equal(lifts.length, 0, `no row glides from an unpainted position: ${lifts.map(travel).join(", ")}`);
    assert.deepEqual(visible.map((row) => row.getBoundingClientRect().top), tops,
      "no row the reader sees moved");
    assert.equal(t.runway(), 0, "the prompt that arrived with history is no send: it does not take the top");
    assert.equal(rows().length, count, "the history is held above the window, not mounted under the reader");
    assert.equal(el.scrollTop, scrollTop, "nothing above the reader changed, so neither did the scroll");
  } finally {
    await t.cleanup();
  }
});

test("held history is revealed a chunk at a time as the reader scrolls up to it, without moving their row", async () => {
  const { t, older } = await mountLiveTail();
  try {
    const el = t.timeline();
    await act(async () => { applyEvents(older); });
    await t.push();
    const rows = () => [...el.querySelectorAll<HTMLElement>(":scope > .msg")];
    const count = rows().length;
    // The reader scrolls up, deliberately, to within a screen of the top.
    await act(async () => {
      el.dispatchEvent(new dom.WheelEvent("wheel", { deltaY: -120, bubbles: true }) as unknown as Event);
      el.scrollTop = 120;
      el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
    });
    const reading = rows().find((row) => row.getBoundingClientRect().bottom > 0)!;
    const top = reading.getBoundingClientRect().top;
    await t.wait(40);
    assert.ok(rows().length > count, "the earlier rows were revealed");
    assert.equal(reading.getBoundingClientRect().top, top, "the reader's row stayed where they read it");
  } finally {
    await t.cleanup();
  }
});

const longChat = (turns: number) => ({ turn }: SeedTools) =>
  Array.from({ length: turns }, (_, n) => turn(n + 1, `Prompt ${n + 1}.`)).flat();

async function onPhone(run: () => Promise<void>): Promise<void> {
  const { innerWidth: width, innerHeight: height } = dom;
  dom.happyDOM.setViewport({ width: 390, height: 844 });
  try {
    await run();
  } finally {
    dom.happyDOM.setViewport({ width, height });
  }
}

test("a phone opens a long chat on the rows near its tail; the rest of its window follows without moving them", async () => {
  await onPhone(async () => {
    const t = await mountTimeline({ seed: longChat(35) });
    try {
      const el = t.timeline();
      const rows = () => [...el.querySelectorAll<HTMLElement>(":scope > .msg")];
      assert.equal(rows().length, PHONE_OPENING_ROWS, "only a few screens mount with the chat");
      assert.equal(el.scrollTop, t.maxScrollTop(), "which rests on its tail");
      const visible = rows().filter((row) => row.getBoundingClientRect().bottom > 0);
      const tops = visible.map((row) => row.getBoundingClientRect().top);
      const before = recorded.length;
      const [offset, shift] = [el.scrollTop, timelineShift(el)];
      await t.wait(TIMELINE_FILL_MS + 120);
      assert.equal(rows().length, 70, "the rest of the window mounted by itself");
      assert.deepEqual(visible.map((row) => row.getBoundingClientRect().top), tops, "no row the reader sees moved");
      assert.equal(el.scrollTop, t.maxScrollTop());
      await t.wait(300);
      assert.deepEqual(visible.map((row) => row.getBoundingClientRect().top), tops, "nor once the scroll position has taken them in");
      assert.ok(el.scrollTop > offset);
      assert.equal(timelineShift(el) - shift, el.scrollTop - offset, "which is no way of the reader's");
      assert.equal(recorded.slice(before).filter((animation) => Number.isFinite(travel(animation))).length, 0, "nothing glides");
      // From here on it is the window every chat has: the live turn grows it.
      await t.push(...t.turn(36, "One more."));
      assert.equal(rows().length, 72);
    } finally {
      await t.cleanup();
    }
  });
});

test("a live chat goes on following its tail while the rest of a phone's window mounts", async () => {
  await onPhone(async () => {
    // One chunk more than are waited for: a slow machine can miss one.
    const t = await mountTimeline({ seed: ({ event, turn }) => [
      ...longChat(80)({ event, turn }),
      event("user/message", { text: "Run the suite." }),
      event("turn/started", { turnId: "live" }),
      event("tool/call", { callId: "suite", tool: "bash", input: { command: "npm test" } }),
    ] });
    try {
      const el = t.timeline();
      const step = [...el.querySelectorAll<HTMLElement>(":scope > .activity-group")].at(-1)!;
      // The live line changes its height in place; the browser reports a range
      // that shrank under the view as a scroll.
      const resize = (tall: boolean) => act(async () => {
        step.classList.toggle("test-late-growth", tall);
        el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
      });
      const nextChunk = async () => {
        for (let waited = 0; touchHold(el) === 0; waited += 20) {
          assert.ok(waited < TIMELINE_FILL_MS * 3, "the next rows mount");
          await t.wait(20);
        }
      };
      await resize(true);
      const top = step.getBoundingClientRect().top;
      for (const chunk of [1, 2]) {
        await nextChunk();
        await resize(false);
        assert.ok(Math.abs(step.getBoundingClientRect().top - top) < 1, `chunk ${chunk}: a line that got shorter lowers no row`);
        await resize(true);
        assert.ok(Math.abs(step.getBoundingClientRect().top - top) < 1, `chunk ${chunk}: nor does it move when it is taller again`);
        await act(async () => { while (touchHold(el) !== 0) await sleep(20); });
        assert.ok(Math.abs(step.getBoundingClientRect().top - top) < 1, `chunk ${chunk}: nor once the rows above are taken in`);
      }
      await nextChunk();
      await t.push(t.event("assistant/message", { partId: "live-text", text: LONG }));
      assert.notEqual(touchHold(el), 0, "the text arrived while rows mount above");
      assert.equal(el.scrollTop, t.maxScrollTop(), "and is in view at once, not when they are done");
    } finally {
      await t.cleanup();
    }
  });
});

test("a finger on the chat holds the rest of the window back until it rests", async () => {
  await onPhone(async () => {
    const t = await mountTimeline({ seed: longChat(35) });
    try {
      const el = t.timeline();
      const count = () => el.querySelectorAll(":scope > .msg").length;
      const touch = (type: string) => {
        const event = new dom.Event(type, { bubbles: true });
        Object.assign(event, { touches: type === "touchend" ? [] : [{ clientY: 300 }], changedTouches: [{ clientY: 300 }] });
        el.dispatchEvent(event as unknown as Event);
      };
      await act(async () => { touch("touchstart"); });
      await t.wait(TIMELINE_FILL_MS + 120);
      assert.equal(count(), PHONE_OPENING_ROWS, "nothing mounts under the finger");
      await act(async () => { touch("touchend"); });
      await t.wait(TIMELINE_FILL_MS + 400);
      assert.equal(count(), 70);
    } finally {
      await t.cleanup();
    }
  });
});

test("history that lands on a phone's opening window stays held once that window is filled", async () => {
  await onPhone(async () => {
    let older: SessionEvent[] = [];
    const t = await mountTimeline({
      seed: ({ turn }) => {
        older = Array.from({ length: 10 }, (_, n) => turn(100 + n, `Older ${n}.`)).flat();
        return Array.from({ length: 25 }, (_, n) => turn(n + 1, `Prompt ${n + 1}.`)).flat();
      },
    });
    try {
      const count = () => t.timeline().querySelectorAll(":scope > .msg").length;
      assert.equal(count(), PHONE_OPENING_ROWS);
      await act(async () => { applyEvents(older); });
      await t.push();
      await t.wait(TIMELINE_FILL_MS * 2 + 120);
      assert.equal(count(), 50, "the window the chat opened with, not the history above it");
    } finally {
      await t.cleanup();
    }
  });
});

test("a phone opens a chat left mid-way where it was left, on as many rows as that takes", async () => {
  await onPhone(async () => {
    for (const [prompt, count] of [[33, PHONE_OPENING_ROWS], [17, 70], [5, 70]] as const) {
      let left = { id: "", offset: 120, atBottom: false };
      const t = await mountTimeline({
        seed: longChat(35),
        anchor: (seeded) => (left = { ...left, id: seeded[(prompt - 1) * 4]!.id }),
      });
      try {
        const el = t.timeline();
        const row = el.querySelector<HTMLElement>(`[data-msg-id="${left.id}"]`)!;
        assert.equal(el.querySelectorAll(":scope > .msg").length, count, `left at prompt ${prompt}`);
        assert.equal(restoreScrollDelta(el, row, left), 0, "its row stands where it stood");
        await t.wait(TIMELINE_FILL_MS + 400);
        assert.equal(el.querySelectorAll(":scope > .msg").length, 70);
        assert.equal(restoreScrollDelta(el, row, left), 0, "and still does once the window is filled");
      } finally {
        await t.cleanup();
      }
    }
  });
});

test("a jump to a message above a phone's opening rows brings the whole window with it", async () => {
  await onPhone(async () => {
    let target: SessionEvent | undefined;
    const t = await mountTimeline({
      seed: (tools) => {
        const events = longChat(35)(tools);
        target = events[(10 - 1) * 4];
        return events;
      },
    });
    try {
      const el = t.timeline();
      assert.equal(el.querySelector(`[data-msg-id="${target!.id}"]`), null, "it is not among the opening rows");
      let revealed: Promise<boolean> | undefined;
      await act(async () => { revealed = requestConversationReveal(target!.sessionId, target!.seq, { focus: false }); });
      assert.equal(await revealed, true);
      assert.equal(el.querySelectorAll(":scope > .msg").length, 70);
      const top = el.querySelector(`[data-msg-id="${target!.id}"]`)!.getBoundingClientRect().top;
      assert.ok(top >= 0 && top < VIEW_HEIGHT / 2, `the prompt stands at the top of the view: ${top}`);
      assert.ok(el.scrollTop > VIEW_HEIGHT, "with what led to it above");
    } finally {
      await t.cleanup();
    }
  });
});

test("a jump to a row still held above the view lands on it", async () => {
  await onPhone(async () => {
    let target: SessionEvent | undefined;
    const t = await mountTimeline({
      seed: (tools) => {
        const events = longChat(35)(tools);
        target = events[(10 - 1) * 4];
        return events;
      },
    });
    try {
      const el = t.timeline();
      for (let waited = 0; touchHold(el) === 0 && waited < TIMELINE_FILL_MS * 3; waited += 20) await t.wait(20);
      const row = el.querySelector<HTMLElement>(`[data-msg-id="${target!.id}"]`)!;
      assert.ok(row && touchHold(el) < 0, "the rest of the window has just mounted, beyond the scroll's reach");
      let revealed: Promise<boolean> | undefined;
      await act(async () => { revealed = requestConversationReveal(target!.sessionId, target!.seq, { focus: false }); });
      assert.equal(await revealed, true);
      const top = row.getBoundingClientRect().top;
      assert.ok(top >= 0 && top < VIEW_HEIGHT / 2, `the prompt stands at the top of the view: ${top}`);
      await t.wait(400);
      assert.equal(row.getBoundingClientRect().top, top, "and stays there");
    } finally {
      await t.cleanup();
    }
  });
});

test("a wide window opens a long chat with its whole window", async () => {
  const t = await mountTimeline({ seed: longChat(35) });
  try {
    assert.equal(t.timeline().querySelectorAll(":scope > .msg").length, 70);
  } finally {
    await t.cleanup();
  }
});

test("a session opened mid-turn or idle lands with its tail on the composer edge", async () => {
  const live = await mountTimeline({
    seed: ({ event, turn }) => [
      ...turn(1, "Settled one."), ...turn(2, "Settled two."),
      event("user/message", { text: "Still working on this." }),
      event("turn/started", { turnId: "open-live" }),
      event("tool/call", { callId: "open-c1", tool: "list", input: { path: "." } }),
    ],
  });
  try {
    const tail = [...live.timeline().children].filter((child) => (child as HTMLElement).getBoundingClientRect().height > 0).at(-1)!;
    assert.ok(live.timeline().scrollTop > 0, "the seeded transcript overflows");
    assert.equal(live.timeline().scrollTop, live.maxScrollTop(), "with nothing below its tail");
    assert.equal(tail.getBoundingClientRect().bottom, VIEW_HEIGHT - PAD_BOTTOM,
      "its tail rests on the composer edge, never mid-screen above blank");
  } finally {
    await live.cleanup();
  }
  const idle = await mountTimeline({ seed: ({ turn }) => [...turn(1, "Settled one."), ...turn(2, "Settled two."), ...turn(3, "Settled three.")] });
  try {
    assert.equal(idle.runway() + idle.floor(), 0, "an idle session holds no blank");
    assert.equal(idle.timeline().scrollTop, idle.maxScrollTop(), "its tail rests on the composer edge");
  } finally {
    await idle.cleanup();
  }
});


test("activity owns waiting while reasoning and prose render without typewriter delay", async () => {
  const t = await mountTimeline();
  try {
    await t.push(t.event("user/message", { text: "Think then answer." }));
    assert.equal(t.timeline().querySelector('.msg[role="status"]'), null, "waiting does not add a second status row");
    await t.push(t.event("turn/started", { turnId: "stream" }));
    assert.equal(t.timeline().querySelector('.msg[role="status"]'), null, "waiting does not add a second status row");
    await t.push(t.event("assistant/reasoning-chunk", { partId: "stream", text: "Inspecting the request." }));
    assert.equal(t.timeline().querySelector('.msg[role="status"]'), null);
    assert.match(t.timeline().textContent ?? "", /Inspecting the request\./);
    await t.push(t.event("assistant/chunk", { partId: "stream", text: "The complete incoming chunk." }));
    assert.match(t.timeline().textContent ?? "", /The complete incoming chunk\./);
  } finally {
    await t.cleanup();
  }
});

for (const delivery of [undefined, "steer", "interrupt"] as const) {
  test(`canonical acknowledgement preserves manual reading (${delivery ?? "send"})`, async () => {
    const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
    try {
      await act(async () => { beginPendingSend({ sessionId: t.sessionId, text: "Next prompt.", attachments: [], delivery }); });
      await t.push();
      await t.wait(240);
      const el = t.timeline();
      await act(async () => {
        el.dispatchEvent(new dom.WheelEvent("wheel", { deltaY: -120, bubbles: true }) as unknown as Event);
        el.scrollTop = 180;
        el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
      });
      const reading = [...el.querySelectorAll<HTMLElement>(":scope > .msg")]
        .find((row) => row.getBoundingClientRect().bottom > 0)!;
      const top = reading.getBoundingClientRect().top;
      // Status can arrive before the user event retires the optimistic echo.
      await t.push(t.event("turn/started", { turnId: "next" }));
      assert.equal(reading.getBoundingClientRect().top, top, "status does not restart the same pending send");
      await t.push(t.event("user/message", { text: "Next prompt." }));
      await t.push(t.event("assistant/chunk", { partId: "next", text: LONG }));
      assert.equal(reading.getBoundingClientRect().top, top, "acknowledgement and chunks do not reclaim follow");
    } finally {
      await t.cleanup();
    }
  });
}


for (const reduced of [false, true]) {
  test(`a prompt picked from the history goes to the top, ${reduced ? "at once with motion off" : "gliding"}`, async () => {
    const previous = getUiSettings();
    setUiSettings({ pinLatestPrompt: true, promptBookmarkMovable: false });
    document.documentElement.dataset.reduceAnimations = String(reduced);
    // The island asks for its list the moment it is out, which is on arrival.
    const originalPrompts = api.sessionPrompts;
    api.sessionPrompts = async (id) => ({
      prompts: getState().events[id]!.filter((event) => event.type === "user/message")
        .map((event) => ({ id: event.id, seq: event.seq, preview: String(event.data.text) })),
      beforeSeq: null,
    });
    const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "First."), ...turn(2, "Second.", LONG.repeat(5)), ...turn(3, "Third.", LONG.repeat(5))] });
    try {
      await t.wait(20);
      const rows = [...t.timeline().querySelectorAll<HTMLElement>(":scope > .msg.user")];
      const target = rows[1]!;
      assert.ok(target.getBoundingClientRect().bottom < 0, "the prompt has scrolled away");
      const before = recorded.length;
      const shell = t.timeline().closest(".timeline-shell")!;
      await act(async () => shell.querySelector<HTMLButtonElement>(".prompt-island-button")!.click());
      await t.wait(20);
      const row = [...document.querySelectorAll<HTMLButtonElement>(".prompt-bookmark-peek-button")].find((button) => button.textContent === "Second.")!;
      await act(async () => row.click());
      await t.wait(20);
      assert.equal(target.getBoundingClientRect().top, PROMPT_TOP, "it stands where a sent prompt does");
      assert.equal(document.activeElement, target, "and has the focus");
      const glides = recorded.slice(before).filter((animation) => animation.element.parentElement === t.timeline() && !Number.isNaN(travel(animation)));
      assert.equal(glides.length > 0, !reduced);
      assert.ok(glides.every((animation) => Math.abs(journey(animation)) <= VIEW_HEIGHT), "however far, the rows never travel more than one screen");
      // The reader is at that prompt now: what the agent does next stays below.
      const top = t.timeline().scrollTop;
      await t.push(t.event("assistant/message", { partId: "late", text: "A late note arrives." }));
      assert.equal(t.timeline().scrollTop, top);
    } finally {
      await t.cleanup();
      api.sessionPrompts = originalPrompts;
      delete document.documentElement.dataset.reduceAnimations;
      setUiSettings(previous);
    }
  });
}

test("bookmark hydrates a distant selected prompt beyond twelve chunks, then focuses it", async () => {
  const prefs = getUiSettings();
  setUiSettings({ pinLatestPrompt: true, promptBookmarkMovable: false });
  const originalEvents = api.getEvents;
  const originalPrompts = api.sessionPrompts;
  const requests: Array<{ before: number; limit: number }> = [];
  const t = await mountTimeline({ live: true, seed: ({ turn }) => turn(1, "Latest prompt").map((event, i) => ({ ...event, seq: 26_002 + i })) });
  const latest = getState().events[t.sessionId]!.find((e) => e.type === "user/message")!;
  api.sessionPrompts = async () => ({ prompts: [{ id: "ancient", seq: 2, preview: "Ancient prompt" }, { id: latest.id, seq: latest.seq, preview: "Latest prompt" }], beforeSeq: null });
  api.getEvents = async (id, _after, page) => {
    const before = page!.beforeSeq!;
    const limit = page!.limit!;
    requests.push({ before, limit });
    return Array.from({ length: limit }, (_, i): SessionEvent => {
      const seq = before - limit + i;
      return { id: seq === 2 ? "ancient" : `gap-${seq}`, sessionId: id, seq, time: seq,
        type: seq === 2 ? "user/message" : "test/ignored", data: seq === 2 ? { text: "Ancient prompt" } : {}, v: 1 };
    });
  };
  const focused = () => (document.activeElement as HTMLElement | null)?.dataset.msgId;
  try {
    await act(async () => document.querySelector<HTMLButtonElement>(".prompt-island-button")!.click());
    await t.wait(20);
    const target = [...document.querySelectorAll<HTMLButtonElement>(".prompt-bookmark-peek-button")].find((p) => p.textContent === "Ancient prompt")!;
    assert.ok(target);
    await act(async () => target.click());
    for (let i = 0; i < 100 && focused() !== "ancient"; i++) await t.wait(50);
    assert.equal(requests.length, 13, "the old twelve-page limit must not strand navigation");
    assert.ok(requests.every((r) => r.limit <= 2000));
    assert.equal(getState().events[t.sessionId]![0]!.seq, 2, "loading stops at the selected sequence");
    assert.equal(focused(), "ancient");
  } finally {
    await t.cleanup();
    api.getEvents = originalEvents;
    api.sessionPrompts = originalPrompts;
    setUiSettings(prefs);
  }
});

test("concurrent history readers share one request and failed requests release the flight", async () => {
  const original = api.getEvents;
  const t = await mountTimeline({ live: true, seed: ({ turn }) => turn(1, "Latest").map((event, i) => ({ ...event, seq: 20 + i })) });
  let requests = 0;
  let finish: (events: SessionEvent[]) => void = () => {};
  api.getEvents = () => { requests++; return new Promise((resolve) => { finish = resolve; }); };
  const events = (from: number): SessionEvent[] => Array.from({ length: 5 }, (_, i) => ({ id: `old-${from + i}`, sessionId: t.sessionId,
    seq: from + i, time: 1, type: "test/ignored", data: {}, v: 1 }));
  try {
    const first = loadOlderEvents(t.sessionId, 5);
    const second = loadOlderEvents(t.sessionId, 5);
    assert.equal(requests, 1);
    await act(async () => {
      finish(events(15));
      assert.deepEqual(await Promise.all([first, second]), [true, true]);
    });
    assert.equal(getState().events[t.sessionId]!.length, 9, "joined reads do not duplicate events");
    api.getEvents = async () => { throw new Error("offline"); };
    await assert.rejects(() => loadOlderEvents(t.sessionId, 5), /offline/);
    api.getEvents = async () => events(10);
    await act(async () => assert.equal(await loadOlderEvents(t.sessionId, 5), true));
  } finally { await t.cleanup(); api.getEvents = original; }
});


test("temporary transform overflow cannot ratchet the followed extent", async () => {
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.push(t.event("user/message", { text: "Stream." }), t.event("turn/started", { turnId: "live" }),
      t.event("assistant/chunk", { partId: "live", text: LONG.repeat(5) }));
    await t.wait(300);
    const el = t.timeline();
    const top = el.scrollTop;
    const floor = t.floor();
    // Real browsers include transformed descendants in scrollHeight, while
    // the in-flow tail and its layout height have not changed.
    await act(async () => el.classList.add("test-transform-overflow"));
    await act(async () => el.classList.remove("test-transform-overflow"));
    assert.equal(t.floor(), floor, "animated overflow does not become permanent blank space");
    assert.equal(el.scrollTop, top, "ending a transform does not move the reading position");
  } finally {
    await t.cleanup();
  }
});


test("admission hands the prompt's glide to the canonical row; buffered output carries it on from there", async () => {
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.wait(20);
    const before = recorded.length;
    await act(async () => { beginPendingSend({ sessionId: t.sessionId, text: "Next prompt.", attachments: [] }); });
    await t.push();
    const echo = t.prompt();
    assert.ok(echo.hasAttribute("data-pending-send"));
    const flight = recorded.slice(before).find((animation) => animation.element === echo);
    assert.ok(flight && travel(flight) > 24, "the echo glides up to its place");
    const admitted = recorded.length;
    await t.push(t.event("user/message", { text: "Next prompt." }), t.event("turn/started", { turnId: "next" }));
    const prompt = t.prompt();
    assert.notEqual(prompt, echo);
    assert.equal(t.promptTop(), PROMPT_TOP);
    assert.equal(flight.element, prompt, "the canonical prompt goes on with the echo's own glide");
    assert.equal(flight.cancelled, false);
    assert.equal(recorded.slice(admitted).filter((animation) => animation.element === prompt).length, 0, "nothing starts anew");
    // Buffered output taller than the room below the prompt: the view must
    // follow it past the composer edge, from where the prompt is by then.
    const streamed = recorded.length;
    await t.push(t.event("assistant/chunk", { partId: "next", text: LONG.repeat(6) }));
    assert.ok(t.promptTop() < PROMPT_TOP);
    assert.ok(recorded.slice(streamed).some((animation) => animation.element === prompt && travel(animation) > 24),
      "the canonical prompt glides on instead of snapping when buffered output lands");
    assert.equal(flight.cancelled, true, "one transform owner per row");
  } finally {
    await t.cleanup();
  }
});


for (const delivery of ["steer", "interrupt"] as const) {
  test(`a follow-up (${delivery}) stays at the tail: the work it is about keeps its place in view`, async () => {
    const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
    try {
      await t.wait(20);
      await t.send("Work on this.", ["assistant/chunk", { partId: "work", text: LONG.repeat(6) }]);
      await t.wait(20);
      const answer = [...t.timeline().querySelectorAll<HTMLElement>(":scope > .msg.assistant")].at(-1)!;
      assert.equal(answer.getBoundingClientRect().bottom, REST_LINE);
      await act(async () => { beginPendingSend({ sessionId: t.sessionId, text: "One more thing.", attachments: [], delivery }); });
      await t.push();
      assert.equal(t.prompt().getBoundingClientRect().bottom, REST_LINE, "the follow-up lands on the composer edge");
      assert.equal(answer.getBoundingClientRect().bottom, REST_LINE - 60 - ROW_GAP, "right under the running answer");
      assert.equal(t.runway(), 0);
    } finally {
      await t.cleanup();
    }
  });
}

test("a tall prompt keeps its end in view, so its answer always starts on screen", async () => {
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.wait(20);
    tallPrompt = "A very long brief.";
    await t.send(tallPrompt, ["assistant/chunk", { partId: "tall", text: "On it." }]);
    const box = t.prompt().getBoundingClientRect();
    assert.equal(box.height, 900);
    assert.equal(box.bottom, REST_LINE / 2, "its end stands in the middle of the reading area");
    const answer = [...t.timeline().querySelectorAll<HTMLElement>(":scope > .msg.assistant")].at(-1)!;
    assert.equal(answer.getBoundingClientRect().top, REST_LINE / 2 + ROW_GAP);
  } finally {
    tallPrompt = "";
    await t.cleanup();
  }
});

test("fractional live tail shrink keeps the followed position without rounding tremor", async () => {
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.push(t.event("user/message", { text: "Run a tool." }), t.event("turn/started", { turnId: "live" }),
      t.event("tool/call", { callId: "fractional", tool: "list", input: { path: "." } }));
    await t.wait(520);
    const block = [...t.timeline().querySelectorAll<HTMLElement>(":scope > .activity-group")].at(-1)!;
    assert.ok(block);
    await act(async () => block.classList.add("test-fractional-tall"));
    const before = t.timeline().scrollTop;
    await act(async () => block.classList.replace("test-fractional-tall", "test-fractional-short"));
    assert.ok(Math.abs(t.timeline().scrollTop - before) < 0.001,
      `a 0.4px fold crossing the browser rounding boundary preserves the reading position (${before} -> ${t.timeline().scrollTop})`);
    assert.ok(t.floor() > 0, "the floor covers the fractional lost extent");
  } finally {
    await t.cleanup();
  }
});


test("dock geometry mutation restores live extent before a resize callback is needed", async () => {
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.push(t.event("user/message", { text: "Run a tool." }), t.event("turn/started", { turnId: "live" }),
      t.event("tool/call", { callId: "dock", tool: "list", input: { path: "." } }));
    await t.wait(520);
    const el = t.timeline();
    const top = el.scrollTop;
    const dock = el.closest(".focus-conversation")!.querySelector<HTMLElement>(".conversation-composer-dock")!;
    await act(async () => dock.style.setProperty("--test-dock-growth", "4px"));
    assert.equal(el.scrollTop, top, "the dock mutation pays the native clamp before the next paint");
    assert.ok(t.floor() > 0, "the lost extent is reserved without waiting for ResizeObserver");
  } finally {
    await t.cleanup();
  }
});


test("a pending approval hangs below the live tail and leaves no blank when answered", async () => {
  const off = registerSlot("session.timeline.after", "test.approval", (context) =>
    Array.isArray(context.permissions) && context.permissions.length > 0
      ? createElement("div", { className: "test-approval-card" })
      : null);
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.wait(20);
    await t.send("Run a tool.", ["tool/call", { callId: "guarded", tool: "bash", input: { command: "ls" } }]);
    await t.wait(520);
    const el = t.timeline();
    const tail = () => [...el.querySelectorAll<HTMLElement>(":scope > .msg")]
      .filter((row) => row.offsetHeight > 0).at(-1)!;
    const tailBottom = () => tail().getBoundingClientRect().bottom;
    const resting = tailBottom();
    await t.push(t.event("permission/requested", { requestId: "r1", permission: "bash", patterns: ["ls"], tool: "bash" }));
    await t.wait(520);
    const card = el.querySelector<HTMLElement>(".test-approval-card");
    assert.ok(card, "the approval card renders after the transcript");
    assert.ok(Math.abs(tailBottom() - resting) < 1, "a card that fits below the tail moves no row");
    assert.ok(card.getBoundingClientRect().bottom <= el.clientHeight - PAD_BOTTOM + 1,
      "the card's actions are fully visible above the composer");
    await t.push(t.event("permission/resolved", { requestId: "r1", reply: "once" }));
    assert.equal(el.querySelector(".test-approval-card"), null);
    assert.equal(t.floor(), 0, "the answered card's height is not held as blank space");
    assert.ok(Math.abs(tailBottom() - resting) < 1, "answering moves no row either");
    assert.equal(t.promptTop(), PROMPT_TOP);
    await t.wait(520);
    assert.equal(t.promptTop(), PROMPT_TOP, "nothing moves the rows later");
  } finally {
    off();
    await t.cleanup();
  }
});

test("an approval in a keyboard-shortened viewport rests on the composer edge and glides back when answered", async () => {
  // Like the permissions package: a card after the transcript while a request is pending.
  const off = registerSlot("session.timeline.after", "test.approval", (context) =>
    Array.isArray(context.permissions) && context.permissions.length > 0
      ? createElement("div", { className: "test-approval-card" })
      : null);
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.push(t.event("user/message", { text: "Run a tool." }), t.event("turn/started", { turnId: "live" }),
      t.event("tool/call", { callId: "guarded", tool: "bash", input: { command: "ls" } }));
    await t.wait(520);
    const el = t.timeline();
    // The keyboard opens: the scrollport keeps only the band above it.
    await act(async () => {
      el.style.setProperty("--test-viewport-growth", "-300px");
      el.classList.add("test-keyboard-open");
    });
    await t.wait(520);
    const tail = () => [...el.querySelectorAll<HTMLElement>(":scope > .msg")]
      .filter((row) => row.offsetHeight > 0).at(-1)!;
    const tailBottom = () => tail().getBoundingClientRect().bottom;
    const resting = tailBottom();
    await t.push(t.event("permission/requested", { requestId: "r1", permission: "bash", patterns: ["ls"], tool: "bash" }));
    await t.wait(520);
    const card = el.querySelector<HTMLElement>(".test-approval-card");
    assert.ok(card, "the approval card renders after the transcript");
    assert.ok(Math.abs(card.getBoundingClientRect().bottom - (el.clientHeight - PAD_BOTTOM)) < 1,
      `the card rests on the composer edge, its actions never mid-screen (${card.getBoundingClientRect().bottom})`);
    assert.ok(tailBottom() < resting - 24, "the transcript made room for the part that did not fit");
    const before = recorded.length;
    await t.push(t.event("permission/resolved", { requestId: "r1", reply: "once" }));
    assert.equal(el.querySelector(".test-approval-card"), null);
    assert.equal(t.floor(), 0, "the answered card's height is not held as blank space");
    assert.ok(Math.abs(tailBottom() - resting) < 1,
      `the tail returns to where it rested before the card (${resting} -> ${tailBottom()})`);
    assert.ok(recorded.slice(before).some((animation) => travel(animation) < -24),
      "the rows glide back down from where the reader saw them");
    const prompt = () => [...el.querySelectorAll<HTMLElement>(":scope > .msg.user")].at(-1)!.getBoundingClientRect().top;
    const promptTop = prompt();
    await t.wait(520);
    assert.equal(prompt(), promptTop, "nothing moves the rows a second time");
  } finally {
    off();
    await t.cleanup();
  }
});

const touch = (type: string, touches: Array<{ clientY: number }>, changedTouches = touches) => {
  const event = new dom.Event(type, { bubbles: true, cancelable: true }) as unknown as Event;
  Object.defineProperties(event, { touches: { value: touches }, changedTouches: { value: changedTouches } });
  return event;
};

test("a tap that answers a card under the finger moves no row", async () => {
  const off = registerSlot("session.timeline.after", "test.approval", (context) =>
    Array.isArray(context.permissions) && context.permissions.length > 0
      ? createElement("div", { className: "test-approval-card" })
      : null);
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.push(t.event("user/message", { text: "Run a tool." }), t.event("turn/started", { turnId: "live" }),
      t.event("tool/call", { callId: "guarded", tool: "bash", input: { command: "ls" } }));
    await t.wait(520);
    const el = t.timeline();
    const tailBottom = () => [...el.querySelectorAll<HTMLElement>(":scope > .msg")]
      .filter((row) => row.offsetHeight > 0).at(-1)!.getBoundingClientRect().bottom;
    const resting = tailBottom();
    await t.push(t.event("permission/requested", { requestId: "r1", permission: "bash", patterns: ["ls"], tool: "bash" }));
    await t.wait(520);
    assert.equal(el.querySelector(".test-approval-card") !== null, true);
    // The reader taps Allow: a touch that scrolls nothing.
    await act(async () => {
      el.dispatchEvent(touch("touchstart", [{ clientY: 420 }]));
      el.dispatchEvent(touch("touchend", []));
    });
    await t.push(t.event("permission/resolved", { requestId: "r1", reply: "once" }));
    assert.ok(Math.abs(tailBottom() - resting) < 1, `a tap's own answer moved the rows (${resting} -> ${tailBottom()})`);
    await t.wait(300);
    assert.ok(Math.abs(tailBottom() - resting) < 1, `and nothing moves once the touch has rested (${resting} -> ${tailBottom()})`);
  } finally {
    off();
    await t.cleanup();
  }
});

for (const start of ["hidden resend", "bare turn"] as const) {
test(`a turn that starts without a visible prompt (${start}) keeps the blank under the last one: no row drops`, async () => {
  const t = await mountTimeline();
  try {
    await t.push(...t.turn(1, "Seed prompt one."), ...t.turn(2, "Seed prompt two."), ...t.turn(3, "Seed prompt three."));
    await t.wait(20);
    await t.send("Short answer please.", ["assistant/message", { partId: "short-a", text: "Done." }]);
    await t.push(t.event("turn/stopped", { turnId: "a", reason: "completed" }));
    await t.wait(TURN_END_WAIT_MS);
    assert.ok(t.runway() > 0, "the finished turn keeps the blank under its short answer");
    assert.equal(t.promptTop(), PROMPT_TOP);
    const before = recorded.length;
    if (start === "hidden resend") {
      await t.push(t.event("user/message", { text: "Retry.", hiddenUserMessage: true }), t.event("turn/started", { turnId: "b" }));
    } else {
      await t.push(t.event("turn/started", { turnId: "b" }));
    }
    await t.push(t.event("assistant/chunk", { partId: "b-answer", text: "Picking up again." }));
    assert.equal(t.promptTop(), PROMPT_TOP, "the rows the reader sees stay put");
    assert.equal(recorded.slice(before).filter((animation) => travel(animation) < 0).length, 0, "nothing glides down");
  } finally {
    await t.cleanup();
  }
});
}

// A live turn that keeps adding rows: the view is the reader's as soon as they
// move back up, and follows again once they are back at the tail.
async function mountLiveTools() {
  const previous = getUiSettings();
  setUiSettings({ actionGrouping: "ungrouped", thinkingDisplayMode: "expanded" });
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "Seed one."), ...turn(2, "Seed two.")] });
  await t.wait(20);
  await t.send("Inspect files.");
  let calls = 0;
  const tool = () => t.push(t.event("tool/call", { callId: `call-${++calls}`, tool: "read", input: { path: `f${calls}.ts` } }));
  await tool();
  await t.wait(300);
  const el = t.timeline();
  const tailBottom = () => [...el.querySelectorAll<HTMLElement>(":scope > .execution-row")].at(-1)!.getBoundingClientRect().bottom;
  // Boolean, never the node: a failing assert would serialize the whole DOM.
  const jump = () => el.parentElement!.querySelector(".jump-latest") !== null;
  const scrollBy = async (deltaY: number) => {
    await act(async () => {
      el.dispatchEvent(new dom.WheelEvent("wheel", { deltaY, bubbles: true }) as unknown as Event);
      el.scrollTop += deltaY;
      el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
    });
  };
  /** Rows until the tail is on the composer edge and the view follows it. */
  const fill = async () => {
    const top = el.scrollTop;
    for (let step = 0; step < 30 && el.scrollTop === top; step += 1) await tool();
    assert.ok(el.scrollTop > top && Math.abs(tailBottom() - REST_LINE) <= 0.5, "the view follows the tail on the composer edge");
  };
  return {
    t, el, tool, tailBottom, jump, scrollBy, fill,
    async cleanup() {
      await t.cleanup();
      setUiSettings(previous);
    },
  };
}

test("a small move back up hands the view to the reader: rows keep landing below and never move them", async () => {
  const live = await mountLiveTools();
  const { t, el } = live;
  try {
    assert.equal(live.tailBottom(), PROMPT_TOP + 60 + ROW_GAP + 40, "the first action landed right under the prompt");
    await live.scrollBy(-40);
    const reading = el.scrollTop;
    assert.equal(t.promptTop(), PROMPT_TOP + 40, "the view went where the reader took it");
    assert.equal(live.jump(), false, "the whole tail is visible: no Jump to latest");
    let hidden = 0;
    for (let step = 0; step < 12; step += 1) {
      await live.tool();
      await t.wait(20);
      assert.equal(el.scrollTop, reading, "no new row moves the view");
      const below = live.tailBottom() > REST_LINE + 2;
      if (below) hidden += 1;
      assert.equal(live.jump(), below, "Jump to latest shows once something is hidden below, and only then");
    }
    assert.ok(hidden > 0, "the rows went on past the composer edge");
    // Scrolling back into the tail takes it again.
    await live.scrollBy(t.maxScrollTop() - el.scrollTop);
    assert.equal(live.jump(), false);
    await live.tool();
    await t.wait(20);
    assert.ok(Math.abs(live.tailBottom() - REST_LINE) <= 0.5, "the view follows the tail again");
  } finally {
    await live.cleanup();
  }
});

test("a reader who comes back to within two lines of the tail follows it again, without a jump", async () => {
  const live = await mountLiveTools();
  const { t, el } = live;
  try {
    await live.fill();
    await live.scrollBy(-400);
    assert.ok(live.tailBottom() > REST_LINE, "the tail is hidden below the composer edge");
    assert.ok(live.jump(), "a hidden tail offers Jump to latest");
    // Part of the way back is not back.
    await live.scrollBy(200);
    let top = el.scrollTop;
    await live.tool();
    await t.wait(20);
    assert.equal(el.scrollTop, top, "still the reader's view");
    assert.ok(live.jump());
    // Nearly there counts: nobody has to hit the exact end.
    await live.scrollBy(live.tailBottom() - REST_LINE - 30);
    top = el.scrollTop;
    assert.equal(live.jump(), false, "Jump to latest left");
    const before = recorded.length;
    await live.tool();
    await t.wait(20);
    assert.ok(el.scrollTop > top);
    assert.ok(Math.abs(live.tailBottom() - REST_LINE) <= 0.5, "the next row brings the tail back to the composer edge");
    assert.ok(recorded.slice(before).some((animation) => travel(animation) > 24), "gliding there");
  } finally {
    await live.cleanup();
  }
});

test("momentum that carries a detached reader into the tail reconnects after the input stops", async () => {
  const live = await mountLiveTools();
  const { t, el } = live;
  try {
    await live.fill();
    await live.scrollBy(-400);
    assert.ok(live.jump());
    // One downward flick, then inertia: scroll events with no further input.
    await act(async () => {
      el.dispatchEvent(new dom.WheelEvent("wheel", { deltaY: 40, bubbles: true }) as unknown as Event);
    });
    for (let step = 0; step < 4; step += 1) {
      await t.wait(400);
      await act(async () => {
        el.scrollTop += 100;
        el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
      });
    }
    assert.equal(el.scrollTop, t.maxScrollTop(), "the flick reached the true end");
    assert.equal(live.jump(), false, "inertia past the input lease still reconnects");
  } finally {
    await live.cleanup();
  }
});

// An answer longer than the view, still being written, followed on the edge.
async function mountLongAnswer() {
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  await t.wait(20);
  await t.send("Answer at length.", ["assistant/chunk", { partId: "long", text: LONG.repeat(8) }]);
  await t.wait(20);
  const el = t.timeline();
  const surface = el.closest<HTMLElement>(".focus-conversation")!;
  const last = (selector: string) => [...el.querySelectorAll<HTMLElement>(`:scope > ${selector}`)].at(-1)!;
  const answer = last(".msg.assistant");
  assert.equal(answer.getBoundingClientRect().bottom, REST_LINE);
  return {
    t, el, surface, answer, last,
    dock: surface.querySelector<HTMLElement>(".conversation-composer-dock")!,
    stream: (text = LONG, partId = "long") => t.push(t.event("assistant/chunk", { partId, text })),
    jump: () => el.parentElement!.querySelector<HTMLButtonElement>(".jump-latest"),
    /** How far each row that set off since `from` has to go. */
    glides: (from: number) => recorded.slice(from).filter((animation) => animation.element.parentElement === el)
      .map(travel).filter((offset) => !Number.isNaN(offset)),
  };
}

test("a composer that grows line by line takes the rows along at once, and gives them back when it is idle", async () => {
  const { t, el, dock, answer, stream, glides } = await mountLongAnswer();
  const clock = performance.now;
  try {
    let before = recorded.length;
    for (const grown of [20, 40, 60]) {
      await act(async () => dock.style.setProperty("--test-dock-growth", `${-grown}px`));
      assert.equal(answer.getBoundingClientRect().bottom, REST_LINE - grown, "the newest line stays on the composer");
    }
    assert.deepEqual(glides(before), [], "no row trails behind the composer it stands on");

    before = recorded.length;
    const height = answer.offsetHeight;
    await stream();
    assert.ok(glides(before).length > 0 && glides(before).every((offset) => offset === answer.offsetHeight - height),
      "new text glides, by its own height");

    await t.push(t.event("turn/stopped", { turnId: "long", reason: "completed" }));
    performance.now = () => clock.call(performance) + 2_000;
    before = recorded.length;
    for (const grown of [40, 20, 0]) {
      await act(async () => dock.style.setProperty("--test-dock-growth", `${-grown}px`));
      // The range got shorter under the view, and the browser reports that too.
      await act(async () => { el.dispatchEvent(new dom.Event("scroll") as unknown as Event); });
      assert.equal(answer.getBoundingClientRect().bottom, REST_LINE - grown, "the rows come down with the composer, line by line");
    }
    assert.deepEqual(glides(before), []);
    assert.equal(t.floor(), 0);
  } finally {
    performance.now = clock;
    await t.cleanup();
  }
});

test("between turns the rows come down with the composer also for a reader who came back to the end by hand", async () => {
  const { t, el, dock, answer } = await mountLongAnswer();
  const clock = performance.now;
  try {
    await t.push(t.event("turn/stopped", { turnId: "long", reason: "completed" }));
    performance.now = () => clock.call(performance) + 2_000;
    await act(async () => dock.style.setProperty("--test-dock-growth", "-60px"));
    await t.scrollUpTo(el.scrollTop - 200);
    await act(async () => {
      el.dispatchEvent(new dom.WheelEvent("wheel", { deltaY: 240, bubbles: true }) as unknown as Event);
      el.scrollTop = t.maxScrollTop();
      el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
    });
    for (const grown of [60, 40, 20, 0]) {
      await act(async () => dock.style.setProperty("--test-dock-growth", `${-grown}px`));
      assert.equal(answer.getBoundingClientRect().bottom, REST_LINE - grown);
      assert.equal(t.floor(), 0, "no blank opens under them");
    }
  } finally {
    performance.now = clock;
    await t.cleanup();
  }
});

test("a draft that comes and goes inside the blank under the tail moves no row", async () => {
  const { t, dock, answer } = await mountLongAnswer();
  const clock = performance.now;
  try {
    // The status dock leaves while the turn still runs: its height stays blank.
    await act(async () => dock.style.setProperty("--test-dock-growth", "60px"));
    assert.equal(answer.getBoundingClientRect().bottom, REST_LINE);
    await t.push(t.event("turn/stopped", { turnId: "long", reason: "completed" }));
    performance.now = () => clock.call(performance) + 2_000;
    for (const left of [40, 20, 40, 60]) {
      await act(async () => dock.style.setProperty("--test-dock-growth", `${left}px`));
      assert.equal(answer.getBoundingClientRect().bottom, REST_LINE);
    }
  } finally {
    performance.now = clock;
    await t.cleanup();
  }
});

test("the keyboard opens and closes under a short answer: no row moves", async () => {
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.wait(20);
    await t.send("Short, please.", ["assistant/message", { partId: "short", text: "Done." }]);
    const surface = t.timeline().closest<HTMLElement>(".focus-conversation")!;
    const rows = t.tops();
    for (const keyboard of ["-300px", "0px"]) {
      surface.style.setProperty("--test-keyboard", keyboard);
      await act(async () => { t.timeline().classList.toggle("test-resized"); });
      assert.deepEqual(t.tops(), rows);
      assert.equal(t.promptTop(), PROMPT_TOP);
    }
  } finally {
    await t.cleanup();
  }
});

test("the keyboard opens and closes over a long answer: its newest line stays on the composer both ways", async () => {
  const { t, el, surface, answer } = await mountLongAnswer();
  try {
    for (const keyboard of [-300, 0]) {
      surface.style.setProperty("--test-keyboard", `${keyboard}px`);
      await act(async () => { el.classList.toggle("test-resized"); });
      assert.equal(answer.getBoundingClientRect().bottom, REST_LINE + keyboard);
      assert.equal(t.floor(), 0, "no blank is held under it");
    }
  } finally {
    await t.cleanup();
  }
});

/** A tool step below the long answer, its line on the composer edge. */
async function mountStep() {
  const mounted = await mountLongAnswer();
  const { t, last } = mounted;
  await t.push(t.event("tool/call", { callId: "look", tool: "list", input: { path: "." } }));
  await t.wait(20);
  const block = last(".activity-group");
  assert.equal(block.getBoundingClientRect().bottom, REST_LINE);
  return {
    ...mounted, block,
    /** Press its line, and let what that shows unfold (or fold). */
    press: async (size: "test-open-row" | "test-tall-row") => {
      const control = block.querySelector<HTMLElement>("[aria-expanded]")!;
      const opens = control.getAttribute("aria-expanded") === "false";
      await act(async () => control.click());
      await act(async () => block.classList.toggle(size, opens));
      assert.equal(control.getAttribute("aria-expanded"), String(opens));
    },
  };
}

test("a step the reader opens at the composer edge rises into view, and the view follows on", async () => {
  const { t, last, stream, jump, block, press, glides } = await mountStep();
  try {
    const before = recorded.length;
    await press("test-open-row");
    assert.equal(block.getBoundingClientRect().bottom, REST_LINE, "all of it is shown above the composer");
    assert.ok(glides(before).length > 0 && glides(before).every((offset) => offset === 120), "the rows glide up by what it needs");
    // Lines that arrive while it unfolds are no reason to stop following.
    await stream(LONG, "after");
    await t.wait(520);
    assert.equal(last(".msg.assistant").getBoundingClientRect().bottom, REST_LINE);
    assert.equal(jump(), null);
    const top = block.getBoundingClientRect().top;
    await press("test-open-row");
    assert.equal(block.getBoundingClientRect().top, top, "closing it leaves the pressed line under the pointer");
  } finally {
    await t.cleanup();
  }
});

test("a step taller than half the screen shows its beginning; closed again, the view follows on", async () => {
  const { t, last, stream, jump, block, press } = await mountStep();
  try {
    const line = block.getBoundingClientRect().top;
    await press("test-tall-row");
    await t.wait(520);
    const top = block.getBoundingClientRect().top;
    assert.equal(top, line - REST_LINE / 2, "the pressed line makes room and stays in view");
    assert.ok(jump(), "what is still below the composer edge is one press away");
    await press("test-tall-row");
    assert.equal(block.getBoundingClientRect().top, top, "closing it moves nothing");
    assert.equal(jump(), null);
    await stream(LONG, "after");
    assert.ok(last(".msg.assistant").getBoundingClientRect().bottom <= REST_LINE, "the next lines fill the blank");
    await stream(LONG.repeat(4), "after");
    assert.equal(last(".msg.assistant").getBoundingClientRect().bottom, REST_LINE, "and are followed again");
  } finally {
    await t.cleanup();
  }
});

test("a reader up in the history sees what they open too, and stays there", async () => {
  const { t, el, stream, jump, block, press } = await mountStep();
  const scrollBy = (px: number) => act(async () => {
    el.scrollTop += px;
    el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
  });
  try {
    await stream(LONG.repeat(6), "after");
    await t.wait(20);
    // Up in the history, the step's line on the composer edge.
    await scrollBy(block.getBoundingClientRect().bottom - REST_LINE);
    assert.equal(block.getBoundingClientRect().bottom, REST_LINE);
    await press("test-open-row");
    await t.wait(520);
    assert.equal(block.getBoundingClientRect().bottom, REST_LINE, "it rises into view");
    const reading = el.scrollTop;
    await stream(LONG, "after");
    assert.equal(el.scrollTop, reading, "and nothing below takes the view");
    assert.ok(jump());
    await press("test-open-row");
    // Half-way up the screen there is room for it: nothing moves.
    await scrollBy(200);
    const top = block.getBoundingClientRect().top;
    await press("test-open-row");
    await t.wait(520);
    assert.equal(block.getBoundingClientRect().top, top);
  } finally {
    await t.cleanup();
  }
});

test("a step opened over the blank below a prompt leaves the view following", async () => {
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.wait(20);
    await t.send("Look around.", ["tool/call", { callId: "look", tool: "list", input: { path: "." } }]);
    await t.wait(20);
    const block = [...t.timeline().querySelectorAll<HTMLElement>(":scope > .activity-group")].at(-1)!;
    await act(async () => block.querySelector<HTMLElement>("[aria-expanded]")!.click());
    await act(async () => block.classList.add("test-tall-row"));
    await t.wait(520);
    assert.equal(t.promptTop(), PROMPT_TOP, "it fits: the prompt stays at the top");
    await t.push(t.event("assistant/chunk", { partId: "after", text: LONG.repeat(6) }));
    assert.equal([...t.timeline().querySelectorAll<HTMLElement>(":scope > .msg.assistant")].at(-1)!.getBoundingClientRect().bottom, REST_LINE);
  } finally {
    await t.cleanup();
  }
});

test("text being selected does not slide away under the pointer", async () => {
  const { t, el, answer, stream, jump } = await mountLongAnswer();
  const select = (on: boolean) => act(async () => {
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    if (on) {
      const range = document.createRange();
      range.selectNodeContents(answer);
      selection.addRange(range);
    }
    document.dispatchEvent(new Event("selectionchange"));
  });
  try {
    const reading = el.scrollTop;
    await select(true);
    await stream(" A line that arrives while the reader selects, and wraps once.");
    assert.equal(el.scrollTop, reading);
    await select(false);
    assert.equal(answer.getBoundingClientRect().bottom, REST_LINE, "a line or two behind, the view catches up");
    const again = el.scrollTop;
    await select(true);
    await stream();
    await select(false);
    assert.equal(el.scrollTop, again, "further behind, it stays with what they were reading");
    assert.ok(jump(), "and the newest text is one press away");
  } finally {
    document.getSelection()?.removeAllRanges();
    await t.cleanup();
  }
});

test("a view that something else moved (find in page, a focused link) stays where it was taken", async () => {
  const { t, el, stream, jump } = await mountLongAnswer();
  try {
    await act(async () => {
      el.scrollTop -= 300;
      el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
    });
    const top = el.scrollTop;
    await stream();
    assert.equal(el.scrollTop, top);
    assert.ok(jump());
  } finally {
    await t.cleanup();
  }
});

test("a prompt from the queue or another device stays at the tail like any other row", async () => {
  const { t, last, stream } = await mountLongAnswer();
  try {
    await t.push(t.event("turn/stopped", { turnId: "long", reason: "completed" }));
    await t.push(t.event("user/message", { text: "From the queue." }), t.event("turn/started", { turnId: "queued" }));
    assert.equal(t.prompt().getBoundingClientRect().bottom, REST_LINE);
    assert.equal(t.runway(), 0, "nobody here asked for the top of the view");
    await stream(LONG, "queued");
    assert.equal(last(".msg.assistant").getBoundingClientRect().bottom, REST_LINE);
  } finally {
    await t.cleanup();
  }
});

test("from far up the chat a sent prompt, and a press on Jump to latest, come in as one page of travel", async () => {
  const t = await mountTimeline({ seed: ({ turn }) => Array.from({ length: 12 }, (_, n) => turn(n + 1, `Seed prompt ${n + 1}.`, LONG.repeat(5))).flat() });
  try {
    const el = t.timeline();
    const glides = (from: number) => recorded.slice(from).map(journey).filter((offset) => !Number.isNaN(offset));
    await t.wait(20);
    await t.scrollUpTo(400);
    assert.ok(t.maxScrollTop() - el.scrollTop > 5 * VIEW_HEIGHT);
    let before = recorded.length;
    await act(async () => el.parentElement!.querySelector<HTMLButtonElement>(".jump-latest")!.click());
    assert.equal(el.scrollTop, t.maxScrollTop());
    assert.ok(glides(before).length > 0 && glides(before).every((offset) => offset === VIEW_HEIGHT), glides(before).join(", "));
    await t.push(t.event("assistant/message", { partId: "late", text: "A late note arrives." }));
    assert.equal(el.scrollTop, t.maxScrollTop(), "and the view follows again");

    await t.scrollUpTo(400);
    before = recorded.length;
    await t.send("From up here.");
    assert.equal(t.promptTop(), PROMPT_TOP);
    assert.ok(glides(before).length > 0 && glides(before).every((offset) => offset > 0 && offset <= VIEW_HEIGHT), glides(before).join(", "));
  } finally {
    await t.cleanup();
  }
});

/** The reported order: tools, a text, then
 *  the question about it with the call that asks it. */
async function askAbout(text: string, height: number) {
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  await t.wait(20);
  await t.send("Show me variants.",
    ["tool/call", { callId: "r1", tool: "Read", input: {} }], ["tool/result", { callId: "r1", tool: "Read", output: "ok" }],
    ["assistant/message", { partId: "proposal", text }]);
  await t.wait(20);
  const el = t.timeline();
  const last = (selector: string) => [...el.querySelectorAll<HTMLElement>(`:scope > ${selector}`)].at(-1)!;
  const proposal = last(".msg.assistant");
  questionHeight = height;
  await t.push(t.event("tool/call", { callId: "que", tool: "AskUserQuestion", input: {} }));
  await t.push(t.event("question/asked", {
    requestId: "que", questions: [{ id: "db", prompt: "Which variant?", options: [{ value: "a", label: "A" }] }],
  }));
  return { t, el, last, proposal, card: () => last(".question-open"), jump: () => el.parentElement!.querySelector(".jump-latest") !== null };
}

for (const [height, name] of [[700, "taller than the view"], [300, "that fits"]] as const) {
  test(`a question ${name} under a long answer shows its beginning and leaves the end of the answer in view`, async () => {
    const { t, last } = await mountLongAnswer();
    questionHeight = height;
    try {
      await t.push(t.event("question/asked", {
        requestId: "que", questions: [{ id: "db", prompt: "Which database?", options: [{ value: "pg", label: "Postgres" }] }],
      }));
      const card = last(".question-open").getBoundingClientRect();
      assert.ok(card.top < REST_LINE - 100 && card.top > REST_LINE / 2, `the question begins low in the view (${card.top})`);
    } finally {
      questionHeight = 0;
      await t.cleanup();
    }
  });
}

test("a question that fits with its text opens below it and moves nothing", async () => {
  const { t, card } = await askAbout("Which one do you like?", 300);
  try {
    assert.equal(t.promptTop(), PROMPT_TOP);
    assert.ok(card().getBoundingClientRect().bottom <= REST_LINE);
  } finally {
    questionHeight = 0;
    await t.cleanup();
  }
});

test("Jump to latest goes to the end of an open question", async () => {
  const { t, el, card } = await askAbout(LONG.repeat(2), 420);
  try {
    await act(async () => { el.parentElement!.querySelector<HTMLButtonElement>(".jump-latest")!.click(); });
    assert.equal(card().getBoundingClientRect().bottom, REST_LINE);
    assert.equal(el.parentElement!.querySelector(".jump-latest") === null, true);
  } finally {
    questionHeight = 0;
    await t.cleanup();
  }
});

test("an opening question never pushes the text it is about out of view, and the view follows again once it is answered", async () => {
  const { t, el, proposal, card, jump } = await askAbout(LONG.repeat(2), 420);
  try {
    assert.equal(el.querySelectorAll(":scope > .activity-group").length, 1, "the asking call is no step of its own");
    assert.equal(proposal.nextElementSibling === card(), true, "the text stands directly above the card");
    assert.equal(proposal.classList.contains("progress-update"), false, "and reads like an answer");
    assert.equal(proposal.getBoundingClientRect().top, PROMPT_TOP, "its first line stands at the top");
    assert.ok(card().getBoundingClientRect().top < REST_LINE);
    assert.ok(jump(), "the rest of the card is one press away");
    // Another commit pulls nothing.
    await t.push(t.event("tool/output", { callId: "que", tool: "AskUserQuestion", output: "" }));
    assert.equal(proposal.getBoundingClientRect().top, PROMPT_TOP);

    await t.push(t.event("question/answered", { requestId: "que", answers: { db: "a" } }));
    assert.equal(proposal.classList.contains("progress-update"), false);
    await t.push(t.event("assistant/message", { partId: "next", text: LONG.repeat(6) }));
    assert.equal(jump(), false, "the view follows the work that goes on");
  } finally {
    questionHeight = 0;
    await t.cleanup();
  }
});

test("the text a question is about begins below the floating prompt bookmark", async () => {
  bookmarkBottom = 40;
  const { t, el, proposal } = await askAbout(LONG.repeat(2), 420);
  try {
    assert.ok(el.closest(".timeline-viewport")!.querySelector(".prompt-island"), "the bookmark is there");
    assert.equal(proposal.getBoundingClientRect().top, PROMPT_TOP + 40);
  } finally {
    questionHeight = 0;
    bookmarkBottom = 0;
    await t.cleanup();
  }
});

test("a picture that arrives after the question opened does not push the text out either", async () => {
  const { t, proposal, card } = await askAbout(LONG, 340);
  try {
    assert.equal(card().getBoundingClientRect().bottom <= REST_LINE, true, "both fit at first");
    // The model grows a row by 40px; the card grows for the rest.
    await act(async () => { questionHeight = 480; proposal.classList.add("test-late-growth"); });
    await t.push(t.event("tool/output", { callId: "que", tool: "AskUserQuestion", output: "" }));
    assert.equal(proposal.getBoundingClientRect().top, PROMPT_TOP);
  } finally {
    questionHeight = 0;
    await t.cleanup();
  }
});

test("a reader who went up the history while a question waits is not pulled down by its answer", async () => {
  const { t, el } = await askAbout(LONG.repeat(2), 420);
  try {
    await t.scrollUpTo(40);
    await t.push(t.event("question/answered", { requestId: "que", answers: { db: "a" } }),
      t.event("assistant/message", { partId: "next", text: LONG.repeat(6) }));
    assert.equal(el.scrollTop, 40);
  } finally {
    questionHeight = 0;
    await t.cleanup();
  }
});

// A long session renders a sliding window of its newest rows (timelineWindow.ts):
// every row a live turn adds unmounts the oldest one, far above the reader.
// That history leaving is not a fold: it must neither be held as blank below
// the tail nor move the rows the reader sees.
const TALL = LONG.repeat(5);
const longSession = ({ turn }: SeedTools) =>
  Array.from({ length: 75 }, (_, index) => turn(index + 1, `Seed prompt ${index + 1}.`, TALL)).flat();
const oldestRow = (el: HTMLElement) => el.querySelector<HTMLElement>(":scope > .msg, :scope > .activity-group")!;

test("the sliding window of a long session moves no live row when a tall old row leaves", async () => {
  const t = await mountTimeline({ seed: longSession });
  try {
    const el = t.timeline();
    await t.wait(20);
    await t.send("Keep going.");
    await t.wait(520);
    const oldest = oldestRow(el);
    assert.ok(oldest.matches(".msg.assistant") && oldest.offsetHeight >= VIEW_HEIGHT,
      "the oldest rendered row is a tall answer that the window drops next");
    const prompt = t.prompt();
    assert.equal(t.promptTop(), PROMPT_TOP, "the live prompt stands at the top");
    const before = recorded.length;
    const chunk = t.event("assistant/chunk", { partId: "interim", text: "Checking the next file." });
    await t.push(chunk);
    assert.equal(oldest.isConnected, false, "the window slid past the tall answer");
    const row = el.querySelector<HTMLElement>(`:scope > .msg.assistant[data-message-seq="${chunk.seq}"]`)!;
    assert.ok(row, "the interim answer row is mounted");
    assert.equal(row.getBoundingClientRect().top, PROMPT_TOP + 60 + ROW_GAP,
      `the new row lands right under the prompt, inside the reading area (${row.getBoundingClientRect().top})`);
    assert.equal(t.floor(), 0, "history leaving above the reader is not held as blank");
    assert.equal(t.promptTop(), PROMPT_TOP, "the prompt did not move");
    assert.equal(recorded.slice(before).filter((animation) => animation.element === prompt).length, 0,
      "nothing glides: the window's slide is invisible");
  } finally {
    await t.cleanup();
  }
});

test("the sliding window of a long session never moves the rows of a reader who scrolled up a little", async () => {
  const previous = getUiSettings();
  setUiSettings({ actionGrouping: "ungrouped", thinkingDisplayMode: "expanded" });
  const t = await mountTimeline({ seed: longSession });
  try {
    const el = t.timeline();
    await t.wait(20);
    await t.send("Inspect files.");
    await t.wait(520);
    // Scrolled up a little over the live runway: new rows fill down below.
    await act(async () => {
      el.dispatchEvent(new dom.WheelEvent("wheel", { deltaY: -40, bubbles: true }) as unknown as Event);
      el.scrollTop -= 40;
      el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
    });
    const oldest = oldestRow(el);
    assert.ok(oldest.matches(".msg.assistant") && oldest.offsetHeight >= VIEW_HEIGHT,
      "the oldest rendered row is a tall answer that the window drops next");
    const prompt = [...el.querySelectorAll<HTMLElement>(":scope > .msg.user")].at(-1)!;
    const promptTop = prompt.getBoundingClientRect().top;
    await t.push(t.event("tool/call", { callId: "read-1", tool: "read", input: { path: "a.ts" } }));
    await t.wait(60);
    assert.equal(oldest.isConnected, false, "the window slid past the tall answer");
    assert.equal(prompt.getBoundingClientRect().top, promptTop, "the rows the reader holds stay where they are");
    const row = [...el.querySelectorAll<HTMLElement>(":scope > .execution-row")].at(-1)!;
    assert.ok(row.getBoundingClientRect().bottom <= VIEW_HEIGHT - PAD_BOTTOM, "the new row fills the runway in view");
    assert.equal(t.floor(), 0, "history leaving above the reader is not held as blank");
  } finally {
    await t.cleanup();
    setUiSettings(previous);
  }
});

test("a live tail shrink taller than the room above it glides down instead of lifting the tail out of view", async () => {
  const t = await mountTimeline({ seed: ({ turn }) => [...turn(1, "History one."), ...turn(2, "History two.")] });
  try {
    await t.push(t.event("user/message", { text: "Think it through." }), t.event("turn/started", { turnId: "live" }),
      t.event("tool/call", { callId: "tall", tool: "list", input: { path: "." } }));
    await t.wait(520);
    const el = t.timeline();
    const block = [...el.querySelectorAll<HTMLElement>(":scope > .activity-group")].at(-1)!;
    // The reader opens the live block: it grows past the composer edge, and
    // the view follows its end there.
    await act(async () => block.classList.add("test-tall-row"));
    await t.wait(300);
    assert.equal(block.getBoundingClientRect().bottom, VIEW_HEIGHT - PAD_BOTTOM, "the tall block rests on the composer edge");
    // Then folds it again: 356px leave the tail at once.
    await act(async () => block.classList.remove("test-tall-row"));
    await t.wait(520);
    const bottom = block.getBoundingClientRect().bottom;
    assert.ok(bottom >= VIEW_HEIGHT / 4 - 0.5,
      `held blank never lifts the tail into the top quarter of the reading area (${bottom})`);
    assert.ok(bottom <= VIEW_HEIGHT - PAD_BOTTOM + 0.5, `the tail stays in view (${bottom})`);
  } finally {
    await t.cleanup();
  }
});

test("Jump to latest only shows while something is hidden below a detached reader", async () => {
  const t = await mountTimeline({ seed: ({ turn }) => [1, 2, 3, 4, 5, 6].flatMap((n) => turn(n, `Seed prompt ${n}.`)) });
  try {
    const el = t.timeline();
    const jump = () => el.parentElement!.querySelector(".jump-latest") !== null;
    const scrollBy = async (deltaY: number) => {
      await act(async () => {
        el.dispatchEvent(new dom.WheelEvent("wheel", { deltaY, bubbles: true }) as unknown as Event);
        el.scrollTop += deltaY;
        el.dispatchEvent(new dom.Event("scroll") as unknown as Event);
      });
    };
    assert.ok(t.maxScrollTop() > 0 && el.scrollTop === t.maxScrollTop(), "a finished overflowing chat rests at its end");
    // One slow tick up detaches, but the whole tail is still in view.
    await scrollBy(-1);
    assert.equal(jump(), false, "nothing hidden below: no Jump to latest");
    // A new row lands below the still reader: now there is something to jump to.
    const top = el.scrollTop;
    await t.push(t.event("assistant/message", { partId: "late", text: "A late note arrives." }));
    await t.wait(60);
    assert.equal(el.scrollTop, top, "the detached reader did not move");
    assert.equal(jump(), true, "a row below the composer edge brings the control back");
  } finally {
    await t.cleanup();
  }
});

/** A second finished chat, in the store and ready to switch to. */
async function seedOtherChat(t: Awaited<ReturnType<typeof mountTimeline>>, anchor?: (id: string) => object) {
  const id = `${t.sessionId}-other`;
  const events = [1, 2, 3, 4, 5, 6].map((seq) => ({
    id: `${id}-${seq}`, sessionId: id, seq, time: seq, v: 1,
    type: seq % 2 ? "user/message" : "assistant/message",
    data: seq % 2 ? { text: `Other chat prompt ${seq}.` } : { partId: `${id}-p${seq}`, text: LONG },
  } as SessionEvent));
  if (anchor) sessionStorage.setItem(`polyth.timelineAnchor.${id}`, JSON.stringify(anchor(id)));
  await act(async () => {
    setSessions(PROJECT, [
      { id: t.sessionId, projectId: PROJECT, title: "Motion", status: "idle", createdAt: 1, updatedAt: 1 },
      { id, projectId: PROJECT, title: "Other", status: "idle", createdAt: 1, updatedAt: 1 },
    ]);
    for (const event of events) applyEvent(event);
  });
  return id;
}

const FOUR_TURNS = ({ turn }: SeedTools) => [
  ...turn(1, "Return prompt one."), ...turn(2, "Return prompt two."),
  ...turn(3, "Return prompt three."), ...turn(4, "Return prompt four."),
];

test("a chat switch never records the next chat's position as the chat being left", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    assert.equal(t.timeline().scrollTop, t.maxScrollTop(), "the chat opened on its newest messages");
    // The next chat was left scrolled up: its row and its detached flag are
    // what the scroller holds once it has committed.
    const other = await seedOtherChat(t, (id) => ({ id: `${id}-3`, offset: 0, atBottom: false }));
    await t.show(other);
    const record = JSON.parse(sessionStorage.getItem(`polyth.timelineAnchor.${t.sessionId}`) ?? "null") as { id: string | null; atBottom: boolean } | null;
    assert.notEqual(record?.id?.startsWith(other) ?? false, true, `kept the other chat's row: ${JSON.stringify(record)}`);
    assert.equal(record?.atBottom, true, "the chat was left following its tail");
  } finally {
    await t.cleanup();
  }
});

test("returning to a recently left chat opens on its newest messages", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    const other = await seedOtherChat(t, (id) => ({ id: `${id}-3`, offset: 0, atBottom: false }));
    await t.show(other);
    await t.show(t.sessionId);
    assert.equal(t.timeline().scrollTop, t.maxScrollTop(), "back on the newest messages");
    assert.equal(t.timeline().parentElement?.querySelector(".jump-latest") ?? null, null, "and nothing to jump to");
  } finally {
    await t.cleanup();
  }
});

test("leaving a chat scrolled up through a surface that replaces the transcript still returns to its newest messages", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    await t.scrollUpTo(120);
    const left = () => JSON.parse(sessionStorage.getItem(`polyth.timelineAnchor.${t.sessionId}`) ?? "null") as { atBottom: boolean } | null;
    assert.equal(left()?.atBottom, false, "reading mid-chat is recorded while it lasts");
    // New chat, or a slow open's placeholder: the Timeline unmounts.
    await act(async () => activateSession(null));
    await t.hide();
    assert.equal(left()?.atBottom, true);
    await t.show(t.sessionId);
    assert.equal(t.timeline().scrollTop, t.maxScrollTop(), "back on the newest messages");
  } finally {
    await t.cleanup();
  }
});

test("a remount of the chat that stays open keeps the reading position", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    await t.scrollUpTo(120);
    await t.hide();
    await t.show(t.sessionId);
    assert.equal(t.timeline().parentElement?.querySelector(".jump-latest") !== null, true, "still detached from the tail");
    assert.notEqual(t.timeline().scrollTop, t.maxScrollTop());
  } finally {
    await t.cleanup();
  }
});

test("a saved position whose row no longer exists falls back to the newest messages", async () => {
  const t = await mountTimeline({
    seed: FOUR_TURNS,
    anchor: () => ({ id: "a-row-that-is-gone", offset: 0, atBottom: false }),
  });
  try {
    assert.equal(t.timeline().scrollTop, t.maxScrollTop(), "no stranded, detached first frame");
  } finally {
    await t.cleanup();
  }
});

// ---- a finger owns the scroll ---------------------------------------------------
// Touch WebKit scrolls off the main thread, and a scroll write stops the glide
// it lands in. Layout that moves from above a reader who scrolls by touch is
// held at the top runway (`--timeline-touch-hold`), between two gestures too,
// and becomes scroll position only at rest. What the view does write is a
// distance: a place would take back whatever the finger did in the meantime.

const TOUCH_SCROLL_REST_MS = 150;
const scrollEvent = () => new dom.Event("scroll") as unknown as Event;
const touchHold = (el: HTMLElement) => cssPx(el, "--timeline-touch-hold");
/** A finger drags the transcript toward history to `top` and stays down. */
async function dragTo(el: HTMLElement, top: number) {
  await act(async () => {
    el.dispatchEvent(touch("touchstart", [{ clientY: 300 }]));
    el.dispatchEvent(touch("touchmove", [{ clientY: 340 }]));
    el.scrollTop = top;
    el.dispatchEvent(scrollEvent());
  });
}
/** A finger that has gone `unseen` px on while the page was busy, as touch
 *  WebKit has it: a written place takes the view there from wherever the finger
 *  is by now, a distance moves it from there. Returns where the view stands. */
function fingerAhead(el: HTMLElement, unseen: number): () => number {
  const page = Object.getOwnPropertyDescriptor(proto, "scrollTop")!;
  const known = () => page.get!.call(el) as number;
  let place = known() + unseen;
  const write = (top: number) => { page.set!.call(el, top); return known(); };
  Object.defineProperty(el, "scrollTop", { configurable: true, get: known, set: (top: number) => { place = write(top); } });
  el.scrollBy = ((_left: number, by: number) => {
    const from = known();
    place += write(from + by) - from;
  }) as typeof el.scrollBy;
  return () => place;
}
const messageRows = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>(":scope > .msg")];
const readingRow = (el: HTMLElement) => messageRows(el).find((row) => row.getBoundingClientRect().bottom > 0)!;

test("layout that moves above the reader under a finger is held without a scroll write, then folded at rest", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    const el = t.timeline();
    await dragTo(el, 180);
    const reading = readingRow(el);
    const above = messageRows(el)[0]!;
    assert.ok(above !== reading, "a row above the reader can still settle");
    const top = reading.getBoundingClientRect().top;
    const writes = scrollWrites.length;

    // Late layout above the reader while the finger is down.
    await act(async () => { above.classList.add("test-late-growth"); });
    assert.equal(reading.getBoundingClientRect().top, top, "the row under the finger did not move");
    assert.equal(scrollWrites.length, writes, "no scroll position was written under the finger");
    assert.equal(touchHold(el), -40, "the growth is held at the top runway");

    // The finger lifts and the glide comes to rest.
    await act(async () => { el.dispatchEvent(touch("touchend", [])); });
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    assert.equal(touchHold(el), 0, "the hold is released at rest");
    assert.equal(el.scrollTop, 220, "and has become scroll position");
    assert.equal(reading.getBoundingClientRect().top, top, "without moving the reader's row");
  } finally {
    await t.cleanup();
  }
});

test("between two gestures it is held too, and through the next one", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    const el = t.timeline();
    await dragTo(el, 180);
    await act(async () => { el.dispatchEvent(touch("touchend", [])); });
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    const [reading, above] = [readingRow(el), messageRows(el)[0]!];
    const top = reading.getBoundingClientRect().top;
    const writes = scrollWrites.length;

    // The page is busy with the late layout: the next swipe may have begun.
    await act(async () => { above.classList.add("test-late-growth"); });
    assert.equal(scrollWrites.length, writes, "no scroll position was written into it");
    assert.equal(touchHold(el), -40);
    assert.equal(reading.getBoundingClientRect().top, top);
    await act(async () => { el.dispatchEvent(touch("touchstart", [{ clientY: 300 }])); });
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    assert.equal(touchHold(el), -40, "it had: that finger owns the scroll now");
    await act(async () => { el.dispatchEvent(touch("touchend", [])); });
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    assert.equal(touchHold(el), 0);
    assert.equal(el.scrollTop, 220);

    // And with no finger to wait for, it is folded by itself.
    await act(async () => { above.classList.remove("test-late-growth"); });
    assert.equal(touchHold(el), 40);
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    assert.equal(touchHold(el), 0);
    assert.equal(el.scrollTop, 180);
    assert.equal(reading.getBoundingClientRect().top, top, "and no pixel moved in all that");
  } finally {
    await t.cleanup();
  }
});

test("a whole flick that passes while the page is busy is no tap: its glide is left alone", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    const el = t.timeline();
    await dragTo(el, 180);
    await act(async () => { el.dispatchEvent(touch("touchend", [])); });
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    const writes = scrollWrites.length;
    // The touches arrive together, before the scroll they caused, and what
    // kept the page busy has moved the layout above.
    await act(async () => {
      messageRows(el)[0]!.classList.add("test-late-growth");
      el.dispatchEvent(touch("touchstart", [{ clientY: 300 }]));
      el.dispatchEvent(touch("touchend", [], [{ clientY: 420 }]));
    });
    await t.wait(60);
    assert.equal(scrollWrites.length, writes, "a tap would have been over by now");
    assert.equal(touchHold(el), -40);
    await act(async () => { el.scrollTop = 150; el.dispatchEvent(scrollEvent()); });
    await t.wait(TOUCH_SCROLL_REST_MS - 50);
    assert.equal(touchHold(el), -40, "the glide is still under way");
    await t.wait(300);
    assert.equal(touchHold(el), 0);
    assert.equal(el.scrollTop, 190);

    // A tap is still one: what it changes settles in the next frame.
    await act(async () => {
      el.dispatchEvent(touch("touchstart", [{ clientY: 300 }]));
      messageRows(el)[0]!.classList.remove("test-late-growth");
      el.dispatchEvent(touch("touchend", [], [{ clientY: 303 }]));
    });
    await t.wait(60);
    assert.equal(touchHold(el), 0);
    assert.equal(el.scrollTop, 150);
  } finally {
    await t.cleanup();
  }
});

test("a view that follows its tail by touch holds layout above it just the same", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    const el = t.timeline();
    await act(async () => {
      el.dispatchEvent(touch("touchstart", [{ clientY: 300 }]));
      el.dispatchEvent(touch("touchend", []));
    });
    await t.wait(50);
    const tail = messageRows(el).at(-1)!;
    const [top, scroll, writes] = [tail.getBoundingClientRect().top, el.scrollTop, scrollWrites.length];
    await act(async () => { messageRows(el)[0]!.classList.add("test-late-growth"); });
    assert.equal(scrollWrites.length, writes);
    assert.equal(tail.getBoundingClientRect().top, top);
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    assert.equal(touchHold(el), 0);
    assert.equal(el.scrollTop, scroll + 40);
    assert.equal(el.scrollTop, t.maxScrollTop());
    // It still follows: a new line is in view at once.
    await t.push(t.event("assistant/message", { partId: "late", text: "One more note." }));
    assert.equal(el.scrollTop, t.maxScrollTop());
  } finally {
    await t.cleanup();
  }
});

test("a finger that went on while the page was busy is not taken back by what the view writes", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    const el = t.timeline();
    // At the tail: a new line arrives as the reader starts to scroll up.
    const tail = el.scrollTop;
    const following = fingerAhead(el, -90);
    await t.push(...t.turn(5, "Prompt five."));
    const grown = el.scrollTop - tail;
    assert.ok(grown > 0, "the view went along with its tail");
    assert.equal(following(), tail + grown - 90, "from where the finger was");

    // Away from it: the hold of the last gesture is folded in the next one.
    await dragTo(el, 180);
    await act(async () => { messageRows(el)[0]!.classList.add("test-late-growth"); });
    await act(async () => { el.dispatchEvent(touch("touchend", [])); });
    const reading = fingerAhead(el, -90);
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    assert.equal(touchHold(el), 0);
    assert.equal(el.scrollTop, 220);
    assert.equal(reading(), 220 - 90);
  } finally {
    await t.cleanup();
  }
});

/** An answer whose picture has not loaded yet, read below that picture: the
 *  row begins above the view and stays there when the picture gets its size. */
async function mountAnswerWithPicture() {
  const t = await mountTimeline({ seed: ({ turn }) => [
    ...turn(1, "Prompt one."), ...turn(2, "Show me.", "Above it.\n\nThe picture.\n\nUnder it."), ...turn(3, "Prompt three."),
  ] });
  const row = messageRows(t.timeline())[3]!;
  const [above, picture, read] = [...row.querySelectorAll<HTMLElement>("p")];
  blockHeights.set(above!, 300).set(picture!, 0).set(read!, 900);
  const load = () => act(async () => {
    blockHeights.set(picture!, 264);
    row.classList.add("test-settled");
  });
  /** Its size has come, and no frame has been drawn with it yet. */
  const arrive = () => { blockHeights.set(picture!, 264); };
  return { t, row, read: read!, load, arrive, position: row.offsetTop + 400 };
}

test("a picture that loads further up in the answer being read leaves the text in place", async () => {
  const { t, row, read, load, position } = await mountAnswerWithPicture();
  try {
    const el = t.timeline();
    await t.scrollUpTo(position);
    const [top, start] = [read.getBoundingClientRect().top, row.offsetTop];
    assert.ok(top < 0 && top > -900, "its paragraph fills the top of the view");
    await load();
    assert.equal(row.offsetTop, start, "the row itself begins where it began");
    assert.equal(read.getBoundingClientRect().top, top, "and the paragraph did not move");
    assert.equal(el.scrollTop, position + 264);
  } finally {
    blockHeights.clear();
    await t.cleanup();
  }
});

test("under a finger that picture is held, then folded at rest", async () => {
  const { t, read, load, position } = await mountAnswerWithPicture();
  try {
    const el = t.timeline();
    await dragTo(el, position);
    const top = read.getBoundingClientRect().top;
    const writes = scrollWrites.length;
    await load();
    assert.equal(read.getBoundingClientRect().top, top, "the text under the finger did not move");
    assert.equal(scrollWrites.length, writes, "no scroll position was written under it");
    assert.equal(touchHold(el), -264);
    await act(async () => { el.dispatchEvent(touch("touchend", [])); });
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    assert.equal(touchHold(el), 0);
    assert.equal(el.scrollTop, position + 264);
    assert.equal(read.getBoundingClientRect().top, top, "nor did it when the gesture rested");
  } finally {
    blockHeights.clear();
    await t.cleanup();
  }
});

test("a picture that arrives between a frame and the reader's next scroll step moves nothing either", async () => {
  const { t, read, arrive, position } = await mountAnswerWithPicture();
  try {
    const el = t.timeline();
    await t.scrollUpTo(position);
    const top = read.getBoundingClientRect().top;
    arrive();
    await t.scrollUpTo(position - 30);
    assert.equal(read.getBoundingClientRect().top, top + 30, "the paragraph went as far as the reader scrolled");
    assert.equal(el.scrollTop, position - 30 + 264);
    // And at the rest of a finger: the scroll event is the echo of the fold.
    await dragTo(el, position + 200);
    const held = read.getBoundingClientRect().top;
    await act(async () => { messageRows(el)[0]!.classList.add("test-late-growth"); });
    await act(async () => { el.dispatchEvent(touch("touchend", [])); });
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    assert.equal(touchHold(el), 0);
    blockHeights.set([...read.parentElement!.querySelectorAll<HTMLElement>("p")][0]!, 420);
    await act(async () => { el.dispatchEvent(new dom.Event("scroll") as unknown as Event); });
    assert.equal(read.getBoundingClientRect().top, held, "what settled right after the fold is not lost");
  } finally {
    blockHeights.clear();
    await t.cleanup();
  }
});

test("what settles above the reader in the very frame of the rest is folded in with the hold", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    const el = t.timeline();
    await dragTo(el, 180);
    const reading = readingRow(el);
    const top = reading.getBoundingClientRect().top;
    await act(async () => { messageRows(el)[0]!.classList.add("test-late-growth"); });
    await act(async () => { el.dispatchEvent(touch("touchend", [])); });
    assert.equal(touchHold(el), -40);
    // Nothing has measured this yet when the hold is folded.
    tallPrompt = "Return prompt one.";
    await t.wait(TOUCH_SCROLL_REST_MS + 150);
    assert.equal(touchHold(el), 0);
    assert.equal(reading.getBoundingClientRect().top, top, "the reader's row did not move by the late part");
    assert.equal(el.scrollTop, 180 + 40 + 840);
  } finally {
    tallPrompt = "";
    await t.cleanup();
  }
});

test("a rest timer that fires while the glide still moves does not end the gesture", async () => {
  const t = await mountTimeline({ seed: FOUR_TURNS });
  try {
    const el = t.timeline();
    await dragTo(el, 200);
    await act(async () => {
      el.dispatchEvent(touch("touchend", []));
      // A busy main thread: the glide moved on, but its scroll event is still
      // queued behind the rest timer that fires first.
      setTimeout(() => { el.scrollTop = 180; }, TOUCH_SCROLL_REST_MS);
    });
    await t.wait(TOUCH_SCROLL_REST_MS + 60);
    const reading = readingRow(el);
    const top = reading.getBoundingClientRect().top;
    const writes = scrollWrites.length;
    await act(async () => { messageRows(el)[0]!.classList.add("test-late-growth"); });
    assert.equal(scrollWrites.length, writes, "the glide still owns the scroll: nothing wrote it");
    assert.equal(touchHold(el), -40, "layout above is held as under the finger");
    assert.equal(reading.getBoundingClientRect().top, top);

    await t.wait(TOUCH_SCROLL_REST_MS + 250);
    assert.equal(touchHold(el), 0, "the true rest releases the hold");
    assert.equal(el.scrollTop, 220);
    assert.equal(reading.getBoundingClientRect().top, top);
  } finally {
    await t.cleanup();
  }
});

test("history revealed after a touch gesture mounts held above the reader and becomes scroll only at rest", async () => {
  const { t, older } = await mountLiveTail();
  try {
    const el = t.timeline();
    await act(async () => { applyEvents(older); });
    await t.push();
    const count = messageRows(el).length;
    await dragTo(el, 120);
    await act(async () => { el.dispatchEvent(touch("touchend", [])); });
    const reading = readingRow(el);
    const top = reading.getBoundingClientRect().top;
    assert.equal(messageRows(el).length, count, "nothing mounts under the gesture");

    // The gesture rests and the earlier rows mount. The next swipe may already
    // have begun by the time that commit is over, so it writes no scroll.
    for (let step = 0; step < 80 && messageRows(el).length === count; step += 1) await t.wait(10);
    assert.ok(messageRows(el).length > count, "the earlier rows were revealed");
    assert.equal(el.scrollTop, 120, "mounting them wrote no scroll position");
    assert.ok(touchHold(el) < 0, "they wait beyond the scroll origin");
    assert.equal(reading.getBoundingClientRect().top, top, "the reader's row stayed where they read it");

    await t.wait(TOUCH_SCROLL_REST_MS + 250);
    assert.equal(touchHold(el), 0, "a confirmed rest folds the hold");
    assert.ok(el.scrollTop > 120, "into scroll position");
    assert.equal(reading.getBoundingClientRect().top, top, "still without moving the reader's row");
  } finally {
    await t.cleanup();
  }
});

test("a glide about to run into the first row gets the next rows while it moves; a finger gets none", async () => {
  const { t, older } = await mountLiveTail();
  try {
    const el = t.timeline();
    await act(async () => { applyEvents(older); });
    await t.push();
    const count = messageRows(el).length;
    const move = (top: number) => act(async () => { el.scrollTop = top; el.dispatchEvent(scrollEvent()); await sleep(40); });
    await dragTo(el, 140);
    await move(130);
    assert.equal(messageRows(el).length, count, "nothing mounts under the finger");
    await act(async () => { el.dispatchEvent(touch("touchend", [])); });
    await move(120);
    assert.ok(messageRows(el).length > count, "the glide's end is near: the earlier rows are there before it");
    assert.equal(el.scrollTop, 120, "without a scroll write");
    assert.ok(touchHold(el) < 0, "beyond its reach until it rests");
    const reading = readingRow(el);
    const top = reading.getBoundingClientRect().top;
    await t.wait(TOUCH_SCROLL_REST_MS + 250);
    assert.equal(touchHold(el), 0);
    assert.ok(el.scrollTop > 120);
    assert.equal(reading.getBoundingClientRect().top, top);
  } finally {
    await t.cleanup();
  }
});

test("a reader on the way up has the earlier rows ready several screens ahead", async () => {
  const t = await mountTimeline({ seed: longChat(100) });
  try {
    const el = t.timeline();
    const count = messageRows(el).length;
    assert.ok(count < 200, "the window holds the older rows back");
    await t.scrollUpTo(VIEW_HEIGHT * (TIMELINE_AHEAD_SCREENS + 2));
    assert.equal(messageRows(el).length, count, "far from them, none mount");
    await t.scrollUpTo(VIEW_HEIGHT * (TIMELINE_AHEAD_SCREENS - 2));
    assert.equal(messageRows(el).length, count + TIMELINE_AUTO_CHUNK);
    assert.ok(el.scrollTop > VIEW_HEIGHT * TIMELINE_AHEAD_SCREENS, "one chunk is enough again");
  } finally {
    await t.cleanup();
  }
});

test("the server's next page is asked for on the way up, and not at every step while it brings nothing", async () => {
  const original = api.getEvents;
  let requests = 0;
  api.getEvents = async () => { requests += 1; throw new Error("offline"); };
  const t = await mountTimeline({ seed: ({ turn }) => longChat(20)({ turn } as SeedTools).map((event) => ({ ...event, seq: event.seq + 900 })) });
  try {
    requests = 0;
    await t.scrollUpTo(VIEW_HEIGHT * 3);
    assert.equal(requests, 1, "three screens from the first row, not at its edge");
    await t.scrollUpTo(VIEW_HEIGHT * 2);
    await t.scrollUpTo(VIEW_HEIGHT);
    assert.equal(requests, 1, "a page that failed waits before scrolling asks again");
  } finally {
    await t.cleanup();
    api.getEvents = original;
  }
});

/** A chat reopened on its newest window with a reading position saved in
 *  history the window does not hold yet. */
async function mountSavedBeyondWindow() {
  let older: SessionEvent[] = [];
  const t = await mountTimeline({
    seed: ({ event, turn }) => {
      older = [event("session/created", { title: "Motion" }), ...turn(1, "Old prompt one."), ...turn(2, "Old prompt two.")];
      return [
        ...turn(3, "Window prompt three."), ...turn(4, "Window prompt four."),
        ...turn(5, "Window prompt five."), ...turn(6, "Window prompt six."),
      ];
    },
    // The reader had the first old prompt 12px below the top of the reading area.
    anchor: () => ({ id: older[1]!.id, offset: 12, atBottom: false }),
  });
  return { t, older: () => older };
}

test("a saved reading position waiting for its history is dropped once the reader scrolls by hand", async () => {
  const { t, older } = await mountSavedBeyondWindow();
  try {
    const el = t.timeline();
    await t.scrollUpTo(150);
    const reading = readingRow(el);
    const top = reading.getBoundingClientRect().top;
    // The background backfill brings the saved row (store and model in one
    // commit, as in the app).
    await t.push(...older());
    await t.wait(40);
    assert.equal(reading.getBoundingClientRect().top, top,
      "history arriving did not pull the view back to the old reading position");
  } finally {
    await t.cleanup();
  }
});

test("a saved reading position beyond the first window is restored when its history lands untouched", async () => {
  const { t, older } = await mountSavedBeyondWindow();
  try {
    const el = t.timeline();
    await t.push(...older());
    await t.wait(40);
    const saved = el.querySelector<HTMLElement>(`[data-msg-id="${older()[1]!.id}"]`);
    assert.ok(saved, "the saved row is mounted");
    assert.equal(saved.getBoundingClientRect().top, 12, "the row is where the reader left it");
  } finally {
    await t.cleanup();
  }
});
