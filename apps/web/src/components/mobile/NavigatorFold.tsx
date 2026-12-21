/* A part of the phone Navigator's list that folds: a project's chats under
 * its header, and the chats past "Show more".
 *
 * Opening and closing are one motion, mirrored. Only what is on screen
 * moves: a body of sixty rows opens as far as the screen's edge and closes
 * from what was showing, so a long list never flies past. What the finger
 * pressed stays where it is: a header pinned on the top line keeps its line
 * while its chats close under it, and "Show less" stays under the finger
 * while the rows above it come down.
 *
 * The body stays mounted through its exit, drawing what it last held. */

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { motionIsReduced } from "../../motionPresence.ts";

/** Opening is a touch longer than closing, as elsewhere in the shell. */
export const FOLD_OPEN_MS = 260;
export const FOLD_CLOSE_MS = 220;
const FOLD_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
/** A body opened near the bottom edge shows at least this many rows. */
const FOLD_LEAD_ROWS = 3;

/** No fold motion: reduced motion, or a phone saving battery (a height
 *  animation is laid out on every frame, which a throttled CPU drops). */
export function foldIsInstant(element: HTMLElement): boolean {
  return motionIsReduced()
    || document.documentElement.dataset.lowPower === "true"
    || typeof element.animate !== "function"
    || typeof element.getAnimations !== "function";
}

interface FoldGeometry {
  scroller: HTMLElement;
  /** The list's visible box, less what the pinned header and the bottom
   *  line cover. */
  top: number;
  bottom: number;
}

function geometry(element: HTMLElement): FoldGeometry | null {
  const scroller = element.closest<HTMLElement>(".mobile-nav-scroll");
  if (!scroller) return null;
  const box = scroller.getBoundingClientRect();
  const head = element.closest(".mobile-nav-project")?.querySelector<HTMLElement>(":scope > .mobile-nav-project-head");
  const line = scroller.parentElement?.querySelector<HTMLElement>(":scope > .mobile-nav-next:not([data-off])");
  return {
    scroller,
    // The header may be pinned: rows end under it, not under the toolbar.
    top: Math.max(box.top, head ? head.getBoundingClientRect().bottom : box.top),
    bottom: box.bottom - (line?.offsetHeight ?? 0),
  };
}

function holdFold(scroller: HTMLElement, animation: Animation, element: HTMLElement, done: () => void): void {
  const count = Number(scroller.dataset.folding ?? 0) + 1;
  scroller.dataset.folding = String(count);
  element.dataset.folding = "";
  const release = (finished: boolean): void => {
    const left = Number(scroller.dataset.folding ?? 1) - 1;
    if (left > 0) scroller.dataset.folding = String(left);
    else delete scroller.dataset.folding;
    if (element.getAnimations().length === 0) delete element.dataset.folding;
    if (finished) done();
  };
  animation.finished.then(() => release(true), () => release(false));
}

/** Opens from whatever height the body shows now (0, or a close it cuts short). */
function playOpen(element: HTMLElement, from: number): void {
  const at = geometry(element);
  if (!at) return;
  const full = element.scrollHeight;
  const room = at.bottom - element.getBoundingClientRect().top;
  const to = Math.min(full, Math.max(80, room));
  const start = Math.min(from, to);
  const animation = element.animate(
    [
      { height: `${start}px`, opacity: start > 0 ? 1 : 0 },
      { opacity: 1, offset: 0.45 },
      { height: `${to}px`, opacity: 1 },
    ],
    { duration: FOLD_OPEN_MS, easing: FOLD_EASE },
  );
  holdFold(at.scroller, animation, element, () => {});
  // Opened at the bottom edge, the list comes up so its first rows show.
  const row = Number.parseFloat(getComputedStyle(element).getPropertyValue("--nav-row-session")) || 44;
  const need = Math.min(full, FOLD_LEAD_ROWS * row + 16) - room;
  if (need > 0) at.scroller.scrollBy({ top: need, behavior: "smooth" });
}

