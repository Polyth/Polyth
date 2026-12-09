// "A folder is being named right now" — one at a time, for one project. The
// New folder button in a project row starts it; the row that renders into that
// project's list reads it and disappears again when it is done or cancelled.
import { useSyncExternalStore } from "react";
import type { Unregister } from "@polyth/web-sdk";

export interface FolderCreation {
  projectId: string;
  /** The parent folder when this is a subfolder. */
  parentId?: string;
  /** The parent's name, for the quiet “in «Parent»” hint. */
  parentName?: string;
}

let current: FolderCreation | null = null;
const listeners = new Set<() => void>();

const emit = () => { for (const listener of listeners) listener(); };

export function startFolderCreation(creation: FolderCreation): void {
  current = creation;
  emit();
}

export function stopFolderCreation(): void {
  if (current === null) return;
  current = null;
  emit();
}

export const getFolderCreation = (): FolderCreation | null => current;

export const subscribeFolderCreation = (listener: () => void): Unregister => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useFolderCreation(): FolderCreation | null {
  return useSyncExternalStore(subscribeFolderCreation, getFolderCreation, () => null);
}

/** Test seam: forget the pending creation. */
export function resetFolderCreation(): void {
  current = null;
  emit();
}
