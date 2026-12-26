// Two pages of one place that stand side by side under the same head: the
// first one (a conversation) and the one beside it, toward the inline end. A
// swipe moves both together, as a pager does. The caller renders both while
// `moving` is true and says which one is open.
//
// The shell's own swipes start from the same page, so the pair owns its
// direction, the screen edge included (`owns`): from the first page a swipe
// toward the inline start opens the one beside it, and only from there does it
// go on to the Workspace. The way back mirrors that, then on to the Navigator.
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { animateSettle, attachSwipeSurface, type SwipeSession, type SwipeStart } from "../../swipeSurface.ts";
import { swipeZoneFor, transientSurfaceOpen } from "../../shellSwipe.ts";
import { useShellMode } from "../../responsiveShell.ts";
import { useUiSettings } from "../../uiPrefs.ts";
import { releaseKeyboardForLayer } from "../mobile/openPhoneLayer.ts";

export interface SidePageOptions {
  /** There is a page beside this one and nothing lies over either. */
  enabled: boolean;
  /** The page beside is the one shown. */
  open: boolean;
  /** What both pages stand in. */
  surface(): HTMLElement | null;
  first(): HTMLElement | null;
  side(): HTMLElement | null;
  /** What tells which page is open, as the pages move: its `property` goes from 0 (the first) to 1 (the one
   *  beside) with the finger. Registered as a number, it comes to rest with the pages. */
  marker?: { element(): HTMLElement | null; property: `--${string}` };
  onChange(open: boolean): void;
}

export interface SidePage {
  /** Both pages are in sight: a finger moves them, or they are coming to rest. */
  moving: boolean;
  /** For the surface element. */
  owns: { "data-owns-swipe"?: "toward-start" | "toward-end"; "data-owns-edge"?: "" };
}

export function useSidePage(options: SidePageOptions): SidePage {
  const phone = useShellMode() === "phone";
  const zone = swipeZoneFor(useUiSettings().swipeNavigation);
  const [moving, setMoving] = useState(false);
  const latest = useRef({ ...options, zone });
  latest.current = { ...options, zone };
  const on = phone && zone !== null && options.enabled;

  useEffect(() => {
    if (!on) return;
    const begin = (opening: boolean) => ({ rtl, width }: SwipeStart): SwipeSession | null => {
      releaseKeyboardForLayer();
      flushSync(() => setMoving(true));
      const first = latest.current.first();
      const side = latest.current.side();
      if (!first || !side) {
        flushSync(() => setMoving(false));
        return null;
      }
      const sign = rtl ? -1 : 1;
      /** Where the pair is once the finger has gone `travel`. */
      const place = (travel: number) => {
        const gone = opening ? travel : width - travel;
        return { first: `translate3d(${-sign * gone}px, 0, 0)`, side: `translate3d(${sign * (width - gone)}px, 0, 0)` };
      };
      const marker = latest.current.marker;
      const mark = marker?.element() ?? null;
      const share = (travel: number): string => String(Math.min(1, Math.max(0, (opening ? travel : width - travel) / (width || 1))));
      const paint = (travel: number): void => {
        const at = place(travel);
        mark?.style.setProperty(marker!.property, share(travel));
        first.style.transform = at.first;
        side.style.transform = at.side;
      };
      const rest = (): void => {
        flushSync(() => setMoving(false));
        first.style.removeProperty("transform");
        side.style.removeProperty("transform");
        mark?.style.removeProperty(marker!.property);
      };
      let springs: Animation[] = [];
      return {
        paint,
        settle(settle) {
          springs = [
            animateSettle(first, settle, (travel) => ({ transform: place(travel).first })),
            animateSettle(side, settle, (travel) => ({ transform: place(travel).side })),
            mark && animateSettle(mark, settle, (travel) => ({ [marker!.property]: share(travel) })),
          ].filter((animation) => animation !== null);
          return springs.length ? springs : null;
        },
        cancel: rest,
        commit() {
          // The new page is the open one from here on; the other stays in
          // sight until both have come to rest.
          paint(width);
          flushSync(() => latest.current.onChange(opening));
          void Promise.allSettled(springs.map((animation) => animation.finished)).then(rest);
        },
      };
    };
    const attach = (opening: boolean) => attachSwipeSurface({
      surface: () => latest.current.surface(),
      direction: opening ? "toward-start" : "toward-end",
      zone: () => latest.current.zone ?? "edge",
      enabled: () => latest.current.enabled && latest.current.open !== opening && !transientSurfaceOpen(document),
      extent: () => latest.current.surface()?.clientWidth ?? 0,
      motion: "--motion-stack",
      begin: begin(opening),
    });
    const detach = [attach(true), attach(false)];
    return () => { for (const off of detach) off(); };
  }, [on]);

  return { moving, owns: on ? { "data-owns-swipe": options.open ? "toward-end" : "toward-start", "data-owns-edge": "" } : {} };
}
