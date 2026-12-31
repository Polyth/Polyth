// The stream on the page: the folded past, today, and what is being said now.
// Where the reader is belongs to scroll.ts; this tells it what has changed.
import {
  createElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject,
} from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { plainLine } from "@polyth/session/search-text";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { fmtSessionElapsed } from "../../../apps/web/src/format.ts";
import { motionIsReduced } from "../../../apps/web/src/motionPresence.ts";
import { quoteForReply } from "../../../apps/web/src/selectionActions.ts";
import SelectionMenu from "../../../apps/web/src/components/SelectionMenu.tsx";
import { ErrorIcon, StopIcon, StopTaskIcon } from "../../../apps/web/src/components/ui/index.ts";
import { entryKey } from "../src/live.ts";
import { firstUnread } from "../src/rhythm.ts";
import { telescope } from "../src/telescope.ts";
import { newChatFrom } from "./actions.tsx";
import { useNow } from "./clock.ts";
import { useStanding } from "./context.ts";
import { PresentRows, StandingDay } from "./Day.tsx";
import { OPEN_DAYS, type StandingFoldedDays } from "./folded.ts";
import { markFound } from "./found.ts";
import { StandingPast } from "./Past.tsx";
import { StandingAct, StandingIcon, StandingMishap, StandingWait } from "./pieces.tsx";
import { coveredTop, createStandingScroll, type StandingScroll, type StandingScrollState } from "./scroll.ts";
import type { StandingStreamState } from "./stream.ts";
import type { StandingEnd } from "./talk.ts";
import type { StandingProps, StandingTarget } from "./types.ts";

/** Another view of the page leads back to where the reader was for this long; after that a visit begins anew. */
const SAME_VISIT_MS = 30 * 60_000;
/** The end in view for this long has been read. */
const READ_MS = 1_200;
/** How long it takes is said only when it takes long. */
const ELAPSED_AFTER_MS = 10_000;
const WASH_MS = 1_700;

/** Somewhere the reader is on the way to: reached with the first drawing that holds it. */
export interface Landing { target: StandingTarget; done(found: boolean): void }

