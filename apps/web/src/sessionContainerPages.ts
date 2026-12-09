// Older chats of an open container (a session folder) that the project's
// recency pages have not reached yet. A check walks the container's own pages
// over chats already shown and stops at the first page holding one that is
// not; only then does the container offer "Show older", which loads that
// page and checks again. The server applies the reader's visibility, so a
// page of chats this person may not see reads as nothing hidden.
//
// The walk follows the (updatedAt, id) cursor alone, without the catalog
// revision: any chat update in the Space bumps it, so a revision-checked walk
// would restart at the newest page while agents work. A row loaded twice is
// harmless (upserts replace it), and a chat that moves above the cursor got
// newer, which is where the project list finds it.
import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionProjection, SessionSummaryPage, SessionSummaryQuery } from "@polyth/contracts";

export interface ContainerPageState {
  /** The container has older chats the list does not show yet. */
  hidden: boolean;
  /** "Show older" is loading. */
  busy: boolean;
}

export const CONTAINER_PAGE_SIZE = 100;
/** Pages of already-shown chats one check walks before it stops and offers
 *  the rest anyway. */
export const CONTAINER_CHECK_PAGES = 3;

export interface ContainerPager {
  /** Look for older chats; `load` first publishes the next page. Rejects only
   *  when that page fails; a failed check withdraws the offer. */
  run(load: boolean): Promise<void>;
  cancel(): void;
  state(): ContainerPageState;
}

export function createContainerPager(
  read: (query: SessionSummaryQuery, signal?: AbortSignal) => Promise<SessionSummaryPage>,
  query: SessionSummaryQuery,
  publish: (rows: SessionProjection[]) => void,
  /** Whether a chat is already in the list, read when each page lands. */
  shown: () => (id: string) => boolean,
  changed: () => void,
): ContainerPager {
  let cursor: SessionSummaryQuery["cursor"];
  let complete = false;
  let request: AbortController | undefined;
  let current: ContainerPageState = { hidden: false, busy: false };
  const set = (next: ContainerPageState): void => {
    if (next.hidden === current.hidden && next.busy === current.busy) return;
    current = next;
    changed();
  };
  const page = async (signal: AbortSignal): Promise<SessionSummaryPage> => {
    const result = await read({ ...query, revision: undefined, cursor, limit: CONTAINER_PAGE_SIZE }, signal);
    if (!result.complete && (!result.next || (cursor && result.next.updatedAt === cursor.updatedAt && result.next.id === cursor.id))) {
      throw new Error("session page did not advance");
    }
    return result;
  };
  const advance = (result: SessionSummaryPage): void => {
    cursor = result.next;
    complete = result.complete;
  };
  return {
    async run(load) {
      // A check never interrupts a load; a load replaces a check.
      if (request && (!load || current.busy)) return;
      request?.abort();
      const controller = new AbortController();
      request = controller;
      const live = () => request === controller && !controller.signal.aborted;
      if (load) set({ hidden: current.hidden, busy: true });
      try {
        if (load && !complete) {
          const result = await page(controller.signal);
          if (!live()) return;
          publish(result.sessions);
          advance(result);
        }
      } catch (error) {
        if (live()) { request = undefined; set({ hidden: current.hidden, busy: false }); }
        throw error;
      }
      let hidden = false;
      try {
        for (let walked = 0; !complete; walked++) {
          if (walked === CONTAINER_CHECK_PAGES) { hidden = true; break; }
          const result = await page(controller.signal);
          if (!live()) return;
          const known = shown();
          if (result.sessions.some((row) => !known(row.id))) { hidden = true; break; }
          advance(result);
        }
      } catch {
        if (!live()) return;
        hidden = false;
      }
      request = undefined;
      set({ hidden, busy: false });
    },
    cancel() {
      request?.abort();
      request = undefined;
      set({ hidden: current.hidden, busy: false });
    },
    state: () => current,
  };
}

const IDLE: ContainerPageState = { hidden: false, busy: false };

/** One open container's older chats; mount it while the container is drawn
 *  open. `listMore` says whether the project list still has pages: once it
 *  has none, nothing is hidden. Each page it finishes (`listBusy` back to
 *  false) checks again. A missing `query` offers nothing. */
export function useContainerOlder(input: {
  read: (query: SessionSummaryQuery, signal?: AbortSignal) => Promise<SessionSummaryPage>;
  publish: (rows: SessionProjection[]) => void;
  shown: () => (id: string) => boolean;
  /** The project list's query narrowed to the container. */
  query: SessionSummaryQuery | undefined;
  listMore: boolean;
  listBusy: boolean;
  onError: (error: unknown) => void;
}): ContainerPageState & { more(): void } {
  const [, redraw] = useState(0);
  const latest = useRef(input);
  latest.current = input;
  // Counts the project list's finished pages, so each one checks again.
  const list = useRef({ busy: input.listBusy, settled: 0 });
  if (list.current.busy && !input.listBusy) list.current.settled += 1;
  list.current.busy = input.listBusy;
  const settled = list.current.settled;
  const scope = input.query && input.listMore ? JSON.stringify(input.query) : null;
  const pager = useMemo(() => scope === null ? null : createContainerPager(
    (query, signal) => latest.current.read(query, signal),
    JSON.parse(scope) as SessionSummaryQuery,
    (rows) => latest.current.publish(rows),
    () => latest.current.shown(),
    () => redraw((value) => value + 1),
  ), [scope]);
  useEffect(() => () => pager?.cancel(), [pager]);
  useEffect(() => {
    if (pager && !input.listBusy) void pager.run(false);
  }, [pager, input.listBusy, settled]);
  return {
    ...(pager?.state() ?? IDLE),
    more: () => { pager?.run(true).catch((error: unknown) => latest.current.onError(error)); },
  };
}
