/* "One edge": how the phone Navigator keeps a long project list in hand.
 *
 * The browser does the moving. Each project's header is `position: sticky`
 * on the list's top line, so the project being read keeps its name, New chat
 * and ⋯ in sight without a script following the scroll. The one thing a
 * script decides is what the quiet line on the bottom edge says: the next
 * project whose header is still below it, and how many come after.
 *
 * This driver reads the list only when its layout changes (a fold, rows
 * arriving, a resize) and, per scroll frame, compares numbers it already
 * has. It writes nothing that moves: the line's text changes when another
 * project becomes the next one, the plate under the pinned header is
 * switched off while no project is pinned, and the spare room a fold left at
 * the end of the list is given back (navigatorFold.ts). */

/** The project the bottom line names, and how many follow it. */
export interface EdgeNext {
  id: string;
  rest: number;
}

/** How close to the line a header may be and still count as below it. */
const LINE_SLOP = 6;

/** Index of the first project whose header starts at or below the bottom
 *  line, or -1 when every header is above it. `tops` are the sections' tops
 *  in the list's own (scrolled) coordinates, in order. */
export function edgeNextIndex(tops: readonly number[], scrollTop: number, viewHeight: number, lineHeight: number): number {
  const line = scrollTop + viewHeight - lineHeight - LINE_SLOP;
  // Sections are in order, so the first one past the line is found by halving.
  let low = 0;
  let high = tops.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (tops[mid]! >= line) high = mid;
    else low = mid + 1;
  }
  return low < tops.length ? low : -1;
}

/** Index of the project the list is in: the last one whose header has
 *  reached the top line, else the first one. -1 for an empty list. */
export function edgeHereIndex(tops: readonly number[], scrollTop: number): number {
  let here = -1;
  for (let index = 0; index < tops.length; index += 1) {
    if (tops[index]! <= scrollTop + 1) here = index;
    else break;
  }
  return here < 0 ? (tops.length > 0 ? 0 : -1) : here;
}

export interface NavigatorEdge {
  /** The project the list is in (All projects marks it). */
  inView(): string | null;
  /** The scroll offset that brings the section's header onto the top line. */
  targetFor(section: HTMLElement): number;
  /** Reads the list again (back from parked, or after a scripted change). */
  refresh(): void;
  detach(): void;
}

interface EdgeOptions {
  /** The bottom line's box; its height is the room it takes from the list. */
  line: () => HTMLElement | null;
  /** The plate under the pinned header. */
  plate: () => HTMLElement | null;
  /** The spare room a fold leaves at the end of the list. */
  room: () => HTMLElement | null;
  onNext: (next: EdgeNext | null) => void;
}

const SECTIONS = ":scope > [data-project-id]";

export function attachNavigatorEdge(scroller: HTMLElement, options: EdgeOptions): NavigatorEdge {
  let ids: string[] = [];
  let tops: number[] = [];
  /** Where the last project ends: past it no header is pinned. */
  let end = 0;
  let headHeight = 0;
  let lineHeight = 0;
  let viewHeight = 0;
  let dirty = true;
  let frameId = 0;
  let shownNext = "";
  let shownPast: boolean | null = null;
  let observed = new Set<Element>();

  const measure = (): void => {
    dirty = false;
    const sections = [...scroller.querySelectorAll<HTMLElement>(SECTIONS)];
    const box = scroller.getBoundingClientRect();
    const scrollTop = scroller.scrollTop;
    viewHeight = scroller.clientHeight;
    ids = sections.map((section) => section.dataset.projectId ?? "");
    tops = sections.map((section) => section.getBoundingClientRect().top - box.top + scrollTop);
    const last = sections[sections.length - 1];
    end = last ? last.getBoundingClientRect().bottom - box.top + scrollTop : 0;
    headHeight = (sections[0]?.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0;
    lineHeight = options.line()?.offsetHeight ?? 0;
    // Sections come and go with the project list.
    const next = new Set<Element>(sections);
    for (const section of observed) if (!next.has(section)) resize?.unobserve(section);
    for (const section of next) if (!observed.has(section)) resize?.observe(section);
    observed = next;
  };

  /** Gives back the room a fold left once the list no longer rests on it. */
  const trimRoom = (): void => {
    const room = options.room();
    if (!room || scroller.dataset.folding !== undefined) return;
    const height = room.offsetHeight;
    if (!height) return;
    const rest = scroller.scrollHeight - height;
    const needed = Math.max(0, Math.min(height, scroller.scrollTop + scroller.clientHeight - rest));
    if (needed < height) {
      room.style.height = needed > 0 ? `${needed}px` : "";
      dirty = true;
    }
  };

  const frame = (): void => {
    frameId = 0;
    trimRoom();
    if (dirty) measure();
    const scrollTop = scroller.scrollTop;
    const index = edgeNextIndex(tops, scrollTop, viewHeight, lineHeight);
    const key = index < 0 ? "" : `${ids[index]}:${ids.length - index - 1}`;
    if (key !== shownNext) {
      shownNext = key;
      options.onNext(index < 0 ? null : { id: ids[index]!, rest: ids.length - index - 1 });
    }
    // Before the first project reaches the top line, and past the last
    // one, nothing is pinned, so the plate stands down.
    const past = ids.length === 0 || scrollTop < tops[0]! - 1 || scrollTop >= end - headHeight;
    if (past !== shownPast) {
      shownPast = past;
      const plate = options.plate();
      if (plate) {
        if (past) plate.dataset.off = "";
        else delete plate.dataset.off;
      }
    }
  };
  const schedule = (): void => {
    if (!frameId) frameId = requestAnimationFrame(frame);
  };
  const changed = (): void => {
    dirty = true;
    schedule();
  };

  const resize = typeof ResizeObserver === "function" ? new ResizeObserver(changed) : null;
  const mutation = typeof MutationObserver === "function" ? new MutationObserver(changed) : null;
  resize?.observe(scroller);
  mutation?.observe(scroller, { childList: true });
  scroller.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", changed);
  frame();

  return {
    inView() {
      if (dirty) measure();
      const index = edgeHereIndex(tops, scroller.scrollTop);
      return index < 0 ? null : ids[index] ?? null;
    },
    targetFor(section) {
      const box = scroller.getBoundingClientRect();
      const top = section.getBoundingClientRect().top - box.top + scroller.scrollTop;
      return Math.max(0, top);
    },
    refresh() {
      dirty = true;
      if (frameId) cancelAnimationFrame(frameId);
      frame();
    },
    detach() {
      if (frameId) cancelAnimationFrame(frameId);
      frameId = 0;
      resize?.disconnect();
      mutation?.disconnect();
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", changed);
      const plate = options.plate();
      if (plate) delete plate.dataset.off;
    },
  };
}
