import { useSyncExternalStore, type ReactNode } from "react";
import type { CoachEntry, CoachScope } from "./coachScope.ts";
import { t } from "./strings.ts";

/** The one quiet line shown wherever Coach content has no Coach project. */
export function OutsideCoachProject() {
  return <p className="personal-coach-root coach-outside" role="note">{t("coach.outsideProject")}</p>;
}

/** Content for the given project when it is a Coach project, else the quiet line. */
export function CoachProjectGate({ scope, projectId, children }: {
  scope: CoachScope;
  projectId: string | null | undefined;
  children(entry: CoachEntry): ReactNode;
}) {
  return scope.isCoachProject(projectId) ? <>{children(scope.entry(projectId))}</> : <OutsideCoachProject />;
}

interface ActiveProjectSource {
  subscribe(listener: () => void): () => void;
  getSnapshot(): { activeProjectId: string | null };
}

/** The same, for the project the person has open now (the workspace pane, the
 * settings page, timeline cards). */
export function ActiveCoachGate({ scope, store, quiet, children }: {
  scope: CoachScope;
  store: ActiveProjectSource;
  /** Render nothing, not the quiet line, outside a Coach project. */
  quiet?: boolean;
  children(entry: CoachEntry): ReactNode;
}) {
  const projectId = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().activeProjectId,
    () => null,
  );
  if (quiet && !scope.isCoachProject(projectId)) return null;
  return <CoachProjectGate scope={scope} projectId={projectId}>{children}</CoachProjectGate>;
}
