// One second tick for every running clock on the page, so that all of them
// show the same second.
import { useSyncExternalStore } from "react";

let tick = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === null) {
    tick = Date.now();
    timer = setInterval(() => {
      tick = Date.now();
      for (const notify of [...listeners]) notify();
    }, 1_000);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}
const subscribeNothing = () => () => {};

/** The current second while `ticking`, else 0: nothing is counting. */
export const useNow = (ticking: boolean): number =>
  useSyncExternalStore(ticking ? subscribe : subscribeNothing, () => (ticking ? tick : 0), () => 0);
