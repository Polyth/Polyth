// Folding the pending stack above the composer. Every line of the stack that
// can say what it holds in one short token registers it here, with an anchor
// element inside the line. When the person folds the stack, every line that
// registered a token hides and one spine line above the composer card shows
// the tokens in stack order; a line that registered none (a package row, a
// notice that must stay in sight) never folds. The stack folds only when it
// takes two rows or more: one line has nothing to fold into.
//
// Pure client UI state. The fold is a per-device preference (a phone starts
// folded, a desktop open), never session history. docs/dev/ui.md "Folding the
// pending stack".
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";

export interface PendingStackToken {
  /** One per kind of line in the stack ("waits", "queue", "suggestion"). */
  id: string;
  /** The line's own mark, drawn at the icon size of the stack's marks. */
  icon: ReactNode;
  /** The short value beside the mark: "3h 26m", "4". */
  value?: string;
  /** The words this line speaks when it is the most important one (lowest
   *  rank) in the folded spine; every other token shows its value only. */
  lead?: { text: string; rank: number; hint?: string };
  /** Something waits on the person: the mark carries an accent dot. */
  attention?: boolean;
  /** The mark keeps the accent ink (the suggested prompt). */
  accent?: boolean;
  /** The token in words, for the spine's accessible name. */
  label: string;
  /** Rows the line takes in the open stack: 1 by default, 0 for a token that
   *  shares a row another token already counts. */
  rows?: number;
}

export interface PendingStackEntry {
  key: string;
  token: PendingStackToken;
}

export interface PendingStackSnapshot {
  /** The person's preference. */
  folded: boolean;
  /** The open stack takes two rows or more. */
  foldable: boolean;
  /** Folded and foldable: the lines are hidden and the spine shows. */
  active: boolean;
  /** Tokens in stack order, top to bottom. */
  entries: readonly PendingStackEntry[];
  /** Where the open stack's fold control stands: the box of the first line
   *  that can hold it (null while folded or with nothing to fold). */
  foldHost: HTMLElement | null;
}

/** A fold container: the composer dock and the composer root. A line is the
 *  container's child that holds a token's anchor. */
export const PENDING_STACK_CONTAINER = "data-pending-stack";
const FOLDED = "data-stack-folded";
const MOVING = "data-stack-moving";
const FIRST = "data-stack-first";
/** The fold control is under the pointer or keyboard: the lines it would
 *  fold say so, as one run ("start", "mid", "end", or "both" for one line). */
const PREVIEW = "data-stack-preview";
const ANIMATION_ID = "pending-stack-fold";
const PREFERENCE_KEY = "polyth.composerStack.folded.v1";
const DURATION_MS = 240; // --motion-surface
const EASING = "cubic-bezier(0.2, 0.8, 0.3, 1)"; // --motion-ease

interface Registration {
  token: PendingStackToken | null;
  anchor: HTMLElement | null;
  seq: number;
}

function lineOf(anchor: HTMLElement | null): HTMLElement | null {
  let node = anchor;
  while (node?.parentElement) {
    if (node.parentElement.hasAttribute(PENDING_STACK_CONTAINER)) return node;
    node = node.parentElement;
  }
  return null;
}

/** A box the fold control can stand in: rendered, and not itself a control
 *  (a button inside a button is no longer a button to assistive tech). */
const INTERACTIVE = "button, a[href], input, select, textarea, summary, [role='button']";
function canHost(element: HTMLElement): boolean {
  return !element.hidden && !element.matches(INTERACTIVE);
}

function depthIn(element: HTMLElement, line: HTMLElement): number {
  let depth = 0;
  for (let node: HTMLElement | null = element; node && node !== line; node = node.parentElement) depth += 1;
  return depth;
}

function readPreference(fallback: boolean): boolean {
  try {
    const stored = globalThis.localStorage?.getItem(PREFERENCE_KEY);
    return stored === "true" ? true : stored === "false" ? false : fallback;
  } catch {
    return fallback;
  }
}

function writePreference(folded: boolean): void {
  try { globalThis.localStorage?.setItem(PREFERENCE_KEY, String(folded)); } catch { /* private mode */ }
}

function motionOf(element: HTMLElement): Animation | undefined {
  return element.getAnimations?.().find((animation) => animation.id === ANIMATION_ID);
}

function stopMotion(element: HTMLElement): void {
  for (const animation of element.getAnimations?.() ?? []) {
    if (animation.id === ANIMATION_ID) animation.cancel();
  }
  element.removeAttribute(MOVING);
}

/** A line back from `display: none` restarts every CSS entrance inside it
 *  (a subagent row rising in, its glyph popping): that would be a second
 *  motion after the stack's own. They end at once; endless ones (spinners)
 *  run on. */
