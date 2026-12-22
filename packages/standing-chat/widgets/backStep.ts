// The device's own Back for what lies over the conversation: it closes that,
// not the page under it. An entry of the window's history stands for it while
// it is open and goes with it, however it was closed.
import { useEffect, useRef } from "react";

const KEY = "polythOver";
const stands = (): boolean => (window.history.state as { [KEY]?: unknown } | null)?.[KEY] === true;

export function useBackStep(open: boolean, onBack: (() => void) | undefined): void {
  const back = useRef(onBack);
  back.current = onBack;
  const active = open && !!onBack;
  useEffect(() => {
    if (!active) return;
    const state = window.history.state as { depth?: unknown } | null;
    window.history.pushState({ ...state, polyth: true, depth: (typeof state?.depth === "number" ? state.depth : 0) + 1, [KEY]: true }, "");
    let gone = false;
    const onMove = (): void => {
      if (gone || stands()) return;
      gone = true;
      back.current?.();
    };
    window.addEventListener("popstate", onMove);
    return () => {
      window.removeEventListener("popstate", onMove);
      // The app may have gone on to a place of its own meanwhile: that one stays.
      if (!gone && stands()) window.history.back();
    };
  }, [active]);
}
