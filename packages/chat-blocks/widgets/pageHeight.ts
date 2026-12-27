// How tall a page stood when it last ran on this device.
//
// A page has a height only while it runs, and in a chat it starts to run when
// the reader is about to get to it. A quick flick through the history is there
// first: the page then grew on screen and pushed the text under it away. It is
// drawn at the end of the chat before it is ever history, so its height is
// known by then. The note holds content hashes, never a page.
import { useEffect, useState } from "react";
import { PAGE_MAX_HEIGHT, PAGE_MIN_HEIGHT } from "../src/page.ts";
import { pageId } from "./pageGuard.ts";

export const PAGE_HEIGHTS_KEY = "polyth:chat-page-heights";
/** Before a page has ever run here. */
const FIRST_HEIGHT = 160;
/** A page that is still opening, or moves, is not written at every step. */
const HELD_MS = 1_000;
const MAX_KEPT = 100;

/** Oldest first. */
function read(): Array<[id: string, height: number]> {
  try {
    const raw = JSON.parse(localStorage.getItem(PAGE_HEIGHTS_KEY) ?? "{}") as Record<string, unknown> | null;
    return Object.entries(raw ?? {}).filter((entry): entry is [string, number] =>
      typeof entry[1] === "number" && entry[1] >= PAGE_MIN_HEIGHT && entry[1] <= PAGE_MAX_HEIGHT);
  } catch {
    // Unreadable or denied storage knows nothing.
    return [];
  }
}

function keep(id: string, height: number): void {
  const known = read();
  if (known.some(([other, its]) => other === id && its === height)) return;
  try {
    localStorage.setItem(PAGE_HEIGHTS_KEY, JSON.stringify(Object.fromEntries([...known.filter(([other]) => other !== id), [id, height]].slice(-MAX_KEPT))));
  } catch {
    // The page still runs.
  }
}

/** The page's height: what it was here before, until the page tells it anew. */
export function usePageHeight(html: string): [height: number, setHeight: (height: number) => void] {
  const [height, setHeight] = useState(() => {
    const id = pageId(html);
    return read().find(([other]) => other === id)?.[1] ?? FIRST_HEIGHT;
  });
  useEffect(() => {
    if (height === FIRST_HEIGHT) return;
    const timer = setTimeout(() => keep(pageId(html), height), HELD_MS);
    return () => clearTimeout(timer);
  }, [html, height]);
  return [height, setHeight];
}
