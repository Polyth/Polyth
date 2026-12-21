// Folder actions where the person already is: the heading of a folder in the
// session list (new chat, rename, subfolder, description, delete) and the row
// menus (the Move to list's "Folder…", the selection bar's "Move to folder…").
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { folderMentionLink } from "@polyth/contracts";
import { Icon, IconButton, Menu, type MenuEntry } from "../../../apps/web/src/components/ui/index.ts";
import { AddIcon, FolderIcon, LinkIcon, MoreIcon } from "../../../apps/web/src/components/ui/icons.ts";
import { announce } from "../../../apps/web/src/components/a11y/announce.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { copyText } from "../../../apps/web/src/utils.ts";
import type { ContainerActionsSlotContext, WebPackageHost } from "@polyth/web-sdk";
import { startFolderCreation } from "./creating.ts";
import { openFolderDialog, type MoveReport } from "./dialogs.ts";
import { useFolders } from "./client.ts";

export function ContainerActions({ host, projectId, containerKey, expand, menuRequest }: ContainerActionsSlotContext & { host: WebPackageHost }) {
  const folder = useFolders(projectId).find((candidate) => candidate.id === containerKey);
  const [menuOpen, setMenuOpen] = useState(false);
  // A right-click on the heading (the host bumps `menuRequest`) opens this menu.
  const asked = useRef(menuRequest);
  useEffect(() => {
    if (menuRequest === undefined || menuRequest === asked.current) return;
    asked.current = menuRequest;
    setMenuOpen(true);
  }, [menuRequest]);
  if (!folder) return null;
  const entries: MenuEntry[] = [
    {
      id: "rename",
      label: tr("sessionfolders.rename"),
      onSelect: () => openFolderDialog({ kind: "rename", projectId, folderId: folder.id }),
    },
    {
      id: "subfolder",
      label: tr("sessionfolders.newSubfolder"),
      icon: FolderIcon,
      onSelect: () => {
        startFolderCreation({ projectId, parentId: folder.id, parentName: folder.name });
        expand();
      },
    },
    {
      id: "note",
      label: tr("sessionfolders.description"),
      onSelect: () => openFolderDialog({ kind: "note", projectId, folderId: folder.id }),
    },
    {
      // The link names the folder wherever it is pasted: the composer draws it
      // as the folder, and the agent is told what the folder holds.
      id: "copy-link",
      label: tr("sessionfolders.copyLink"),
      icon: LinkIcon,
      onSelect: () => {
        void copyText(folderMentionLink(projectId, folder.id)).then((ok) => {
          if (ok) announce(tr("sessionfolders.linkCopied"));
        });
      },
    },
    "separator",
    {
      id: "delete",
      label: tr("sessionfolders.delete"),
      danger: true,
      onSelect: () => openFolderDialog({ kind: "delete", projectId, folderId: folder.id }),
    },
  ];
  return (
    // A heading click collapses the folder; its own controls must not.
    <span
      className="session-folders-actions"
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <IconButton
        icon={AddIcon}
        size="sm"
        label={tr("sessionfolders.newChatIn", { name: folder.name })}
        title={tr("sessionfolders.newChatIn", { name: folder.name })}
        onClick={() => {
          host.conversation.startNewSession(projectId, { folderId: folder.id });
          expand();
        }}
      />
      <Menu label={tr("sessionfolders.menu")} title={folder.name} entries={entries} align="end" open={menuOpen} onOpenChange={setMenuOpen}>
        {(trigger) => (
          <IconButton {...trigger} icon={MoreIcon} size="sm" label={tr("sessionfolders.menu")} />
        )}
      </Menu>
    </span>
  );
}

/** The Folder… row of a chat menu's Move to list: the picker for this chat's
 *  folder. The slot names the chat, not its project, so the project is read
 *  from the host's session. */
export function SessionFolderMenu({ host, sessionId, closeMenu }: {
  host: WebPackageHost;
  sessionId: string;
  closeMenu?: () => void;
}) {
  const projectId = useSyncExternalStore(
    host.sessions.subscribe,
    () => host.sessions.get(sessionId)?.projectId,
    () => undefined,
  );
  if (!projectId) return null;
  return (
    <button
      type="button"
      role="menuitem"
      className="ui-menu-item session-folders-menu-item"
      onClick={() => {
        closeMenu?.();
        openFolderDialog({ kind: "move", projectId, sessionIds: [sessionId] });
      }}
    >
      <Icon icon={FolderIcon} size="sm" />
      <span className="ui-menu-item-copy"><span className="ui-menu-item-label">{tr("sessionfolders.moveShort")}</span></span>
    </button>
  );
}

/** The selection bar's “Move to folder…”, reported the way the host reports. */
export function BulkFolderMenu({ host, sessionIds, closeMenu, done, report }: {
  host: WebPackageHost;
  sessionIds: readonly string[];
  closeMenu?: () => void;
  done?: () => void;
  report?: MoveReport;
}) {
  const projectId = useProjectOfAll(host, sessionIds);
  // A selection spanning projects has no one folder list to pick from.
  if (!projectId) return null;
  return (
    <div className="session-folders-menu" role="group" aria-label={tr("sessionfolders.menu")}>
      <div className="ui-separator ui-separator--horizontal" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="ui-menu-item session-folders-menu-item"
        onClick={() => {
          closeMenu?.();
          openFolderDialog({
            kind: "move",
            projectId,
            sessionIds,
            ...(done ? { after: done } : {}),
            ...(report ? { report } : {}),
          });
        }}
      >
        <Icon icon={FolderIcon} size="sm" />
        <span className="ui-menu-item-copy"><span className="ui-menu-item-label">{tr("sessionfolders.moveTo")}</span></span>
      </button>
    </div>
  );
}

/** The project every chosen chat belongs to, or undefined when they differ. */
function useProjectOfAll(host: WebPackageHost, sessionIds: readonly string[]): string | undefined {
  return useSyncExternalStore(
    host.sessions.subscribe,
    () => {
      const projects = new Set(sessionIds.map((id) => host.sessions.get(id)?.projectId));
      if (projects.size !== 1) return undefined;
      return [...projects][0];
    },
    () => undefined,
  );
}

/** A slot's `render` may hand over plain functions; keep only the callables. */
export function callback(value: unknown): (() => void) | undefined {
  return typeof value === "function" ? value as () => void : undefined;
}
