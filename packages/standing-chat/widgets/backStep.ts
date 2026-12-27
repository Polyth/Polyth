// The device's own Back for what lies over the conversation: it closes that,
// not the page under it. An entry of the window's history stands for it while
// it is open and goes with it, however it was closed.
import { useCallback, useEffect, useRef } from "react";

const KEY = "polythOver";
const stands = (mark: string | null): boolean =>
  mark !== null && (window.history.state as { [KEY]?: unknown } | null)?.[KEY] === mark;

/** A browser that does not go back answers nothing; then nothing is waited for. */
const BACK_MS = 400;

/** Returns the way on from here to a place of the app's own (a chat): the entry
 *  goes first, so Back from that place leads to the page and not into the entry. */
export function useBackStep(open: boolean, onBack: (() => void) | undefined): (then: () => void) => void {
  const back = useRef(onBack);
  back.current = onBack;
  const own = useRef<string | null>(null);
  // The page goes away because the app went on, and it notes the new place in
  // the history just now: going back at that moment would take that one away.
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => { left.current = true; };
  }, []);
  const active = open && !!onBack;
  useEffect(() => {
    if (!active) return;
    const mark = own.current = String(Math.random());
    const state = window.history.state as { depth?: unknown } | null;
    window.history.pushState({ ...state, polyth: true, depth: (typeof state?.depth === "number" ? state.depth : 0) + 1, [KEY]: mark }, "");
    let gone = false;
    const onMove = (): void => {
      if (gone || stands(mark)) return;
      gone = true;
      back.current?.();
    };
    window.addEventListener("popstate", onMove);
    return () => {
      window.removeEventListener("popstate", onMove);
      // The app may have gone on to a place of its own meanwhile: that one stays.
      if (!gone && !left.current && stands(mark)) window.history.back();
    };
  }, [active]);

  return useCallback((then) => {
    if (!stands(own.current)) { then(); return; }
    let went = false;
    const go = (): void => {
      if (went) return;
      went = true;
      window.removeEventListener("popstate", go);
      then();
    };
    window.addEventListener("popstate", go);
    window.history.back();
    setTimeout(go, BACK_MS);
  }, []);
}
