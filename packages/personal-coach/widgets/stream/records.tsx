// What was set down: things done, results, how it felt, what is remembered.
import type { StandingEntryDto } from "@polyth/contracts/standing";
import {
  StandingAct, StandingEdit, StandingFold, StandingOffer, StandingRecord, StandingReplies, StandingSaid, useStanding, type StandingEntryProps,
} from "@polyth/standing-chat/widgets";
import { useState, useSyncExternalStore } from "react";
import { BookmarkIcon, CheckIcon } from "../pieceIcons.ts";
import type { CoachFeel, CoachProposalDto, CoachRunOffer } from "../api.ts";
import { MeasureLog } from "../MeasureLog.tsx";
import { formatClock, formatWhen } from "../parts.tsx";
import { practiceView, stepAmount } from "../planModel.ts";
import { practiceChangeLines } from "../practiceText.ts";
import { offerProposal, offerReason } from "../runCopy.ts";
import { t, tn } from "../strings.ts";
import { useWork } from "./act.ts";
import { useCoachStream } from "./context.ts";
import { NotDone } from "./said.tsx";
import { factsOf, itemOf, type FactShown } from "./today.ts";
import { amount, milestoneText, withMinutes } from "./wording.ts";

/** The goal this item leads to, when it is measured and nothing was written down today. */
function useMeasure(itemId: string, today: boolean) {
  const { stream } = useStanding();
  const { day: { home } } = useCoachStream();
  const { entries, today: date } = useSyncExternalStore(stream.subscribe, stream.getState);
  if (!today || !home) return null;
  const goalId = home.today.routines.find(({ routine }) => routine.id === itemId)?.routine.goalId
    ?? [...home.today.actions, ...(home.today.done ?? [])].find((item) => item.id === itemId)?.goalId;
  const goal = home.activeGoals.find((candidate) => candidate.id === goalId);
  if (!goal?.measure || entries.get(date)?.some((entry) => entry.kind === "measure" && entry.data?.goalId === goalId)) return null;
  return { id: goal.id, title: goal.title, measure: goal.measure };
}

interface PracticeData {
  resultId: string; itemId: string; title: string; outcome: "done" | "partial" | "easy"; activeSeconds?: number;
  stepsDone?: number; stepsTotal?: number; feel?: CoachFeel; note?: string;
  offer?: Partial<CoachRunOffer> & { state: "pending" | "accepted" | "declined" };
}

const FEELS: readonly CoachFeel[] = ["easy", "ok", "hard"];

