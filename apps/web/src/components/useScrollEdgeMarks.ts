import { useCallback } from "react";

/** A callback ref that marks a vertically scrolling box with
 *  `data-overflow-start` / `-end` while rows are hidden above / below, the same
 *  attributes the Tabs strip sets, so CSS can fade that edge and a short window
 *  never cuts a row with no cue. Safe on a box that mounts late (a stage). */
export function useScrollEdgeMarks() {
  return useCallback((box: HTMLElement | null) => {
    if (!box) return undefined;
    const update = () => {
      const max = box.scrollHeight - box.clientHeight;
      const start = max > 1 && box.scrollTop > 1 ? "true" : "false";
      const end = max > 1 && box.scrollTop < max - 1 ? "true" : "false";
      if (box.dataset.overflowStart !== start) box.dataset.overflowStart = start;
      if (box.dataset.overflowEnd !== end) box.dataset.overflowEnd = end;
    };
    update();
    box.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(box);
    for (const child of Array.from(box.children)) observer?.observe(child);
    return () => {
      box.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, []);
}
