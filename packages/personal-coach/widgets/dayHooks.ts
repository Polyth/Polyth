// Small effects the day page needs. Every timer and listener is disposed on
// unmount, nothing polls while the page is hidden, and each resource has one
// request in flight.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CoachCalendarEventDto, CoachConversationsDto, CoachProposalDto } from "./api.ts";
import type { CoachJourneyApi } from "./journeyApi.ts";
import type { CoachClient } from "./client.ts";
import type { FeedHold, FeedRow } from "./dayFeed.ts";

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

/** The time to the minute: what waits, what has passed and what comes next need no more. */
export function useMinute(clock: () => number): number {
  const [now, setNow] = useState(clock);
  useEffect(() => {
    const timer = setInterval(() => { if (visible()) setNow(clock()); }, 60_000);
    return () => clearInterval(timer);
  }, [clock]);
  useReturn(() => setNow(clock()));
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

interface Held { hold: FeedHold; reminderAt: string | null }

export interface DayTicks {
  holds: ReadonlyMap<string, FeedHold>;
  /** What was ticked on this page and still stands in the day. */
  ticked: ReadonlySet<string>;
  /** A tick, or the second one that takes it back. */
  toggle(row: FeedRow, place: Pick<FeedHold, "section" | "index">): void;
}

/** A ticked row stays where it is, dimmed, until the page is left or the day ends; a second tap undoes it. */
export function useDayTicks(client: CoachClient, day: string | undefined, input: {
  failed(row: FeedRow, how: "tick" | "undo"): void;
  /** The conversation has a record more, or one less. */
  written(): void;
}): DayTicks {
  const [held, setHeld] = useState<ReadonlyMap<string, Held>>(new Map());
  useEffect(() => { setHeld((current) => (current.size ? new Map() : current)); }, [day]);
  const drop = (id: string): void => setHeld((current) => { const next = new Map(current); next.delete(id); return next; });

  const toggle = (row: FeedRow, place: Pick<FeedHold, "section" | "index">): void => {
    if (row.kind === "event") return;
    const routine = row.kind === "routine";
    const settle = (ok: boolean, how: "tick" | "undo"): void => { if (ok) input.written(); else input.failed(row, how); };
    if (row.done) {
      const before = held.get(row.id);
      drop(row.id);
      void (routine ? client.untickRoutine(row.id) : client.untick(row.id, before?.reminderAt ?? null)).then((ok) => settle(ok, "undo"));
      return;
    }
    const hold: FeedHold = { id: row.id, kind: routine ? "routine" : "task", ...place };
    setHeld((current) => new Map(current).set(row.id, { hold, reminderAt: row.reminderAt }));
    void (routine ? client.tickRoutine(row.id) : client.tick(row.id)).then((ok) => {
      if (!ok) drop(row.id);
      settle(ok, "tick");
    });
  };
  const holds = useMemo(() => new Map([...held].map(([id, { hold }]) => [id, hold])), [held]);
  const ticked = useMemo(() => new Set(held.keys()), [held]);
  return { holds, ticked, toggle };
}

/** The pending suggestions the coach made, loaded only when Home says there are some; null until they are read. */
export function usePendingProposals(api: Partial<CoachJourneyApi>, enabled: boolean, revision: number | undefined): readonly CoachProposalDto[] | null {
  const [items, setItems] = useState<readonly CoachProposalDto[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    if (!api.proposals) { setItems([]); return; }
    let live = true;
    void api.proposals().then((list) => { if (live) setItems(list); }).catch(() => { if (live) setItems([]); });
    return () => { live = false; };
  }, [api, enabled, revision]);
  return enabled ? items : NO_PROPOSALS;
}
const NO_PROPOSALS: readonly CoachProposalDto[] = [];