export function Practice({ entry, past, settled }: StandingEntryProps) {
  const { labels } = useStanding();
  const { api, written } = useCoachStream();
  const data = entry.data as unknown as PracticeData;
  const work = useWork();
  const [logging, setLogging] = useState(false);
  const [renewed, setRenewed] = useState(false);
  const goal = useMeasure(data.itemId, !past);
  const minutes = data.activeSeconds ? Math.max(1, Math.round(data.activeSeconds / 60)) : undefined;
  const { offer } = data;
  const full = offer?.to && offer.from && offer.title ? offer as CoachRunOffer & { state: string } : null;
  const change = (send: () => Promise<unknown>): void => work.run(async () => { await send(); await written(entry.at); });
  return (
    <div className="coach-turn">
      <StandingRecord
        icon={CheckIcon} past={past} settled={past || settled}
        actions={past ? undefined : (
          <>
            {goal && !logging && <StandingAct onClick={() => setLogging(true)}>{t("coach.stream.measure.log")}</StandingAct>}
            <StandingAct disabled={work.busy} onClick={() => change(() => api.deleteResult(data.resultId))}>{t("coach.stream.undo")}</StandingAct>
          </>
        )}
      >
        {/* Only marked: the hour of the mark is not the hour of the practice. */}
        <b>{minutes ? t("coach.stream.practice.doneAt", { time: labels.time(entry.at) }) : t("coach.stream.task.done")}</b> {withMinutes(data.title, minutes)}
        {data.outcome === "partial" && !!data.stepsDone && !!data.stepsTotal && `, ${t("coach.stream.practice.steps", { done: data.stepsDone ?? 0, total: data.stepsTotal })}`}
        {data.outcome === "easy" && `, ${t("coach.stream.practice.easier")}`}
        {data.feel && `, ${t(`coach.stream.feel.was.${data.feel}`)}`}
        {data.note && `. ${data.note}`}
      </StandingRecord>
      {goal && logging && (
        <MeasureLog goal={goal} onCancel={() => setLogging(false)} onSave={async (value) => { await api.logMeasure(goal.id, value); setLogging(false); await written(entry.at); }} />
      )}
      {!past && !settled && !data.feel && (
        <>
          <StandingSaid entry={{ id: `${entry.id}:ask`, kind: "them", at: entry.at, text: t("coach.stream.feel.ask") }} />
          <StandingReplies
            disabled={work.busy} answers={FEELS.map((id) => ({ id, label: t(`coach.stream.feel.${id}`) }))}
            onAnswer={({ id }) => change(() => api.updateResult(data.resultId, { feel: id as CoachFeel }))}
          />
        </>
      )}
      {full && offer?.state === "pending" && !past && (
        <>
          <StandingSaid entry={{ id: `${entry.id}:offer`, kind: "them", at: entry.at, text: `${offerReason(full)} ${offerProposal(full)}` }} />
          <StandingReplies
            disabled={work.busy} answers={[{ id: "yes", label: t("coach.stream.yes") }, { id: "no", label: t("coach.stream.no") }]}
            onAnswer={({ id }) => change(async () => {
              setRenewed(false);
              try {
                await api.answerOffer(data.resultId, id === "yes"
                  ? { accept: true, to: full.to, ...(full.stepIndex === undefined ? {} : { stepIndex: full.stepIndex }) } : { accept: false });
              } catch (cause) {
                // The practice changed since this was suggested: nothing was applied, and what fits now is asked instead.
                if ((cause as { status?: number }).status !== 409) throw cause;
                setRenewed(true);
              }
            })}
          />
        </>
      )}
      {full && offer?.state === "accepted" && <StandingRecord icon={BookmarkIcon} past={past}><b>{t("coach.stream.practice.changed")}</b> {offerProposal(full).replace(/\?.*$/, ".")}</StandingRecord>}
      {renewed && !past && <p className="standing-note" role="status">{t("coach.stream.practice.renewed")}</p>}
      {work.failed && <NotDone />}
    </div>
  );
}

function TaskUndo({ entry }: { entry: StandingEntryDto }) {
  const { client, written } = useCoachStream();
  const work = useWork();
  return (
    <>
      <StandingAct disabled={work.busy} onClick={() => work.run(async () => {
        if (!(await client.untick(itemOf(entry), null))) throw new Error("not reopened");
        await written(entry.at);
      })}>{t("coach.stream.undo")}</StandingAct>
      {work.failed && <NotDone />}
    </>
  );
}
const titleOf = (entry: StandingEntryDto): string => (typeof entry.data?.title === "string" ? entry.data.title : entry.text ?? "");

export const Task = ({ entry, past }: StandingEntryProps) => (
  <StandingRecord icon={CheckIcon} past={past} settled actions={past ? undefined : <TaskUndo entry={entry} />}><b>{t("coach.stream.task.done")}</b> {titleOf(entry)}</StandingRecord>
);
export const Tasks = ({ entries, past }: { entries: readonly StandingEntryDto[]; past: boolean }) => (
  <StandingFold title={tn("coach.stream.task.count", entries.length)} quiet>
    {entries.map((entry) => (
      <StandingRecord key={entry.id} icon={CheckIcon} past={past} settled={false} row actions={past ? undefined : <TaskUndo entry={entry} />}>{titleOf(entry)}</StandingRecord>
    ))}
  </StandingFold>
);

const MOODS: Readonly<Record<number, 1 | 2 | 3 | 4>> = { 1: 1, 2: 1, 3: 2, 4: 3, 5: 4 };
export function CheckIn({ entry, past }: StandingEntryProps) {
  const { energy, focus, note, kind } = entry.data as unknown as { energy: number; focus: number; note?: string; kind?: string };
  const words = kind === "mood" ? t(`coach.stream.mood.${MOODS[energy] ?? 2}`) : t("coach.stream.checkin.levels", { energy, focus });
  return <StandingRecord icon={BookmarkIcon} past={past}><b>{t("coach.stream.checkin.name")}</b> {[words, note].filter(Boolean).join(". ")}</StandingRecord>;
}

