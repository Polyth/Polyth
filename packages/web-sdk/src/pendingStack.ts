// Folding the pending stack above the composer. Every line of the stack that
// can say what it holds in one short token registers it here, with an anchor
// element inside the line. When the person folds the stack, every line that
// registered a token hides and one spine line above the composer card shows
// the tokens in stack order; a line that registered none (a package row, a
// notice that must stay in sight) never folds. The stack folds only when it
// takes two rows or more: one line has nothing to fold into. The fold-all
// control is the composer card's own tab, never a line's.
//
// A line that folds on its own (the subagent list, the edited files) keeps
// its own chevron: `usePendingStackLineFold` lights that one line before a
// fold and lets an Alt+click fold or open every such line at once.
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
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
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
  /** A press on this token in the folded spine does the line's own action
   *  (the suggested prompt: take it as a draft) instead of opening the stack;
   *  `label` is its tip. The spine may hold an earlier render's token, so
   *  `run` must act on current state. The keyboard still opens the stack. */
  use?: { run: () => void; label: string };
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
}

/** A line's own fold (its list or details), for the Alt+click that folds or
 *  opens every such line at once. */
export interface PendingStackLineFold {
  open: boolean;
  setOpen(open: boolean): void;
}

/** What a line's own fold control (its chevron) spreads onto itself. */
export interface PendingStackLineFoldProps {
  onClick: (event: MouseEvent<HTMLElement>) => void;
  onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave: () => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: () => void;
}

/** A fold container: the composer dock and the composer root. A line is the
 *  container's child that holds a token's anchor. */
export const PENDING_STACK_CONTAINER = "data-pending-stack";
const FOLDED = "data-stack-folded";
const MOVING = "data-stack-moving";
/** A fold control is under the pointer or keyboard: the lines it would fold
 *  say so, as one run ("start", "mid", "end", or "both" for one line). */
const PREVIEW = "data-stack-preview";
/** While the stack moves, how open it stands (1 open … 0 folded), set on each
 *  fold container the motion touches, so a box outside the lines (the card's
 *  tab lane) moves on the same clock. Absent at rest. */
const OPEN_FRACTION = "--pending-stack-open";
const PREFERENCE_KEY = "polyth.composerStack.folded.v1";
/** One fold or opening, end to end. Longer than --motion-surface: the stack
 *  travels its whole height, and a soft start reads as a slide, not a snap. */
const DURATION_MS = 300;

/** A CSS cubic-bezier timing function as a function of progress. */
function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const at = (a: number, b: number, s: number) => ((1 - 3 * b + 3 * a) * s + (3 * b - 6 * a)) * s * s + 3 * a * s;
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let low = 0;
    let high = 1;
    let s = t;
    for (let step = 0; step < 24; step += 1) {
      const x = at(x1, x2, s);
      if (Math.abs(x - t) < 1e-5) break;
      if (x < t) low = s; else high = s;
      s = (low + high) / 2;
    }
    return at(y1, y2, s);
  };
}
/** Starts gently, travels, lands softly: no first-frame jump. */
const EASE = cubicBezier(0.4, 0, 0.2, 1);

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

/** A moving line at rest: its outer box, top margin to bottom margin. Its
 *  own layout never changes while it moves (so its words never shift inside
 *  it): it gives its room back through its bottom margin and is cut at the
 *  same edge. */
interface MovingLine {
  line: HTMLElement;
  marginTop: number;
  height: number;
  /** marginTop + height + marginBottom: the room it takes open. */
  room: number;
}

function atRest(line: HTMLElement): MovingLine {
  const style = getComputedStyle(line);
  const marginTop = parseFloat(style.marginTop) || 0;
  const height = line.getBoundingClientRect().height;
  const room = Math.max(0, marginTop + height + (parseFloat(style.marginBottom) || 0));
  return { line, marginTop, height, room };
}

/** Folded (1) a line keeps none of its words; one half gone still reads. */
function lineInk(shown: number): number {
  return Math.sqrt(Math.max(0, Math.min(1, shown)));
}

/** The spine's words come in over the second half of the fold (and go over
 *  the first half of an opening), never beside a line cut halfway. */
function spineInk(x: number): number {
  return Math.max(0, Math.min(1, (x - 0.5) / 0.5));
}

