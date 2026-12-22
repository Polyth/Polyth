// Today's own matters among the words: the one practice to start, and the rest
// of the day in lines.
import {
  StandingAct, StandingEdit, StandingFold, StandingFolds, StandingMishap, StandingOffer, useStanding,
} from "@polyth/standing-chat/widgets";
import { useState } from "react";
import { BellGlyph, CheckGlyph, StartGlyph } from "../glyphs.tsx";
import { PlusIcon } from "../pieceIcons.ts";
import { CheckInRow } from "../CheckInRow.tsx";
import type { FeedRow } from "../dayFeed.ts";
import { liftText, waitsText } from "../path/waits.ts";
import { t, tn } from "../strings.ts";
import { useCoachStream } from "./context.ts";
import { ProposalOffer } from "./records.tsx";
import { RowMenu, useRowActions } from "./rowActions.tsx";
import { canRun, isPractice, type DayPart, easierIsRight, rowTarget } from "./today.ts";
import { minutesText, withMinutes } from "./wording.ts";

function Notice({ about }: { about: string }) {
  const { notice } = useCoachStream().day;
  return notice?.about === about ? <StandingMishap>{notice.text}</StandingMishap> : null;
}

export function Offer() {
  const { day: { offer } } = useCoachStream();
  return offer && <OfferOf key={offer.row.key} row={offer.row} state={offer.state} />;
}

/** Why it rests, and when we look at it again. */
function useWaits({ health }: FeedRow): string | undefined {
  const { labels } = useStanding();
  const { home } = useCoachStream().day;
  return health && waitsText(health, home?.date ?? "", labels.date);
}

/** Done somewhere else, without opening it: the ring at the right edge, as on every line of the day. */
function AlreadyDone({ row }: { row: FeedRow }) {
  const { done } = useCoachStream();
  const [pressed, setPressed] = useState(false);
  return (
    <button
      type="button" className="coach-check" data-on={pressed || undefined} disabled={pressed} title={t("coach.stream.row.done")}
      aria-label={t("coach.stream.row.doneOf", { title: row.title })} onClick={() => { setPressed(true); done(row); }}
    >
      <i><CheckGlyph /></i>
    </button>
  );
}

function OfferOf({ row, state }: { row: FeedRow; state: "waiting" | "halfway" | "declined" | "held" }) {
  const { ui, day, start, resume, enough, done, decline, bringBack, release, recordAgain } = useCoachStream();
  const { Button } = ui;
  const { entries, form } = useRowActions(row);
  const waits = useWaits(row);
  const runs = canRun(row);
  const easier = row.easy && (state !== "held" || easierIsRight(row)) && t("coach.stream.offer.easier", { minutes: minutesText(row.easy.minutes) });
  const steps = day.saved?.done.length ?? 0;
  const note = state === "held" ? waits
    : state === "halfway" ? t("coach.stream.offer.halfway", { n: Math.min((day.saved?.index ?? 0) + 1, steps), total: steps })
      : [row.time && t("coach.stream.offer.at", { time: row.time }), (row.steps?.length ?? 0) > 1 && row.steps!.slice(0, 3).map((step) => step.title.toLocaleLowerCase()).join(", ")].filter(Boolean).join(": ");
  const again = <StandingAct onClick={() => bringBack(row)}>{t("coach.stream.bringBack")}</StandingAct>;
  const easy = easier ? (primary: boolean) => (
    <Button variant={primary ? "primary" : "quiet"} {...(primary ? { iconStart: StartGlyph } : {})} onClick={() => start(row, "easy")}>{easier}</Button>
  ) : null;
  const actions = day.unrecorded ? <Button variant="quiet" onClick={recordAgain}>{t("coach.stream.again")}</Button>
    : state === "declined" ? again
      : state === "held" ? <>{easy && easy(true)}<Button variant={easy ? "ghost" : "quiet"} onClick={() => release(row.id)}>{liftText(row.health, "coach.stream.offer.better")}</Button></>
        : state === "halfway" ? (
          <>
            <Button variant="primary" iconStart={StartGlyph} onClick={resume}>{t("coach.stream.offer.resume")}</Button>
            <Button variant="ghost" onClick={enough}>{t("coach.stream.offer.enough")}</Button>
          </>
        ) : (
          <>
            {runs ? <Button variant="primary" iconStart={StartGlyph} onClick={() => start(row, "full")}>{t("coach.stream.offer.start")}</Button>
              : <Button variant="primary" iconStart={CheckGlyph} onClick={() => done(row)}>{t("coach.stream.offer.done")}</Button>}
            {easy && easy(false)}
            <Button variant="ghost" onClick={() => decline(row)}>{t("coach.stream.notToday")}</Button>
          </>
        );
  return (
    <StandingOffer
      className="coach-offer" label={t("coach.stream.offer.label", { title: row.title })} title={withMinutes(row.title, row.minutes)}
      {...(state === "declined" ? { outcome: t("coach.stream.offer.declined") } : note ? { note } : {})} actions={actions}
    >
      {state !== "declined" && !day.unrecorded && (
        <div className="coach-offer-side">
          <RowMenu row={row} entries={entries} />
          {runs && state !== "held" && <AlreadyDone row={row} />}
        </div>
      )}
      {day.unrecorded && <StandingMishap>{t("coach.stream.offer.unrecorded")}</StandingMishap>}
      {form}
      <Notice about={row.key} />
    </StandingOffer>
  );
}