export function Milestone({ entry, past }: StandingEntryProps) {
  const { goal, pct } = entry.data as unknown as { goal: string; pct?: number };
  return <StandingRecord icon={CheckIcon} past={past}><b>{milestoneText(goal, pct)}</b></StandingRecord>;
}

/** What will change, in lines: nobody accepts a sentence they cannot look into. */
function proposalLines({ type, payload }: CoachProposalDto, timeZone: string): string[] {
  const text = (key: string): string | undefined => (typeof payload[key] === "string" && payload[key].trim() ? payload[key].trim() : undefined);
  const number = (key: string): number | undefined => (typeof payload[key] === "number" ? payload[key] : undefined);
  if (type === "routine") {
    const view = practiceView(payload);
    return [
      [view.cadence, formatClock(view.minuteOfDay), view.minutes && withMinutes("", view.minutes).slice(2)].filter(Boolean).join(", "),
      ...view.steps.map((step) => [step.title, stepAmount(step)].filter(Boolean).join(", ")),
    ].filter(Boolean);
  }
  if (type === "routine-change") return practiceChangeLines(payload);
  if (type === "commitment") return [formatWhen(number("dueAt") ?? number("plannedFor"), timeZone) ?? t("coach.stream.proposal.noDate")];
  return [text(type === "goal" ? "desiredOutcome" : "summary")].filter((line): line is string => !!line);
}

interface ProposalData { proposalId: string; title: string; note?: string; state: CoachProposalDto["status"] | "replaced" }

/** One suggestion, in the stream or among today's open matters. */
export function ProposalOffer({ data, at, past = false, bare = false }: { data: ProposalData; at: number; past?: boolean; bare?: boolean }) {
  const { compose } = useStanding();
  const { api, ui, day, written } = useCoachStream();
  const { Button } = ui;
  const work = useWork();
  const [here, setHere] = useState<ProposalData["state"] | null>(null);
  const [lines, setLines] = useState<readonly string[] | null>(null);
  const state = here ?? data.state;
  const decide = (accept: boolean): void => work.run(async () => {
    const { proposal } = await (accept ? api.acceptProposal(data.proposalId) : api.rejectProposal(data.proposalId));
    setHere(proposal.status);
    await written(at);
  });
  const open = state === "pending" && !past;
  return (
    <StandingOffer
      label={t("coach.stream.proposal.label", { title: data.title })} title={data.title} className="coach-plain"
      {...(bare ? {} : { kicker: t("coach.stream.proposal.name") })} {...(data.note ? { note: data.note } : {})}
      {...(open ? {} : { outcome: t(`coach.stream.proposal.${state === "pending" ? "left" : state}`) })}
      actions={open && (
        <>
          <Button variant="quiet" disabled={work.busy} onClick={() => decide(true)}>{t("coach.stream.proposal.accept")}</Button>
          <Button variant="ghost" disabled={work.busy} onClick={() => decide(false)}>{t("coach.stream.proposal.reject")}</Button>
          <Button variant="ghost" onClick={() => compose({ text: t("coach.stream.proposal.about", { title: data.title }) })}>{t("coach.stream.discuss")}</Button>
        </>
      )}
    >
      {lines && <ul className="coach-changes">{lines.map((line) => <li key={line}>{line}</li>)}</ul>}
      {open && !lines && (
        <div className="standing-acts"><StandingAct onClick={() => work.run(async () => setLines(proposalLines(await api.proposal(data.proposalId), day.timeZone)))}>{t("coach.stream.proposal.details")}</StandingAct></div>
      )}
      {work.failed && <NotDone />}
    </StandingOffer>
  );
}
export const Proposal = ({ entry, past }: StandingEntryProps) => <ProposalOffer data={entry.data as unknown as ProposalData} at={entry.at} past={past} />;

