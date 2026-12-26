// Where the reader is, kept while the stream changes around them. Nothing
// they look at moves unless they moved it: the row at the top of the view goes
// back there after every change, and the end is followed only while it is in
// view. No React. The browser's own scroll anchoring is off for the stream
// (standing.css): Safari has none, and two of them would correct each other.

export interface StandingScrollState {
  /** The end is out of view by more than a line or two. */
  endHidden: boolean;
  /** The reader went up since the end was last in view. */
  left: boolean;
  /** The day at the top of the view. */
  day: string | null;
}

/** A row and how far its top was from the top of the view. */
export interface StandingSpot { key: string; offset: number }

export interface StandingScroll {
  getState(): StandingScrollState;
  /** Put the view where this visit begins, once the first page is drawn. */
  open(spot?: StandingSpot | null): void;
  /** This element must not move in the next change: the line under the finger. */
  hold(element: Element): void;
  /** The stream or the space around it changed. Call after layout, before paint. */
  settle(): void;
  /** The person spoke: be at the end and stay with it. */
  follow(): void;
  /** An answer begins: it is followed until its first line meets the date, then read from its start. */
  read(element: Element | null): void;
  /** Go to the end; when it is near, the way there is seen. */
  toEnd(): void;
  /** Bring a row to a third of the view. */
  land(element: Element): void;
  /** Where the reader is, unless that is the end. */
  spot(): StandingSpot | null;
  /** Back to a spot; false when its row is not in the stream. */
  restore(spot: StandingSpot): boolean;
  destroy(): void;
}

/** Rows the reader's place is told by, in the order they are drawn; `data-row` holds the key. */
const ROW = "[data-row]";
/** The end counts as in view with this much of it cut. */
const SLACK = 8;
/** Less than this below the view is not worth a way back. */
const AWAY = 60;
/** The last line of the past stands above today when it is no taller than this part of the view: there is more up there. */
const HINT_SHARE = 0.2;
/** Space under the last entry, and between the date and what was landed on. */
const REST = 16;
const GLIDE_MS = 700;

export interface StandingScrollOptions {
  onChange?(state: StandingScrollState): void;
  /** Motion is off: every move is a cut. */
  still?(): boolean;
}

/** How much of the scroller's top lies under what floats over it. */
export const coveredTop = (scroller: Element): number => Number.parseFloat(scroller.ownerDocument.defaultView?.getComputedStyle(scroller).scrollPaddingTop ?? "") || 0;

