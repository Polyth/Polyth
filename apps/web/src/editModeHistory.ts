// Undo for the workspace Edit mode. Everything that mode changes — view tabs,
// rail buttons and their placement, Canvas widgets, the Canvas and profile
// offers — is one project arrangement record (projectPresentationSync.ts), so
// one history covers it: each local write while the mode is on keeps the
// arrangement from before it, and Undo puts the last one back as an ordinary
// edit (it syncs like any other). The history lives only while the mode is
// on for one project; Done, leaving the project or a change arriving from
// elsewhere starts it over. Pure UI state: never persisted.
import { useSyncExternalStore } from "react";
import {
  PROJECT_PRESENTATION_HYDRATED_EVENT,
  projectPresentationEventProjectId,
  projectPresentationSnapshotsEqual,
  readProjectPresentationSnapshot,
  restoreProjectPresentationSnapshot,
  subscribeProjectPresentationWrites,
  type ProjectPresentationSnapshot,
} from "./projectPresentationSync.ts";
import { flushWidgetLayoutWrite } from "./widgets/widgetLayout.ts";
import { getWorkspaceMode, getWorkspaceModeProjectId, subscribeWorkspaceMode } from "./widgets/workspaceMode.ts";

/** Undo steps kept for one editing session. */
export const EDIT_MODE_UNDO_LIMIT = 50;

let sessionProjectId: string | null = null;
let current: ProjectPresentationSnapshot | null = null;
let steps: ProjectPresentationSnapshot[] = [];
let restoring = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function startOver(projectId: string | null): void {
  const hadSteps = steps.length > 0;
  sessionProjectId = projectId;
  steps = [];
  current = projectId === null ? null : readProjectPresentationSnapshot(projectId);
  if (hadSteps) notify();
}

function followWorkspaceMode(): void {
  const projectId = getWorkspaceModeProjectId();
  const next = getWorkspaceMode() === "edit" && projectId !== null ? projectId : null;
  if (next !== sessionProjectId) startOver(next);
}

function recordWrite(projectId: string): void {
  if (restoring || sessionProjectId === null || projectId !== sessionProjectId || current === null) return;
  const next = readProjectPresentationSnapshot(projectId);
  if (projectPresentationSnapshotsEqual(next, current)) return;
  steps = [...steps.slice(-(EDIT_MODE_UNDO_LIMIT - 1)), current];
  current = next;
  notify();
}

/** Another device, tab or the shared-interface switch replaced the records:
 *  the earlier steps no longer lead back to what is on screen. */
function onHydrated(event: Event): void {
  if (restoring || sessionProjectId === null) return;
  if (projectPresentationEventProjectId(event) !== sessionProjectId) return;
  startOver(sessionProjectId);
}

export function canUndoEditModeChange(): boolean {
  return steps.length > 0;
}

/** Step back one change of this editing session. False when there is none. */
export function undoEditModeChange(): boolean {
  if (sessionProjectId === null) return false;
  // A widget drag saves on a short timer; record it before stepping back.
  flushWidgetLayoutWrite();
  const previous = steps.at(-1);
  if (!previous) return false;
  steps = steps.slice(0, -1);
  restoring = true;
  try {
    restoreProjectPresentationSnapshot(sessionProjectId, previous);
  } finally {
    restoring = false;
  }
  // Stores may normalize what they re-read; the stored result is the base.
  current = readProjectPresentationSnapshot(sessionProjectId);
  notify();
  return true;
}

export function useEditModeCanUndo(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    canUndoEditModeChange,
    () => false,
  );
}

function editableTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || typeof element.closest !== "function") return false;
  return element.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']") !== null;
}

/** Ctrl/Cmd+Z undoes while the mode is on and focus is not in a text field. */
function onKeyDown(event: KeyboardEvent): void {
  if (sessionProjectId === null || event.defaultPrevented || event.shiftKey || event.altKey) return;
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "z") return;
  if (editableTarget(event.target)) return;
  if (undoEditModeChange()) event.preventDefault();
}

subscribeWorkspaceMode(followWorkspaceMode);
subscribeProjectPresentationWrites(recordWrite);
followWorkspaceMode();
if (typeof window !== "undefined") {
  window.addEventListener(PROJECT_PRESENTATION_HYDRATED_EVENT, onHydrated);
  window.addEventListener("keydown", onKeyDown);
}
