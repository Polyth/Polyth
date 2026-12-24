// The open requests of one chosen session, for a page that shows them outside
// the session's timeline (an agent's conversation). They are read from the
// session's canonical events, so what the page offers cannot differ from the
// chat's own cards. The host of each kind is a package's slot contribution
// (`session.permission.requests`, `session.secret.requests`).
import { useEffect, useRef, useState } from "react";
import { loadOlderEvents, refreshBackgroundSession } from "./init.ts";
import type { RenderModel } from "./reduce.ts";
import { pinSessionCache, useSessionModel, useStore } from "./store.ts";

/** The socket streams only the active chat, so this reads the rest. Short: it
 *  runs only while a request waits, and a decision must leave the screen
 *  before the permission card's policy grace (`POLICY_SETTLE_MS`) brings it back. */
const REQUESTS_REFRESH_MS = 1_000;
/** How far back an open request is looked for when newer events pushed it out
 *  of the first window. */
const OLDER_PAGES = 5;

/** `held`: the ids of this kind the session's model has. A request the page
 *  names and the window does not hold is older than it. */
export function useSessionRequests(
  sessionId: string,
  requestIds: readonly string[],
  held: (model: RenderModel) => ReadonlyArray<{ requestId: string }>,
): RenderModel {
  const model = useSessionModel(sessionId);
  const active = useStore((state) => state.activeSessionId === sessionId);
  const [loaded, setLoaded] = useState(false);
  // A form being filled in must not lose its session to the cache's limit.
  useEffect(() => pinSessionCache(sessionId), [sessionId]);

  useEffect(() => {
    if (active) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      if (document.visibilityState !== "hidden") {
        try {
          await refreshBackgroundSession(sessionId);
          if (!stopped) setLoaded(true);
        } catch {
          // The next read retries; the page keeps its way into the session.
        }
      }
      if (!stopped) timer = setTimeout(() => void read(), REQUESTS_REFRESH_MS);
    };
    void read();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, active]);

  const missing = requestIds.some((id) => !held(model).some((request) => request.requestId === id));
  const pagesLeft = useRef(OLDER_PAGES);
  const [paged, setPaged] = useState(0);
  useEffect(() => {
    if (!loaded || !missing || pagesLeft.current === 0) return;
    pagesLeft.current -= 1;
    let stopped = false;
    void loadOlderEvents(sessionId).catch(() => false).then((added) => {
      if (!added) pagesLeft.current = 0;
      else if (!stopped) setPaged((count) => count + 1);
    });
    return () => { stopped = true; };
  }, [sessionId, loaded, missing, paged]);

  return model;
}