/** Closes what is on screen; `anchor` (the control that asked) keeps its
 *  place while the rows above it come down. */
function playClose(element: HTMLElement, anchor: HTMLElement | null, done: () => void): void {
  const at = geometry(element);
  const inner = element.firstElementChild as HTMLElement | null;
  if (!at || !inner) {
    done();
    return;
  }
  const { scroller } = at;
  const rect = element.getBoundingClientRect();
  // The part already scrolled under the pinned header, and the part in view.
  const cut = Math.max(0, Math.min(rect.height, at.top - rect.top));
  const visible = Math.max(0, Math.min(rect.bottom, at.bottom) - Math.max(rect.top, at.top));
  // The list gets shorter by the whole body. Spare room at its end keeps the
  // scroll position reachable; the driver gives it back as the list moves on.
  const room = scroller.querySelector<HTMLElement>(":scope > .mobile-nav-fold-room");
  if (room) {
    const rest = scroller.scrollHeight - room.offsetHeight - rect.height;
    room.style.height = `${Math.max(0, scroller.scrollTop - cut + scroller.clientHeight - rest)}px`;
  }
  if (cut > 0) {
    inner.style.transform = `translateY(${-cut}px)`;
    scroller.scrollTop -= cut;
  }
  const animation = element.animate(
    [
      { height: `${visible}px`, opacity: 1 },
      { opacity: 1, offset: 0.5 },
      { height: "0px", opacity: 0 },
    ],
    { duration: FOLD_CLOSE_MS, easing: FOLD_EASE, fill: "forwards" },
  );
  if (anchor) {
    const y = anchor.getBoundingClientRect().top;
    const follow = (): void => {
      const drift = anchor.getBoundingClientRect().top - y;
      if (Math.abs(drift) > 0.5) scroller.scrollTop += drift;
      if (animation.playState === "running") requestAnimationFrame(follow);
    };
    follow();
  }
  holdFold(scroller, animation, element, () => {
    done();
    inner.style.transform = "";
    animation.cancel();
  });
}

interface Props {
  open: boolean;
  /** Change without motion (a search opening every project, the drawer
   *  placing the current chat before it slides in). */
  instant?: boolean;
  className: string;
  /** The control after the body keeps its place while it closes. */
  anchorNext?: boolean;
  /** The body's content; asked for only while open. */
  children: () => ReactNode;
}

export default function NavigatorFold({ open, instant = false, className, anchorNext = false, children }: Props) {
  const [mounted, setMounted] = useState(open);
  const ref = useRef<HTMLDivElement | null>(null);
  const held = useRef<ReactNode>(null);
  const wasOpen = useRef(open);
  if (open && !mounted) setMounted(true);
  const content = open ? children() : held.current;
  if (open) held.current = content;

  useLayoutEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    const element = ref.current;
    if (!element) {
      if (!open) setMounted(false);
      return;
    }
    const still = instant || foldIsInstant(element);
    // A close cut short hands its height on to the opening.
    const showing = element.getAnimations().length > 0 ? element.getBoundingClientRect().height : 0;
    for (const animation of element.getAnimations()) animation.cancel();
    const inner = element.firstElementChild as HTMLElement | null;
    if (inner) inner.style.transform = "";
    if (open) {
      if (!still) playOpen(element, showing);
      return;
    }
    if (still) {
      setMounted(false);
      return;
    }
    playClose(element, anchorNext ? element.nextElementSibling as HTMLElement | null : null, () => {
      // Unmounted in the frame the motion ends, or the body would stand
      // open again for one. Reopened meanwhile, the opening owns it.
      if (!wasOpen.current) flushSync(() => setMounted(false));
    });
  }, [open]);

  if (!open && !mounted) return null;
  return (
    <div ref={ref} className={`mobile-nav-fold ${className}`} data-open={open ? "" : undefined} inert={!open}>
      <div className="mobile-nav-fold-in">{content}</div>
    </div>
  );
}
