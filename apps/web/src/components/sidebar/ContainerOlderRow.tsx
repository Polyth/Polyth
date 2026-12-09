// "Show older" at the end of an open container (a session folder) whose older
// chats the project list has not loaded yet; both navigators draw it.
import type { SessionSummaryQuery } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { useContainerOlder } from "../../sessionContainerPages.ts";
import { setUiError, shownSessions, upsertSessions } from "../../store.ts";
import { friendlyError } from "../../settings.ts";
import { tr } from "../../i18n/index.ts";
import UiIcon from "../ui/Icon.tsx";
import { ChevronDownIcon } from "../ui/icons.ts";

/** The project list's query narrowed to one container, or undefined when the
 *  container's chats cannot be listed. */
export function pageQueryOf(
  listQuery: SessionSummaryQuery,
  narrowed: Pick<SessionSummaryQuery, "folderId"> | undefined,
): SessionSummaryQuery | undefined {
  return narrowed ? { ...listQuery, ...narrowed } : undefined;
}

/** Mounted while the container is drawn open; renders nothing until a check
 *  finds older chats it does not show. `className` names the row; its
 *  chevron is `${className}-mark`. */
export function ContainerOlderRow({ className, query, listMore, listBusy }: {
  className: string;
  query: SessionSummaryQuery | undefined;
  listMore: boolean;
  listBusy: boolean;
}) {
  const older = useContainerOlder({
    read: api.listSessionSummaries,
    publish: upsertSessions,
    shown: shownSessions,
    query,
    listMore,
    listBusy,
    onError: (error) => setUiError(friendlyError(tr("sidebar.sessionlist.showOlderSessions"), error)),
  });
  if (!older.hidden) return null;
  return (
    <button
      type="button"
      className={className}
      aria-busy={older.busy || undefined}
      disabled={older.busy}
      onClick={older.more}
    >
      <span className={`${className}-mark`} aria-hidden="true"><UiIcon icon={ChevronDownIcon} size="sm" /></span>
      <span className="ui-ellipsis">{tr("sidebar.sessionlist.showOlderSessions")}</span>
    </button>
  );
}
