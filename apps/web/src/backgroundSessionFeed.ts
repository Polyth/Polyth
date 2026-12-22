// A background session's history, kept cached and current for a transcript
// that is not the active chat (the split view's companion pane, a package's
// embedded conversation). The socket follows only the active chat, so this
// reads the suffix whenever the projection moves, and on a short cadence while
// the agent works. An unreadable session never reaches "ready": a 404 (absent
// or not the reader's) and any other failure end the same way.
import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionProjection } from "@polyth/contracts";
import { pinSessionCache, useStore } from "./store.ts";
import { refreshBackgroundSession } from "./init.ts";

/** Live polling cadence while the agent works. */
const LIVE_REFRESH_MS = 1200;

export function isLiveStatus(session: SessionProjection | undefined): boolean {
  return session?.status === "working" || session?.status === "waiting";
}

export type BackgroundFeedState = "ready" | "loading" | "failed";

/** `onMissing` runs on a 404 (the session is gone or not the reader's). Without
 *  a session nothing is read; `every` is the pause between two live reads. */
export function useBackgroundSessionFeed(
  sessionId: string | null,
  session: SessionProjection | undefined,
  onMissing?: () => void,
  every = LIVE_REFRESH_MS,
): BackgroundFeedState {
  const cached = useStore((state) => sessionId !== null && state.events[sessionId] !== undefined);
  const [failed, setFailed] = useState(false);
  const missing = useRef(onMissing);
  missing.current = onMissing;
  useEffect(() => { setFailed(false); }, [sessionId]);
  useEffect(() => (sessionId === null ? undefined : pinSessionCache(sessionId)), [sessionId]);
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const refresh = useCallback(() => {
    if (sessionId === null || inFlight.current) return;
    inFlight.current = true;
    refreshBackgroundSession(sessionId)
      .then(() => { if (alive.current) setFailed(false); })
      .catch((error: unknown) => {
        if ((error as { status?: number }).status === 404) missing.current?.();
        if (alive.current) setFailed(true);
      })
      .finally(() => { inFlight.current = false; });
  }, [sessionId]);
  const stamp = session ? `${session.updatedAt}:${session.status}:${session.lastTurnAt ?? ""}` : "";
  useEffect(() => { refresh(); }, [refresh, stamp]);
  const live = isLiveStatus(session);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") refresh();
    }, every);
    return () => clearInterval(timer);
  }, [live, refresh, every]);
  return cached ? "ready" : failed ? "failed" : "loading";
}
