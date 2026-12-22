// The page of a matter has its own place in the browser's history: Back leads
// to the conversation, Forward and a reload lead here again. The address stays
// the conversation's.
import { useCallback, useEffect, useRef, useState } from "react";

const KEY = "standingMatter";
/** A browser that does not go back answers nothing; then nothing is waited for. */
const BACK_MS = 400;

const here = (): string | null => {
  const id = (window.history.state as Record<string, unknown> | null)?.[KEY];
  return typeof id === "string" ? id : null;
};

export interface MatterPlaceOnPage {
  page: string | null;
  open(id: string): void;
  /** The neighbour, in the same place. */
  turn(id: string): void;
  close(): void;
}

export function useMatterPlace(has: (id: string) => boolean): MatterPlaceOnPage {
  const [page, setPage] = useState<string | null>(null);
  const known = useRef(has);
  known.current = has;
  const now = useRef(page);
  now.current = page;
  const leaving = useRef<{ then: string | null } | null>(null);

  const enter = useCallback((id: string): void => {
    const state = window.history.state as { depth?: unknown } | null;
    const depth = typeof state?.depth === "number" ? state.depth : 0;
    window.history.pushState({ ...state, polyth: true, depth: depth + 1, [KEY]: id }, "");
    now.current = id;
    setPage(id);
  }, []);
  const arrived = useCallback((): void => {
    const next = leaving.current?.then;
    leaving.current = null;
    if (next) enter(next);
  }, [enter]);

  useEffect(() => {
    const onMove = (): void => {
      if (leaving.current) { arrived(); return; }
      const id = here();
      setPage(id && known.current(id) ? id : null);
    };
    window.addEventListener("popstate", onMove);
    return () => window.removeEventListener("popstate", onMove);
  }, [arrived]);

  // A reload, or Back from another place in the app.
  const first = here();
  const ready = first !== null && has(first);
  const looked = useRef(false);
  useEffect(() => {
    if (looked.current || !ready) return;
    looked.current = true;
    if (now.current === null) setPage(first);
  }, [ready, first]);

  const open = useCallback((id: string): void => {
    looked.current = true;
    // The app may have gone on to a place of its own with the page still open.
    const stands = here() !== null;
    if (now.current === id && stands) return;
    if (leaving.current) { leaving.current.then = id; return; }
    if (now.current !== null && stands) { turn(id); return; }
    enter(id);
  }, [enter]);
  const turn = useCallback((id: string): void => {
    if (here()) window.history.replaceState({ ...window.history.state as object, [KEY]: id }, "");
    now.current = id;
    setPage(id);
  }, []);
  const close = useCallback((): void => {
    looked.current = true;
    if (now.current === null) return;
    now.current = null;
    setPage(null);
    if (!here()) return;
    leaving.current = { then: null };
    window.history.back();
    setTimeout(() => { if (leaving.current) arrived(); }, BACK_MS);
  }, [arrived]);
  return { page, open, turn, close };
}
