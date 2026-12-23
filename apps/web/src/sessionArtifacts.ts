// The files each open chat made for its reader and was given, as the server
// reads them from that chat's whole history (the page holds only its tail).
import { useSyncExternalStore } from "react";
import { api, type SessionArtifactDto } from "@polyth/session/web-api";

const NONE: readonly SessionArtifactDto[] = [];
const MAX_CHATS = 32;
const lists = new Map<string, readonly SessionArtifactDto[]>();
const asked = new Map<string, number>();
const listeners = new Set<() => void>();

/** Reads the chat's list again. A failure keeps the known one: the line under
 *  an answer is a shortcut, not worth an error. */
export async function refreshSessionArtifacts(projectId: string, sessionId: string): Promise<void> {
  const ticket = (asked.get(sessionId) ?? 0) + 1;
  asked.set(sessionId, ticket);
  let list: readonly SessionArtifactDto[] | undefined;
  try { list = await api.sessionArtifacts(projectId, sessionId); } catch { return; }
  if (!Array.isArray(list) || asked.get(sessionId) !== ticket) return;
  if (JSON.stringify(list) === JSON.stringify(lists.get(sessionId) ?? NONE)) return;
  lists.delete(sessionId);
  lists.set(sessionId, list);
  if (lists.size > MAX_CHATS) lists.delete(lists.keys().next().value!);
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useSessionArtifacts(sessionId: string | null | undefined): readonly SessionArtifactDto[] {
  const read = () => (sessionId ? lists.get(sessionId) : undefined) ?? NONE;
  return useSyncExternalStore(subscribe, read, read);
}

/** Each file once, at its latest place in the chat, newest first. */
export function newestFirst(list: readonly SessionArtifactDto[]): SessionArtifactDto[] {
  const byPath = new Map<string, SessionArtifactDto>();
  for (const item of list) if ((byPath.get(item.path)?.seq ?? 0) <= item.seq) byPath.set(item.path, item);
  return [...byPath.values()].sort((left, right) => right.seq - left.seq);
}
