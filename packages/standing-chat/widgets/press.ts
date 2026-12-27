// How a hand reaches one message where everything about it opens on its own
// surface: a tap shows the line under it, whose dots open the rest, and so
// does the second button. A long press is the device's own: it selects words, as
// in every chat (SelectionMenu). A link and a control stay their own too.
import { useRef, useState, useSyncExternalStore, type MouseEvent, type PointerEvent } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { useStanding } from "./context.ts";

const ofItsOwn = (target: EventTarget): boolean => !!(target as Element).closest("a, button, input, textarea, summary, [role='button']");
const selecting = (): boolean => !(document.getSelection()?.isCollapsed ?? true);
/** A finger marks the words it taps; a link, a control or a selection in them is its own thing. */
export const plainTap = (event: MouseEvent): boolean =>
  typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches && !(event.target as Element).closest("pre") && !ofItsOwn(event.target) && !selecting();

/** `always`: the line under it stays in sight without a tap. */
export function useEntryPress(entry: StandingEntryDto, always = false) {
  const { acting } = useStanding();
  const [told, setTold] = useState(false);
  const lined = always || told;
  const finger = useRef(false);
  /** Words were selected as the press began: the tap only lets go of them. */
  const held = useRef(false);
  const picked = useSyncExternalStore(acting.subscribe, () => acting.get()?.entry.id === entry.id);
  return {
    /** A tap has brought up the line under it. */
    told,
    /** Everything about it is open now. */
    picked: picked || undefined,
    /** Open it, from a button for example. */
    open: (from: HTMLElement): void => { acting.set(picked ? null : { entry, from, lined }); },
    on: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        finger.current = event.pointerType !== "mouse";
        held.current = selecting();
      },
      onPointerUp() { finger.current = false; },
      onContextMenu(event: MouseEvent<HTMLElement>) {
        // Android asks for a menu by a long press; refused, it would select nothing.
        if (finger.current || ofItsOwn(event.target) || selecting()) return;
        event.preventDefault();
        acting.set({ entry, from: event.currentTarget, lined });
      },
      onClick(event: MouseEvent<HTMLElement>) {
        if (!held.current && plainTap(event)) setTold(!told);
      },
    },
  };
}