function OneFact({ entry, fact, past, settled, first }: { entry: StandingEntryDto; fact: FactShown; past: boolean; settled: boolean; first: boolean }) {
  const { api, facts, keep, written } = useCoachStream();
  const work = useWork();
  const [editing, setEditing] = useState(false);
  const fate = facts.fates.get(fact.id);
  const was = facts.were.get(fact.id);
  const swap = (next: FactShown): StandingEntryDto => ({
    ...entry, data: { ...entry.data, facts: factsOf(entry).map((one) => (one.id === fact.id ? next : one)) as never, pending: false },
  });
  const forget = (): void => work.run(async () => {
    // Read whole first: the entry has neither its day nor its chat.
    const was = (await api.about.read()).topics.flatMap(({ facts: known }) => known).find(({ id }) => id === fact.id);
    await api.about.forget(fact.id);
    setEditing(false);
    keep(entry, { id: fact.id, how: "forgotten", was });
  });
  const bringBack = (): void => work.run(async () => {
    const { id } = await api.about.restore(was!);
    // The same words may have been said again meanwhile: then that fact stands here.
    keep(id === fact.id ? entry : swap({ ...fact, id }), { id: fact.id, how: null });
  });
  const answer = (id: string): void => work.run(async () => {
    await api.about.answer(fact.id, { keep: id !== "no", ...(id === "always" ? { always: true } : {}) });
    if (id === "no") keep(entry, { id: fact.id, how: "declined" });
    else keep(swap({ ...fact, state: "now" }));
  });
  const failed = work.failed && <NotDone />;
  if (fate) {
    return (
      <>
        <StandingRecord icon={BookmarkIcon} past={past} settled={false} actions={fate === "forgotten" && was && <StandingAct disabled={work.busy} onClick={bringBack}>{t("coach.stream.bringBack")}</StandingAct>}>
          {fate === "forgotten" ? <><b>{t("coach.stream.fact.forgotten")}</b> {t("coach.stream.fact.stays")}</> : t("coach.stream.fact.declined")}
        </StandingRecord>
        {failed}
      </>
    );
  }
  if (fact.state === "asked") {
    return past ? null : (
      <div className="coach-turn">
        <StandingSaid entry={{ id: `${entry.id}:ask`, kind: "them", at: entry.at, text: t("coach.stream.fact.ask") }} />
        <StandingReplies
          disabled={work.busy} onAnswer={({ id }) => answer(id)}
          answers={[{ id: "yes", label: t("coach.stream.yes") }, { id: "always", label: t("coach.stream.fact.always") }, { id: "no", label: t("coach.stream.no") }]}
        />
        {failed}
      </div>
    );
  }
  if (editing) {
    return (
      <StandingEdit
        label={t("coach.stream.fact.label")} value={fact.text} maxLength={240} onCancel={() => setEditing(false)}
        onSave={async (text) => {
          await api.about.edit(fact.id, { text });
          setEditing(false);
          if (facts.entries.has(entry.id)) keep(swap({ ...fact, text }));
          await written(entry.at);
        }}
        actions={<StandingAct disabled={work.busy} onClick={forget}>{t("coach.stream.fact.forget")}</StandingAct>}
      />
    );
  }
  return (
    <>
      <StandingRecord icon={BookmarkIcon} past={past} settled={settled} actions={(
        <>
          <StandingAct onClick={() => setEditing(true)}>{t("coach.stream.edit")}</StandingAct>
          <StandingAct disabled={work.busy} onClick={forget}>{t("coach.stream.fact.forget")}</StandingAct>
        </>
      )}>
        {first && <b>{t("coach.stream.fact.keeps")} </b>}{fact.text}{fact.avoid && `. ${fact.avoid}`}
      </StandingRecord>
      {failed}
    </>
  );
}

export function Fact({ entry, past, settled }: StandingEntryProps) {
  const facts = factsOf(entry);
  if (!facts.length) return <StandingRecord icon={BookmarkIcon} past={past}><b>{t("coach.stream.fact.forgotten")}</b> {t("coach.stream.fact.stays")}</StandingRecord>;
  return facts.map((fact, index) => <OneFact key={fact.id} entry={entry} fact={fact} past={past} settled={settled} first={index === 0} />);
}

export interface MeasureData { goalId: string; goal: string; label: string; unit?: string; value: number; target?: number; series?: Array<[string, number]> }
export const measureOf = (entry: StandingEntryDto): MeasureData => entry.data as unknown as MeasureData;
export const Written = ({ entry, past }: StandingEntryProps) => {
  const { label, value, unit } = measureOf(entry);
  return <StandingRecord icon={CheckIcon} past={past}><b>{t("coach.stream.measure.written")}</b> {label} {amount(value, unit)}</StandingRecord>;
};
