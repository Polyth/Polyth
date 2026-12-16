// A finger's way into the workspace Edit mode: hold the top bar — a view tab,
// a tool or an empty spot — as on a phone's home screen. Same hold and travel
// as the new chat's edit gesture (HeroEditMode.tsx). The click that ends the
// hold is swallowed, so the pressed tab or tool does not also open. A mouse
// keeps Shift, the account menu and the ⋯ menu.
import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { tapFeedback } from "../haptics.ts";
import { setWorkspaceEditing, useWorkspaceMode } from "../widgets/workspaceMode.ts";

export const EDIT_LONG_PRESS_MS = 550;
const MOVE_TOLERANCE = 6;
/** A press here edits text, is inside an open editor or menu, or is already
 *  an edit control. */
const NO_LONG_PRESS = [
  "input", "textarea", "select", "[contenteditable]:not([contenteditable='false'])", "[role='textbox']",
  "[role='menu']", "[role='dialog']", ".zone-customize-trigger", ".header-edit-done", ".header-edit-undo",
].join(", ");

/** True for a target inside the element's own DOM: React events bubble
 *  through portals, so a press in a menu opened from the bar reaches it too. */
function ownTarget(event: { currentTarget: HTMLElement; target: EventTarget }): Element | null {
  const target = event.target as Element;
  return typeof target.closest === "function" && event.currentTarget.contains(target) ? target : null;
}

/** Props for the top bar. */
export function useEditModeLongPress() {
  const editing = useWorkspaceMode() === "edit";
  const timer = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const swallowClick = useRef(false);

  const cancel = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  };

  useEffect(() => cancel, []);

  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      // A browser that sends no click after a hold leaves the flag set.
      swallowClick.current = false;
      const target = ownTarget(event);
      if (event.pointerType !== "touch" || editing || !target || target.closest(NO_LONG_PRESS)) return;
      cancel();
      start.current = { x: event.clientX, y: event.clientY };
      timer.current = window.setTimeout(() => {
        timer.current = null;
        start.current = null;
        swallowClick.current = true;
        tapFeedback();
        setWorkspaceEditing(true);
      }, EDIT_LONG_PRESS_MS);
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const origin = start.current;
      if (!origin) return;
      if (Math.abs(event.clientX - origin.x) > MOVE_TOLERANCE || Math.abs(event.clientY - origin.y) > MOVE_TOLERANCE) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      // Android raises the context menu at the same hold.
      if (timer.current !== null || swallowClick.current) event.preventDefault();
    },
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      if (!swallowClick.current) return;
      swallowClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