function settleEntrances(line: HTMLElement): void {
  if (typeof CSSAnimation === "undefined") return;
  for (const animation of line.getAnimations?.({ subtree: true }) ?? []) {
    if (!(animation instanceof CSSAnimation)) continue;
    if (animation.effect?.getComputedTiming().endTime === Infinity) continue;
    animation.finish();
  }
}

/** The box at rest, so it can fold to nothing and open back to itself. */
function boxOf(element: HTMLElement): Keyframe {
  const style = getComputedStyle(element);
  return {
    height: `${element.getBoundingClientRect().height}px`,
    paddingTop: style.paddingTop,
    paddingBottom: style.paddingBottom,
    marginTop: style.marginTop,
    marginBottom: style.marginBottom,
    opacity: 1,
    transform: "translateY(0)",
  };
}

/** Where a moving box stands right now, so a reversed fold turns back from
 *  there instead of jumping to an end. */
function nowOf(element: HTMLElement): Keyframe & { height: string } {
  const style = getComputedStyle(element);
  return {
    height: `${element.getBoundingClientRect().height}px`,
    paddingTop: style.paddingTop,
    paddingBottom: style.paddingBottom,
    marginTop: style.marginTop,
    marginBottom: style.marginBottom,
    opacity: Number(style.opacity),
    transform: style.transform === "none" ? "translateY(0)" : style.transform,
  };
}

/** The words go before the box does: a box that folds is clear by half
 *  way, one that opens shows from 40%, so a line and the spine that trade
 *  places never show words over each other. */
const CLEAR: Keyframe = { offset: 0.5, opacity: 0 };
const UNCLEAR: Keyframe = { offset: 0.4, opacity: 0 };

const NONE: Keyframe = {
  height: "0px",
  paddingTop: "0px",
  paddingBottom: "0px",
  marginTop: "0px",
  marginBottom: "0px",
  opacity: 0,
  transform: "translateY(6px)",
};

export class PendingStackStore {
  private readonly records = new Map<string, Registration>();
  private readonly listeners = new Set<() => void>();
  private readonly applied = new Set<HTMLElement>();
  private readonly intent = new WeakMap<HTMLElement, boolean>();
  private host: HTMLElement | null = null;
  /** The lines the open stack would fold, in stack order, each with its box
   *  on the grid; and the boxes lit now, by line. */
  private foldable: Array<{ line: HTMLElement; box: HTMLElement }> = [];
  private lit = new Map<HTMLElement, HTMLElement>();
  private previewing = false;
  private seq = 0;
  private folded: boolean;
  private snapshot: PendingStackSnapshot;
  private notifyQueued = false;
  private starting: Animation[] = [];
  private startFrame = 0;
  private readonly motion: () => boolean;

  constructor(options: { defaultFolded: boolean; motion?: () => boolean }) {
    this.folded = readPreference(options.defaultFolded);
    this.motion = options.motion ?? (() => true);
    this.snapshot = { folded: this.folded, foldable: false, active: false, entries: [], foldHost: null };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): PendingStackSnapshot => this.snapshot;

  set(key: string, token: PendingStackToken | null, anchor: HTMLElement | null): void {
    const record = this.records.get(key);
    if (record) {
      record.token = token;
      record.anchor = anchor;
    } else {
      this.records.set(key, { token, anchor, seq: this.seq++ });
    }
    this.recompute(false);
  }

  remove(key: string): void {
    if (!this.records.delete(key)) return;
    this.recompute(false);
  }

  setFolded(folded: boolean): void {
    if (folded === this.folded) return;
    this.folded = folded;
    writePreference(folded);
    // The control that asked is gone: its preview ends with the fold, on
    // each line as it finishes folding.
    this.previewing = false;
    this.recompute(true);
  }

  /** The fold control is under the pointer or holds the keyboard's focus:
   *  light the lines it would fold. */
  setPreview(on: boolean): void {
    if (on === this.previewing) return;
    this.previewing = on;
    this.paintPreview();
  }

  /** Releases every line it changed (the chat surface is leaving). */
  dispose(): void {
    for (const line of this.applied) {
      stopMotion(line);
      line.removeAttribute(FOLDED);
      this.unlight(line);
    }
    this.applied.clear();
    if (this.startFrame) cancelAnimationFrame(this.startFrame);
    this.startFrame = 0;
    this.starting = [];
    this.setHost(null);
    this.listeners.clear();
  }

