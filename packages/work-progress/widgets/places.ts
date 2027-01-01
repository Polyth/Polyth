// The page's two places, how a work looks and under it what it cost, and where
// the person was on it when they went on to a helper's chat.
import type { WebPackageHost } from "@polyth/web-sdk";
import { WORK_PAGE_ID } from "../src/work.ts";

const SPEND = "/spend";

export interface WorkPlace {
  /** The main chat of the work. */
  id: string;
  spend: boolean;
}

export function placeOf(resource: string | null): WorkPlace {
  const place = resource ?? "";
  return place.endsWith(SPEND) ? { id: place.slice(0, -SPEND.length), spend: true } : { id: place, spend: false };
}

/** Kept for the way back from a helper's chat. */
export const left = new Map<string, { top: number; entries: number }>();

export function openWork(host: WebPackageHost, id: string, place: "thread" | "spend" = "thread"): void {
  host.navigation.openPage?.(WORK_PAGE_ID, place === "spend" ? `${id}${SPEND}` : id);
}
