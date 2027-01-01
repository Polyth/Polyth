// What waits for the person, as cards to go through with a swipe: a request a
// run stands still for, what stopped the newest run, and what the reports
// asked. An answer goes out the way it does in the conversation; the card says
// it was given, and the next one that waits comes by itself.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { withoutSessionLinks } from "@polyth/contracts";
import { useNow, useStanding } from "@polyth/standing-chat/widgets";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { TextWithChats } from "../../../apps/web/src/markdown.tsx";
import { Button, buttonClassName, CheckIcon, ChevronRightIcon, Icon, IconButton, SendIcon, SettingsChange, UndoIcon } from "../../../apps/web/src/components/ui/index.ts";
import type { OpenNeed } from "../src/agentReport.ts";
import { AgentCards, type CardControls } from "./AgentCards.tsx";
import { answerProposal } from "./agentActions.ts";
import { agentAttention } from "./agentFailure.ts";
import { NeedLanded, NeedLinks, needTitle } from "./AgentNeeds.tsx";
import { useNotice } from "./agentNotice.ts";
import { settledWords } from "./needSettled.ts";
import { needKey, useAgentPage } from "./agentPage.tsx";
import { factLines, requestNote, requestTitle, useRequest } from "./AgentRequests.tsx";
import { dayLabel, isToday, timeOf, whenOf } from "./agentDates.ts";
import { changeWords } from "./agentProposals.ts";
import { asksOf, keepDeck, nextAsk, sameAsk, type Ask } from "./agentTasks.ts";
import { useGoing, useNeedWays } from "./needWays.ts";
import { TaskWords } from "./TaskWords.tsx";

/** Long enough to see what was answered. */
const BEAT_MS = 700;
const OWN_LIMIT = 2_000;

/** What waits for the person now, most urgent first. */
export function useAsks(): readonly Ask[] {
  const { agent, live, needs, answered } = useAgentPage();
  return useMemo(() => asksOf({ live, attention: agentAttention(agent), needs, answered, ...(agent.proposals ? { proposals: agent.proposals } : {}) }), [agent, live, needs, answered]);
}

const titleOf = (ask: Ask): string => (ask.kind === "need" ? withoutSessionLinks(needTitle(ask.need))
  : ask.kind === "request" ? ask.waits.request.title
    : ask.kind === "proposal" ? changeWords(ask.proposal.change).title : tr(ask.notice.kind === "route" ? "agents.attention.routeTitle" : "agents.attention.approvalMissed"));

function RequestTitle({ ask }: { ask: Extract<Ask, { kind: "request" }> }) {
  const shown = useRequest(ask.waits.request.requestId, ask.waits);
  return <>{shown?.quick?.prompt ?? (shown && shown.answers.length ? requestTitle(shown) : titleOf(ask))}</>;
}

/** What it asks, in one line of plain words. */
export const AskTitle = ({ ask }: { ask: Ask }) => (ask.kind === "request" ? <RequestTitle ask={ask} /> : <>{titleOf(ask)}</>);

// ---- one card -----------------------------------------------------------------

/** What the card needs of the row it stands in. */
interface Told {
  controls: CardControls;
  /** Still waits for the person. */
  waits: boolean;
  /** An answer has just been given here. */
  /** `stays`: the last of the cards waits to be put away. */
  onAnswered(stays?: boolean): void;
  /** The person is not done with this card after all. */
  onStay(): void;
  onRun(runId: string): void;
  onTalk(): void;
}

function Said({ kind, count, title, why, children, from }: {
  /** What is wanted, in a word or two. */
  kind: string;
  count: string | null;
  title: ReactNode;
  why?: ReactNode;
  children?: ReactNode;
  /** The report it comes from, with the way there; `words` names another place. */
  from?: { at: number; words?: string; onOpen(): void };
}) {
  return (
    <div className="agent-card-said">
      <p className="agent-card-kicker">{kind}{count && <span>{count}</span>}</p>
      <h2 dir="auto">{title}</h2>
      {why && <p className="agent-card-why" dir="auto">{why}</p>}
      {children}
      {from && (
        <button type="button" className="agent-card-from" onClick={from.onOpen}>
          {from.words ?? (isToday(from.at) ? tr("agents.tasks.fromReportAtValue", { time: timeOf(from.at) }) : tr("agents.tasks.fromReportValue", { when: whenOf(from.at) }))}
          <Icon icon={ChevronRightIcon} size="sm" />
        </button>
      )}
    </div>
  );
}

