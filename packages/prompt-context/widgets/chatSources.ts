// One chat's switches as the Add menu sees them: cached per chat, shared by
// the Tools and Skills rows, their submenus and the trigger's mark.
import { useSyncExternalStore } from "react";
import { createApiTransport } from "@polyth/web-sdk";
import { CONTEXT_CHAT_PATH, type ChatOverridesSaveRequest, type ChatSourcesView } from "../src/types.ts";

export interface ChatSourcesEntry {
  view?: ChatSourcesView;
  failed?: boolean;
}

const api = createApiTransport();
const entries = new Map<string, ChatSourcesEntry>();
const fetchedAt = new Map<string, number>();
const inFlight = new Map<string, Promise<void>>();
/** Saves of one chat run one after another; only the newest answer lands. */
const saving = new Map<string, { chain: Promise<void>; latest: number }>();
const listeners = new Set<() => void>();
let version = 0;

const set = (sessionId: string, entry: ChatSourcesEntry): void => {
  entries.set(sessionId, entry);
  // A Space has many chats; the menu needs only the recent ones.
  if (entries.size > 50) {
    const oldest = entries.keys().next().value!;
    entries.delete(oldest);
    fetchedAt.delete(oldest);
  }
  version += 1;
  for (const listener of [...listeners]) listener();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useChatSources(sessionId: string | null): ChatSourcesEntry | undefined {
  useSyncExternalStore(subscribe, () => version, () => version);
  return sessionId ? entries.get(sessionId) : undefined;
}

/** Loads a chat's switches unless they are younger than `maxAgeMs`. */
export function refreshChatSources(sessionId: string, maxAgeMs: number): Promise<void> {
  const running = inFlight.get(sessionId);
  if (running) return running;
  if (Date.now() - (fetchedAt.get(sessionId) ?? 0) < maxAgeMs && entries.has(sessionId)) return Promise.resolve();
  const load = api.get<ChatSourcesView>(`${CONTEXT_CHAT_PATH}?sessionId=${encodeURIComponent(sessionId)}`)
    .then((view) => {
      // A save started meanwhile owns the newer state.
      if (saving.has(sessionId)) return;
      fetchedAt.set(sessionId, Date.now());
      set(sessionId, { view });
    })
    .catch(() => {
      const known = entries.get(sessionId)?.view;
      set(sessionId, known ? { view: known, failed: true } : { failed: true });
    })
    .finally(() => { inFlight.delete(sessionId); });
  inFlight.set(sessionId, load);
  return load;
}

/** What a view keeps out, as the server stores it. */
export const offLists = (view: ChatSourcesView): Omit<ChatOverridesSaveRequest, "sessionId"> => ({
  tools: view.tools.filter((group) => !group.on && !group.heldBySpace).map((group) => group.owner),
  skills: view.skills.filter((skill) => !skill.on && !skill.heldBySpace).map((skill) => skill.id),
});

/** Shows `next` at once and saves it; on failure the last saved state comes
 *  back and the promise rejects. */
export function saveChatSources(sessionId: string, next: ChatSourcesView): Promise<void> {
  const before = entries.get(sessionId)?.view;
  set(sessionId, { view: next });
  const queue = saving.get(sessionId) ?? { chain: Promise.resolve(), latest: 0 };
  const ticket = queue.latest + 1;
  queue.latest = ticket;
  saving.set(sessionId, queue);
  const run = queue.chain.then(async () => {
    try {
      const saved = await api.put<ChatSourcesView>(CONTEXT_CHAT_PATH, { sessionId, ...offLists(next) });
      if (queue.latest === ticket) {
        fetchedAt.set(sessionId, Date.now());
        set(sessionId, { view: saved });
      }
    } catch (error) {
      if (queue.latest === ticket && before) set(sessionId, { view: before });
      throw error;
    } finally {
      if (queue.latest === ticket) saving.delete(sessionId);
    }
  });
  queue.chain = run.catch(() => {});
  return run;
}

/** Test seam: forget every chat. */
export function resetChatSources(): void {
  entries.clear();
  fetchedAt.clear();
  inFlight.clear();
  saving.clear();
  version += 1;
}