function Row({ row }: { row: FeedRow }) {
  const { start, toggle, bringBack, release } = useCoachStream();
  const { entries, form } = useRowActions(row);
  const waits = useWaits(row);
  const time = row.attention ? row.attention.toLocaleLowerCase() : row.time;
  const declined = !row.done && row.declined;
  const minutes = row.minutes ?? row.estimateMinutes;
  const words = <span className="coach-row-name">{row.title}{!!minutes && <span>, {minutesText(minutes)}</span>}{row.bell && <BellGlyph />}</span>;
  const runs = isPractice(row) && canRun(row);
  return (
    <li data-row={row.key} data-holds={row.kind === "event" ? undefined : rowTarget(row.id)} data-event={row.kind === "event" || undefined} data-done={row.done || declined || undefined} data-overdue={row.attention ? "" : undefined}>
      <time>{time}</time>
      {row.kind === "event" || row.done || declined ? words : <RowMenu row={row} entries={entries}>{words}</RowMenu>}
      {declined ? <StandingAct onClick={() => bringBack(row)}>{t("coach.stream.bringBack")}</StandingAct>
        : row.kind === "event" ? null
          // What rests is not started by one tap, unless its easier version is all right.
          : runs && !row.done && row.health && !easierIsRight(row) ? <StandingAct onClick={() => release(row.id)}>{liftText(row.health, "coach.stream.offer.better")}</StandingAct>
          : runs && !row.done ? (
            <span className="coach-row-side">
              <button type="button" className="coach-go" aria-label={t("coach.stream.row.start", { title: row.title })} onClick={() => start(row, row.health && row.easy ? "easy" : "full")}><StartGlyph /></button>
              {!row.health && <AlreadyDone row={row} />}
            </span>
          ) : (
            <button type="button" role="checkbox" aria-checked={row.done} aria-label={row.title} className="coach-check" onClick={() => toggle(row)}>
              <i>{row.done && <CheckGlyph />}</i>
            </button>
          )}
      {waits && !row.done && !declined && <p className="standing-note coach-row-waits">{waits}</p>}
      {form}
      <Notice about={row.key} />
    </li>
  );
}

/** A task in the person's own words, set down where the day is. */
function AddTask() {
  const { api, client } = useCoachStream();
  const [open, setOpen] = useState(false);
  if (!open) return <StandingAct icon={PlusIcon} onClick={() => setOpen(true)}>{t("coach.menu.add")}</StandingAct>;
  return (
    <StandingEdit
      label={t("coach.menu.add")} value="" maxLength={240} placeholder={t("coach.menu.addHint")} onCancel={() => setOpen(false)}
      onSave={async (title) => {
        await api.createCommitment({ title, plannedFor: Date.now() });
        await client.refresh();
        setOpen(false);
      }}
    />
  );
}

function Part({ part, first }: { part: DayPart; first: boolean }) {
  const { compose } = useStanding();
  const { client, ui, day, written } = useCoachStream();
  const { home } = day;
  const more = first && home ? Math.max(0, home.today.total - home.today.actions.length) : 0;
  return (
    <>
      {part.rows.length > 0 && <ul className="coach-agenda" data-untimed={!part.rows.some((row) => row.time || row.attention) || undefined}>{part.rows.map((row) => <Row key={row.key} row={row} />)}</ul>}
      {more > 0 && <p className="standing-note">{tn("coach.stream.day.more", more)}</p>}
      {first && home?.attention.overloaded && (
        <p className="standing-note coach-line">{t("coach.stream.day.full")} <StandingAct onClick={() => compose({ text: t("coach.stream.day.fullAsk") })}>{t("coach.stream.day.fullAct")}</StandingAct></p>
      )}
      <div className="standing-acts">
        {first && <AddTask />}
        {part.evening && home && <CheckInRow client={client} ui={ui} home={home} onSaved={() => void written()} />}
      </div>
    </>
  );
}

const gistOf = (part: DayPart): string => {
  const names = part.rows.slice(0, 3).map(({ title }) => title);
  const more = part.rows.length - names.length;
  return [...names, ...(more ? [tn("coach.stream.day.more", more)] : [])].join(", ");
};

function PartFold({ part, first }: { part: DayPart; first: boolean }) {
  const { sought } = useCoachStream().day;
  const [open, setOpen] = useState(part.id === "now");
  // Opened in the same pass, so that the row is there when the reader is brought to it.
  const [led, setLed] = useState<typeof sought>(null);
  if (sought !== led) {
    setLed(sought);
    if (part.rows.some(({ id }) => id === sought?.id)) setOpen(true);
  }
  return (
    <StandingFold title={t(`coach.stream.part.${part.name}`)} gist={gistOf(part)} open={open} onToggle={() => setOpen(!open)}>
      <Part part={part} first={first} />
    </StandingFold>
  );
}

export function Agenda() {
  const { client, day } = useCoachStream();
  if (day.failed) {
    return <StandingMishap actions={<StandingAct onClick={() => void client.refresh()}>{t("coach.stream.again")}</StandingAct>}>{t("coach.stream.day.failed")}</StandingMishap>;
  }
  return (
    <div className="coach-today">
      <StandingFolds label={t("coach.stream.day.name")}>
        {day.parts.map((part, index) => (
          <li key={part.id}>
            <PartFold part={part} first={index === 0} />
          </li>
        ))}
        {day.proposals.map((proposal) => {
          const { title, summary } = proposal.payload;
          const name = typeof title === "string" ? title : typeof summary === "string" ? summary : "";
          return (
            <li key={proposal.id}>
              <StandingFold title={t("coach.stream.proposal.waiting")} gist={name}>
                <ProposalOffer bare at={proposal.createdAt} data={{ proposalId: proposal.id, title: name, state: proposal.status, ...(proposal.reason ? { note: proposal.reason } : {}) }} />
              </StandingFold>
            </li>
          );
        })}
      </StandingFolds>
    </div>
  );
}
