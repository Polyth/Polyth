// What this browser knows of each work: read when a chat or its page shows it,
// again as soon as one of the work's chats moves, and now and then while the
// page is open and somebody is at work. One answer serves the sign, the
// question above the composer and the page.
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { sessionFetch } from "@polyth/session/web-api";
import { useStore, type AppState } from "../../../apps/web/src/store.ts";
import { isHelper, type WorkBrief, type WorkDto } from "../src/work.ts";

/** Chats of one work often move together. */
const SETTLE_MS = 700;
const POLL_MS = 15_000;

export interface WorkView {
  brief?: WorkBrief;
  whole?: WorkDto;
  /** The page could not be read. */
  failed?: boolean;
}

const NOTHING: WorkView = {};
const views = new Map<string, WorkView>();
const listeners = new Set<() => void>();

function show(id: string, patch: WorkView): void {
  views.set(id, { ...views.get(id), ...patch });
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

const pathOf = (id: string): string => `/api/sessions/${encodeURIComponent(id)}/work`;
const keyOf = (id: string, entries?: number): string => `${id}?${entries ?? ""}`;

/** How much of each work its page shows now; less of it, asked for before, is
 *  out of date. */
const wanted = new Map<string, number>();

/** Changes made here: an answer that was asked for before one is out of date. */
const changes = new Map<string, number>();
const changed = (id: string): void => { changes.set(id, (changes.get(id) ?? 0) + 1); };

const reads = new Map<string, "once" | "again">();

/** Read a work now. Asked meanwhile, it is read once more after that. */
export async function readWork(id: string, entries?: number): Promise<void> {
  const key = keyOf(id, entries);
  if (reads.has(key)) { reads.set(key, "again"); return; }
  const shown = (): boolean => !!entries && (wanted.get(id) ?? entries) === entries;
  if (shown() && views.get(id)?.failed) show(id, { failed: false });
  do {
    reads.set(key, "once");
    const change = changes.get(id);
    try {
      const answer = await sessionFetch<WorkBrief & Partial<WorkDto>>(`${pathOf(id)}?${entries ? `limit=${entries}` : "brief=1"}`);
      if (changes.get(id) !== change) reads.set(key, "again");
      else show(id, shown() ? { brief: answer, whole: answer as WorkDto, failed: false } : { brief: answer });
    } catch {
      // The sign stays as it was; only the page has something to say.
      if (shown()) show(id, { failed: true });
    }
  } while (reads.get(key) === "again");
  reads.delete(key);
}

const timers = new Set<string>();

function readSoon(id: string, entries?: number): void {
  const key = keyOf(id, entries);
  if (timers.has(key)) return;
  timers.add(key);
  setTimeout(() => { timers.delete(key); void readWork(id, entries); }, SETTLE_MS);
}

async function change(id: string, action: "limit" | "finish", method: "PUT" | "POST", body: object): Promise<void> {
  changed(id);
  try {
    const brief = await sessionFetch<WorkBrief>(`${pathOf(id)}/${action}`, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const whole = views.get(id)?.whole;
    show(id, { brief, ...(whole ? { whole: { ...whole, ...brief, limit: brief.limit } } : {}) });
  } finally {
    changed(id);
  }
}

/** Dollars for the whole work, or null for no limit. `say` goes to the main
 *  chat as the person's own words when the work had stopped for the limit. */
export const setWorkLimit = (id: string, cost: number | null, say: string): Promise<void> => change(id, "limit", "PUT", { cost, say });
export const finishWork = (id: string, say: string): Promise<void> => change(id, "finish", "POST", { say });

let seen: { sessions: unknown; id: string; word: string } | undefined;

/** One word that changes whenever a chat of this work does: who is at it, what
 *  waits for the person, what was merged. */
function movesOf({ sessions }: AppState, id: string | null): string {
  if (!id) return "";
  if (seen?.sessions === sessions && seen.id === id) return seen.word;
  const ids = new Set([id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const chat of sessions) {
      if (ids.has(chat.id) || !isHelper(chat) || !ids.has(chat.parentId!)) continue;
      ids.add(chat.id);
      grew = true;
    }
  }
  const word = JSON.stringify(sessions.filter((chat) => ids.has(chat.id)).map((chat) => [
    chat.id, chat.title, chat.status, chat.attention?.questions, chat.attention?.permissions, !!chat.paused, chat.lastTurnAt,
    chat.isolationSummary ?? chat.isolation?.kind, chat.isolationMerge?.at,
  ]));
  seen = { sessions, id, word };
  return word;
}

/** A work as this browser knows it, kept fresh while it is on screen: the
 *  brief, or with `entries` the whole of it. */
export function useWork(id: string | null, entries?: number): WorkView {
  const view = useSyncExternalStore(subscribe, () => (id ? views.get(id) : undefined) ?? NOTHING, () => NOTHING);
  const moves = useStore(useMemo(() => (state: AppState) => movesOf(state, id), [id]));
  const known = useRef({ id, moves });
  useEffect(() => {
    if (!id) return;
    if (entries) wanted.set(id, entries);
    if (!reads.has(keyOf(id, entries))) void readWork(id, entries);
  }, [id, entries]);
  useEffect(() => {
    const before = known.current;
    known.current = { id, moves };
    if (id && before.id === id && before.moves !== moves) readSoon(id, entries);
  }, [id, moves, entries]);
  // What a helper is doing and what it costs moves without its row moving.
  const live = !!entries && !!view.whole && (view.whole.working > 0 || view.whole.busy);
  useEffect(() => {
    if (!id || !live) return;
    const look = (): void => { if (!document.hidden) void readWork(id, entries); };
    const timer = setInterval(look, POLL_MS);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, [id, entries, live]);
  return view;
}
