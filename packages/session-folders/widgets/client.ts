// The browser's copy of a project's session folders: read once when a list
// first asks for them, refreshed after this package changes anything, when the
// window comes back, and on a slow timer. A failed load or a refused write is
// kept per project so a dialog can show the person why.
import { useSyncExternalStore } from "react";
import type { SessionFolderDto } from "@polyth/contracts";
import { createApiTransport, type Unregister, type WebPackageHost } from "@polyth/web-sdk";

const api = createApiTransport();
const FOLDERS = "/api/folders";
const POLL_MS = 60_000;

export interface ProjectFolders {
  /** Tree order is the containers' job; this is the server's list. */
  readonly folders: readonly SessionFolderDto[];
  /** The first answer (even an empty one) has arrived. */
  readonly loaded: boolean;
  readonly error: unknown;
}

const EMPTY: ProjectFolders = { folders: [], loaded: false, error: null };
const NONE: readonly SessionFolderDto[] = [];

let projects: ReadonlyMap<string, ProjectFolders> = new Map();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

const emit = () => { for (const listener of listeners) listener(); };

const projectState = (projectId: string): ProjectFolders => projects.get(projectId) ?? EMPTY;

const write = (projectId: string, next: ProjectFolders): void => {
  const map = new Map(projects);
  map.set(projectId, next);
  projects = map;
  emit();
};

/** Test seam and the load's accept step: replace one project's folders. */
export function acceptFolders(projectId: string, folders: readonly SessionFolderDto[]): void {
  write(projectId, { folders: [...folders], loaded: true, error: null });
}

function acceptError(projectId: string, error: unknown): void {
  write(projectId, { ...projectState(projectId), error });
}

/** Read one project's folders, once per activation and after each change. */
export function loadFolders(projectId: string): Promise<void> {
  const running = inflight.get(projectId);
  if (running) return running;
  const promise = api.get<SessionFolderDto[]>(`${FOLDERS}?projectId=${encodeURIComponent(projectId)}`)
    .then((folders) => acceptFolders(projectId, folders), (error: unknown) => acceptError(projectId, error))
    .finally(() => { inflight.delete(projectId); });
  inflight.set(projectId, promise);
  return promise;
}

/** The first ask for a project starts its load; later asks reuse it. */
export function ensureFolders(projectId: string): void {
  if (projectState(projectId).loaded) return;
  void loadFolders(projectId);
}

/** Ask for a project's folders; an empty list until the answer arrives. */
export function getFolders(projectId: string): readonly SessionFolderDto[] {
  ensureFolders(projectId);
  return projects.get(projectId)?.folders ?? NONE;
}

export function getFolderError(projectId: string): unknown {
  return projectState(projectId).error;
}

/** Forget a project's cached folders; the next ask loads them again. */
export function resetFolders(projectId?: string): void {
  projects = projectId === undefined ? new Map() : (() => {
    const map = new Map(projects);
    map.delete(projectId);
    return map;
  })();
  emit();
}

async function revisionOf(projectId: string, folderId: string): Promise<number> {
  let folder = projectState(projectId).folders.find((candidate) => candidate.id === folderId);
  if (!folder) {
    await loadFolders(projectId);
    folder = projectState(projectId).folders.find((candidate) => candidate.id === folderId);
  }
  if (!folder) throw new Error("folder not found");
  return folder.revision;
}

/** Write, then re-read the project so positions and revisions are current. */
async function writeFolder<T>(projectId: string, run: () => Promise<T>): Promise<T> {
  const result = await run();
  await loadFolders(projectId);
  return result;
}

export function createFolder(projectId: string, name: string, parentId?: string): Promise<SessionFolderDto> {
  return writeFolder(projectId, () => api.post<SessionFolderDto>(FOLDERS, {
    projectId,
    name: name.trim(),
    ...(parentId ? { parentId } : {}),
  }));
}

export function renameFolder(projectId: string, folderId: string, name: string): Promise<SessionFolderDto> {
  return writeFolder(projectId, async () => api.patch<SessionFolderDto>(
    `${FOLDERS}/${encodeURIComponent(folderId)}`,
    { name: name.trim(), revision: await revisionOf(projectId, folderId) },
  ));
}

export function setFolderNote(projectId: string, folderId: string, note: string): Promise<SessionFolderDto> {
  return writeFolder(projectId, async () => api.patch<SessionFolderDto>(
    `${FOLDERS}/${encodeURIComponent(folderId)}`,
    { note: note.trim(), revision: await revisionOf(projectId, folderId) },
  ));
}

export async function deleteFolder(projectId: string, folderId: string): Promise<void> {
  await writeFolder(projectId, () => api.delete<{ ok: true }>(`${FOLDERS}/${encodeURIComponent(folderId)}`));
}

export interface MoveOutcome {
  readonly succeeded: readonly string[];
  readonly failed: readonly { id: string; code: string }[];
}

/** The host's session rows (`host.sessions`) the lists draw from. */
export type SessionRows = Pick<WebPackageHost["sessions"], "get" | "upsert">;

/**
 * File chats into one folder, or loose (`null`) at the project's top level.
 * One call per chat, in order: a refused chat is reported by id and code while
 * the others still move, the way the selection bar's own actions behave.
 *
 * Each chat's row is filed in the host's rows as soon as its write succeeds,
 * as the host's own row actions (pin, rename, archive) do, instead of waiting
 * for the server's echo over the socket: a phone's socket can sit silent after
 * the app was in the background, and the chat then stayed where it was.
 */
export async function moveSessions(
  rows: SessionRows,
  sessionIds: readonly string[],
  folderId: string | null,
): Promise<MoveOutcome> {
  const succeeded: string[] = [];
  const failed: { id: string; code: string }[] = [];
  for (const sessionId of sessionIds) {
    try {
      await api.patch<{ ok: true }>(`/api/sessions/${encodeURIComponent(sessionId)}/organize`, { folderId });
      succeeded.push(sessionId);
      fileRow(rows, sessionId, folderId);
    } catch (cause) {
      const code = (cause as { code?: unknown }).code;
      failed.push({ id: sessionId, code: typeof code === "string" && code ? code : "failed" });
    }
  }
  // Tell the package's own readers (the lists' containers) too.
  if (succeeded.length > 0) emit();
  return { succeeded, failed };
}

/** Write the folder the server just stored into the chat's row. A chat this
 *  browser has no row for is left to the lists' next read. */
function fileRow(rows: SessionRows, sessionId: string, folderId: string | null): void {
  const row = rows.get(sessionId);
  if (!row || (row.folderId ?? null) === folderId) return;
  const { folderId: _previous, ...rest } = row;
  rows.upsert(folderId === null ? rest : { ...rest, folderId });
}

const subscribe = (listener: () => void): Unregister => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Non-React readers (`containers.ts`). */
export const subscribeFolders = subscribe;

export function useFolders(projectId: string): readonly SessionFolderDto[] {
  return useSyncExternalStore(
    subscribe,
    () => projects.get(projectId)?.folders ?? NONE,
    () => NONE,
  );
}

export function useFolderError(projectId: string): unknown {
  return useSyncExternalStore(
    subscribe,
    () => projects.get(projectId)?.error ?? null,
    () => null,
  );
}

/** Keep the loaded projects current while the package is active. */
export function connectFolders(): Unregister {
  const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
  const refreshLoaded = () => {
    if (!visible()) return;
    for (const [projectId, state] of projects) if (state.loaded) void loadFolders(projectId);
  };
  const onVisible = () => { if (visible()) refreshLoaded(); };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  const timer = setInterval(refreshLoaded, POLL_MS);
  return () => {
    clearInterval(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
  };
}
