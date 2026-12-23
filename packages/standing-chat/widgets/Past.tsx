// The past, folded: years, months, weeks and days, each one line that opens in
// place. An open part keeps its date at the top of the view while it is read.
import { useMemo, type ReactNode } from "react";
import type { JsonObject } from "@polyth/contracts";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { telescope, unfold, type StandingSpan } from "../src/telescope.ts";
import { useStanding } from "./context.ts";
import type { StandingUnread } from "../src/rhythm.ts";
import { StandingDay } from "./Day.tsx";
import type { StandingFoldedDays } from "./folded.ts";
import { StandingAct, StandingFold, StandingFolds, StandingMishap } from "./pieces.tsx";
import type { StandingStreamState } from "./stream.ts";
import type { StandingProps } from "./types.ts";

const EMPTY: readonly StandingEntryDto[] = [];

const said = (facts: JsonObject | undefined): string | null => (typeof facts?.gist === "string" && facts.gist ? facts.gist : null);

/** What made a stretch of time different, in one line; null when nothing is known. */
export function gistOf(span: StandingSpan, facts: StandingStreamState["facts"]): string | null {
  if (span.unit === "day") {
    const { facts: own, gist } = span.days[0]!;
    return said(own) ?? (gist ? tr("standing.quoted", { words: gist }) : null);
  }
  if (span.unit !== "year") {
    const own = said(facts[span.key]);
    if (own) return own;
  }
  const parts = unfold(span);
  // Its own facts first, the person's words only where there are none.
  return parts.map((part) => (part.unit === "day" ? said(part.days[0]!.facts) : said(facts[part.key]))).findLast(Boolean)
    ?? parts.map((part) => gistOf(part, facts)).findLast(Boolean) ?? null;
}

interface PastProps {
  state: StandingStreamState;
  lead?: StandingProps["lead"];
  gist?: StandingProps["gist"];
  /** The day the news begins in, when it is a past one. */
  news: { day: string; unread: StandingUnread } | null;
  /** What the device remembers of the days a person folded. */
  folds?: StandingFoldedDays | null;
}

function Part({ span, ...rest }: PastProps & { span: StandingSpan }) {
  const { state, lead: Lead, gist, news, folds } = rest;
  const { stream, labels, hold, bubbles, kinds } = useStanding();
  const open = state.open.has(span.key);
  const { start } = span;
  const fresh = news?.day === start && span.unit === "day";
  const messages = Object.entries(span.kinds).reduce((sum, [kind, n]) => (kinds[kind] && !kinds[kind]!.quiet ? sum + n : sum), 0);
  const name = span.unit === "day" ? labels.short(start) : labels.span(span);
  let inside: ReactNode = null;
  if (open && span.unit === "day") {
    inside = <StandingDay entries={state.entries.get(start) ?? EMPTY} past unread={news?.day === start ? news.unread : null} />;
  } else if (open) {
    inside = (
      <>
        {Lead && <Lead span={span} />}
        <Parts spans={unfold(span)} {...rest} />
      </>
    );
  }
  return (
    <li data-part={span.unit} {...(open && span.unit === "day" ? { "data-day": start } : {})} data-open={open || undefined}>
      <StandingFold
        title={!bubbles ? labels.span(span) : open && fresh ? <span className="standing-fresh">{tr("standing.freshDay", { day: name })}</span>
          : open || !messages ? name : tr("standing.foldedDay", { day: name, count: messages })}
        gist={bubbles ? null : gist?.(span) ?? gistOf(span, state.facts)}
        open={open} busy={state.opening.has(span.key)} onToggle={() => { if (span.unit === "day") folds?.set(start, open); void stream.toggle(span); }}
        data-row={span.key} {...(open ? { "data-standing-date": "" } : {})}
      >{inside}</StandingFold>
      {state.failed.has(span.key) && !open && (
        <StandingMishap actions={(
          <StandingAct onClick={(event) => { hold(event.currentTarget); void stream.toggle(span); }}>{tr("standing.tryAgain")}</StandingAct>
        )}>{tr("standing.partFailed")}</StandingMishap>
      )}
    </li>
  );
}

function Parts({ spans, ...rest }: PastProps & { spans: readonly StandingSpan[] }) {
  return <StandingFolds>{spans.map((span) => <Part key={span.key} span={span} {...rest} />)}</StandingFolds>;
}

/** Everything before today, in one list: older months join at its head. */
export function StandingPast(props: PastProps) {
  const { days, today } = props.state;
  const { bubbles, kinds } = useStanding();
  // Among bubbles a day in which nobody said a thing is no day of the talk.
  const spans = useMemo(
    () => telescope(days.filter((day) => day.day < today && (!bubbles || Object.keys(day.kinds).some((kind) => kinds[kind]))), today),
    [days, today, bubbles, kinds],
  );
  return spans.length ? <Parts spans={spans} {...props} /> : null;
}