  private recompute(animate: boolean): void {
    const live: Array<{ key: string; token: PendingStackToken; line: HTMLElement; anchor: HTMLElement; seq: number }> = [];
    for (const [key, record] of this.records) {
      const line = lineOf(record.anchor);
      if (record.token && record.anchor && line?.isConnected) {
        live.push({ key, token: record.token, line, anchor: record.anchor, seq: record.seq });
      }
    }
    live.sort((a, b) => {
      if (a.line === b.line) return a.seq - b.seq;
      return a.line.compareDocumentPosition(b.line) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
    const rows = live.reduce((sum, item) => sum + Math.max(0, item.token.rows ?? 1), 0);
    const foldable = rows >= 2;
    const active = this.folded && foldable;
    const lines = [...new Set(live.map((item) => item.line))];
    // The fold control stands on the first line that has a box for it: the
    // outermost anchor of that line, so it shares the line's start and end.
    let foldHost: HTMLElement | null = null;
    if (foldable && !active) {
      for (const line of lines) {
        const hosts = live.filter((item) => item.line === line && canHost(item.anchor)).map((item) => item.anchor);
        if (hosts.length === 0) continue;
        foldHost = hosts.reduce((best, next) => depthIn(next, line) < depthIn(best, line) ? next : best);
        break;
      }
    }
    this.apply(lines, active, animate);
    // A line's box on the grid is its outermost shown anchor; a line whose
    // anchors are all hidden is its own box.
    this.foldable = foldable && !active ? lines.map((line) => {
      const boxes = live.filter((item) => item.line === line && !item.anchor.hidden).map((item) => item.anchor);
      const box = boxes.length === 0 ? line : boxes.reduce((best, next) => depthIn(next, line) < depthIn(best, line) ? next : best);
      return { line, box };
    }) : [];
    this.paintPreview();
    this.setHost(foldHost);
    const entries = live.map(({ key, token }) => ({ key, token }));
    const previous = this.snapshot;
    // The snapshot changes identity only when what it says changes, so a line
    // that re-renders every second (the run clock) moves the spine only when
    // its words do.
    if (
      previous.folded === this.folded && previous.foldable === foldable && previous.active === active
      && previous.foldHost === foldHost && sameEntries(previous.entries, entries)
    ) return;
    this.snapshot = { folded: this.folded, foldable, active, entries, foldHost };
    this.notify();
  }

  /** Lights each foldable line's box on the grid while previewing. */
  private paintPreview(): void {
    const shown = this.previewing ? this.foldable : [];
    const next = new Map<HTMLElement, HTMLElement>();
    shown.forEach(({ line, box }, index) => {
      const first = index === 0;
      const last = index === shown.length - 1;
      box.setAttribute(PREVIEW, first && last ? "both" : first ? "start" : last ? "end" : "mid");
      next.set(line, box);
    });
    for (const [line, box] of this.lit) {
      if (next.get(line) === box) continue;
      // A line folding away keeps its light down into the spine.
      if (line.isConnected && line.hasAttribute(MOVING) && this.intent.get(line)) next.set(line, box);
      else box.removeAttribute(PREVIEW);
    }
    this.lit = next;
  }

  private unlight(line: HTMLElement): void {
    this.lit.get(line)?.removeAttribute(PREVIEW);
    this.lit.delete(line);
  }

  private setHost(host: HTMLElement | null): void {
    if (this.host && this.host !== host) this.host.removeAttribute(FIRST);
    this.host = host;
    host?.setAttribute(FIRST, "");
  }

  private apply(lines: HTMLElement[], active: boolean, animate: boolean): void {
    const current = new Set(lines);
    // A line that no longer holds a token stands as it is.
    for (const line of this.applied) {
      if (current.has(line)) continue;
      stopMotion(line);
      line.removeAttribute(FOLDED);
      this.unlight(line);
      this.applied.delete(line);
      this.intent.delete(line);
    }
    const moving = animate && this.motion();
    // Every line moves at once with the spine, on one clock and one curve:
    // the stack's height then changes in one sweep, never in waves.
    for (const line of lines) {
      this.applied.add(line);
      // What the line is headed for, not what it shows mid-fold: a fold the
      // person reverses halfway must open again, not finish.
      const intended = this.intent.get(line) ?? line.hasAttribute(FOLDED);
      if (intended === active) continue;
      this.intent.set(line, active);
      if (!moving || typeof line.animate !== "function") {
        stopMotion(line);
        if (active) line.setAttribute(FOLDED, "true");
        else {
          line.removeAttribute(FOLDED);
          settleEntrances(line);
        }
        continue;
      }
      this.move(line, !active, {
        reveal: () => {
          line.removeAttribute(FOLDED);
          settleEntrances(line);
        },
        conceal: () => {
          line.setAttribute(FOLDED, "true");
          this.unlight(line);
        },
      });
    }
  }

  /**
   * The folded spine's own box moves with the lines, on their clock: it
   * opens out of nothing as they fold and folds away as they open. `gone`
   * runs once it has folded away (at once without motion).
   */
  moveSpine(row: HTMLElement, shown: boolean, gone: () => void): void {
    // Folded away, it leaves the layout at once: the unmount `gone` asks for
    // lands a frame later and must not show it whole for that frame.
    const conceal = () => {
      row.setAttribute(FOLDED, "true");
      gone();
    };
    if (!this.motion() || typeof row.animate !== "function") {
      stopMotion(row);
      if (shown) row.removeAttribute(FOLDED);
      else conceal();
      return;
    }
    this.move(row, shown, { reveal: () => row.removeAttribute(FOLDED), conceal });
  }

  /** Moves one box between shown and gone. A box already moving turns back
   *  from where it stands, in the share of the time its way back takes. */
  private move(element: HTMLElement, show: boolean, edges: { reveal: () => void; conceal: () => void }): void {
    const from = motionOf(element) ? nowOf(element) : null;
    stopMotion(element);
    if (show) edges.reveal();
    const rest = boxOf(element);
    const full = parseFloat(String(rest.height)) || 0;
    const at = from ? parseFloat(from.height) : show ? 0 : full;
    const left = full > 0 ? Math.min(1, Math.max(0, show ? (full - at) / full : at / full)) : 1;
    if (left < 0.02) {
      if (!show) edges.conceal();
      return;
    }
    const frames = show
      ? (from ? [from, rest] : [NONE, UNCLEAR, rest])
      : (from ? [from, NONE] : [rest, CLEAR, NONE]);
    element.setAttribute(MOVING, "");
    const motion = element.animate(frames, {
      duration: Math.round(DURATION_MS * Math.max(left, 0.3)), easing: EASING, id: ANIMATION_ID,
    });
    this.together(motion);
    motion.onfinish = () => {
      if (!show) edges.conceal();
      element.removeAttribute(MOVING);
      motion.cancel();
    };
  }

  /** Boxes that start moving in one turn of the event loop (the lines at the
   *  press, the spine when React commits it) share one start time: the next
   *  frame's. A composited opacity would otherwise start a frame or two
   *  after a laid-out height, and the stack would breathe in two steps. */
  private together(motion: Animation): void {
    this.starting.push(motion);
    if (this.startFrame || typeof requestAnimationFrame !== "function") return;
    this.startFrame = requestAnimationFrame(() => {
      this.startFrame = 0;
      const start = document.timeline?.currentTime ?? null;
      for (const animation of this.starting.splice(0)) {
        if (start !== null && animation.playState === "running") animation.startTime = start;
      }
    });
  }

  private notify(): void {
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      for (const listener of this.listeners) listener();
    });
  }
}

