// What the person is doing right now: the tool, an unfinished polygon and the
// mark whose comment is open. The image overlay and its controls are mounted
// in different places by the host, so they meet here; only one marking
// surface takes input at a time, so one state is enough.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { removeMark, marksOf, type ReviewPoint } from "../src/shared.ts";
import { emptyReviewState, getReview, subscribeReview, updateDraft, type ReviewState, type ReviewTarget, targetKey } from "./draftStore.ts";

export type MarkTool = "mark" | "ellipse" | "polygon";

export interface ModeState {
  tool: MarkTool;
  /** Corners of a polygon that is still being drawn. */
  polygon: readonly ReviewPoint[] | null;
  /** The mark whose comment is open. */
  selected: string | null;
  /** A mark made a moment ago: Escape on its empty comment removes it. */
  fresh: string | null;
}

const INITIAL: ModeState = Object.freeze({ tool: "mark", polygon: null, selected: null, fresh: null });
let state: ModeState = INITIAL;
const listeners = new Set<() => void>();

export const getMode = (): ModeState => state;

export function setMode(patch: Partial<ModeState>): void {
  const next = { ...state, ...patch };
  if (next.tool === state.tool && next.polygon === state.polygon && next.selected === state.selected && next.fresh === state.fresh) return;
  state = next;
  for (const listener of [...listeners]) listener();
}

export const resetMode = (): void => setMode(INITIAL);

const subscribeMode = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const useMode = (): ModeState => useSyncExternalStore(subscribeMode, getMode, getMode);

export function useReview(target: ReviewTarget | null): ReviewState {
  const key = target ? targetKey(target) : "";
  const subscribe = useCallback((listener: () => void) => (target ? subscribeReview(target, listener) : () => {}), [key]);
  const snapshot = useCallback(() => (target ? getReview(target) : emptyReviewState()), [key]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Step back once: a polygon loses its last corner, otherwise the source
 *  loses its last mark. */
export function undoLast(target: ReviewTarget, sourceId: string): void {
  const { polygon } = state;
  if (polygon) {
    setMode({ polygon: polygon.length > 1 ? polygon.slice(0, -1) : null });
    return;
  }
  const last = marksOf(getReview(target).draft, sourceId).at(-1);
  if (!last) return;
  if (state.selected === last.id) setMode({ selected: null, fresh: null });
  updateDraft(target, (draft) => removeMark(draft, last.id));
}

const query = (text: string): boolean => typeof matchMedia === "function" && matchMedia(text).matches;

export const isCoarsePointer = (): boolean => query("(pointer: coarse)");

/** True on a phone-width window, where a floating comment has no room. */
export function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => query("(max-width: 559px)"));
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const media = matchMedia("(max-width: 559px)");
    const onChange = () => setNarrow(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);
  return narrow;
}

export const isTypingTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
