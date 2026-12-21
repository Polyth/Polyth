// A navigator project dragged onto the composer is mentioned there. The
// navigator's projects already move under the pointer to change their order
// (workspaceArrange.ts), which keeps the browser's own drag and drop away from
// them, so that same gesture carries on past the list: the engine asks here,
// as the pointer moves, whether it is over a place that takes a project, and
// hands the project over when it is let go there. A chat folder heading uses
// the browser's drag (`PLACE_MIME`, dnd.ts) and lands on the same handler.
import { useSyncExternalStore } from "react";

export type DragPlace = { place: "project"; projectId: string } | { place: "folder"; projectId: string; folderId: string };

interface PlaceDropTarget {
  element: HTMLElement;
  drop(target: DragPlace): void;
}

const targets = new Set<PlaceDropTarget>();
let hovered: HTMLElement | null = null;
const listeners = new Set<() => void>();

/** `element` takes projects dropped on it; returns the disposer. */
export function registerPlaceDropTarget(element: HTMLElement, drop: (target: DragPlace) => void): () => void {
  const entry = { element, drop };
  targets.add(entry);
  return () => {
    targets.delete(entry);
    if (hovered === element) hoverPlaceDrop(null);
  };
}

/** The registered target under a viewport point, if any. */
export function placeDropTargetAt(x: number, y: number): PlaceDropTarget | null {
  if (targets.size === 0 || typeof document === "undefined") return null;
  const hit = document.elementFromPoint(x, y);
  if (!hit) return null;
  for (const target of targets) if (target.element.isConnected && target.element.contains(hit)) return target;
  return null;
}

/** The target the held project is over now (null: none), for its highlight. */
export function hoverPlaceDrop(element: HTMLElement | null): void {
  if (hovered === element) return;
  hovered = element;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether a held project is over `element` right now. */
export function usePlaceDropHover(element: HTMLElement | null): boolean {
  return useSyncExternalStore(subscribe, () => element !== null && hovered === element, () => false);
}

/** The arrange engine's `outside` answer for a list of projects: over a
 *  target it lights it and keeps the list still; let go there, the project
 *  is mentioned and the list keeps its order. */
export function projectPlaceOutside(id: string, point: { x: number; y: number }, phase: "over" | "drop" | "end"): boolean {
  if (phase === "end") {
    hoverPlaceDrop(null);
    return false;
  }
  const target = placeDropTargetAt(point.x, point.y);
  if (phase === "over") {
    hoverPlaceDrop(target?.element ?? null);
    return target !== null;
  }
  if (!target) return false;
  target.drop({ place: "project", projectId: id });
  return true;
}
