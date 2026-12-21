import * as sdk from "@polyth/web-sdk";

/** What Polyth hands a package after opening one of its projects from a notification button. */
export interface CoachPackageIntent { projectId: string; intent: string }

type Subscribe = (packageId: string, handler: (intent: CoachPackageIntent) => void) => () => void;

/**
 * Listens for the intents Polyth hands to `packageId`. `onPackageIntent` is
 * looked up on the SDK at call time, so the package works (without the
 * buttons' open actions) on a host that does not have it yet.
 */
export function subscribePackageIntent(
  packageId: string,
  handler: (intent: CoachPackageIntent) => void,
  lookup: () => Subscribe | undefined = () => (sdk as unknown as { onPackageIntent?: Subscribe }).onPackageIntent,
): () => void {
  const subscribe = lookup();
  return typeof subscribe === "function" ? subscribe(packageId, handler) : () => {};
}

export type CoachIntent =
  | { kind: "run"; routineId: string; mode: "full" | "easy" }
  | { kind: "today" }
  | { kind: "week"; weekId?: string }
  | { kind: "compose" }
  | { kind: "path" }
  | { kind: "chats" };

/**
 * The page `resource` the navigator menu opens the Coach with: `today`, `compose` (Today, the day composer focused),
 * `path`, `week`, `chats` (the Earlier chats sheet). `null` or anything else changes nothing.
 */
export function parseCoachResource(resource: string | null | undefined): CoachIntent | undefined {
  switch (resource) {
    case "today": return { kind: "today" };
    case "compose": return { kind: "compose" };
    case "path": return { kind: "path" };
    case "week": return { kind: "week" };
    case "chats": return { kind: "chats" };
    default: return undefined;
  }
}

/** `run:<routineId>:<full|easy>`, `today`, `week` or `week:<weekId>`; anything else is ignored. */
export function parseCoachIntent(intent: string): CoachIntent | undefined {
  if (intent === "today") return { kind: "today" };
  if (intent === "week") return { kind: "week" };
  const week = /^week:(.+)$/.exec(intent);
  if (week) return { kind: "week", weekId: week[1]! };
  const match = /^run:(.+):(full|easy)$/.exec(intent);
  return match ? { kind: "run", routineId: match[1]!, mode: match[2] as "full" | "easy" } : undefined;
}
