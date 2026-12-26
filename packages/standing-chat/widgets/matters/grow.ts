// The page of a matter opens out of its line and goes back into it: its sign,
// name and words travel, the rest comes in under them. One clock for all of
// it, so that it can turn round half way. Only transform and opacity.
import { motionIsReduced } from "../../../../apps/web/src/motionPresence.ts";
import { coveredTop } from "../scroll.ts";

const TRAVEL_MS = 240;
/** Pulled further than this, or flicked, it goes back. */
const FAR = 140;
const FLICK = 0.55;
/** Nearer than this it is not known yet what the finger wants. */
const SLOP = 10;
/** The system's own gesture begins at the edge. */
const EDGE = 24;

/** The line of a matter as the person sees it now, or null when it is out of view. */
export function lineInView(root: Element | null | undefined, id: string): HTMLElement | null {
  const list = root?.querySelector(".matters:not([data-leaving])");
  const scroller = list ?? root?.querySelector(".standing-scroll");
  const frame = scroller?.getBoundingClientRect();
  if (!scroller || !frame) return null;
  const from = frame.top + coveredTop(scroller);
  return [...root!.querySelectorAll<HTMLElement>(".matter")].findLast((line) => {
    if (line.dataset.of !== id || (list && !list.contains(line))) return false;
    const { top, bottom, height } = (line.querySelector(".matter-open") ?? line).getBoundingClientRect();
    return height > 0 && top >= from - 4 && bottom <= frame.bottom + 4;
  }) ?? null;
}

/** What stands on the page, one under another: a part without a box of its own is told by what is in it. */
export const standing = (within: Element | null): Element[] => [...within?.children ?? []].flatMap((one) => (getComputedStyle(one).display === "contents" ? standing(one) : [one]));

export interface Growth {
  /** Turn round from where it is. */
  turn(): void;
  done: Promise<unknown>;
  stop(): void;
}

/** `pulled`: how far below its place the finger has left it. `back`: it returns to its line. */
export function growMatter(page: HTMLElement | null, line: HTMLElement | null, { back = false, pulled = 0 } = {}): Growth | null {
  if (!page || typeof page.animate !== "function" || motionIsReduced()) return null;
  page.style.transform = "";
  // What is only read while it opens comes in under the rest: matters.css.
  if (!back) page.dataset.grows = "";
  const easing = getComputedStyle(document.documentElement).getPropertyValue("--motion-stack-ease").trim() || "cubic-bezier(.32,.72,0,1)";
  const all: Animation[] = [];
  const run = (element: Element | null, frames: Keyframe[], timing: KeyframeAnimationOptions = {}): void => {
    if (element) all.push(element.animate(frames, { duration: TRAVEL_MS, easing, fill: "both", direction: back ? "reverse" : "normal", ...timing }));
  };
  const part = (name: string): HTMLElement | null => page.querySelector<HTMLElement>(name);
  if (line) {
    const rtl = getComputedStyle(page).direction === "rtl";
    for (const [from, to] of [[".matter-sign", ".matter-head > .matter-sign"], [".matter-name", ".matter-head h2"], [".matter-say", ".matter-head p"]] as const) {
      const start = line.querySelector<HTMLElement>(from);
      const end = part(to);
      if (!end) continue;
      if (!start) { run(end, [{ opacity: 0 }, { opacity: 0, offset: .5 }, { opacity: 1 }]); continue; }
      const a = start.getBoundingClientRect();
      const b = end.getBoundingClientRect();
      const scale = from === ".matter-sign" ? a.width / b.width : parseFloat(getComputedStyle(start).fontSize) / parseFloat(getComputedStyle(end).fontSize);
      end.style.transformOrigin = rtl ? "100% 0" : "0 0";
      run(end, [{ transform: `translate(${rtl ? a.right - b.right : a.left - b.left}px, ${a.top - b.top}px) scale(${scale || 1})` }, { transform: "none" }]);
    }
    // The same thing is never seen twice.
    run(line, [{ opacity: 0 }, { opacity: 0 }]);
    run(part(".matter-ground"), [{ opacity: 0 }, { opacity: 1, offset: .35 }, { opacity: 1 }], { easing: "linear" });
    // Under them, and only once they are nearly there: words never cross words.
    const rest = [part(".matter-bar"), ...standing(part(".matter-scroll")).filter((one) => !one.matches(".matter-head")), part(".matter-dock")];
    for (const one of rest) run(one, [{ opacity: 0, transform: "translateY(12px)" }, { opacity: 0, transform: "translateY(12px)", offset: .4, easing: "ease-out" }, { opacity: 1, transform: "none" }], { easing: "linear" });
    if (pulled) run(page, [{ transform: "none" }, { transform: `translateY(${pulled}px)` }]);
  } else {
    run(page, [{ opacity: 0, transform: `translateY(${pulled ? pulled + 40 : 16}px)` }, { opacity: 1, transform: pulled ? `translateY(${pulled}px)` : "none" }]);
  }
  let backwards = back;
  let settle!: () => void;
  const done = new Promise<void>((resolve) => { settle = resolve; });
  const stop = (): void => { for (const one of all) one.cancel(); };
  const watch = (): void => {
    const way = backwards;
    void Promise.all(all.map((one) => one.finished)).then(() => {
      if (way !== backwards) return;
      // Forward it leaves nothing behind; back it stays gone until it is taken away.
      if (!way) { stop(); setTimeout(() => { delete page.dataset.grows; }, TRAVEL_MS); }
      settle();
    }, () => undefined);
  };
  watch();
  return { done, stop, turn() { backwards = !backwards; if (backwards) delete page.dataset.grows; for (const one of all) one.reverse(); watch(); } };
}

