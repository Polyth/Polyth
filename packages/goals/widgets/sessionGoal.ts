// One session goal read shared by the goal button and the header mark: the
// server is canonical, and every goal/* event the session records refetches.
import { useEffect, useState } from "react";
import { api, type GoalState } from "@polyth/session/web-api";
import { useStore } from "../../../apps/web/src/store.ts";

const MAX_CACHED = 32;
/** sessionId → the read for its latest goal event, so mounts that see the same
 *  event share one request. */
const reads = new Map<string, { key: string; promise: Promise<GoalState | null> }>();

function readGoal(sessionId: string, key: string): Promise<GoalState | null> {
  const hit = reads.get(sessionId);
  if (hit && hit.key === key) return hit.promise;
  const promise = api.goalGet(sessionId);
  reads.delete(sessionId);
  reads.set(sessionId, { key, promise });
  while (reads.size > MAX_CACHED) reads.delete(reads.keys().next().value!);
  return promise;
}

/** The session's goal, or null while none is attached (or it is loading). */
export function useSessionGoal(sessionId: string | null): GoalState | null {
  const eventKey = useStore((state) => {
    if (!sessionId) return "";
    const events = state.events[sessionId];
    if (!events) return "none";
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!;
      if (event.type.startsWith("goal/")) return event.id;
    }
    return "none";
  });
  const [read, setRead] = useState<{ sessionId: string; goal: GoalState | null } | null>(null);
  useEffect(() => {
    if (!sessionId) return;
    let live = true;
    void readGoal(sessionId, eventKey).then((goal) => {
      if (live) setRead({ sessionId, goal });
    });
    return () => { live = false; };
  }, [sessionId, eventKey]);
  return sessionId && read?.sessionId === sessionId ? read.goal : null;
}

/** A stopped goal no longer steers the session; every other status does. */
export function goalIsAttached(goal: GoalState | null): goal is GoalState {
  return goal !== null && goal.status !== "stopped";
}
