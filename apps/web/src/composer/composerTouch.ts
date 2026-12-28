// What a composer does about a finger: the chat's own and the one of a thread
// that keeps its own words (ThreadComposer) answer it alike.
import { useEffect, type PointerEvent, type RefObject } from "react";
import type { TextInputHandle } from "../components/input/AdaptiveTextInput.tsx";
import { FOCUS_TAKING_ENTRY } from "../mobileViewport.ts";

/** Disengage after an outside click has reached its target. Collapsing on
 *  pointer-down can move a timeline control before pointer-up and swallow the
 *  activation on short phone viewports. */
export function useComposerDisengage(rootRef: RefObject<HTMLElement | null>, inputFocused: boolean, setInputFocused: (focused: boolean) => void): void {
  useEffect(() => {
    if (!inputFocused) return;
    const onClick = (event: globalThis.MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (rootRef.current?.contains(target)) return;
      // Sheets and popovers are portalled to <body>; an action inside one is
      // still composer interaction and must not collapse the surface behind it.
      if (target?.closest?.(".sheet-backdrop")) return;
      if (target?.closest?.(".ui-popover")) return;
      setInputFocused(false);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [inputFocused]);
}

/** A finger that lands on a composer control ends the word the keyboard is
 *  still composing. The composer keeps its editor focused through such a tap
 *  (`data-keep-keyboard`), so the word would stay marked under the finger,
 *  and iOS takes a tap that close to marked text for the text, not for the
 *  control: the rail sits one row below the end of the message. Committed as
 *  the finger lands, the word is ordinary text by the time the platform
 *  decides what the tap was. Touches inside the field are the keyboard's. */
export function commitComposingWord(event: PointerEvent<HTMLElement>, input: TextInputHandle | null): void {
  if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
  if (!input?.isComposing()) return;
  const target = event.target as Element | null;
  if (target?.closest?.(FOCUS_TAKING_ENTRY)) return;
  // Send ends the composition itself when it sends. Ending it here moves
  // focus off the field and back in the middle of the touch, and on iOS that
  // restarts the keyboard's input session under a finger that is still down.
  if (target?.closest?.(".send")) return;
  input.finishComposition();
}