function Given({ words, onUndo }: { words: string; onUndo?: (() => void) | undefined }) {
  return (
    <p className="agent-card-given" role="status">
      <Icon icon={CheckIcon} size="md" /><span dir="auto">{words}</span>
      {onUndo && <IconButton icon={UndoIcon} size="lg" label={tr("agents.need.undo")} onClick={onUndo} />}
    </p>
  );
}

const Mishap = () => <p className="agent-card-mishap" role="status">{tr("standing.notSent")}</p>;

/** What they do themselves: the ways to do it, and under them the word that it is done. */
function TodoAnswers({ need, told, onDone }: { need: OpenNeed; told: Told; onDone(): void }) {
  const { ways, reading, landed } = useNeedWays(need);
  const [going, go] = useGoing();
  return (
    <>
      {landed && <NeedLanded branch={landed} />}
      {reading && <span className="agent-card-blank" aria-hidden="true" />}
      {ways.length > 0 && (
        <div className="agent-card-pair">
          {ways.map((way) => (way.href ? (
            <a key={way.id} className={buttonClassName({ variant: way.main ? "primary" : "quiet", size: "lg" })} href={way.href} target="_blank" rel="noopener noreferrer">
              {way.icon && <Icon icon={way.icon} size="md" />}<span className="ui-btn-label">{way.label}</span>
            </a>
          ) : (
            <Button
              key={way.id} variant={way.main ? "primary" : "quiet"} size="lg" {...(way.icon ? { iconStart: way.icon } : {})} busy={going === way.id} disabled={going !== null}
              onClick={() => { if (way.leads) told.controls.goOn(() => go(way)); else go(way); }}
            >{way.label}</Button>
          )))}
        </div>
      )}
      <Button variant={landed ? "primary" : reading || ways.length ? "ghost" : "quiet"} size="lg" iconStart={CheckIcon} disabled={going !== null} onClick={onDone}>{tr("agents.need.done")}</Button>
    </>
  );
}

function NeedCard({ need, count, told }: { need: OpenNeed; count: string | null; told: Told }) {
  const page = useAgentPage();
  const { say, stream } = useStanding();
  const run = page.agent.history?.find(({ runId }) => runId === need.runId);
  const [given, setGiven] = useState<{ kind: "yes" | "no" | "said" | "done"; words: string } | null>(null);
  /** The words are said and have not gone out yet: there may be no network. */
  const [going, setGoing] = useState(false);
  const [own, setOwn] = useState("");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const words = page.answering.get(needKey(need));
  const failed = useSyncExternalStore(stream.subscribe, () => !!words && stream.getState().outgoing.some(({ id, state }) => id === words && state === "failed"));
  const answer = (kind: "yes" | "no" | "said" | "done", said: string): void => {
    if (!said) return;
    setGiven({ kind, words: said });
    told.onAnswered();
    if (kind === "done") { void page.finishNeed(need); return; }
    // Said again, it is not said twice.
    if (words && failed) stream.drop(words);
    setGoing(true);
    say(said, { deliver: (id) => { setGoing(false); return page.answerNeed(need, kind, said, id); } });
  };
  const done = run?.needs?.[need.index]?.done;
  const options = need.options ?? [];
  const kind = given?.kind ?? done?.answer ?? "done";
  /** Nobody pressed anything here: the agent closed it, or is reading what the person wrote to it. */
  const elsewhere = given ? null : done ? settledWords({ ...need, done }) : tr("agents.thinking");
  return (
    <>
      <Said
        kind={tr(need.kind === "decision" ? "agents.need.needsOk" : need.kind === "question" ? "agents.requestQuestion" : "agents.tasks.needsDoing")} count={count}
        title={<TextWithChats text={needTitle(need)} />} why={need.detail && <TextWithChats text={need.detail} />}
        from={{ at: run?.finishedAt ?? run?.startedAt ?? need.since, onOpen: () => { told.controls.leave(); told.onRun(need.runId); } }}
      >
        {need.change && <SettingsChange card={need.change.card} />}
        <NeedLinks need={need} pressed={!need.kind && !going && told.waits} />
      </Said>
      {going || !told.waits ? (
        <Given
          words={given?.words ?? elsewhere ?? tr(kind === "yes" ? "agents.need.approve" : "agents.need.done")}
          // The agent acts on a yes and on an answer; a no, what the person did and what the agent closed can be taken back.
          onUndo={!going && (given || done) && (kind === "no" || done?.by === "agent" || (kind === "done" && !need.kind)) ? () => { told.onStay(); setGiven(null); void page.reopenNeed(need); } : undefined}
        />
      ) : (
        <div className="agent-card-answers">
          {failed && <Mishap />}
          {need.kind === "decision" && (
            <div className="agent-card-pair">
              <Button variant="primary" size="lg" onClick={() => answer("yes", tr("agents.need.approve"))}>{tr("agents.need.approve")}</Button>
              <Button size="lg" onClick={() => answer("no", tr("agents.need.decline"))}>{tr("agents.need.decline")}</Button>
            </div>
          )}
          {need.kind === "question" && options.map((option) => (
            <Button
              key={option} size="lg" className="agent-card-option" {...(need.many ? { "aria-pressed": chosen.has(option), ...(chosen.has(option) ? { iconStart: CheckIcon } : {}) } : {})}
              onClick={() => { if (need.many) setChosen((now) => { const next = new Set(now); if (!next.delete(option)) next.add(option); return next; }); else answer("said", option); }}
            >{option}</Button>
          ))}
          {chosen.size > 0 && (
            <Button variant="primary" size="lg" onClick={() => answer("said", options.filter((option) => chosen.has(option)).join(", "))}>{tr("agents.need.sendValue", { count: chosen.size })}</Button>
          )}
          {!need.kind && <TodoAnswers need={need} told={told} onDone={() => answer("done", tr("agents.need.done"))} />}
          <form className="agent-card-own" onSubmit={(event) => { event.preventDefault(); answer("said", own.trim()); }}>
            <TaskWords text={own} label={tr("agents.tasks.ownAnswer")} limit={OWN_LIMIT} send onText={setOwn} onSend={() => answer("said", own.trim())} />
            {own.trim() && <IconButton icon={SendIcon} type="submit" size="md" label={tr("conversation.send")} />}
          </form>
        </div>
      )}
    </>
  );
}

