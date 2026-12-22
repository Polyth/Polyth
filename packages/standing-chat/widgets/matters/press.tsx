// A control that takes the place of another must not get the second tap meant
// for the first. For a moment after it is drawn it ignores a press near the
// last one, unless it is the very same action of the very same matter; so does
// one that slid under the finger. A held key never presses twice.
import { useLayoutEffect, useRef, type ComponentProps, type KeyboardEvent, type MouseEvent } from "react";
import { Button } from "../../../../apps/web/src/components/ui/index.ts";
import { StandingAct } from "../pieces.tsx";

export const REPLACED_MS = 600;
/** A second tap comes sooner than this after the first; later it is a press of its own. */
const IMPATIENT_MS = 2_000;
const NEAR = 48;

export interface Pressed { id: string; at: number; x: number; y: number; /** By the keyboard: it has no place. */ keys: boolean }

/** Pure: whether a press on `id`, drawn at `drawn`, is the person's own. */
export const isMeant = (press: Pressed, drawn: number, last: Pressed | null): boolean => !last || last.id === press.id || press.at - last.at > IMPATIENT_MS
  || (press.at - drawn >= REPLACED_MS && press.at - last.at >= REPLACED_MS)
  || (!press.keys && !last.keys && Math.hypot(press.x - last.x, press.y - last.y) > NEAR);

let last: Pressed | null = null;

/** `id` names the matter and the action: `matter_x:close`. */
export function useReplacedPress(id: string): (event: MouseEvent, run: () => void) => void {
  const drawn = useRef(0);
  useLayoutEffect(() => { drawn.current = performance.now(); }, [id]);
  return (event, run) => {
    // When the finger was lifted, not when a busy page got to it.
    const press: Pressed = { id, at: event.timeStamp || performance.now(), x: event.clientX, y: event.clientY, keys: event.detail === 0 };
    if (!isMeant(press, drawn.current, last)) { event.preventDefault(); return; }
    last = press;
    run();
  };
}

const once = (event: KeyboardEvent): void => { if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault(); };
type Press = { press: string; onPress(): void };

export function PressButton({ press, onPress, ...rest }: Omit<ComponentProps<typeof Button>, "onClick" | "onKeyDown"> & Press) {
  const pressed = useReplacedPress(press);
  return <Button {...rest} onKeyDown={once} onClick={(event) => pressed(event, onPress)} />;
}

export function PressAct({ press, onPress, ...rest }: Omit<ComponentProps<typeof StandingAct>, "onClick" | "onKeyDown"> & Press) {
  const pressed = useReplacedPress(press);
  return <StandingAct {...rest} onKeyDown={once} onClick={(event) => pressed(event, onPress)} />;
}
