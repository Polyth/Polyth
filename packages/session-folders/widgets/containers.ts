// The project's chats filed into folders: the session lists draw these as
// collapsible headings at the top of the project, above the loose chats. The
// host owns the headings, rows, counts and drag targets; this file only says
// which containers exist, in which order, and where one chat sits.
import type { SessionContainer, SessionContainerDefinition } from "@polyth/web-sdk";
import type { SessionFolderDto, SessionProjection } from "@polyth/contracts";
import { getFolders, moveSessions, subscribeFolders, type SessionRows } from "./client.ts";

export const FOLDER_CONTAINERS_ID = "session-folders.folders";

/**
 * Parents before children, siblings by `position` (then by name), and a folder
 * whose parent is unknown — or whose parent belongs to another project — at the
 * top. A cycle the server should never store still ends: each folder is drawn
 * once.
 */
export function folderTreeOrder(folders: readonly SessionFolderDto[]): readonly SessionFolderDto[] {
  const known = new Set(folders.map((folder) => folder.id));
  const children = new Map<string, SessionFolderDto[]>();
  const roots: SessionFolderDto[] = [];
  for (const folder of folders) {
    const parent = folder.parentId && known.has(folder.parentId) ? folder.parentId : undefined;
    if (parent === undefined) roots.push(folder);
    else {
      const siblings = children.get(parent);
      if (siblings) siblings.push(folder);
      else children.set(parent, [folder]);
    }
  }
  const byOrder = (left: SessionFolderDto, right: SessionFolderDto) =>
    left.position - right.position
    || left.name.localeCompare(right.name)
    || left.id.localeCompare(right.id);
  roots.sort(byOrder);
  const drawn: SessionFolderDto[] = [];
  const seen = new Set<string>();
  const walk = (folder: SessionFolderDto) => {
    if (seen.has(folder.id)) return;
    seen.add(folder.id);
    drawn.push(folder);
    for (const child of [...(children.get(folder.id) ?? [])].sort(byOrder)) walk(child);
  };
  for (const root of roots) walk(root);
  // Folders left over from a parent loop still get drawn, at the end.
  for (const folder of folders) walk(folder);
  return drawn;
}

/** The containers a session list draws for one project. */
export function containersOf(projectId: string): readonly SessionContainer[] {
  return folderTreeOrder(getFolders(projectId)).map((folder) => ({
    key: folder.id,
    label: folder.name,
    ...(folder.parentId ? { parentKey: folder.parentId } : {}),
  }));
}

/** A chat's folder, or undefined when it sits loose or the folder is gone. */
export function containerOf(session: SessionProjection): string | undefined {
  const folderId = session.folderId;
  if (!folderId) return undefined;
  return getFolders(session.projectId).some((folder) => folder.id === folderId) ? folderId : undefined;
}

/** `rows` are the host's session rows a drop files the chats in. */
export function folderContainers(rows: SessionRows): SessionContainerDefinition {
  return {
    id: FOLDER_CONTAINERS_ID,
    containersOf,
    containerOf,
    pageQuery: (projectId: string, containerKey: string) =>
      getFolders(projectId).some((folder) => folder.id === containerKey) ? { folderId: containerKey } : undefined,
    drop: (_projectId: string, containerKey: string, sessionIds: readonly string[]) => {
      void moveSessions(rows, sessionIds, containerKey);
    },
    // A container is the folder of the same id: its heading drags onto the
    // composer as a mention of the folder.
    folderIdOf: (projectId: string, containerKey: string) =>
      getFolders(projectId).some((folder) => folder.id === containerKey) ? containerKey : undefined,
    subscribe: subscribeFolders,
  };
}