/** The edge where a moving box is cut is soft: words fade out over this
 *  much before it, instead of being sliced through the middle. */
const FEATHER_PX = 16;

/** A mask whose soft side fades over `feather` px, ending (bottom) or
 *  starting (top) at `edge` px down the border box; null keeps it whole. */
function edgeMask(kind: "bottom" | "top", edge: number, feather: number): string | null {
  if (feather <= 0) return null;
  return kind === "bottom"
    ? `linear-gradient(to bottom, #000 ${Math.max(0, edge - feather)}px, transparent ${Math.max(0, edge)}px)`
    : `linear-gradient(to bottom, transparent ${edge}px, #000 ${edge + feather}px)`;
}

export class PendingStackStore {
  private readonly records = new Map<string, Registration>();
  private readonly listeners = new Set<() => void>();
  private readonly applied = new Set<HTMLElement>();
  private readonly intent = new WeakMap<HTMLElement, boolean>();
  /** Every live line's box on the grid, in stack order; the lines the open
   *  stack would fold (all of them, or none); and the boxes lit now, by line. */
  private boxes: Array<{ line: HTMLElement; box: HTMLElement }> = [];
  private foldable: Array<{ line: HTMLElement; box: HTMLElement }> = [];
  private lit = new Map<HTMLElement, HTMLElement>();
  private previewing = false;
  /** A line's own fold control under the pointer or keyboard. */
  private previewControl: HTMLElement | null = null;
  private readonly lineFolds = new Map<string, PendingStackLineFold>();
  private seq = 0;
  private folded: boolean;
  private snapshot: PendingStackSnapshot;
  private notifyQueued = false;
  private readonly motion: () => boolean;
  /** The one motion every moving box follows: where the stack stands, from
   *  open (0) to folded (1), and where it is headed. */
  private x = 0;
  private target: 0 | 1 = 0;
  private from = 0;
  private span = 0;
  private startAt: number | null = null;
  /** The last frame the motion drew: a turn back starts its clock there. */
  private lastAt: number | null = null;
  private frame = 0;
  /** The lines in the motion, in stack order, measured at rest. */
  private moving: MovingLine[] = [];
  private spine: { row: HTMLElement; height: number; gone: () => void } | null = null;
  /** The fold containers carrying OPEN_FRACTION during the motion. */
  private readonly containers = new Set<HTMLElement>();
  /** Inline values a moving box had before the motion wrote its own. */
  private readonly saved = new Map<HTMLElement, Map<string, [string, string]>>();

