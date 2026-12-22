import { useLayoutEffect, useRef } from "react";

/**
 * Gives the keyboard back to what stands again once a form in its place is closed.
 * It goes with the drawing itself: a frame asked for beside it can come before the element is there.
 */
export function useFocusBack(find: () => HTMLElement | null | undefined): () => void {
  const due = useRef(false);
  useLayoutEffect(() => {
    if (!due.current) return;
    const element = find();
    if (!element) return;
    due.current = false;
    element.focus({ preventScroll: true });
  });
  return () => { due.current = true; };
}
