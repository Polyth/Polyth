// One Back per package window. On a phone the host `ModuleView` draws the
// window's Back; content with its own inner level (a list and one item) lends
// that level to this Back instead of drawing a second arrow under it. The
// public seam is `host.ui.useWindowBack` (packages/web-sdk).
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";

export interface WindowBackSeam {
  /** True when the window shows its own Back (the phone layer). */
  readonly drawsBack: boolean;
  /** Hand the window's Back to the content; returns the release. */
  claim(handler: () => void): () => void;
}

export const WindowBackContext = createContext<WindowBackSeam | null>(null);

/**
 * The window's side: what its content lent to its Back. A level may have one
 * of its own (a page under a page), so the one lent last is left first, and
 * the one under it has the Back again.
 */
export function useLentBack(drawsBack: boolean): { seam: WindowBackSeam; lent: boolean; step(): boolean } {
  const levels = useRef<ReadonlyArray<() => void>>([]);
  const [lent, setLent] = useState(false);
  const seam = useMemo<WindowBackSeam>(() => ({
    drawsBack,
    claim: (handler) => {
      levels.current = [...levels.current, handler];
      setLent(true);
      return () => {
        levels.current = levels.current.filter((level) => level !== handler);
        setLent(levels.current.length > 0);
      };
    },
  }), [drawsBack]);
  /** Go one level back inside; false when there is none and the window itself is left. */
  const step = (): boolean => {
    const level = levels.current.at(-1);
    level?.();
    return !!level;
  };
  return { seam, lent, step };
}

/**
 * Lend an inner "back" step to the window. While `handler` is non-null and
 * the window draws its own Back, that Back runs the handler instead of
 * leaving the window. Returns true exactly then: the content hides its own
 * back control. Outside a window, or on a wide layout, it returns false and
 * the content keeps its control.
 */
export function useWindowBack(handler: (() => void) | null): boolean {
  const seam = useContext(WindowBackContext);
  const latest = useRef(handler);
  latest.current = handler;
  const active = handler !== null;
  useEffect(() => {
    if (!seam || !active) return;
    return seam.claim(() => latest.current?.());
  }, [seam, active]);
  return active && seam?.drawsBack === true;
}
