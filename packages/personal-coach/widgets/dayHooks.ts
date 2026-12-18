// Small effects the day page needs. Every timer and listener is disposed on
// unmount, nothing polls while the page is hidden, and each resource has one
// request in flight.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CoachCalendarEventDto, CoachConversationsDto, CoachPathDto, CoachProposalDto } from "./api.ts";
import type { CoachJourneyApi } from "./journeyApi.ts";
import type { CoachClient } from "./client.ts";
import type { FeedHold, FeedRow } from "./dayFeed.ts";

export const UNDO_MS = 6000;
export const REPLY_POLL_MS = 5000;

const visible = (): boolean => typeof document === "undefined" || document.visibilityState !== "hidden";

/** Runs `run` when the window regains focus or the page becomes visible again. */
function useReturn(run: () => void): void {
  const ref = useRef(run);
  ref.current = run;
  useEffect(() => {
    const on = () => { if (visible()) ref.current(); };
    window.addEventListener("focus", on);
    document.addEventListener("visibilitychange", on);
    return () => {
      window.removeEventListener("focus", on);
      document.removeEventListener("visibilitychange", on);
    };
  }, []);
}

/** "Now", advanced once a minute while the page is visible (ended events leave the day). */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => { if (visible()) setNow(Date.now()); }, 60_000);
    return () => clearInterval(id);
  }, []);
  useReturn(() => setNow(Date.now()));
  return now;
}

/** Today's calendar events. A failing or slow read never touches the tasks. */
export function useCalendarEvents(api: Partial<CoachJourneyApi>, day: string | undefined, enabled: boolean, revision = 0): readonly CoachCalendarEventDto[] | undefined {
  const [events, setEvents] = useState<readonly CoachCalendarEventDto[] | undefined>(undefined);
  const flight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(() => {
    if (!enabled || !day || !api.calendarEvents || flight.current) return;
    flight.current = true;
    api.calendarEvents(day)
      .then((result) => { if (alive.current) setEvents(result.events); })
      .catch(() => { /* the day stays as it is */ })
      .finally(() => { flight.current = false; });
  }, [api, day, enabled]);
  useEffect(() => { if (!enabled) setEvents(undefined); load(); }, [enabled, day, load, revision]);
  useReturn(load);
  return events;
}

export interface ConversationsState {
  data: CoachConversationsDto | undefined;
  loaded: boolean;
  refresh(): void;
}

/** The Coach's chats. Refreshed on mount, on return, after a send, and every 5 s only while the whisper's chat is replying. */
export function useConversations(api: Partial<CoachJourneyApi>, active: boolean): ConversationsState {
  const [data, setData] = useState<CoachConversationsDto | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);
  const flight = useRef(false);
  const alive = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = useRef<() => void>(() => {});
  load.current = () => {
    if (!active || !api.conversations || flight.current) return;
    flight.current = true;
    api.conversations()
      .then((result) => {
        if (!alive.current) return;
        setData(result);
        if (timer.current) clearTimeout(timer.current);
        timer.current = null;
        if (result.whisper?.replying) {
          timer.current = setTimeout(() => { timer.current = null; if (visible()) load.current(); }, REPLY_POLL_MS);
        }
      })
      .catch(() => { /* keep what is shown */ })
      .finally(() => { flight.current = false; if (alive.current) setLoaded(true); });
  };
  useEffect(() => {
    alive.current = true;
    load.current();
    return () => { alive.current = false; if (timer.current) clearTimeout(timer.current); };
  }, [api, active]);
  useReturn(() => load.current());
  const refresh = useCallback(() => load.current(), []);
  return { data, loaded, refresh };
}

export interface Held { hold: FeedHold; title: string; reminderAt: string | null }

export interface DayTicks {
  holds: ReadonlyMap<string, FeedHold>;
  latest: { id: string; title: string } | null;
  tick(row: FeedRow, section: "timed" | "anytime", index: number, options?: { variant?: "easy" }): void;
  reopen(row: FeedRow): void;
  undo(id: string): void;
}

/** Tick and undo (SPEC): the row stays in place for 6 s with `Undo` in the whisper slot. */
export function useDayTicks(client: CoachClient, notify: (text: string) => void, failure: {
  tick(title: string): string; undo(title: string): string;
}, hold = true): DayTicks {
  const [held, setHeld] = useState<ReadonlyMap<string, Held>>(new Map());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const all = timers.current;
    return () => { for (const id of all.values()) clearTimeout(id); all.clear(); };
  }, []);
  const drop = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
    setHeld((current) => { if (!current.has(id)) return current; const next = new Map(current); next.delete(id); return next; });
  }, []);

  const tick = (row: FeedRow, section: "timed" | "anytime", index: number, options?: { variant?: "easy" }) => {
    if (row.kind === "event" || held.has(row.id)) return;
    const kind = row.kind === "routine" ? "routine" : "task";
    if (hold) {
      setHeld((current) => new Map(current).set(row.id, { hold: { id: row.id, kind, section, index }, title: row.title, reminderAt: row.reminderAt }));
      timers.current.set(row.id, setTimeout(() => drop(row.id), UNDO_MS));
    }
    void (kind === "routine" ? client.tickRoutine(row.id, options) : client.tick(row.id, options)).then((ok) => {
      if (ok) return;
      drop(row.id);
      notify(failure.tick(row.title));
    });
  };
  const undo = (id: string) => {
    const entry = held.get(id);
    if (!entry) return;
    drop(id);
    void (entry.hold.kind === "routine" ? client.untickRoutine(id) : client.untick(id, entry.reminderAt)).then((ok) => {
      if (!ok) notify(failure.undo(entry.title));
    });
  };
  const reopen = (row: FeedRow) => {
    void (row.kind === "routine" ? client.untickRoutine(row.id) : client.untick(row.id, null)).then((ok) => {
      if (!ok) notify(failure.undo(row.title));
    });
  };
  const last = [...held.entries()].at(-1);
  return {
    holds: new Map([...held].map(([id, entry]) => [id, entry.hold])),
    latest: last ? { id: last[0], title: last[1].title } : null,
    tick, reopen, undo,
  };
}

/** One quiet sentence in the whisper slot that leaves by itself. */
export function useNotice(): { notice: string; say(text: string): void } {
  const [notice, setNotice] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const say = useCallback((text: string) => {
    setNotice(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { timer.current = null; setNotice(""); }, UNDO_MS);
  }, []);
  return { notice, say };
}

/** The pending suggestions the coach made, loaded only when Home says there are some. */
export function usePendingProposals(api: Partial<CoachJourneyApi>, enabled: boolean, revision: number | undefined): readonly CoachProposalDto[] {
  const [items, setItems] = useState<readonly CoachProposalDto[]>([]);
  useEffect(() => {
    if (!enabled || !api.proposals) { setItems([]); return; }
    let live = true;
    void api.proposals().then((list) => { if (live) setItems(list); }).catch(() => { if (live) setItems([]); });
    return () => { live = false; };
  }, [api, enabled, revision]);
  return items;
}

/** The goal path (series, milestones, regularity) for the wide aside; null while loading, from an older server or on failure. */
export function usePath(api: { path?: () => Promise<CoachPathDto> }, enabled: boolean, revision: number | undefined): CoachPathDto | null {
  const [path, setPath] = useState<CoachPathDto | null>(null);
  useEffect(() => {
    if (!enabled || !api.path) { setPath(null); return; }
    let live = true;
    void api.path().then((next) => { if (live) setPath(next); }).catch(() => { /* keep what is shown */ });
    return () => { live = false; };
  }, [api, enabled, revision]);
  return path;
}
