import { useSyncExternalStore } from "react";

/**
 * Merges this client started from a chat's row menu, keyed by session id.
 * The isolation card shows its own progress in the chat; the row's badge
 * reads this to show the same work from the list: integrating while the
 * request runs, then a short landing beat once the merge has published.
 */
export type IntegrationMark =
  | { phase: "integrating"; branch: string }
  | { phase: "landed"; branch: string };

/** How long the landed badge keeps its arrival motion class. */
export const INTEGRATION_LANDED_MS = 1_200;

const marks = new Map<string, IntegrationMark>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

function publish(): void {
  for (const listener of listeners) listener();
}

function clearTimer(sessionId: string): void {
  const timer = timers.get(sessionId);
  if (timer !== undefined) clearTimeout(timer);
  timers.delete(sessionId);
}

export function markIntegrating(sessionId: string, branch: string): void {
  clearTimer(sessionId);
  marks.set(sessionId, { phase: "integrating", branch });
  publish();
}

/** The merge published: keep a landing beat, then forget the session. */
export function markIntegrationLanded(sessionId: string, branch: string): void {
  clearTimer(sessionId);
  marks.set(sessionId, { phase: "landed", branch });
  timers.set(sessionId, setTimeout(() => {
    timers.delete(sessionId);
    marks.delete(sessionId);
    publish();
  }, INTEGRATION_LANDED_MS));
  publish();
}

export function clearIntegration(sessionId: string): void {
  clearTimer(sessionId);
  if (marks.delete(sessionId)) publish();
}

export function integrationMarkOf(sessionId: string): IntegrationMark | null {
  return marks.get(sessionId) ?? null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useIntegrationMark(sessionId: string): IntegrationMark | null {
  return useSyncExternalStore(subscribe, () => integrationMarkOf(sessionId), () => null);
}
