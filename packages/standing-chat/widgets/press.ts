// How a hand reaches one message where everything about it opens on its own
// surface: a tap shows the line under it, a long press or the second button
// opens the rest. A link, a control and selected words stay their own.
import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type PointerEvent } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { useStanding } from "./context.ts";

const LONG_MS = 450;
/** Further than this it is a scroll. */
const SLOP_PX = 10;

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
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const opened = useRef(false);
  const drop = (): void => { if (press.current) clearTimeout(press.current.timer); press.current = null; };
  useEffect(() => drop, []);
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
        opened.current = false;
        if (event.pointerType === "mouse" || !event.isPrimary || ofItsOwn(event.target)) return;
        const from = event.currentTarget;
        drop();
        press.current = { x: event.clientX, y: event.clientY, timer: setTimeout(() => { press.current = null; opened.current = true; acting.set({ entry, from, lined }); }, LONG_MS) };
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const at = press.current;
        if (at && Math.hypot(event.clientX - at.x, event.clientY - at.y) > SLOP_PX) drop();
      },
      onPointerUp: drop,
      onPointerCancel: drop,
      onContextMenu(event: MouseEvent<HTMLElement>) {
        if (ofItsOwn(event.target) || selecting()) return;
        event.preventDefault();
        drop();
        opened.current = true;
        acting.set({ entry, from: event.currentTarget, lined });
      },
      onClick(event: MouseEvent<HTMLElement>) {
        // The finger that opened it is only being lifted.
        if (opened.current) { opened.current = false; return; }
        if (plainTap(event)) setTold(!told);
      },
    },
  };
}
