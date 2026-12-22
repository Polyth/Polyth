// Every movement of matters goes through here: only transform and opacity, and
// none at all when the reader wants none.
import { motionDurationMs, motionIsReduced } from "../../../../apps/web/src/motionPresence.ts";

const PACES = { change: "--motion-normal", surface: "--motion-surface", travel: "--motion-stack" } as const;
export type MatterFrame = { opacity?: number; transform?: string };

export function moveMatter(element: Element | null, frames: readonly MatterFrame[], pace: keyof typeof PACES = "change"): Animation | null {
  if (!element || typeof element.animate !== "function" || motionIsReduced()) return null;
  const root = getComputedStyle(document.documentElement);
  const easing = root.getPropertyValue(pace === "travel" ? "--motion-stack-ease" : "--motion-ease").trim() || "ease";
  return element.animate([...frames], { duration: motionDurationMs(PACES[pace]), easing });
}
