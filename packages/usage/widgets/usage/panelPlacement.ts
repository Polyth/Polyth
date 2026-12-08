import type { HTMLAttributes, KeyboardEvent } from "react";
import type { ArrangeEngine } from "../../../../apps/web/src/workspaceArrange.ts";

/** Where a panel sits in the Limits list and how it moves: every panel, a
 *  source's card or a Relay's, is arranged the same way. */
export interface PanelPlacement {
  id: string;
  engine: ArrangeEngine;
  /** This panel is the one lifted: its slot shows as a hole. */
  held: boolean;
  reorderable: boolean;
  onMove(id: string, delta: -1 | 1): void;
}

/** Class names a placed panel adds to `usage-limit-provider`. */
export function placementClass(placement: PanelPlacement | undefined): string {
  if (!placement) return "";
  return `${placement.reorderable ? " is-reorderable" : ""}${placement.held ? " is-arrange-held" : ""}`;
}

/** Props a placed panel spreads on its root: a still press lifts it, and on a
 *  focused panel Alt+Shift+ArrowUp/ArrowDown move it, the same shortcut the
 *  navigator's project rows use. */
export function placementProps(placement: PanelPlacement | undefined): HTMLAttributes<HTMLElement> & { "data-source-id"?: string } {
  if (!placement) return {};
  const { id, engine, reorderable, onMove } = placement;
  return {
    "data-source-id": id,
    tabIndex: reorderable ? 0 : undefined,
    "aria-keyshortcuts": reorderable ? "Alt+Shift+ArrowUp Alt+Shift+ArrowDown" : undefined,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (!reorderable || event.target !== event.currentTarget) return;
      if (!event.altKey || !event.shiftKey) return;
      if (event.key === "ArrowUp") {
        event.preventDefault();
        onMove(id, -1);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        onMove(id, 1);
      }
    },
    ...engine.itemProps(id),
  };
}