function RequestCard({ ask, count, told }: { ask: Extract<Ask, { kind: "request" }>; count: string | null; told: Told }) {
  const { agent } = useAgentPage();
  const now = useNow(true);
  const { request } = ask.waits;
  const shown = useRequest(request.requestId, ask.waits);
  const press = shown?.answers.length ? shown.words : undefined;
  const facts = press && factLines(press);
  return (
    <>
      <Said
        kind={tr(request.kind === "question" ? "agents.requestQuestion" : request.kind === "permission" ? "agents.need.needsOk" : "agents.tasks.needsDoing")} count={count}
        title={<RequestTitle ask={ask} />} why={press?.risky && tr("standing.matter.risky")}
      >
        {shown?.change ? <SettingsChange card={shown.change} /> : facts && <pre className="agent-card-facts" dir="ltr">{facts}</pre>}
        {told.waits && <p className="agent-card-note">{requestNote(agent, request, now || Date.now())}</p>}
      </Said>
      {!told.waits ? <Given words={shown?.answered ?? tr("agents.need.done")} /> : (
        <div className="agent-card-answers" aria-busy={shown?.reading || undefined}>
          {shown?.failed && <Mishap />}
          {shown?.answers.map((answer) => (
            <Button key={answer.id} size="lg" className="agent-card-option" variant={answer.id === "once" ? "primary" : "quiet"} onClick={() => { told.onAnswered(); shown.answer(answer); }}>{answer.label}</Button>
          ))}
          {/* A form, a key, a letter: what a press cannot answer is answered where it was asked. */}
          {!shown?.answers.length && !shown?.reading && (
            <Button variant="primary" size="lg" onClick={() => { told.controls.leave(); told.onTalk(); }}>{tr("agents.tasks.answerThere")}</Button>
          )}
        </div>
      )}
    </>
  );
}

function NoticeCard({ ask, count, told }: { ask: Extract<Ask, { kind: "notice" }>; count: string | null; told: Told }) {
  const notice = useNotice(ask.notice);
  const [given, setGiven] = useState("");
  const { run } = ask.notice;
  if (!notice) return null;
  return (
    <>
      <Said
        kind={tr("agents.tasks.needsDoing")} count={count} title={notice.title} why={notice.detail}
        from={{ at: run.finishedAt ?? run.startedAt, onOpen: () => { told.controls.leave(); told.onRun(run.runId); } }}
      />
      {!told.waits ? <Given words={given || tr("agents.need.done")} /> : (
        <div className="agent-card-answers">
          {notice.answers.map(({ id, label }, index) => (
            <Button
              key={id} size="lg" className="agent-card-option" variant={index === 0 ? "primary" : "quiet"} disabled={notice.busy}
              onClick={() => {
                if (notice.leads(id)) { told.controls.goOn(() => void notice.act(id)); return; }
                setGiven(label);
                void notice.act(id).then((done) => { if (done) told.onAnswered(); });
              }}
            >{label}</Button>
          ))}
        </div>
      )}
    </>
  );
}

