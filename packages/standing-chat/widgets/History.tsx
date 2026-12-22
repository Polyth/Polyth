// History: one field, filters by what an entry is, the days of the whole
// conversation and what is worth reading again. A sheet on a phone, a column
// beside the stream where there is room for both.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { StandingHitDto } from "@polyth/contracts/standing";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { primaryPointerIsFine } from "../../../apps/web/src/responsiveShell.ts";
import { CloseIcon, ErrorIcon, Icon, SearchIcon } from "../../../apps/web/src/components/ui/index.ts";
import { telescope, type StandingSpan } from "../src/telescope.ts";
import { StandingCalendar } from "./Calendar.tsx";
import { useStanding } from "./context.ts";
import { countOf, type StandingHistory } from "./history.ts";
import { gistOf } from "./Past.tsx";
import { StandingAct, StandingFold, StandingFolds, StandingMishap, StandingWait } from "./pieces.tsx";
import type { StandingStreamState } from "./stream.ts";
import type { StandingHistoryOptions, StandingProps } from "./types.ts";

/** Newest first; inside a day in the order they were said. */
function byDay(hits: readonly StandingHitDto[]): Array<{ day: string; hits: Array<{ hit: StandingHitDto; index: number }> }> {
  const days: ReturnType<typeof byDay> = [];
  hits.forEach((hit, index) => {
    if (days.at(-1)?.day !== hit.day) days.push({ day: hit.day, hits: [] });
    days.at(-1)!.hits.unshift({ hit, index });
  });
  return days;
}

/** "графік" stands for the filter "Графіки": the same word but for its ending. */
function sameWord(a: string, b: string): boolean {
  const [one, other] = [a.toLocaleLowerCase(), b.toLocaleLowerCase()];
  const long = Math.max(4, Math.min(one.length, other.length) - 2);
  return one.length >= long && one.slice(0, long) === other.slice(0, long) && Math.abs(one.length - other.length) <= 3;
}

function Marked({ text, ranges }: { text: string; ranges: StandingHitDto["ranges"] }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [from, to] of ranges) {
    if (from < at) continue;
    parts.push(<Fragment key={from}>{text.slice(at, from)}<mark>{text.slice(from, to)}</mark></Fragment>);
    at = to;
  }
  return <>{parts}{text.slice(at)}</>;
}

/** What a key does in the search field, which on a phone is the sheet's own. */
export const historyKeys = (history: StandingHistory, onPick: StandingHistoryPanelProps["onPick"], onClose: () => void) => (event: KeyboardEvent<HTMLInputElement>): void => {
  const { query, picked, found } = history;
  if (event.nativeEvent.isComposing) return;
  if (event.key === "Escape") {
    event.stopPropagation();
    if (query) history.setQuery(""); else onClose();
    return;
  }
  if (event.key !== "Enter") return;
  event.preventDefault();
  if (!primaryPointerIsFine()) { event.currentTarget.blur(); return; }
  const index = picked ? picked.index + (event.shiftKey ? -1 : 1) : 0;
  const hit = found?.hits[index];
  if (hit) onPick(hit, index);
};

export interface StandingHistoryPanelProps {
  history: StandingHistory;
  state: StandingStreamState;
  today: string;
  options?: StandingHistoryOptions;
  gist?: StandingProps["gist"];
  onDay(day: string): void;
  onPart(span: StandingSpan): void;
  /** `index` is its place among all that was found, when something was looked for. */
  onPick(hit: StandingHitDto, index: number | null): void;
  /** The search field's keys; absent where the field is drawn by the sheet around this. */
  onKeyDown?(event: KeyboardEvent<HTMLInputElement>): void;
}

