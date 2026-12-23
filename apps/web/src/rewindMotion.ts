import { claimTimelineMotion } from "./timelineMotionClaims.ts";
import { captureTimelineLiftRows, timelineLiftMotionDisabled, timelineLiftOwns } from "./timelineLift.ts";
import { timelineVisibleArea } from "./timelineVisibleArea.ts";

/**
 * What a rewind fades. The answer a regenerate replaces leaves on the click,
 * and the tail a restore brings back comes in with the commit that renders it.
 * Every row that travels meanwhile is moved by the timeline's own glide
 * (timelineLift.ts), never from here.
 *
 * Revert & edit is not here: Timeline keeps the confirmed cut in place for a
 * model-driven exit, then glides the survivors with that same engine.
 */

type RewindMotionKind = "restore" | "regenerate";

const PENDING_TTL_MS = 4_000;
const REGENERATE_EXIT_MS = 120;
const ENTER_MS = 180;
const EASE = "cubic-bezier(0.16, 1, 0.3, 1)";

interface Pending {
  kind: RewindMotionKind;
  sessionId: string;
  atSeq: number;
  timeline: HTMLElement;
  /** The rows there were on the click: anything else is new. */
  rows: ReadonlySet<Element>;
  exits: Animation[];
  exiting: HTMLElement[];
  createdAt: number;
}

let pending: Pending | null = null;

function now(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}

function motionOff(): boolean {
  return timelineLiftMotionDisabled();
}

function intersects(element: HTMLElement, area: ReturnType<typeof timelineVisibleArea>): boolean {
  const rect = element.getBoundingClientRect();
  return rect.height > 0 && rect.bottom > area.top && rect.top < area.bottom;
}

function timelineRows(timeline: HTMLElement): HTMLElement[] {
  return Array.from(timeline.children).filter((child): child is HTMLElement =>
    child instanceof HTMLElement
    && !child.classList.contains("timeline-extent-floor")
    && !child.classList.contains("sr-only")
    && !child.hasAttribute("hidden"));
}

function rowFor(timeline: HTMLElement, seq: number): HTMLElement | null {
  const marked = timeline.querySelector<HTMLElement>(`:scope > .msg.user[data-message-seq="${seq}"]`);
  if (marked) return marked;
  const actions = timeline.querySelector<HTMLElement>(`[data-actions-seq="${seq}"]`);
  const row = actions?.closest<HTMLElement>(".msg.user") ?? null;
  return row?.parentElement === timeline ? row : null;
}

/** The rows in view after `row`. */
function tailAfter(timeline: HTMLElement, row: HTMLElement): HTMLElement[] {
  const area = timelineVisibleArea(timeline);
  const rows = timelineRows(timeline);
  return rows.slice(rows.indexOf(row) + 1)
    .filter((element) => !element.matches("[data-pending-send], .msg-live"))
    .filter((element) => intersects(element, area));
}

function fadeOut(elements: readonly HTMLElement[]): Animation[] {
  const animations: Animation[] = [];
  for (const element of elements) {
    if (typeof element.animate !== "function") continue;
    const previousWillChange = element.style.willChange;
    element.style.willChange = "opacity, transform";
    const animation = element.animate([
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
      { opacity: 0, transform: "translate3d(0, 4px, 0)" },
    ], {
      duration: REGENERATE_EXIT_MS,
      easing: EASE,
      fill: "forwards",
    });
    animations.push(animation);
    void animation.finished.catch(() => undefined).finally(() => {
      if (element.isConnected) element.style.willChange = previousWillChange;
    });
  }
  return animations;
}