/** The page follows a finger pulled down from its top. Returns what to call when it is taken away. */
export function followPull(page: HTMLElement, scroller: HTMLElement, onAway: (pulled: number) => void): () => void {
  let from: { x: number; y: number; id: number; at: number } | null = null;
  let held = false;
  let last = { y: 0, at: 0, speed: 0 };
  let returning: Animation | null = null;
  const pull = (): number => Math.max(0, last.y - (from?.y ?? 0) - SLOP);
  const drop = (): void => { from = null; held = false; };
  const letGo = (): void => {
    const by = pull();
    if (held && by > 0) {
      page.style.transform = "";
      if (!motionIsReduced() && typeof page.animate === "function") returning = page.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], { duration: 200, easing: "cubic-bezier(.32,.72,0,1)" });
    }
    drop();
  };
  const onStart = (event: TouchEvent): void => {
    const touch = event.touches[0]!;
    const target = event.target as Element;
    // A second finger, a field, something that is being selected or scrolled is not ours.
    if (event.touches.length > 1) { letGo(); return; }
    const bar = !!target.closest(".matter-bar");
    if (touch.clientY < EDGE || target.closest("textarea, input, .matter-dock, .matter-table") || (!bar && (!scroller.contains(target) || scroller.scrollTop > 0))) return;
    returning?.cancel();
    from = { x: touch.clientX, y: touch.clientY, id: touch.identifier, at: event.timeStamp };
    last = { y: touch.clientY, at: event.timeStamp, speed: 0 };
  };
  const onMove = (event: TouchEvent): void => {
    if (!from) return;
    const touch = [...event.touches].find(({ identifier }) => identifier === from!.id);
    if (!touch) return;
    const down = touch.clientY - from.y;
    const aside = Math.abs(touch.clientX - from.x);
    if (!held) {
      const selecting = !(document.getSelection()?.isCollapsed ?? true);
      // Up is reading, aside is the system's, a long rest is a selection.
      if (selecting || down < -SLOP || aside > SLOP || (Math.abs(down) < SLOP && event.timeStamp - from.at > 450)) { drop(); return; }
      if (down < SLOP) return;
      if (!event.cancelable || scroller.scrollTop > 0) { drop(); return; }
      held = true;
    }
    event.preventDefault();
    const speed = (touch.clientY - last.y) / Math.max(1, event.timeStamp - last.at);
    last = { y: touch.clientY, at: event.timeStamp, speed: last.speed * .4 + speed * .6 };
    page.style.transform = `translateY(${pull()}px)`;
  };
  const onEnd = (event: TouchEvent): void => {
    if (!from || [...event.touches].some(({ identifier }) => identifier === from!.id)) return;
    const by = pull();
    const flicked = last.speed > FLICK && event.timeStamp - last.at < 80 && by > 24;
    if (held && (by > FAR || flicked)) { drop(); onAway(by); return; }
    letGo();
  };
  const onCancel = (): void => letGo();
  page.addEventListener("touchstart", onStart, { passive: true });
  page.addEventListener("touchmove", onMove, { passive: false });
  page.addEventListener("touchend", onEnd);
  page.addEventListener("touchcancel", onCancel);
  return () => {
    page.removeEventListener("touchstart", onStart);
    page.removeEventListener("touchmove", onMove);
    page.removeEventListener("touchend", onEnd);
    page.removeEventListener("touchcancel", onCancel);
  };
}
