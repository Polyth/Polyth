// The one folder dialog on screen at a time: rename, description, delete, or
// the folder picker for chats. It lives in the shell's floating layer, so it
// survives the menu or the selection bar that opened it closing.
import { useSyncExternalStore } from "react";
import type { Unregister } from "@polyth/web-sdk";

export type FolderDialogRequest =
  | { kind: "rename"; projectId: string; folderId: string }
  | { kind: "note"; projectId: string; folderId: string }
  | { kind: "delete"; projectId: string; folderId: string }
  | { kind: "move"; projectId: string; sessionIds: readonly string[]; after?: () => void; report?: MoveReport };

/** The selection bar's own result announcement (`done`/`report` contract). */
export interface MoveReport {
  report(operation: string, succeeded: number, failed: readonly { id: string; code: string }[]): void;
}

let current: FolderDialogRequest | null = null;
const listeners = new Set<() => void>();

const emit = () => { for (const listener of listeners) listener(); };

export function openFolderDialog(request: FolderDialogRequest): void {
  current = request;
  emit();
}

export function closeFolderDialog(): void {
  if (current === null) return;
  current = null;
  emit();
}

export const getFolderDialog = (): FolderDialogRequest | null => current;

export const subscribeFolderDialog = (listener: () => void): Unregister => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useFolderDialog(): FolderDialogRequest | null {
  return useSyncExternalStore(subscribeFolderDialog, getFolderDialog, () => null);
}

/** Test seam: forget any open dialog. */
export function resetFolderDialog(): void {
  current = null;
  emit();
}
