// Chats a message names (`[@Title](polyth://session/<id>)`, a bare link, a bare
// id, whole or shortened). The reader's own chat list is already filtered to
// what they may open, so a chat found there shows its live row. A chat of
// another project is not in that list: an explicit mention reads it once, as the
// reader, and remembers the answer for the page's life. A chat the reader cannot
// open answers nothing, exactly like an id nobody has.
import { useEffect, useSyncExternalStore } from "react";
import { placeReferences, sessionReferences, shortSessionReferences, type PlaceReference, type SessionProjection, type SessionReferenceKind } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { activeBrowserAccountId } from "./accountStorage.ts";
import { useStore } from "./store.ts";

/** What a chip needs of a chat. */
export type ReferencedChat = Pick<SessionProjection, "id" | "projectId" | "title" | "titleSource" | "status">;

/** A stretch of running text, or one chat, project or folder reference in it.
 *  `short`: `id` is only the beginning of a chat's id. */
export interface ChatRun {
  text: string;
  chat?: { id: string; kind: SessionReferenceKind | "short" };
  place?: PlaceReference;
}

/** Every chat id, whole or shortened, begins with these. */
const ID_START = /[0-9a-fA-F]{8}/;

/** Running text cut at the chats it names: a mention token, a bare
 *  `polyth://session/<id>` link, or a chat id that stands alone (never one
 *  inside a path, an address or a file name), whole or shortened. Whether a
 *  bare id is a chat at all is the chip's question; this only finds where one
 *  could be. */
export function chatRuns(text: string): ChatRun[] {
  // Most runs are ruled out before any scan.
  if (!text.includes("polyth://") && !ID_START.test(text)) return [{ text }];
  // Projects and folders first: the ids inside their links are no chats.
  const places = placeReferences(text, 32);
  const refs: Array<{ from: number; to: number; run: Omit<ChatRun, "text"> }> = places.map((place) => ({ from: place.from, to: place.to, run: { place } }));
  for (const ref of sessionReferences(text, 32)) {
    if (!ref.standalone || places.some((place) => ref.from < place.to && ref.to > place.from)) continue;
    refs.push({ from: ref.from, to: ref.to, run: { chat: { id: ref.id, kind: ref.kind } } });
  }
  for (const ref of shortSessionReferences(text)) {
    if (refs.some((other) => ref.from < other.to && ref.to > other.from)) continue;
    refs.push({ from: ref.from, to: ref.to, run: { chat: { id: ref.id, kind: "short" } } });
  }
  if (refs.length === 0) return [{ text }];
  refs.sort((a, b) => a.from - b.from);
  const runs: ChatRun[] = [];
  let at = 0;
  for (const ref of refs) {
    if (ref.from < at) continue;
    if (ref.from > at) runs.push({ text: text.slice(at, ref.from) });
    runs.push({ text: text.slice(ref.from, ref.to), ...ref.run });
    at = ref.to;
  }
  if (at < text.length) runs.push({ text: text.slice(at) });
  return runs;
}

const indexes = new WeakMap<readonly SessionProjection[], Map<string, SessionProjection>>();

/** The reader's row of a chat by id. One map per list, shared by every chip of
 *  a transcript, instead of a scan of the list per chip on each store change. */
function listedChat(sessions: readonly SessionProjection[], id: string): SessionProjection | undefined {
  let index = indexes.get(sessions);
  if (!index) {
    index = new Map(sessions.map((session) => [session.id, session]));
    indexes.set(sessions, index);
  }
  return index.get(id);
}

const beginnings = new WeakMap<readonly SessionProjection[], Map<string, SessionProjection[]>>();

/** The one chat of the reader's list whose id begins like that; none when two
 *  do, for then the word names neither. */
function listedChatBeginning(sessions: readonly SessionProjection[], beginning: string): SessionProjection | undefined {
  let index = beginnings.get(sessions);
  if (!index) {
    index = new Map();
    for (const session of sessions) {
      const key = session.id.slice(0, 8);
      const row = index.get(key);
      if (row) row.push(session);
      else index.set(key, [session]);
    }
    beginnings.set(sessions, index);
  }
  const found = index.get(beginning.slice(0, 8))?.filter((session) => session.id.startsWith(beginning)) ?? [];
  return found.length === 1 ? found[0] : undefined;
}

/** A chat by the beginning of its id (`79fe0324`), from the reader's own list
 *  alone: such a word may as well be a commit, so the server is never asked. */
export function useChatBeginning(beginning: string): ReferencedChat | null {
  return useStore((state) => listedChatBeginning(state.sessions, beginning)) ?? null;
}

const MAX_IN_FLIGHT = 4;
const MAX_REMEMBERED = 500;
// Keyed by reader: another person signing in on this page starts with nothing.
const reads = new Map<string, ReferencedChat | null>();
const inFlight = new Set<string>();
const queued = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

const keyOf = (id: string): string => `${activeBrowserAccountId()}\n${id}`;
const idOf = (key: string): string => key.slice(key.indexOf("\n") + 1);

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function settle(key: string, chat: ReferencedChat | null): void {
  if (reads.size >= MAX_REMEMBERED) reads.delete(reads.keys().next().value!);
  reads.set(key, chat);
}

function pump(): void {
  for (const key of queued) {
    if (inFlight.size >= MAX_IN_FLIGHT) return;
    queued.delete(key);
    inFlight.add(key);
    const id = idOf(key);
    void api.getSession(id)
      .then((row) => settle(key, row?.id === id && row.status !== "archived"
        ? { id: row.id, projectId: row.projectId, title: row.title, titleSource: row.titleSource, status: row.status }
        : null))
      .catch(() => settle(key, null))
      .finally(() => {
        inFlight.delete(key);
        notify();
        pump();
      });
  }
}

/** A chat by id for a chip: the reader's listed row, else (with `read`) what
 *  one read of it as the reader answered. `undefined` while that read is out,
 *  `null` when the reader cannot open such a chat. Without `read` only the
 *  list is consulted: a bare UUID in prose is no reason to ask the server. */
export function useReferencedChat(sessionId: string, read: boolean): ReferencedChat | null | undefined {
  const listed = useStore((state) => listedChat(state.sessions, sessionId));
  useSyncExternalStore(subscribe, () => version, () => version);
  const key = keyOf(sessionId);
  const known = reads.get(key);
  const wanted = !listed && read && known === undefined;
  useEffect(() => {
    if (!wanted || inFlight.has(key) || queued.has(key)) return;
    queued.add(key);
    pump();
  }, [wanted, key]);
  if (listed) return listed;
  if (!read) return null;
  return known;
}

/** Test seam: forget every read. */
export function resetReferencedChatReads(): void {
  reads.clear();
  inFlight.clear();
  queued.clear();
  notify();
}