export function StandingHistoryPanel({ history, state, today, options = {}, gist, onDay, onPart, onPick, onKeyDown }: StandingHistoryPanelProps) {
  const { stream, who, kinds, labels } = useStanding();
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const { asked, found, phase, time, query, chips, chip, scrolled, picked } = history;

  // Back from a result: the same place in the same list, on that result.
  useLayoutEffect(() => {
    const scroller = root.current!.closest<HTMLElement>(".sheet-body, .standing-side");
    if (scroller) scroller.scrollTop = scrolled.current;
    const last = picked && root.current!.querySelector<HTMLElement>(`[data-hit="${picked.index}"]`);
    // A finger's keyboard is not called up before it is asked for.
    if (last) last.focus({ preventScroll: true });
    else if (primaryPointerIsFine()) field.current?.focus({ preventScroll: true });
    return () => { if (scroller) scrolled.current = scroller.scrollTop; };
  }, []);

  const [worth, setWorth] = useState<readonly StandingHitDto[]>([]);
  const worthKinds = options.worth?.join(" ") ?? "";
  useEffect(() => {
    if (!worthKinds) return;
    const control = new AbortController();
    // The newest of each: a year of one kind does not hide the others.
    void Promise.all(worthKinds.split(" ").map((kind) => stream.search({ q: "", kinds: [kind] }, control.signal))).then((pages) => {
      setWorth(pages.flatMap(({ hits }) => hits.slice(0, 1)).sort((a, b) => b.at - a.at));
    }, () => undefined);
    return () => control.abort();
  }, [stream, worthKinds]);

  const nameOf = (hit: StandingHitDto, dated: boolean): string => {
    const how = kinds[hit.kind]!;
    const name = hit.kind === "you" ? who.you : how.name ?? who.name;
    const when = dated ? labels.date(hit.day) : hit.kind === "you" || hit.kind === "them" || how.ownTime ? labels.time(hit.at) : "";
    return when ? `${name}, ${when}` : name;
  };
  const row = (hit: StandingHitDto, index: number | null, dated: boolean): ReactNode => (
    <li key={hit.id}>
      <button
        type="button" className="standing-hit" {...(index === null ? {} : { "data-hit": index })}
        aria-current={index !== null && picked?.index === index ? "true" : undefined} onClick={() => onPick(hit, index)}
      >
        <small>{nameOf(hit, dated)}</small>
        {hit.snippet && <span className="standing-hit-words" dir="auto"><Marked text={hit.snippet} ranges={hit.ranges} /></span>}
      </button>
    </li>
  );
  const parts = (spans: readonly StandingSpan[]): ReactNode => (
    <StandingFolds>
      {spans.map((span) => (
        <li key={span.key}><StandingFold title={labels.span(span)} gist={gist?.(span) ?? gistOf(span, state.facts)} open={false} onToggle={() => onPart(span)} /></li>
      ))}
    </StandingFolds>
  );

  const spans = useMemo(() => telescope(state.days.filter((day) => day.day < today), today).reverse(), [state.days, today]);
  // Only a time was named: the days it means, for the word may be nowhere in the talk.
  const named = time && !time.rest ? time : null;
  const days = useMemo(() => (named
    ? state.days.filter((day) => day.day >= named.from && day.day <= named.to).reverse().map((day): StandingSpan => ({ unit: "day", key: `day:${day.day}`, start: day.day, end: day.day, days: [day], kinds: day.kinds }))
    : []), [named, state.days]);
  // Nothing that day: the days around it are what the reader is after.
  const [around, reading] = useMemo((): [StandingSpan[], boolean] => {
    if (!named || days.length) return [[], false];
    const day = (found: (typeof state.days)[number] | undefined): StandingSpan[] => (found ? [{ unit: "day", key: `day:${found.day}`, start: found.day, end: found.day, days: [found], kinds: found.kinds }] : []);
    return [
      [...day(state.days.find(({ day: at }) => at > named.to)), ...day(state.days.findLast(({ day: at }) => at < named.from))],
      state.before !== null && `${state.before}-01` > named.from,
    ];
  }, [named, days, state.days, state.before]);
  const offered = query.trim() ? chips.find(({ id, label, kinds: of }) => of && id !== chip && label.split(" ").some((word) => sameWord(word, query.trim()))) : undefined;

  let body: ReactNode;
  if (asked) {
    body = (
      <>
        {offered && (
          <StandingAct onClick={() => { history.setQuery(""); history.setChip(offered.id); }}>{tr("standing.search.allOf", { label: offered.label })}</StandingAct>
        )}
        {named && !days.length && (reading
          ? <div className="standing-later"><StandingWait lines={2} /></div>
          : (
            <section className="standing-block">
              <p className="standing-empty">{tr("standing.search.emptyTime", { time: labels.span({ unit: named.unit, start: named.from, end: named.to }) })}</p>
              {parts(around)}
            </section>
          ))}
        {!!days.length && <section className="standing-block">{named!.unit !== "day" && <h3 className="standing-cap">{labels.span({ unit: named!.unit, start: named!.from, end: named!.to })}</h3>}{parts(days)}</section>}
        {phase === "failed" && <StandingMishap icon={ErrorIcon} actions={<StandingAct onClick={history.again}>{tr("standing.tryAgain")}</StandingAct>}>{tr("standing.search.failed")}</StandingMishap>}
        {phase === "busy" && !found && <div className="standing-later"><StandingWait lines={5} /></div>}
        {found?.apart && <p className="standing-empty">{tr("standing.search.apart")}</p>}
        {found?.close && <p className="standing-empty">{tr("standing.search.close", { words: found.close.words.join(", ") })}</p>}
        {found && !found.hits.length && !named && phase === "ready" && <p className="standing-empty">{tr(query.trim() ? "standing.search.nothing" : "standing.search.none")}</p>}
        {found && byDay(found.hits).map((day) => (
          <section key={day.day} className="standing-block">
            <h3 className="standing-cap">{labels.heading(day.day)}</h3>
            <ul className="standing-hits">{day.hits.map(({ hit, index }) => row(hit, index, false))}</ul>
          </section>
        ))}
        {found?.before && <StandingAct onClick={() => void history.more()}>{tr("standing.search.more")}</StandingAct>}
      </>
    );
  }
  const nothing = asked && found && !found.hits.length && !named;
  return (
    <div ref={root} className="standing-history">
      {onKeyDown && <div className="standing-query">
        <label className="picker-search">
          <span className="picker-search-icon"><Icon icon={SearchIcon} size="md" /></span>
          <input
            ref={field} type="text" enterKeyHint="search" autoComplete="off" autoCorrect="off" spellCheck={false}
            aria-label={tr("standing.search.label")} placeholder={tr("standing.search.placeholder")} value={query}
            onChange={(event) => history.setQuery(event.target.value)} onKeyDown={onKeyDown}
          />
          {query && (
            <button type="button" className="standing-clear" aria-label={tr("standing.search.clear")} onClick={() => { history.setQuery(""); field.current!.focus(); }}>
              <Icon icon={CloseIcon} size="sm" />
            </button>
          )}
        </label>
      </div>}
      {/* A day alone leaves nothing to choose among. */}
      {!(named && !found?.hits.length && chip === "all") && <div className="standing-chips" role="group" aria-label={tr("standing.search.filters")}>
        {time?.rest && (
          <button type="button" className="standing-chip" aria-pressed={history.narrowed} onClick={() => history.setNarrowed(!history.narrowed)}>
            {tr("standing.search.only", { time: labels.within({ unit: time.unit, start: time.from, end: time.to }) })}
          </button>
        )}
        {chips.map(({ id, label, kinds: of }) => {
          const n = asked?.q ? countOf(found, of) : null;
          if (n === 0 && id !== chip && id !== "all") return null;
          return (
            <button key={id} type="button" className="standing-chip" aria-pressed={id === chip} aria-label={n === null ? undefined : `${label}, ${n}`} onClick={() => history.setChip(id)}>
              {label}{n !== null && <span>{n}</span>}
            </button>
          );
        })}
      </div>}
      <p className="sr-only" role="status">{asked?.q && found && phase === "ready" ? tr("standing.search.count", { count: history.total ?? 0 }) : ""}</p>
      <div className="standing-found" aria-busy={phase === "busy" || undefined}>
        {body}
        {(!asked || nothing) && <StandingCalendar days={state.days} today={today} month={history.month} onMonth={history.setMonth} onDay={onDay} />}
        {!asked && (
          <>
            {!!worth.length && <section className="standing-block"><h3 className="standing-cap">{tr("standing.worth")}</h3><ul className="standing-hits">{worth.map((hit) => row(hit, null, true))}</ul></section>}
            {options.extra}
            {!!spans.length && <section className="standing-block"><h3 className="standing-cap">{tr("standing.earlier")}</h3>{parts(spans)}</section>}
          </>
        )}
      </div>
    </div>
  );
}