function sameEntries(a: readonly PendingStackEntry[], b: readonly PendingStackEntry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((entry, index) => {
    const other = b[index]!;
    return entry.key === other.key && sameToken(entry.token, other.token);
  });
}

function sameToken(a: PendingStackToken, b: PendingStackToken): boolean {
  return a === b || (
    // The icon is a fresh element every render; its kind is the token's id.
    a.id === b.id && a.value === b.value && a.label === b.label && a.attention === b.attention
    && a.accent === b.accent && a.rows === b.rows
    && a.lead?.text === b.lead?.text && a.lead?.rank === b.lead?.rank && a.lead?.hint === b.lead?.hint
  );
}

const PendingStackContext = createContext<PendingStackStore | null>(null);

export function PendingStackProvider({ store, children }: { store: PendingStackStore; children?: ReactNode }) {
  return createElement(PendingStackContext.Provider, { value: store }, children);
}

const EMPTY: PendingStackSnapshot = { folded: false, foldable: false, active: false, entries: [], foldHost: null };
const noop = () => () => {};

/** The stack's fold state for the spine and its controls; null outside a
 *  composer dock that folds. */
export function usePendingStack(): { store: PendingStackStore; state: PendingStackSnapshot } | null {
  const store = useContext(PendingStackContext);
  const state = useSyncExternalStore(
    store?.subscribe ?? noop,
    store ? store.getSnapshot : () => EMPTY,
    store ? store.getSnapshot : () => EMPTY,
  );
  return store ? { store, state } : null;
}

/**
 * Registers one line's token while it renders. Attach the returned ref to any
 * element inside the line; `null` withdraws the token (the line shows nothing
 * worth folding). Outside a folding dock it does nothing.
 */
export function usePendingStackToken(token: PendingStackToken | null): (element: HTMLElement | null) => void {
  const store = useContext(PendingStackContext);
  const key = useId();
  const anchor = useRef<HTMLElement | null>(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const ref = useCallback((element: HTMLElement | null) => {
    anchor.current = element;
    if (store && element) store.set(key, tokenRef.current, element);
  }, [store, key]);
  useLayoutEffect(() => {
    store?.set(key, token, anchor.current);
  });
  useLayoutEffect(() => () => { store?.remove(key); }, [store, key]);
  return ref;
}
