import { api } from "@polyth/session/web-api";
import type { SessionProjection } from "@polyth/contracts";
import { archiveSession, withOptimisticSessionChange } from "./init.ts";
import { confirmAlert, type AlertOrigin } from "./alerts.ts";
import { getUiSettings } from "./uiPrefs.ts";
import { tr } from "./i18n/index.ts";
import { sessionDisplayTitle } from "./team.ts";

export interface SessionActionTarget {
  id: string;
  title: string;
  status?: string;
  pinned?: { position: number } | null;
  attention?: { questions?: number; permissions?: number };
}

/** Shared archive guard for sidebar and palette session verbs. */
export function needsDestructiveConfirm(session: SessionActionTarget): boolean {
  return session.status === "working" || session.status === "waiting"
    || session.status === "reconciling" || session.status === "unknown"
    || session.status === "epoch-pending"
    || (session.attention?.questions ?? 0) > 0
    || (session.attention?.permissions ?? 0) > 0;
}

/** Which management verbs one chat offers a reader. A direct chat between two
 *  people is named after the other one, its audience is fixed and it is never
 *  archived, so Rename, Share and Archive do not exist for it. `share` only
 *  says the verb applies; the caller still needs the chat's sharing state. */
export function sessionVerbs(
  session: Pick<SessionProjection, "directPeople">,
  manage: boolean,
): { rename: boolean; share: boolean; archive: boolean; delete: boolean } {
  const direct = session.directPeople !== undefined;
  return { rename: manage && !direct, share: !direct, archive: manage && !direct, delete: manage };
}

/** What the Delete confirmation says, the same from every menu. `warnRunning`
 *  adds the live-work warning where the caller has always shown it. */
export function sessionDeleteConfirmation(
  session: SessionActionTarget & Pick<SessionProjection, "directPeople" | "isolation">,
  { warnRunning = false }: { warnRunning?: boolean } = {},
): { message: string; title: string; confirmLabel: string } {
  const label = sessionDisplayTitle(session) || tr("sidebar.sessionlist.session");
  const activity = [
    session.isolation ? tr("sidebar.sessionlist.theLocalIsolationWorkspaceAndEveryFileInItWillAlsoBePermanentlyDeleted") : "",
    warnRunning && needsDestructiveConfirm(session) ? tr("sidebar.sessionlist.theAgentIsStillRunningOr") : "",
  ].filter(Boolean).join(" ");
  return {
    message: tr("sidebar.sessionlist.deleteValueValueThisPermanentlyRemovesThe", { label, activity: activity ? ` ${activity}` : "" }),
    title: tr("sidebar.sessionlist.deleteSession"),
    confirmLabel: tr("common.delete"),
  };
}

/** Ask before deleting a chat; true when the person confirmed. */
export function confirmSessionDelete(
  session: Parameters<typeof sessionDeleteConfirmation>[0],
  { warnRunning, origin }: { warnRunning?: boolean; origin?: AlertOrigin } = {},
): Promise<boolean> {
  const { message, ...options } = sessionDeleteConfirmation(session, { warnRunning });
  return confirmAlert(message, { ...options, ...(origin ? { origin } : {}) });
}

export interface ArchiveSessionOptions {
  /** A deliberate action (Shift-hover quick button): skip the soft
   * `confirmSessionArchive` preference prompt, which exists for accidental
   * menu clicks. Live agent activity still confirms in every mode. */
  deliberate?: boolean;
  /** The control the archive was asked from (a menu row, a swipe-tray
   * button): on a phone the confirmation opens as a card grown out of that
   * spot, the way Delete's does, instead of a bottom sheet. */
  origin?: AlertOrigin;
  /** Runs once the archive is confirmed, before it applies (the row leaves
   * the list then): the phone row folds its slot shut here, so the rows below
   * rise with that motion instead of jumping when the row disappears. */
  beforeArchive?: () => Promise<void>;
}

/** Archive through the canonical session action after applying the same user
 * confirmation policy everywhere the verb is exposed. */
export async function archiveSessionWithPolicy(
  session: SessionActionTarget,
  options: ArchiveSessionOptions = {},
): Promise<boolean> {
  const label = session.title || tr("sidebar.sessionlist.session");
  if (
    needsDestructiveConfirm(session)
    && !await confirmAlert(
      tr("sidebar.sessionlist.archiveValueTheAgentIsStillRunning", { label }),
      {
        title: tr("sidebar.sessionlist.archiveActiveSession"),
        confirmLabel: tr("common.archive"),
        ...(options.origin ? { origin: options.origin } : {}),
      },
    )
  ) return false;
  if (
    !options.deliberate
    && !needsDestructiveConfirm(session)
    && getUiSettings().confirmSessionArchive
    && !await confirmAlert(
      tr("sidebar.sessionlist.archiveValue", { label }),
      {
        title: tr("sidebar.sessionlist.archiveSession"),
        confirmLabel: tr("common.archive"),
        ...(options.origin ? { origin: options.origin } : {}),
      },
    )
  ) return false;
  await options.beforeArchive?.();
  await archiveSession(session.id);
  return true;
}

/** Rename via the one REST handler. Empty and unchanged titles are no-ops. */
export async function renameSessionTitle(
  sessionId: string,
  currentTitle: string,
  nextTitle: string,
): Promise<string | null> {
  const title = nextTitle.trim();
  if (!title || title === currentTitle) return null;
  // The row shows the new title at once; a rejection restores the old one.
  await withOptimisticSessionChange(
    sessionId,
    { kind: "patch", patch: { title, titleSource: "manual" } },
    () => api.renameSession(sessionId, title),
  );
  return title;
}

/** Pin/unpin via the projection-only organization route. The target row moves
 * into (or out of) the pinned group immediately; any failed write restores it. */
export async function toggleSessionPin(
  session: SessionActionTarget,
  pinnedSessions: readonly SessionActionTarget[],
): Promise<void> {
  if (session.pinned) {
    await withOptimisticSessionChange(
      session.id,
      { kind: "patch", patch: { pinned: undefined } },
      () => api.organizeSession(session.id, { pinned: null }),
    );
    return;
  }
  const firstPosition = pinnedSessions.reduce(
    (min, item) => Math.min(min, item.pinned?.position ?? Number.POSITIVE_INFINITY),
    Number.POSITIVE_INFINITY,
  );
  const position = !Number.isFinite(firstPosition) ? 0 : Math.max(0, firstPosition - 1);
  await withOptimisticSessionChange(
    session.id,
    { kind: "patch", patch: { pinned: { position } } },
    async () => {
      if (!Number.isFinite(firstPosition) || firstPosition > 0) {
        await api.organizeSession(session.id, { pinned: { position } });
        return;
      }
      // The server accepts non-negative integer positions. When zero is
      // occupied, preserve the existing relative order at 1..N before claiming
      // zero for the new top pin. A failed shift aborts the final pin write.
      const ordered = pinnedSessions
        .filter((item) => item.pinned !== undefined && item.id !== session.id)
        .sort((a, b) => a.pinned!.position - b.pinned!.position || a.id.localeCompare(b.id));
      await Promise.all(ordered.map((item, index) =>
        item.pinned!.position === index + 1
          ? Promise.resolve()
          : api.organizeSession(item.id, { pinned: { position: index + 1 } }),
      ));
      await api.organizeSession(session.id, { pinned: { position: 0 } });
    },
  );
}
