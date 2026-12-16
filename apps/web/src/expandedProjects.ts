// Which projects the navigator shows open, their chats listed beneath them.
// One live set for the desktop tree, the phone list and every other Space's
// group (spaceZones.ts): project ids are unique across Spaces, so opening
// another Space leaves each project open or closed as it was. A device
// preference (navigatorState.ts), kept under the key the navigators always
// used; storage is the truth, so a value written there (another navigator
// instance, a test) is read again.
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { EXPANDED_PROJECTS_KEY, readNavigatorState, writeNavigatorState } from "./navigatorState.ts";

const EMPTY: ReadonlySet<string> = new Set();
let raw: string | null | undefined;
let expanded: ReadonlySet<string> = EMPTY;
const listeners = new Set<() => void>();

function parse(text: string | null): ReadonlySet<string> {
  try {
    const value = JSON.parse(text ?? "[]") as unknown;
    if (Array.isArray(value)) return new Set(value.filter((id): id is string => typeof id === "string"));
  } catch {
    // Corrupt or unavailable UI storage: nothing open.
  }
  return EMPTY;
}

export function getExpandedProjects(): ReadonlySet<string> {
  const stored = readNavigatorState(EXPANDED_PROJECTS_KEY);
  if (stored !== raw) {
    raw = stored;
    expanded = parse(stored);
  }
  return expanded;
}

export type ExpandedProjectsUpdate = ReadonlySet<string> | ((current: ReadonlySet<string>) => ReadonlySet<string>);

export function setExpandedProjects(update: ExpandedProjectsUpdate): void {
  const current = getExpandedProjects();
  const next = typeof update === "function" ? update(current) : update;
  if (next === current) return;
  expanded = next;
  raw = JSON.stringify([...next]);
  writeNavigatorState(EXPANDED_PROJECTS_KEY, raw);
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The open projects. A navigator that mounts with none remembered opens
 *  the active project (it shows so from the first frame); after that the
 *  set is only what the person and the navigators make it. */
export function useExpandedProjects(activeProjectId: string | null = null): [ReadonlySet<string>, typeof setExpandedProjects] {
  const set = useSyncExternalStore(subscribe, getExpandedProjects, getExpandedProjects);
  const seeded = useRef(activeProjectId === null);
  useLayoutEffect(() => {
    if (seeded.current) return;
    seeded.current = true;
    if (activeProjectId && getExpandedProjects().size === 0) setExpandedProjects(new Set([activeProjectId]));
    // Mount only, as the navigators' own state used to seed itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const shown = useMemo(
    () => (!seeded.current && set.size === 0 && activeProjectId ? new Set([activeProjectId]) : set),
    [activeProjectId, set],
  );
  return [shown, setExpandedProjects];
}
