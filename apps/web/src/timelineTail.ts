// "Show the newest": a tapped notification lands at the end of its chat, also
// when that chat is already on screen and was scrolled up, or was reloaded
// where the reader had stopped. DOM-free; Timeline.tsx listens.
import { saveTimelineAnchor } from "./timelineAnchor.ts";

const listeners = new Set<(sessionId: string) => void>();

/** The chat follows its newest message: at once when it is drawn, else when it is opened. */
export function requestTimelineTail(sessionId: string): void {
  if (!sessionId) return;
  saveTimelineAnchor(sessionId, { id: null, offset: 0, atBottom: true });
  for (const listener of [...listeners]) listener(sessionId);
}

export function onTimelineTailRequest(listener: (sessionId: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