export function createStandingScroll(scroller: HTMLElement, { onChange, still = () => true }: StandingScrollOptions = {}): StandingScroll {
  let state: StandingScrollState = { endHidden: false, left: false, day: null };
  let opened = false;
  let following = true;
  let left = false;
  let answer: Element | null = null;
  /** The key outlives the element: a day that ended is drawn anew among the past ones. */
  let resting: { element: Element; key?: string; top: number } | null = null;
  /** The position this module left, to tell its own scroll events from the reader's. */
  let expected = scroller.scrollTop;
  /** How far it could be scrolled then. */
  let extent = 0;
  let gliding: ReturnType<typeof setTimeout> | null = null;

  /** The view begins under what floats over the scroller; read again whenever the page is laid out anew. */
  let covered = coveredTop(scroller);
  const start = (): number => scroller.getBoundingClientRect().top + covered;
  const top = (element: Element): number => element.getBoundingClientRect().top - start();
  const bottom = (element: Element): number => element.getBoundingClientRect().bottom - start();
  const view = (): number => scroller.clientHeight - covered;
  const most = (): number => scroller.scrollHeight - scroller.clientHeight;
  const height = (element: Element): number => element.getBoundingClientRect().height;
  /** Dates that stick to the top cover this much of the view now. */
  const lead = (): number => {
    let taken = 0;
    for (const date of scroller.querySelectorAll("[data-standing-date]")) if (top(date) <= 1) taken = Math.max(taken, bottom(date));
    return taken;
  };
  /** What will cover it with this element in view: the dates of the parts it is in. */
  const leadOf = (element: Element): number => {
    let taken = 0;
    for (let part = element.closest("[data-part]"); part; part = part.parentElement?.closest("[data-part]") ?? null) {
      const date = part.querySelector("[data-standing-date]");
      if (date) taken = Math.max(taken, height(date));
    }
    return taken;
  };
  /** How far the end is below the view; negative while there is room under it. */
  const below = (): number => {
    const end = scroller.querySelector("[data-standing-end]");
    return end ? bottom(end) - view() : 0;
  };
  const by = (distance: number): void => {
    if (Math.abs(distance) >= 0.5) scroller.scrollTop += distance;
    expected = scroller.scrollTop;
  };

  /** The first row that begins under the date, or the tall one that fills the view. */
  const firstRow = (): Element | null => {
    const rows = scroller.querySelectorAll(ROW);
    const edge = lead();
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (bottom(rows[middle]!) <= edge + 1) low = middle + 1; else high = middle;
    }
    const row = rows[low];
    const next = rows[low + 1];
    return row && top(row) < edge - 1 && next && top(next) < view() ? next : row ?? null;
  };

  const rowOf = (key: string | undefined): HTMLElement | undefined =>
    (key === undefined ? undefined : [...scroller.querySelectorAll<HTMLElement>(ROW)].find((row) => row.dataset.row === key));

  /** The day this row is of; a folded line above it is of none, so the first open one in view is told. */
  const dayAt = (row: Element | null): string | null => {
    const own = row?.closest<HTMLElement>("[data-day]")?.dataset.day;
    if (own || !row) return own ?? null;
    const days = [...scroller.querySelectorAll<HTMLElement>("[data-day]")];
    return days.find((day) => bottom(day) > 0 && top(day) < view())?.dataset.day ?? null;
  };

  /** Remember the row to come back to, and tell what changed for the reader. */
  const rest = (element = firstRow()): void => {
    resting = element ? { element, key: (element as HTMLElement).dataset.row, top: top(element) } : null;
    extent = most();
    const next: StandingScrollState = { endHidden: below() > AWAY, left, day: dayAt(element) };
    if (next.endHidden === state.endHidden && next.left === state.left && next.day === state.day) return;
    state = next;
    onChange?.(state);
  };
  const stand = (): void => {
    following = below() <= SLACK;
    if (following) left = false;
  };

  const stopGlide = (): void => {
    if (!gliding) return;
    clearTimeout(gliding);
    gliding = null;
    expected = scroller.scrollTop;
  };

  const onScroll = (): void => {
    if (gliding) return;
    const at = scroller.scrollTop;
    if (Math.abs(at - expected) < 1) return;
    // The stream got shorter and the browser put the view at its new end: nobody scrolled.
    if (at < expected && most() < extent && at >= most() - 1) { scroll.settle(); return; }
    if (at < expected) left = true;
    expected = at;
    stand();
    // They came down through the answer themselves: now its end is followed.
    if (following) answer = null;
    rest();
  };
  scroller.addEventListener("scroll", onScroll, { passive: true });
  scroller.addEventListener("wheel", stopGlide, { passive: true });
  scroller.addEventListener("touchstart", stopGlide, { passive: true });

  const scroll: StandingScroll = {
    getState: () => state,
    open(spot) {
      opened = true;
      covered = coveredTop(scroller);
      left = false;
      answer = null;
      if (spot && scroll.restore(spot)) return;
      const marker = scroller.querySelector("[data-standing-new]");
      const today = scroller.querySelector("[data-today]");
      const end = scroller.querySelector("[data-standing-end]");
      if (marker) by(top(marker) - leadOf(marker) - REST);
      else if (today && end) {
        const past = [...scroller.querySelectorAll(ROW)].findLast((row) => top(row) < top(today));
        const line = past ? top(today) - top(past) : 0;
        const hint = line <= view() * HINT_SHARE ? line : 0;
        const length = bottom(end) + REST - top(today);
        // Whole or not at all: half a line of it looks like a fault.
        if (length + hint <= view()) by(top(today) - hint);
        else by(length <= view() ? top(today) : below() + REST);
      }
      stand();
      rest();
    },
    hold(element) {
      following = false;
      resting = { element, top: top(element) };
    },
    settle() {
      if (!opened || gliding) return;
      covered = coveredTop(scroller);
      const was = resting;
      const rested = was?.element.isConnected ? was.element : rowOf(was?.key);
      if (was && rested) by(top(rested) - was.top);
      if (following) {
        const hidden = below() + REST;
        const room = answer?.isConnected ? top(answer) - leadOf(answer) - REST : Infinity;
        by(Math.max(0, Math.min(hidden, room)));
      } else stand();
      rest();
      // A view moves by whole pixels; what is left over must not add up.
      if (was && resting && resting.element === rested && Math.abs(resting.top - was.top) < 1) resting.top = was.top;
    },
    follow() {
      stopGlide();
      following = true;
      left = false;
      answer = null;
      scroll.settle();
    },
    read(element) {
      answer = element;
    },
    toEnd() {
      const distance = below() + REST;
      if (still() || distance > view() * 1.5) { scroll.follow(); return; }
      following = true;
      left = false;
      answer = null;
      rest();
      if (distance <= 0) return;
      stopGlide();
      gliding = setTimeout(() => { stopGlide(); rest(); scroll.settle(); }, GLIDE_MS);
      scroller.scrollTo({ top: scroller.scrollTop + distance, behavior: "smooth" });
    },
    land(element) {
      stopGlide();
      const edge = leadOf(element) + REST;
      // A row taller than what is left under a third of the view is read from its start.
      const tall = height(element) > view() * 2 / 3 - REST;
      by(top(element) - (tall ? edge : Math.max(edge, view() / 3)));
      answer = null;
      left = true;
      stand();
      rest(element);
    },
    spot() {
      const element = following ? null : (resting?.element.isConnected ? resting.element : rowOf(resting?.key)) ?? firstRow();
      const key = (element as HTMLElement | null)?.dataset.row;
      return element && key ? { key, offset: top(element) } : null;
    },
    restore(spot) {
      const row = rowOf(spot.key);
      if (!row) return false;
      stopGlide();
      opened = true;
      answer = null;
      by(top(row) - spot.offset);
      left = true;
      stand();
      rest(row);
      return true;
    },
    destroy() {
      stopGlide();
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("wheel", stopGlide);
      scroller.removeEventListener("touchstart", stopGlide);
    },
  };
  return scroll;
}
