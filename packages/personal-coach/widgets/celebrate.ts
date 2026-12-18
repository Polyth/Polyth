import { useEffect, useRef, useState } from "react";
import { t } from "./strings.ts";

/** The quarter marks of a goal's way. */
export const MARKS = [25, 50, 75, 100] as const;
export type Mark = (typeof MARKS)[number];

/** The highest mark a move from `before` to `after` reached, or null (moving back never celebrates). */
export function crossedMark(before: number, after: number): Mark | null {
  if (!(after > before)) return null;
  let hit: Mark | null = null;
  for (const mark of MARKS) if (before < mark && after >= mark) hit = mark;
  return hit;
}

/** True when the day's ring has just closed: `done` rose to `due` (> 0) after the first render. */
export function ringJustClosed(before: { done: number; due: number } | null, after: { done: number; due: number }): boolean {
  return before !== null && after.due > 0 && after.done === after.due && after.done > before.done;
}

const RING_PHRASES = ["coach.celebrate.ring.1", "coach.celebrate.ring.2", "coach.celebrate.ring.3"] as const;

/** One phrase per day, so a reload of the same closed day says the same thing. */
export const ringPhrase = (dateKey: string): string => {
  let sum = 0;
  for (const ch of dateKey) sum += ch.charCodeAt(0);
  return t(RING_PHRASES[sum % RING_PHRASES.length]!);
};

export const markPhrase = (mark: Mark): string => t(`coach.celebrate.milestone.${mark}`);

const HOLD_MS = 2600;

/**
 * What the screen celebrates, with no movement of its own: `ring` is true for a short while after the
 * day's ring closed and `mark` is the milestone a measure just crossed. CSS turns the data attributes
 * into a short animation; under reduced motion or low resource it draws none, and the attribute and the
 * phrase (the state change) remain.
 */
export function useCelebrations(ring: { done: number; due: number } | null, pct: number | null, dateKey: string): { ring: boolean; mark: Mark | null; phrase: string | null } {
  const lastRing = useRef<{ done: number; due: number } | null>(null);
  const lastPct = useRef<number | null>(null);
  const [state, setState] = useState<{ ring: boolean; mark: Mark | null }>({ ring: false, mark: null });
  const done = ring?.done ?? -1;
  const due = ring?.due ?? -1;
  useEffect(() => {
    if (!ring) return;
    const closed = ringJustClosed(lastRing.current, ring);
    lastRing.current = { done, due };
    if (!closed) return;
    setState((s) => ({ ...s, ring: true }));
    const timer = setTimeout(() => setState((s) => ({ ...s, ring: false })), HOLD_MS);
    return () => clearTimeout(timer);
  }, [done, due]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (pct === null) return;
    const mark = lastPct.current === null ? null : crossedMark(lastPct.current, pct);
    lastPct.current = pct;
    if (mark === null) return;
    setState((s) => ({ ...s, mark }));
    const timer = setTimeout(() => setState((s) => ({ ...s, mark: null })), HOLD_MS + 1400);
    return () => clearTimeout(timer);
  }, [pct]);
  const phrase = state.mark !== null ? markPhrase(state.mark) : state.ring ? ringPhrase(dateKey) : null;
  return { ...state, phrase };
}