/** What a review of its work would change: the page says what, the reviewer why. */
function ProposalCard({ ask, count, told }: { ask: Extract<Ask, { kind: "proposal" }>; count: string | null; told: Told }) {
  const { agent, openSession } = useAgentPage();
  const { id, at, change, why, sessionId } = ask.proposal;
  const words = changeWords(change);
  const [given, setGiven] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const answer = (accepted: boolean | null): void => {
    setGiven(accepted);
    setFailed(false);
    // A "no" stands nowhere else, so it can be taken back here until the card goes.
    if (accepted === null) told.onStay(); else told.onAnswered(!accepted);
    void answerProposal(agent, id, accepted).then((done) => { if (!done) { setGiven(null); setFailed(true); } });
  };
  return (
    <>
      <Said
        kind={tr("agents.review.proposal")} count={count} title={words.title}
        from={{ at, words: `${tr("agents.review.title")} · ${dayLabel(at)}`, onOpen: () => { told.controls.leave(); openSession(sessionId); } }}
      >
        {words.now && <p className="agent-card-note">{tr("agents.review.nowValue", { value: words.now })}</p>}
        <p className="agent-card-why" dir="auto">{why}</p>
        {words.note && <p className="agent-card-note">{words.note}</p>}
        {words.gone && words.put && <p className="agent-card-note">{tr("agents.review.now")}</p>}
        {words.gone && <p className="agent-card-facts" data-words dir="auto">{words.gone}</p>}
        {words.gone && words.put && <p className="agent-card-note">{tr("agents.review.becomes")}</p>}
        {words.put && <p className="agent-card-facts" data-words dir="auto">{words.put}</p>}
      </Said>
      {given !== null || !told.waits ? (
        <Given
          words={tr(given === false ? "agents.review.declined" : "agents.review.accepted")}
          onUndo={given === false ? () => answer(null) : undefined}
        />
      ) : (
        <div className="agent-card-answers">
          {failed && <Mishap />}
          <div className="agent-card-pair">
            <Button variant="primary" size="lg" onClick={() => answer(true)}>{tr("agents.review.accept")}</Button>
            <Button size="lg" onClick={() => answer(false)}>{tr("agents.review.decline")}</Button>
          </div>
        </div>
      )}
    </>
  );
}

// ---- all of them --------------------------------------------------------------

export function AgentAsks({ onRun, onTalk, onClose }: {
  /** Show this run's report in the conversation. */
  onRun(runId: string): void;
  onTalk(): void;
  onClose(): void;
}) {
  const asks = useAsks();
  const kept = useRef<readonly Ask[]>([]);
  const deck = keepDeck(kept.current, asks);
  kept.current = deck;
  const now = useRef(asks);
  now.current = asks;
  const waits = (ask: Ask): boolean => now.current.some((one) => sameAsk(one, ask));
  const [at, setAt] = useState(0);
  const beat = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stay = (): void => clearTimeout(beat.current);
  useEffect(() => stay, []);
  /** Whoever goes to another card themselves is not taken further. */
  const turn = (next: number): void => { stay(); setAt(next); };
  return (
    <AgentCards
      label={tr("agents.status.waitingAnswer")} at={at} onAt={turn} onLeave={stay} onClose={onClose}
      cards={(controls) => deck.map((ask, index) => {
        const told: Told = {
          controls, waits: waits(ask), onStay: stay, onRun, onTalk,
          onAnswered: (stays = false) => {
            stay();
            beat.current = setTimeout(() => {
              // It did not go out after all: the card says so and is not left behind.
              if (waits(ask)) return;
              const next = nextAsk(kept.current, index, waits);
              if (next !== null) setAt(next); else if (!stays) controls.leave();
            }, BEAT_MS);
          },
        };
        const count = deck.length > 1 ? tr("standing.among", { number: index + 1, total: deck.length }) : null;
        return {
          key: ask.key, title: titleOf(ask),
          body: ask.kind === "need" ? <NeedCard need={ask.need} count={count} told={told} />
            : ask.kind === "request" ? <RequestCard ask={ask} count={count} told={told} />
              : ask.kind === "proposal" ? <ProposalCard ask={ask} count={count} told={told} /> : <NoticeCard ask={ask} count={count} told={told} />,
        };
      })}
    />
  );
}
