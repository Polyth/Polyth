// The agent's own entries on the shared stream, both sides in bubbles: what it
// reports and asks, checks that found nothing, the person's words that wait
// their turn, and the notices of the page itself.
import { useEffect, useState, type ComponentType } from "react";
import { withoutSessionLinks } from "@polyth/contracts";
import type { ScheduleRunDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { MarkdownDoc, TextWithChats } from "../../../apps/web/src/markdown.tsx";
import {
  ArrowUpIcon, ClockIcon, CloseIcon, EditIcon, Icon, RedoIcon, ThumbsDownIcon, ThumbsUpIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import {
  StandingEdit, StandingIcon, StandingLong, StandingReplies, StandingTurn, StandingUnder, StandingYou, useStanding,
  type StandingAnswer, type StandingEntryProps,
} from "@polyth/standing-chat/widgets";
import { sameNeed, withoutOpenFence } from "../src/agentReport.ts";
import { AGENT_INPUT_LIMIT } from "../src/agentThread.ts";
import { AgentBreak } from "./AgentBreak.tsx";
import { agentName, dropWakeNote, pauseAgent, runAgent } from "./agentActions.ts";
import { agentAttention, endedBadly, failureTitle, runCause } from "./agentFailure.ts";
import { backupOf } from "./agentModel.ts";
import { AgentFiles } from "./AgentFiles.tsx";
import { NeedAnswers, NeedWords, useNeeds } from "./AgentNeeds.tsx";
import { RequestView } from "./AgentRequests.tsx";
import { pinnedHarnessOf } from "./agentSignIn.tsx";
import { LetterView } from "./AgentLetter.tsx";
import { needKey, useAgentPage } from "./agentPage.tsx";
import { formatWake } from "./agentTime.ts";
import { isToday, timeOf } from "./agentDates.ts";

const plainWords = (text: string): string =>
  withoutSessionLinks(text).replace(/^#+\s*/, "").replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();

/** Words as the page shows them: a report kept before reports were cut whole
 *  may end inside a code block, so it ends where its last whole part does. */
function shownSummary(summary: string | undefined): string {
  const text = summary?.trim() ?? "";
  const whole = withoutOpenFence(text);
  return whole === text ? text : whole ? `${whole}\n\n…` : "";
}

/** More than about a screen of a phone. */
const isLong = (text: string): boolean => text.length > 1_600 || text.split("\n").length > 32;

/** What a run says: its headline as a first sentence, unless its words begin with it or a request repeats it. */
function wordsOf(run: ScheduleRunDto, failed: boolean): { title: string; body: string } {
  const body = shownSummary(run.summary);
  if (failed) {
    // How far it came is worth a sentence; the rest is in the details.
    const reached = plainWords(body.split("\n").find((line) => line.trim()) ?? "");
    const title = run.stopped ? "" : run.headline?.trim() || failureTitle(run);
    return { title, body: reached === plainWords(title) ? "" : reached };
  }
  const title = (run.closing && run.status === "ok" ? tr("agents.closingRun") : run.headline ?? "").trim();
  if (!title) return { title: "", body: body || tr("agents.runOk") };
  const said = plainWords(title).replace(/…$/, "");
  const first = plainWords(body.split("\n")[0] ?? "");
  const repeated = !!said && (first === said || (title.endsWith("…") && first.startsWith(said)));
  if (repeated) return { title, body: body.split("\n").slice(1).join("\n").trim() };
  return { title: run.needs?.some((need) => sameNeed(need.text, title)) ? "" : title, body };
}

function ReportEntry({ entry }: StandingEntryProps) {
  const page = useAgentPage();
  const { agent } = page;
  const { labels, hint } = useStanding();
  const run = entry.data as unknown as ScheduleRunDto;
  const needs = useNeeds(run);
  const failed = endedBadly(run) || entry.kind === "failed";
  const { title, body } = wordsOf(run, failed);
  const last = page.last === run.runId;
  const feedback = page.feedbackOf(run);
  const askOpen = !failed && page.ask === run.runId;
  // While the question is open, the composer asks for the same answer in words.
  useEffect(() => {
    if (!askOpen) return;
    hint(tr("agents.feedbackHint"));
    return () => hint(null);
  }, [askOpen, hint]);

  const cause = runCause(run);
  const retries = failed && last && cause !== "person" && cause !== "route" && cause !== "approval" && !agent.tripped && !page.live.running;
  const goesOn = retries && agent.enabled && !agent.manualOnly && typeof agent.nextRunAt === "number"
    ? isToday(agent.nextRunAt)
      ? tr("agents.fail.continuesAtValue", { time: timeOf(agent.nextRunAt) })
      : tr("agents.fail.continueAtValue", { when: formatWake(agent.nextRunAt) })
    : "";
  const headline = title || plainWords(body).slice(0, 120);
  const label = `${agentName(agent)}, ${labels.time(entry.at)}: ${headline || tr("agents.stoppedByYou")}`;
  const only = needs.length === 1 && !failed ? needs[0]! : null;
  const text = [title, body, ...needs.map((need) => [need.text, need.detail].filter(Boolean).join("\n"))].filter(Boolean).join("\n\n");
  const nothingSaid = !title && !body && !needs.length;
  if (failed && run.stopped && nothingSaid) return <p className="standing-service">{tr("agents.stoppedAtValue", { time: labels.time(entry.at) })}</p>;

  // Why it did not work, word for word, is in its details.
  const signs = failed ? (
    retries && <StandingIcon icon={RedoIcon} label={tr("agents.fail.tryNow")} onClick={() => void runAgent(agent)} />
  ) : (
    <>
      <StandingIcon icon={ThumbsUpIcon} label={tr("agents.useful")} aria-pressed={feedback?.verdict === "up"} onClick={() => page.thumb(run, "up", entry.at)} />
      <StandingIcon icon={ThumbsDownIcon} label={tr("agents.notUseful")} aria-pressed={feedback?.verdict === "down"} onClick={() => page.thumb(run, "down", entry.at)} />
    </>
  );
  const turn = { entry, label, signs, always: last };
  return (
    <div className="standing-exchange" data-run={run.runId}>
      {(!nothingSaid || !!only) && (
        <StandingTurn {...turn} text={text} className="standing-report" {...(failed && run.stopped ? { note: tr("agents.stoppedByYou") } : goesOn ? { note: goesOn } : {})}>
          {title && <p className="standing-headline" dir="auto"><TextWithChats text={title} /></p>}
          {body && (
            <StandingLong long={isLong(body)}>
              <div className="bubble" dir="auto">
                <MarkdownDoc text={body} keyBase={`agent-${run.runId}`} resourceContext={{ projectId: agent.projectId, sessionId: run.sessionId ?? null }} conversation />
              </div>
            </StandingLong>
          )}
          {!failed && <AgentFiles run={run} />}
          {only && <NeedWords need={only} id={needKey({ runId: run.runId, index: 0 })} />}
        </StandingTurn>
      )}
      {only ? <NeedAnswers entry={entry} run={run} need={only} index={0} /> : needs.map((need, index) => (
        <div key={index} className="standing-exchange">
          <StandingTurn entry={entry} text={need.text} label={need.text}><NeedWords need={need} id={needKey({ runId: run.runId, index })} /></StandingTurn>
          <NeedAnswers entry={entry} run={run} need={need} index={index} />
        </div>
      ))}
      {askOpen && (
        <>
          <div className="standing-turn"><div className="msg assistant standing-balloon"><p>{tr("agents.need.adviceTitle")}</p></div></div>
          <StandingReplies
            answers={[
              { id: "shorter", label: tr("agents.need.adviceShorter") },
              { id: "news", label: tr("agents.need.adviceNewsOnly") },
              { id: "rarer", label: tr("agents.need.adviceRarer") },
              { id: "nothing", label: tr("agents.need.adviceNothing"), skip: true },
            ]}
            onAnswer={(answer: StandingAnswer) => {
              page.setAsk(null);
              void page.rate(run.runId, "down", answer.skip ? undefined : answer.label, entry.at);
            }}
          />
        </>
      )}
      {feedback?.verdict === "down" && feedback.note && !askOpen && (
        <>
          <StandingYou entry={{ id: `${entry.id}:advice`, kind: "you", at: feedback.at, text: feedback.note }} />
          <StandingUnder><span>{tr("agents.feedbackAcknowledge")}</span></StandingUnder>
        </>
      )}
    </div>
  );
}

// ---- checks that found nothing: one pale line, and only when asked for ---------

function QuietView({ entry }: StandingEntryProps) {
  const { labels } = useStanding();
  return <p className="standing-service">{tr("agents.quietLineOneValue", { time: labels.time((entry.data as { startedAt?: number } | undefined)?.startedAt ?? entry.at) })}</p>;
}

const QuietChecks = ({ entries }: { entries: readonly unknown[] }) => (
  <p className="standing-service">{tr("agents.quietLineValue", { count: entries.length })}</p>
);

// ---- the person's words ----------------------------------------------------------

export interface QueuedData { queued: true; id?: string; last: boolean; held: boolean; pressed: boolean }

function YouView({ entry }: StandingEntryProps) {
  const page = useAgentPage();
  const { say } = useStanding();
  const data = entry.data as Partial<QueuedData> | undefined;
  const [told, setTold] = useState(false);
  if (!data?.queued) return <StandingYou entry={entry} />;
  const { id, last, held } = data;
  if (id && page.editing === id) {
    return (
      <div className="standing-waits">
        <StandingEdit
          signs label={tr("agents.queue.edit")} value={entry.text ?? ""} maxLength={AGENT_INPUT_LIMIT}
          onCancel={() => page.setEditing(null)}
          onSave={async (text) => {
            // Read meanwhile: it cannot be changed any more, so it goes as the next one.
            if (await page.changeQueued(id, text) === "read") say(text);
            page.setEditing(null);
          }}
        />
      </div>
    );
  }
  const signs = id && (
    <>
      {!data.pressed && <StandingIcon icon={EditIcon} label={tr("agents.queue.edit")} onClick={() => page.setEditing(id)} />}
      <StandingIcon icon={CloseIcon} label={tr("common.cancel")} onClick={() => void page.changeQueued(id, null)} />
    </>
  );
  return (
    <div className="standing-waits" onClick={() => setTold(!told)}>
      <StandingYou entry={entry} under={last || told ? (
        <StandingUnder side="you" live={last}>
          {last && <span>{!held && <Icon icon={ClockIcon} size="sm" />}{tr(held ? "standing.unsent" : "agents.queue.after")}</span>}
          {last && <StandingIcon icon={ArrowUpIcon} label={tr("agents.queue.now")} onClick={() => void page.sendQueued()} />}
          {signs}
        </StandingUnder>
      ) : null} />
    </div>
  );
}

/** Words kept for the next wake: the person's own, or what the agent set aside for itself. */
function NoteView({ entry }: StandingEntryProps) {
  const { agent } = useAgentPage();
  const data = entry.data as { noteId?: string; text?: string; by?: string };
  const when = typeof agent.nextRunAt === "number"
    ? isToday(agent.nextRunAt) ? tr("agents.noteReadAtTodayValue", { time: timeOf(agent.nextRunAt) }) : tr("agents.noteReadAtValue", { when: formatWake(agent.nextRunAt) })
    : tr("agents.noteReadLater");
  const text = data.text ?? entry.text ?? "";
  const drop = data.noteId && <StandingIcon icon={CloseIcon} label={tr("agents.noteDrop")} onClick={() => void dropWakeNote(agent, data.noteId!)} />;
  if (data.by === "agent") return <p className="standing-service"><Icon icon={ClockIcon} size="sm" /><span>{when}: <TextWithChats text={text} /></span>{drop}</p>;
  return (
    <div className="standing-waits">
      <StandingYou entry={{ ...entry, text }} under={<StandingUnder side="you"><span><Icon icon={ClockIcon} size="sm" />{when}</span>{drop}</StandingUnder>} />
    </div>
  );
}

// ---- what the page itself has to say ----------------------------------------------

/** Why it does not wake, or could not work: said as its own words, with the one thing to do about it. */
function NoticeView({ entry }: StandingEntryProps) {
  const { agent, host, openSession, main, live, last } = useAgentPage();
  const [busy, setBusy] = useState(false);
  const { key, runId } = entry.data as { key: string; runId?: string };
  const item = agentAttention(agent).find((one) => one.key === key);
  if (!item || item.kind === "need") return null;
  let title: string;
  let detail: string;
  let answers: StandingAnswer[] = [];
  const accent = main === key;
  const harness = item.kind === "route" ? (item.run.light && !item.run.backup ? agent.beatModel?.harnessId : agent.fallbackModels?.[backupOf(item.run, agent) - 1]?.harnessId) ?? pinnedHarnessOf(agent) : undefined;
  if (item.kind === "stopped") {
    const budget = item.reason === "budget";
    title = budget ? tr("agents.trippedBudget") : tr("agents.attention.stoppedTitleValue", { count: item.count });
    detail = budget ? `${item.detail ?? ""} ${tr("agents.attention.budgetDetail")}`.trim() : tr("agents.attention.stoppedDetail");
    if (!budget) answers = [{ id: "resume", label: tr("agents.resume"), main: accent }];
  } else if (item.kind === "route") {
    title = tr("agents.attention.routeTitle");
    detail = item.detail;
    if (host && harness) answers = [{ id: "harness", label: tr("agents.signIn.settings"), main: accent }];
  } else {
    title = tr("agents.attention.approvalMissed");
    detail = "";
    answers = [{ id: "again", label: tr("agents.attention.runAgain"), main: accent }, ...(item.run.sessionId ? [{ id: "open", label: tr("agents.openSession"), skip: true }] : [])];
  }
  const act = (id: string): void => {
    if (id === "harness") { host?.navigation.openSettingsPage("harnesses", { itemId: harness! }); return; }
    if (id === "open" && item.kind === "approval") { openSession(item.run.sessionId!); return; }
    setBusy(true);
    void (id === "resume" ? pauseAgent(agent, false) : runAgent(agent)).finally(() => setBusy(false));
  };
  return (
    <div className="standing-exchange">
      <StandingTurn entry={entry} text={[title, detail].filter(Boolean).join("\n")} label={title} always={!!runId && runId === last && !live.running}>
        <p className={detail ? "standing-headline" : undefined}>{title}</p>
        {detail && <p dir="auto">{detail}</p>}
      </StandingTurn>
      <StandingReplies own={false} disabled={busy} answers={answers} onAnswer={({ id }) => act(id)} />
    </div>
  );
}

/** A repository version nobody has looked at yet: nothing runs before somebody does. */
function ReviewView({ entry }: StandingEntryProps) {
  const { review } = useAgentPage();
  return (
    <div className="standing-exchange">
      <StandingTurn entry={entry} text={tr("agents.reviewNote")} label={tr("agents.reviewNeeded")}><p>{tr("agents.reviewNote")}</p></StandingTurn>
      <StandingReplies
        own={false}
        answers={[
          { id: "trust-current", label: tr("agents.trustVersion"), main: true },
          { id: "run-once", label: tr("agents.runVersionOnce") },
          { id: "reject", label: tr("agents.keepBlocked"), skip: true },
        ]}
        onAnswer={({ id }) => review(id as "trust-current" | "run-once" | "reject")}
      />
    </div>
  );
}

function PausedView(_: StandingEntryProps) {
  const { live, agent, main } = useAgentPage();
  const draft = live.phase === "draft";
  const [busy, setBusy] = useState(false);
  return (
    <div className="standing-exchange">
      <p className="standing-service">{tr(draft ? "agents.draftNotice" : "agents.pausedNotice")}</p>
      <StandingReplies
        own={false} disabled={busy} answers={[{ id: "on", label: tr(draft ? "scheduleview.activate" : "agents.resumeChecks"), main: main === "paused" }]}
        onAnswer={() => { setBusy(true); void pauseAgent(agent, false).finally(() => setBusy(false)); }}
      />
    </div>
  );
}

/** An entry that begins a new stretch of the talk has the divider above it. */
function divided(View: ComponentType<StandingEntryProps>) {
  return function Divided(props: StandingEntryProps) {
    const { agent, breakBefore } = useAgentPage();
    const at = breakBefore(props.entry.id);
    return <>{at && <AgentBreak agentId={agent.id} at={at} />}<View {...props} /></>;
  };
}
const Report = divided(ReportEntry);

const quiet = { view: QuietView, gathered: QuietChecks, stands: "part" as const, ownTime: true, gathers: true, quiet: true };
const kinds = {
  you: { view: divided(YouView) },
  report: { view: Report, name: tr("agents.reportLabel"), stands: "turn" as const, ownTime: true },
  failed: { view: Report, name: tr("agents.failedLabel"), stands: "turn" as const, ownTime: true },
  request: { view: divided(RequestView), stands: "turn" as const, ownTime: true },
  letter: { view: divided(LetterView), name: tr("agents.letter.name"), stands: "turn" as const, ownTime: true },
  review: { view: divided(ReviewView), stands: "turn" as const, ownTime: true },
  notice: { view: divided(NoticeView), stands: "turn" as const, ownTime: true },
  note: { view: divided(NoteView), name: tr("agents.noteName"), stands: "part" as const },
  paused: { view: divided(PausedView), stands: "turn" as const, ownTime: true },
};

/** Checks without news stand in the talk only for whoever asked to see them. */
export const agentKinds = (checks: boolean) => (checks ? { ...kinds, quiet: { ...quiet, name: tr("agents.quietChecksName") } } : kinds);
