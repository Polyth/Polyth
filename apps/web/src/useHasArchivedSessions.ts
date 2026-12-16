import { useEffect, useState } from "react";
import { api } from "@polyth/session/web-api";
import { useStore } from "./store.ts";

/** Whether a project has any archived session, for the navigator's archive
 * entry. A loaded archived row answers locally; otherwise one bounded summary
 * read probes the server, again whenever the archive view closes. A failed
 * probe keeps the entry visible rather than hiding a real archive. */
/** The last answer per project, for the Space being left to hand its group
 *  what its archive entries showed (init.ts). Project ids are unique. */
const lastProbe = new Map<string, boolean>();
const LAST_PROBE_MAX = 500;

export function knownArchivedProjects(projectIds: Iterable<string>): Set<string> {
  const known = new Set<string>();
  for (const id of projectIds) if (lastProbe.get(id)) known.add(id);
  return known;
}

function rememberProbe(projectId: string, has: boolean): void {
  lastProbe.delete(projectId);
  lastProbe.set(projectId, has);
  while (lastProbe.size > LAST_PROBE_MAX) lastProbe.delete(lastProbe.keys().next().value!);
}

export function useHasArchivedSessions(projectId: string, enabled = true): boolean {
  const loadedArchived = useStore((state) => state.sessions.some((session) =>
    session.projectId === projectId && session.status === "archived"));
  const archiveOpen = useStore((state) => state.overlay === "archived-sessions");
  const [probed, setProbed] = useState(false);
  useEffect(() => {
    if (!enabled || loadedArchived || archiveOpen) return;
    const controller = new AbortController();
    void api.listSessionSummaries({ projectId, archived: true, limit: 1 }, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setProbed(page.sessions.length > 0);
        rememberProbe(projectId, page.sessions.length > 0);
      })
      .catch(() => { if (!controller.signal.aborted) setProbed(true); });
    return () => controller.abort();
  }, [projectId, enabled, loadedArchived, archiveOpen]);
  if (loadedArchived) rememberProbe(projectId, true);
  return enabled && (loadedArchived || probed);
}
