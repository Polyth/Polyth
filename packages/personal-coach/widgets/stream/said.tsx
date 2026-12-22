// The coach's words: what the model says, what is said in set words with ready
// answers, and what it writes first at its own hours.
import type { StandingEntryDto } from "@polyth/contracts/standing";
import {
  StandingRecord, StandingReplies, StandingSaid, StandingYou, StandingMishap, StandingAct, StandingEdit, useStanding,
  type StandingAnswer, type StandingEntryProps,
} from "@polyth/standing-chat/widgets";
import { useState } from "react";
import { BellIcon } from "../pieceIcons.ts";
import type { CoachLineData } from "../talkApi.ts";
import { t } from "../strings.ts";
import { waitsText } from "../path/waits.ts";
import { useWork } from "./act.ts";
import { useCoachStream } from "./context.ts";
import { EMERGENCY_NUMBER } from "../../src/emergency.ts";
import { allowsEasier } from "../../src/holds.ts";
import { leadOf } from "./wording.ts";

/** The person's answer where they pressed it, as if they had said it. */
export const Answer = ({ entry, text, at }: { entry: StandingEntryDto; text: string; at?: number }) => (
  <StandingYou entry={{ id: `${entry.id}:answer`, kind: "you", at: at ?? entry.at, text }} />
);
export const Reply = ({ entry, text }: { entry: StandingEntryDto; text: string }) => (
  <StandingSaid entry={{ id: `${entry.id}:reply`, kind: "them", at: entry.at, text }} />
);
export const NotDone = ({ onAgain }: { onAgain?: () => void }) => (
  <StandingMishap {...(onAgain ? { actions: <StandingAct onClick={onAgain}>{t("coach.stream.again")}</StandingAct> } : {})}>{t("coach.stream.notDone")}</StandingMishap>
);

/**
 * The words that send for help, and the call right under them. They have no menu of their own:
 * after the words nothing comes before the call, for the keyboard and a screen reader too.
 * `tel:` only opens the dialler; the person makes the call.
 */
function Emergency({ entry, past }: { entry: StandingEntryDto; past: boolean }) {
  const { labels } = useStanding();
  const { day } = useCoachStream();
  // Midnight takes nothing away: the call stands while a doctor's word is waited for.
  const calls = !past || !!day.home?.held?.some(({ doctor }) => doctor);
  return (
    <div className="msg assistant standing-said coach-emergency" role="article" aria-label={`${t("coach.view.name")}, ${labels.time(entry.at)}`}>
      <div className="bubble" dir="auto">
        <p>{(entry.text ?? "").split("**").map((part, at) => (at % 2 ? <strong key={at}>{part}</strong> : part))}</p>
      </div>
      {calls && <a className="ui-btn ui-btn--primary ui-btn--lg coach-call-now" href={`tel:${EMERGENCY_NUMBER}`}><span className="ui-btn-label">{t("coach.stream.callNow", { number: EMERGENCY_NUMBER })}</span></a>}
    </div>
  );
}

/** `them`: a line said in set words keeps its ready answers under it while it is open. */
export function Said({ entry, past, opens, writing }: StandingEntryProps) {
  const { say } = useStanding();
  const { api, written } = useCoachStream();
  const line = entry.data as CoachLineData | undefined;
  if (line?.step === "hurts-urgent") return <Emergency entry={entry} past={past} />;
  if (!line?.line) return <StandingSaid entry={entry} writing={writing} />;
  const { lead, rest } = opens ? leadOf(entry.text ?? "") : { lead: "", rest: entry.text ?? "" };
  const answer = ({ id, label }: StandingAnswer): void => say(label, {
    deliver: async (clientId) => {
      await api.talk.answer({ line: line.line, reply: id, clientId });
      // It may have closed a practice for the day.
      await written();
    },
  });
  return (
    <div className="coach-turn">
      {lead ? <StandingSaid entry={{ ...entry, text: rest }} lead={lead} /> : <StandingSaid entry={entry} writing={writing} />}
      {!past && !!line.replies?.length && <StandingReplies answers={line.replies} onAnswer={answer} />}
    </div>
  );
}

interface MomentData {
  outreachId: string;
  moment: "morning" | "evening" | "weekly" | "after-skip" | "easy-later" | "silence";
  title?: string;
  body: string;
  actions: Array<{ id: string; label?: string; intent?: string }>;
  action?: string;
  actedAt?: number;
  outcome?: string;
  expiresAt?: number;
  itemId?: string;
}