const subscribeVisible = (listener: () => void): (() => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
export const useVisible = (): boolean => useSyncExternalStore(subscribeVisible, () => document.visibilityState !== "hidden", () => true);

/** The row of an entry, or the part a day, a week or a month stands in. */
function placeOf(root: HTMLElement, { id, part, day }: StandingTarget): HTMLElement | null {
  const find = (selector: string, test: (element: HTMLElement) => boolean): HTMLElement | null =>
    [...root.querySelectorAll<HTMLElement>(selector)].find(test) ?? null;
  const row = id ? find("[data-holds]", (element) => element.dataset.holds!.split(" ").includes(id)) : null;
  if (row) return row;
  if (part) return find("[data-row]", (element) => element.dataset.row === part)?.closest<HTMLElement>("[data-part]") ?? null;
  return find("[data-day]", (element) => element.dataset.day === day);
}

/** The live line: it stands where the first line of the answer will. */
function Live({ doing, since, onStop }: { doing: string; since: number | null; onStop(): Promise<void> }) {
  const { who, stream, bubbles } = useStanding();
  const ticking = useNow(since !== null);
  const [stopping, setStopping] = useState(false);
  const elapsed = ticking && since !== null ? stream.now() - since : 0;
  const stop = (): void => { setStopping(true); void onStop().catch(() => undefined).finally(() => setStopping(false)); };
  const time = elapsed >= ELAPSED_AFTER_MS && <time aria-hidden="true">{fmtSessionElapsed(elapsed)}</time>;
  if (bubbles) {
    return (
      <div className="standing-work">
        <div className="standing-balloon standing-busy"><i aria-hidden="true"><b /><b /><b /></i><span role="status" title={doing}>{doing}</span></div>
        {time}<StandingIcon icon={StopTaskIcon} label={tr("common.stop")} disabled={stopping} onClick={stop} />
      </div>
    );
  }
  return (
    <div className="standing-live" role="status">
      {createElement(who.mark, { working: true, small: true })}
      <span className="standing-live-text">{doing}</span>
      {time}
      <StandingAct icon={StopIcon} disabled={stopping} onClick={stop}>
        {tr("common.stop")}
      </StandingAct>
    </div>
  );
}

/** The last turn brought no whole answer. */
function Ended({ end, onRetry }: { end: StandingEnd; onRetry(): void }) {
  const { say, labels, hold } = useStanding();
  const [why, setWhy] = useState(false);
  if (end.how === "stopped") {
    return <StandingMishap actions={<StandingAct onClick={() => say(tr("standing.goOn"))}>{tr("common.continue")}</StandingAct>}>{tr("standing.stopped")}</StandingMishap>;
  }
  return (
    <>
      <StandingMishap icon={ErrorIcon} actions={(
        <>
          <StandingAct onClick={onRetry}>{tr("standing.tryAgain")}</StandingAct>
          {end.reason && (
            <StandingAct aria-expanded={why} onClick={(event) => { hold(event.currentTarget); setWhy(!why); }}>{tr("standing.why")}</StandingAct>
          )}
        </>
      )}>
        {end.resumesAt ? tr("standing.answersAt", { time: labels.time(end.resumesAt) }) : tr("standing.notAnswered")}
      </StandingMishap>
      {why && <p className="standing-note">{end.reason}</p>}
    </>
  );
}

export interface StandingPaneProps extends Pick<StandingProps, "talk" | "thinking" | "lead" | "gist" | "empty" | "awaits"> {
  /** The days that a person folded, where the last ones open by themselves. */
  folds?: StandingFoldedDays | null;
  /** What today waits for has left the view above, or is back in it. */
  onAbove(above: boolean): void;
  state: StandingStreamState;
  /** Today's day before the first page is here. */
  today: string;
  /** Today as it is shown, what is being said now included. */
  shown: readonly StandingEntryDto[];
  /** It waits for the person: what it asks stands above the composer. */
  asked: boolean;
  /** Words went out and nothing has come back yet. */
  expecting: boolean;
  scroll: RefObject<StandingScroll | null>;
  landing: RefObject<Landing | null>;
  /** Set while the reader is being taken to the end. */
  ending: RefObject<object | null>;
  onPlace(place: StandingScrollState): void;
  place: StandingScrollState;
  onRetry(): void;
}

export function StandingPane({
  state, today, shown, talk, thinking, lead, gist, empty, awaits, asked, expecting, scroll, landing, ending, onPlace, onAbove, place, onRetry, folds,
}: StandingPaneProps) {
  const { stream, kinds, labels, who, compose, projectId, bubbles, whole } = useStanding();
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const present = useRef({ here: false, known: new Set<string>() }).current;
  const ready = state.phase === "ready";

  useLayoutEffect(() => {
    const created = createStandingScroll(scroller.current!, { onChange: onPlace, still: motionIsReduced });
    scroll.current = created;
    opened.current = false;
    // What was told of another stream is not true of this one.
    onPlace(created.getState());
    // What grows by itself (an answer being written, an opened record) says so here.
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(() => created.settle()) : null;
    watch?.observe(scroller.current!);
    watch?.observe(column.current!);
    return () => {
      const spot = created.spot();
      stream.place = spot && { ...spot, at: Date.now() };
      watch?.disconnect();
      created.destroy();
      scroll.current = null;
    };
  }, [stream, scroll, onPlace]);

  const news = useMemo(() => {
    if (!state.unread) return null;
    for (const { day } of state.days) {
      const entries = day === today ? shown : state.entries.get(day);
      if (entries && firstUnread(entries, (kind) => kinds[kind] ?? {}, state.unread)) return { day, unread: state.unread };
    }
    return null;
  }, [state.unread, state.days, state.entries, shown, today, kinds]);

  const answer = shown.findLast((entry) => entry.kind === "them");
  const mine = state.outgoing.at(-1)?.id ?? null;
  const last = useRef({ mine, answer: answer && entryKey(answer) });
  // After every drawing, before it is painted.
  useLayoutEffect(() => {
    const now = scroll.current;
    if (!now || !ready) return;
    if (!opened.current) {
      opened.current = true;
      present.here = true;
      const { place: was } = stream;
      now.open(was && Date.now() - was.at < SAME_VISIT_MS ? was : null);
      if (ending.current) now.follow();
    } else if (mine && mine !== last.current.mine) {
      now.follow();
    } else {
      // On the way to the end an answer is not stopped at its first line.
      if (!ending.current && answer && entryKey(answer) !== last.current.answer) now.read(placeOf(column.current!, { id: answer.id, day: today }));
      now.settle();
    }
    last.current = { mine, answer: answer && entryKey(answer) };
    const goal = landing.current;
    const row = goal && placeOf(column.current!, goal.target);
    if (!goal || !row) return;
    landing.current = null;
    now.land(row);
    if (goal.target.id) {
      if (goal.target.words?.length) markFound(row, goal.target.words);
      row.classList.add("standing-landed");
      setTimeout(() => row.classList.remove("standing-landed"), WASH_MS);
    }
    // Reading goes on from here, unless the reader is still choosing among results.
    if (!document.activeElement?.closest(".standing-side")) {
      row.tabIndex = -1;
      row.focus({ preventScroll: true });
    }
    goal.done(true);
  });

  // Older months come quietly once today is on screen.
  const [olderFailed, setOlderFailed] = useState(false);
  const readBack = useCallback(() => {
    setOlderFailed(false);
    stream.readBack().catch(() => setOlderFailed(true));
  }, [stream]);
  useEffect(() => { if (ready) readBack(); }, [ready, readBack]);

  const visible = useVisible();
  const newest = state.entries.get(state.today)?.at(-1)?.at ?? state.days.at(-1)?.to;
  useEffect(() => {
    if (!ready || !newest || !visible || place.endHidden) return;
    const timer = setTimeout(() => stream.seen(newest), READ_MS);
    return () => clearTimeout(timer);
  }, [stream, ready, newest, visible, place.endHidden]);

  // What today still waits for is told over the composer once it has left the view.
  const awaited = awaits?.id;
  useEffect(() => {
    const row = awaited ? placeOf(column.current!, { id: awaited, day: "" }) : null;
    // In a day that is folded now: there is a way to it all the same.
    if (!row || typeof IntersectionObserver !== "function") { onAbove(!!awaited && !row && !!awaits?.day && awaits.day < today); return; }
    const watch = new IntersectionObserver(([seen]) => {
      if (seen) onAbove(!seen.isIntersecting && seen.boundingClientRect.bottom <= (seen.rootBounds?.top ?? 0) + 1);
    }, { root: scroller.current, rootMargin: `-${44 + (scroller.current ? coveredTop(scroller.current) : 0)}px 0px 0px` });
    watch.observe(row);
    return () => watch.disconnect();
  }, [awaited, awaits?.day, today, shown, state.open, state.entries, onAbove]);

  const busy = (talk.working || expecting) && !asked;
  // An answer is read out once, whole, when it is whole.
  const [spoken, setSpoken] = useState("");
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy && answer?.text) setSpoken(`${who.name}: ${plainLine(answer.text, 2_000)}`);
    if (busy) setSpoken("");
    wasBusy.current = busy;
  }, [busy, answer, who.name]);

  // The last days open by themselves, unless the person folded them here.
  const recent = useRef<object | null>(null);
  useEffect(() => {
    if (!folds || !ready || recent.current === stream) return;
    recent.current = stream;
    const past = telescope(state.days.filter((day) => day.day < today), today).flatMap((span) => (span.unit === "day" ? [span] : []));
    for (const span of past.slice(-OPEN_DAYS)) if (!folds.has(span.start) && !stream.getState().open.has(span.key)) void stream.toggle(span);
  }, [folds, ready, stream, state.days, today]);

  const heading = labels.heading(today);
  const fresh = bubbles && news?.day === today && firstUnread(shown, (kind) => kinds[kind] ?? {}, news.unread) === shown.find((entry) => kinds[entry.kind]);
  // Words said while it works wait behind that work, so they stand under it.
  let read = shown.length;
  if (bubbles && busy && talk.since !== null) while (read > 0 && shown[read - 1]!.kind === "you" && shown[read - 1]!.at > talk.since) read -= 1;
  const waiting = shown.length > read ? shown.slice(read) : null;
  const nothing = ready && !shown.length && !state.days.length && state.before === null;
  let body: ReactNode;
  if (state.phase === "failed") {
    body = (
      <StandingMishap icon={ErrorIcon} actions={<StandingAct onClick={() => void stream.load().catch(() => undefined)}>{tr("standing.tryAgain")}</StandingAct>}>
        {tr("standing.loadFailed")}
      </StandingMishap>
    );
  } else if (!ready) {
    body = <div className="standing-later"><StandingWait lines={3} /></div>;
  } else {
    body = (
      <>
        {nothing && !busy && empty}
        <PresentRows.Provider value={present}>
          <StandingDay entries={waiting ? shown.slice(0, read) : shown} past={false} writing={talk.writing} unread={news?.day === today ? news.unread : null} />
        </PresentRows.Provider>
        {busy && <div className="standing-row standing-later" data-gap="part"><Live doing={talk.doing ?? thinking} since={talk.since} onStop={talk.stop} /></div>}
        {waiting && <PresentRows.Provider value={present}><StandingDay entries={waiting} past={false} /></PresentRows.Provider>}
        {!busy && !asked && talk.ended && <div className="standing-row" data-gap="part"><Ended end={talk.ended} onRetry={onRetry} /></div>}
      </>
    );
  }

  /** The entry these words are in: today's, or one of a day that was opened. */
  const entryOf = (words: Element) => {
    const id = words.closest<HTMLElement>("[data-row]")?.dataset.row;
    if (!id) return undefined;
    return shown.find((entry) => entry.id === id) ?? [...stream.getState().entries.values()].flat().find((entry) => entry.id === id);
  };

  return (
    <div ref={scroller} className="standing-scroll">
      <div ref={column} className="standing-column standing-stream" role="log" aria-live="off" aria-busy={busy || undefined} aria-label={who.name}>
        {ready && state.before !== null && (olderFailed
          ? <StandingMishap actions={<StandingAct onClick={readBack}>{tr("standing.tryAgain")}</StandingAct>}>{tr("standing.olderFailed")}</StandingMishap>
          : <StandingWait lines={2} />)}
        {ready && <StandingPast state={state} lead={lead} gist={gist} news={news} folds={folds} />}
        <section className="standing-day" data-part="today" data-today data-day={today} data-empty={!shown.length || undefined} aria-label={heading}>
          <h2 className="standing-date" data-standing-date><span className={fresh ? "standing-fresh" : undefined}>{!bubbles ? heading : fresh ? tr("standing.freshDay", { day: labels.short(today) }) : labels.short(today)}</span></h2>
          {body}
          <div data-standing-end />
        </section>
      </div>
      <div className="sr-only" role="status" aria-live="polite">{spoken}</div>
      <SelectionMenu
        container={scroller}
        commands={{
          quote: (text) => compose({ text: quoteForReply(text) }),
          startNew: projectId ? { label: tr("standing.newChat"), title: tr("standing.newChatHint"), run: (text) => newChatFrom(projectId, text) } : null,
          whole: {
            label: tr("standing.whole"),
            at: (words) => {
              const entry = entryOf(words);
              return entry ? whole(entry) : null;
            },
          },
        }}
      />
    </div>
  );
}