function restoreExits(entry: Pending, animateBack: boolean): void {
  for (const animation of entry.exits) animation.cancel();
  if (!animateBack || motionOff()) return;
  for (const element of entry.exiting) {
    if (!element.isConnected || typeof element.animate !== "function") continue;
    const animation = element.animate([
      { opacity: 0, transform: "translate3d(0, 4px, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ], { duration: ENTER_MS, easing: EASE });
    void animation.finished.catch(() => undefined);
  }
}

function supersede(): void {
  if (!pending) return;
  restoreExits(pending, true);
  pending = null;
}

function begin(entry: Omit<Pending, "createdAt" | "rows">): boolean {
  supersede();
  pending = { ...entry, rows: new Set(entry.timeline.children), createdAt: now() };
  return true;
}

/** Note the cut before Restore reveals the original tail. */
export function beginRestoreMotion(sessionId: string, atSeq: number, timeline: HTMLElement): boolean {
  if (motionOff()) return false;
  return begin({ kind: "restore", sessionId, atSeq, timeline, exiting: [], exits: [] });
}

/** Regenerate leaves the answer; its prompt stays, as the replacement. */
export function beginRegenerateMotion(sessionId: string, atSeq: number, timeline: HTMLElement | null): boolean {
  if (motionOff() || !timeline) return false;
  const row = rowFor(timeline, atSeq);
  if (!row) return false;
  const exiting = tailAfter(timeline, row);
  return begin({ kind: "regenerate", sessionId, atSeq, timeline, exiting, exits: fadeOut(exiting) });
}

/** A failed mutation brings its optimistic exit back. */
export function cancelRewindMotion(sessionId: string, atSeq: number): void {
  if (!pending || pending.sessionId !== sessionId || pending.atSeq !== atSeq) return;
  const entry = pending;
  pending = null;
  restoreExits(entry, true);
}

/** A row the timeline carries up from where it was inserted only fades: a
 *  second transform would park it at the end of the way. */
function enter(element: HTMLElement): void {
  claimTimelineMotion(element);
  if (typeof element.animate !== "function") return;
  const animation = element.animate(timelineLiftOwns(element) ? [{ opacity: 0 }, { opacity: 1 }] : [
    { opacity: 0, transform: "translate3d(0, 4px, 0)" },
    { opacity: 1, transform: "translate3d(0, 0, 0)" },
  ], { duration: ENTER_MS, easing: EASE, fill: "both" });
  void animation.finished.catch(() => undefined).finally(() => {
    if (animation.playState === "finished") animation.cancel();
  });
}

interface RewindMotionState {
  sessionId: string | null;
  /** `model.rewind.atSeq`, or null when no rewind is active. */
  rewindAtSeq: number | null;
  /** Optimistic prompt echoes currently rendered for this session. */
  echoIds: readonly string[];
}

function ready(entry: Pending, state: RewindMotionState): boolean {
  if (entry.sessionId !== state.sessionId) return false;
  if (entry.kind === "restore") return state.rewindAtSeq === null;
  if (state.rewindAtSeq !== entry.atSeq) return false;
  return state.echoIds.length > 0;
}

/**
 * Settle from Timeline's layout effect in the commit that renders the new
 * canonical state, after the view itself has moved. True once it has.
 */
export function settleRewindMotion(timeline: HTMLElement, state: RewindMotionState): boolean {
  const entry = pending;
  if (!entry) return false;
  if (
    now() - entry.createdAt > PENDING_TTL_MS
    || entry.timeline !== timeline
    || entry.sessionId !== state.sessionId
  ) {
    pending = null;
    restoreExits(entry, true);
    return false;
  }
  if (!ready(entry, state)) return false;

  pending = null;
  restoreExits(entry, false);
  for (const { element } of captureTimelineLiftRows(timeline)) {
    if (entry.rows.has(element)) continue;
    // The replacement of a regenerated prompt stands where that one stood and
    // goes on from there; any other optimistic prompt is chatMotion's.
    if (!element.matches("[data-pending-send]")) enter(element);
    else if (entry.kind === "regenerate") claimTimelineMotion(element);
  }
  return true;
}

/** Test seam: the pending choreography, if any. */
export function pendingRewindMotion(): { kind: RewindMotionKind; sessionId: string; atSeq: number } | null {
  return pending ? { kind: pending.kind, sessionId: pending.sessionId, atSeq: pending.atSeq } : null;
}