/** What the coach wrote first: a greeting, the day's end, a reminder that arrives. */
export function Moment({ entry, past, settled }: StandingEntryProps) {
  const { api, day, openIntent, written } = useCoachStream();
  const { labels } = useStanding();
  const data = entry.data as unknown as MomentData;
  const work = useWork();
  /** Pressed here, before the page has read it back. */
  const [here, setHere] = useState<{ id: string; outcome: string } | null>(null);
  const arriving = data.moment === "after-skip" || data.moment === "easy-later";
  const chosen = here?.id ?? data.action;
  const outcome = here?.outcome || data.outcome || "";
  const expired = data.expiresAt !== undefined && data.expiresAt <= day.now;
  // Once the person has spoken, a greeting's question has had its answer.
  // The practice it calls to rests until a doctor's word, or for today: it calls no more.
  const rests = day.home?.held?.find(({ id }) => id === data.itemId);
  const quiet = !!rests && !allowsEasier(rests);
  const open = !past && !chosen && !expired && !quiet && !(settled && (data.moment === "morning" || data.moment === "silence"));
  const labelOf = (action: MomentData["actions"][number]): string =>
    (arriving && action.id === "start" ? t("coach.stream.going")
      : action.id === "skip" ? t("coach.stream.notToday")
        : action.label ?? t("coach.stream.open"));
  const press = (id: string): void => work.run(async () => {
    const result = await api.outreachAction(data.outreachId, id);
    if (result.open?.intent) openIntent(result.open.intent);
    // Looking at it answers nothing: it can be opened again.
    if (id !== "open") setHere({ id, outcome: result.message ?? "" });
    await written(entry.at);
  });
  // «No» alone answers nothing: with nothing left to move, the evening just says its words.
  const asks = data.actions.some((action) => action.id !== "dismiss");
  const replies = open && asks && (
    <StandingReplies answers={data.actions.map((action) => ({ id: action.id, label: labelOf(action) }))} onAnswer={({ id }) => press(id)} disabled={work.busy} />
  );
  const failed = work.failed && <NotDone />;

  if (arriving) {
    if (!open) return <StandingRecord icon={BellIcon} past={past}><b>{data.title}.</b> {outcome || (quiet && !past && !expired ? waitsText(rests, day.today, labels.date) : "")}</StandingRecord>;
    return (
      <section className="coach-call" aria-label={t("coach.stream.reminder")}>
        <p className="standing-big">{data.title}</p>
        <p className="standing-note">{data.body}</p>
        {replies}
        {failed}
      </section>
    );
  }
  // A greeting is one breath: its question belongs to it.
  const whole = [data.title, data.body].filter(Boolean).join(". ");
  const { lead, rest } = data.moment === "morning" && whole.length <= 80 ? { lead: whole, rest: "" }
    : data.title ? { lead: `${data.title}.`, rest: data.body } : leadOf(data.body);
  const answered = chosen && data.actions.find((action) => action.id === chosen);
  return (
    <div className="coach-turn">
      <StandingSaid entry={{ ...entry, text: rest }} lead={lead} />
      {replies}
      {failed}
      {answered && <Answer entry={entry} text={labelOf(answered)} {...(data.actedAt ? { at: data.actedAt } : {})} />}
      {chosen && outcome && <Reply entry={entry} text={outcome} />}
      {data.moment === "evening" && !past && <DayLine />}
    </div>
  );
}

/** The person's own line about the day, written where the day is summed up. */
function DayLine() {
  const { api, client, day } = useCoachStream();
  const [open, setOpen] = useState(false);
  const [kept, setKept] = useState<string | null>(null);
  const saved = kept ?? day.home?.today.reflection?.text ?? "";
  if (!api.saveDayLine) return null;
  if (open) {
    return (
      <StandingEdit
        label={t("coach.stream.dayLine")} value={saved} maxLength={280} placeholder={t("coach.stream.dayLineHint")} onCancel={() => setOpen(false)}
        onSave={async (text) => {
          const line = await api.saveDayLine!(text);
          setKept(line.text);
          setOpen(false);
          void client.refresh();
        }}
      />
    );
  }
  return (
    <div className="coach-dayline">
      {saved && <p className="standing-note">{saved}</p>}
      <StandingAct onClick={() => setOpen(true)}>{t(saved ? "coach.stream.edit" : "coach.stream.dayLineAdd")}</StandingAct>
    </div>
  );
}

interface AskData { askId: string; question: string; answers: string[]; state: "open" | "answered" | "passed" | "never" }

/** A question about the person. Their own words answer it as well (`CoachPage` closes it when they are sent). */
export function Ask({ entry, past }: StandingEntryProps) {
  const { say } = useStanding();
  const { api, written } = useCoachStream();
  const data = entry.data as unknown as AskData;
  const work = useWork();
  const [closed, setClosed] = useState(false);
  const open = !past && !closed && data.state === "open";
  const answer = ({ id, label }: StandingAnswer): void => {
    if (id !== "never") { setClosed(true); say(label); return; }
    work.run(async () => {
      await api.about.closeAsk(data.askId, "never");
      setClosed(true);
      await written(entry.at);
    });
  };
  return (
    <div className="coach-turn">
      <StandingSaid entry={entry} />
      {open && (
        <StandingReplies
          disabled={work.busy} onAnswer={answer}
          answers={[...data.answers.map((label, index) => ({ id: String(index), label })), { id: "never", label: t("coach.stream.ask.never"), skip: true }]}
        />
      )}
      {work.failed && <NotDone />}
      {data.state === "never" && <Reply entry={entry} text={t("coach.stream.ask.closed")} />}
    </div>
  );
}