  constructor(options: { defaultFolded: boolean; motion?: () => boolean }) {
    this.folded = readPreference(options.defaultFolded);
    this.motion = options.motion ?? (() => true);
    this.snapshot = { folded: this.folded, foldable: false, active: false, entries: [] };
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

  /** The fold-all control is under the pointer or holds the keyboard's
   *  focus: light the lines it would fold. */
  setPreview(on: boolean): void {
    if (on === this.previewing) return;
    this.previewing = on;
    this.paintPreview();
  }

  /** A line's own fold control is under the pointer or holds the keyboard's
   *  focus: light the one line that holds it, until that control says it
   *  left (another control's leaving never puts this light out). */
  previewLine(control: HTMLElement, on: boolean): void {
    if (on ? control === this.previewControl : control !== this.previewControl) return;
    this.previewControl = on ? control : null;
    this.paintPreview();
  }

  /** A line that folds on its own joins (or, with null, leaves) the lines an
   *  Alt+click folds or opens together. */
  setLineFold(key: string, fold: PendingStackLineFold | null): void {
    if (fold) this.lineFolds.set(key, fold);
    else this.lineFolds.delete(key);
  }

  /** Folds or opens every line that folds on its own. */
  setLinesOpen(open: boolean): void {
    for (const fold of [...this.lineFolds.values()]) {
      if (fold.open !== open) fold.setOpen(open);
    }
  }

  /** Releases every line it changed (the chat surface is leaving). */
  dispose(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    for (const element of [...this.saved.keys()]) this.release(element);
    this.containers.clear();
    this.moving = [];
    this.spine = null;
    for (const line of this.applied) {
      line.removeAttribute(FOLDED);
      this.unlight(line);
    }
    this.applied.clear();
    this.lineFolds.clear();
    this.previewControl = null;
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
    this.apply(lines, active, animate);
    // A line's box on the grid is its outermost shown anchor; a line whose
    // anchors are all hidden is its own box.
    this.boxes = lines.map((line) => {
      const boxes = live.filter((item) => item.line === line && !item.anchor.hidden).map((item) => item.anchor);
      const box = boxes.length === 0 ? line : boxes.reduce((best, next) => depthIn(next, line) < depthIn(best, line) ? next : best);
      return { line, box };
    });
    this.foldable = foldable && !active ? this.boxes : [];
    this.paintPreview();
    const entries = live.map(({ key, token }) => ({ key, token }));
    const previous = this.snapshot;
    // The snapshot changes identity only when what it says changes, so a line
    // that re-renders every second (the run clock) moves the spine only when
    // its words do.
    if (
      previous.folded === this.folded && previous.foldable === foldable && previous.active === active
      && sameEntries(previous.entries, entries)
    ) return;
    this.snapshot = { folded: this.folded, foldable, active, entries };
    this.notify();
  }

  /** Lights each foldable line's box on the grid while the fold-all control
   *  previews, or the one line whose own fold control does. */
  private paintPreview(): void {
    const shown = this.previewing ? this.foldable : this.lineOfControl(this.previewControl);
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

  /** The shown line that holds a control, with its box on the grid. */
  private lineOfControl(control: HTMLElement | null): Array<{ line: HTMLElement; box: HTMLElement }> {
    if (!control?.isConnected) return [];
    const line = lineOf(control);
    if (!line || line.hasAttribute(FOLDED)) return [];
    return [this.boxes.find((entry) => entry.line === line) ?? { line, box: line }];
  }

  private unlight(line: HTMLElement): void {
    this.lit.get(line)?.removeAttribute(PREVIEW);
    this.lit.delete(line);
  }

  private apply(lines: HTMLElement[], active: boolean, animate: boolean): void {
    const current = new Set(lines);
    // A line that no longer holds a token stands as it is.
    for (const line of this.applied) {
      if (current.has(line)) continue;
      this.leave(line);
      line.removeAttribute(FOLDED);
      this.unlight(line);
      this.applied.delete(line);
      this.intent.delete(line);
    }
    const moving = animate && this.motion() && typeof requestAnimationFrame === "function";
    let changed = false;
    for (const line of lines) {
      this.applied.add(line);
      // What the line is headed for, not what it shows mid-fold: a fold the
      // person reverses halfway must open again, not finish.
      const intended = this.intent.get(line) ?? line.hasAttribute(FOLDED);
      if (intended === active) continue;
      this.intent.set(line, active);
      changed = true;
      if (!moving) {
        this.leave(line);
        if (active) line.setAttribute(FOLDED, "true");
        else {
          line.removeAttribute(FOLDED);
          settleEntrances(line);
        }
        continue;
      }
      if (!active && line.hasAttribute(FOLDED)) {
        line.removeAttribute(FOLDED);
        settleEntrances(line);
      }
      this.join(line);
    }
    if (!changed) return;
    if (moving) this.run(active ? 1 : 0);
    else if (this.running()) this.finish(active ? 1 : 0);
  }

  /**
   * The folded spine's own box moves with the lines, on their clock: it
   * opens out of nothing as they fold and folds away as they open. `gone`
   * runs once it has folded away (at once without motion).
   */
  moveSpine(row: HTMLElement, shown: boolean, gone: () => void): void {
    if (!this.motion() || !this.running()) {
      // No fold under way (the stack stopped folding, motion is off): the
      // spine stands or leaves at once. Folded away, it leaves the layout
      // now: the unmount `gone` asks for lands a frame later.
      if (this.spine?.row === row) this.spine = null;
      this.release(row);
      if (shown) row.removeAttribute(FOLDED);
      else {
        row.setAttribute(FOLDED, "true");
        gone();
      }
      return;
    }
    if (shown) row.removeAttribute(FOLDED);
    if (this.spine?.row === row) this.spine.gone = gone;
    else {
      if (this.spine) this.release(this.spine.row);
      this.spine = { row, height: row.getBoundingClientRect().height, gone };
    }
    // Before the frame it mounted in is painted: never a frame at full size.
    this.paintAt(this.x);
  }

  /** A fold or an opening is under way (from the press to its last frame). */
  private running(): boolean {
    return this.frame !== 0 || this.moving.length > 0 || this.spine !== null;
  }

  /** A line joins the motion at rest; one already moving keeps its measure. */
  private join(line: HTMLElement): void {
    if (this.moving.some((item) => item.line === line)) return;
    this.moving.push(atRest(line));
    this.moving.sort((a, b) => a.line.compareDocumentPosition(b.line) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
    line.setAttribute(MOVING, "");
  }

  private leave(line: HTMLElement): void {
    this.moving = this.moving.filter((item) => item.line !== line);
    this.release(line);
  }

  /** Heads the whole stack for open (0) or folded (1) from where it stands
   *  now: a fold reversed midway turns back from there. */
  private run(target: 0 | 1): void {
    if (!this.frame && this.startAt === null && !this.spine && this.moving.every((item) => !this.saved.has(item.line))) {
      // From rest: the stack stands at the other end.
      this.x = target === 1 ? 0 : 1;
    }
    this.target = target;
    this.from = this.x;
    // From rest the press's first frame shows the stack where it stands; a
    // turn back starts from the frame already drawn, never holding one.
    this.startAt = this.frame ? this.lastAt : null;
    this.span = DURATION_MS * Math.max(0.35, Math.abs(target - this.x));
    // The first frame shows where the stack stands, written now, before any
    // paint: no engine's start-up delay can show a box at its rest size.
    this.paintAt(this.x);
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number): void => {
    this.frame = 0;
    if (this.startAt === null) this.startAt = now;
    this.lastAt = now;
    const t = this.span > 0 ? Math.min(1, (now - this.startAt) / this.span) : 1;
    this.x = this.from + (this.target - this.from) * EASE(t);
    if (t >= 1) {
      this.finish(this.target);
      return;
    }
    this.paintAt(this.x);
    this.frame = requestAnimationFrame(this.tick);
  };

  /**
   * One frame of the stack at `x`. The lines slide as one sheet: their room
   * shrinks from the bottom (the line nearest the card goes first, the top
   * line last), each keeps its own layout and is cut where its room ends, so
   * every word travels with the stack's top edge and none moves inside its
   * line. The spine opens at its own place under them, its words pinned to
   * its bottom, and inks in as the lines go by.
   */
  private paintAt(x: number): void {
    const total = this.moving.reduce((sum, item) => sum + item.room, 0);
    const open = total * (1 - x);
    let top = 0;
    for (const item of this.moving) {
      const shown = Math.min(item.room, Math.max(0, open - top));
      top += item.room;
      const cut = Math.min(item.height, Math.max(0, item.marginTop + item.height - shown));
      // The feather grows in as the cut starts, so the mask never pops in.
      const mask = edgeMask("bottom", item.height - cut, Math.min(FEATHER_PX, cut)) ?? "none";
      this.write(item.line, {
        // A line's own transitions (a notice row fades its opacity) would
        // trail every frame: a transition outranks even !important.
        transition: "none",
        "margin-bottom": `${shown - item.marginTop - item.height}px`,
        "clip-path": cut > 0 ? `inset(-100vh -100vw ${cut}px -100vw)` : "none",
        "mask-image": mask,
        "-webkit-mask-image": mask,
        opacity: String(item.room > 0 ? lineInk(shown / item.room) : 0),
      });
    }
    if (this.spine) {
      const height = this.spine.height * x;
      const mask = edgeMask("top", 0, Math.min(FEATHER_PX, this.spine.height - height)) ?? "none";
      this.write(this.spine.row, {
        transition: "none",
        height: `${height}px`,
        overflow: "clip",
        "mask-image": mask,
        "-webkit-mask-image": mask,
        opacity: String(spineInk(x)),
      });
    }
    for (const item of this.moving) if (item.line.parentElement) this.containers.add(item.line.parentElement);
    if (this.spine?.row.parentElement) this.containers.add(this.spine.row.parentElement);
    for (const container of this.containers) this.write(container, { [OPEN_FRACTION]: String(1 - x) });
  }

  private finish(target: 0 | 1): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.x = target;
    this.startAt = null;
    this.lastAt = null;
    // Each box returns to its rest and leaves or stays in one go, before the
    // next paint.
    for (const { line } of this.moving.splice(0)) {
      this.release(line);
      if (target === 1 && this.intent.get(line)) {
        line.setAttribute(FOLDED, "true");
        this.unlight(line);
      }
    }
    const spine = this.spine;
    this.spine = null;
    if (spine) {
      this.release(spine.row);
      if (target === 0) {
        spine.row.setAttribute(FOLDED, "true");
        spine.gone();
      }
    }
    for (const container of this.containers) this.release(container);
    this.containers.clear();
    // What the stack offers now (the boxes a fold-all lights) once it rests.
    this.recompute(false);
  }

  private write(element: HTMLElement, values: Record<string, string>): void {
    let prior = this.saved.get(element);
    if (!prior) {
      prior = new Map();
      this.saved.set(element, prior);
    }
    // Every prior value is read before any is written: aliases share one
    // value (-webkit-mask-image is mask-image), and reading one after
    // writing the other would keep the motion's mask on the line for good.
    for (const name of Object.keys(values)) {
      if (!prior.has(name)) prior.set(name, [element.style.getPropertyValue(name), element.style.getPropertyPriority(name)]);
    }
    for (const [name, value] of Object.entries(values)) element.style.setProperty(name, value, "important");
  }

  private release(element: HTMLElement): void {
    element.removeAttribute(MOVING);
    const prior = this.saved.get(element);
    if (!prior) return;
    this.saved.delete(element);
    for (const [name, [value, priority]] of prior) {
      if (value) element.style.setProperty(name, value, priority);
      else element.style.removeProperty(name);
    }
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
    && a.accent === b.accent && a.rows === b.rows && a.use?.label === b.use?.label
    && a.lead?.text === b.lead?.text && a.lead?.rank === b.lead?.rank && a.lead?.hint === b.lead?.hint
  );
}

const PendingStackContext = createContext<PendingStackStore | null>(null);

export function PendingStackProvider({ store, children }: { store: PendingStackStore; children?: ReactNode }) {
  return createElement(PendingStackContext.Provider, { value: store }, children);
}

const EMPTY: PendingStackSnapshot = { folded: false, foldable: false, active: false, entries: [] };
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

/**
 * A line's own fold control (its chevron): spread the returned handlers on
 * it. A click folds or opens the line; an Alt+click folds or opens every line
 * that folds on its own, all to the state this one is headed for. While the
 * line is open, a mouse over the control or the keyboard's focus on it (never
 * a tap: it would flash just before the fold) lights the line it folds.
 * Outside a folding dock it only folds its own line.
 */
export function usePendingStackLineFold(open: boolean, setOpen: (open: boolean) => void): PendingStackLineFoldProps {
  const store = useContext(PendingStackContext);
  const key = useId();
  const latest = useRef({ open, setOpen });
  latest.current = { open, setOpen };
  // The control whose light is on, so only it puts that light out.
  const lit = useRef<HTMLElement | null>(null);
  const light = (control: HTMLElement) => {
    lit.current = control;
    store?.previewLine(control, true);
  };
  const unlight = () => {
    if (lit.current) store?.previewLine(lit.current, false);
    lit.current = null;
  };
  const unlightRef = useRef(unlight);
  unlightRef.current = unlight;
  useLayoutEffect(() => {
    if (!store) return;
    store.setLineFold(key, {
      get open() { return latest.current.open; },
      setOpen: (next) => latest.current.setOpen(next),
    });
    return () => {
      store.setLineFold(key, null);
      unlightRef.current();
    };
  }, [store, key]);
  // The light answers what a press would do: nothing to light while closed.
  useLayoutEffect(() => {
    if (!open) unlightRef.current();
  }, [open]);
  return {
    onClick: (event) => {
      unlight();
      if (event.altKey && store) store.setLinesOpen(!open);
      else setOpen(!open);
    },
    onPointerEnter: (event) => {
      if (open && event.pointerType === "mouse") light(event.currentTarget);
    },
    onPointerLeave: unlight,
    onFocus: (event) => {
      if (open && event.currentTarget.matches(":focus-visible")) light(event.currentTarget);
    },
    onBlur: unlight,
  };
}
