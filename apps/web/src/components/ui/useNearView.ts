// Whether the reader is about to get to an element. What takes its size only
// once it has loaded (a picture from the web, a page an agent drew) starts
// then: grown on screen, it would push the text under it away from the reader.
import { useEffect, useState, type RefObject } from "react";

/** What scrolls around `node`. A margin counts only at the observer's root:
 *  measured from the browser window, an element inside a scrolling list is
 *  near only when it is already on screen. */
function scrollerOf(node: Element): Element | null {
  for (let up = node.parentElement; up; up = up.parentElement) {
    if (up.scrollHeight > up.clientHeight && /auto|scroll/.test(getComputedStyle(up).overflowY)) return up;
  }
  return null;
}

/** True once `ref` has come within `screens` heights of its scroller from what
 *  is in view, and from then on. With `wanted` false nothing is watched. */
export function useNearView(ref: RefObject<Element | null>, wanted = true, screens = 1): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const node = ref.current;
    if (near || !wanted || node === null) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { root: scrollerOf(node), rootMargin: `${screens * 100}% 0px` });
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, near, wanted, screens]);
  return near;
}
