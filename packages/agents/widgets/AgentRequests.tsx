// What a run at work waits for, as the last thing it said: a permission in the
// words of what it would do, or a question with its short answers. Anything
// those cannot carry whole is the product's own card in the same place, and so
// is the form for a key. Typed words are an answer to a question, never a
// permission and never a key.
import { useRef, useState, type ReactNode } from "react";
import { withoutSessionLinks, type JsonObject, type SettingsChangeCard } from "@polyth/contracts";
import { api, type ScheduleRunDto, type ScheduleTaskDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { guardedMayAllow, guardedMayAlways, useGuardrails } from "../../../apps/web/src/guardrails.ts";
import { TextWithChats } from "../../../apps/web/src/markdown.tsx";
import { ExternalLinkIcon, SettingsChange } from "../../../apps/web/src/components/ui/index.ts";
import {
  permissionWords, quickAsk, StandingForm, StandingIcon, StandingMishap, StandingReplies, StandingTurn, StandingUnder, StandingWait, StandingYou, useChatLog, useNow, useStanding,
  type StandingAnswer, type StandingEntryProps,
} from "@polyth/standing-chat/widgets";
import { shortDuration, type AgentLive } from "./agentLive.ts";
import { timeOf } from "./agentDates.ts";
import { changeTitle } from "./AgentNeeds.tsx";
import { useAgentPage } from "./agentPage.tsx";

type Waiting = NonNullable<ScheduleRunDto["waiting"]>[number];

const UNITS = () => ({ s: tr("agents.unitSeconds"), min: tr("agents.unitMinutes"), h: tr("agents.unitHours") });

/** What comes of it without an answer, where that has been agreed. */
export const unansweredWords = (task: ScheduleTaskDto, since: number): string => (task.approvals && task.approvals.onTimeout !== "wait"
  ? tr(task.approvals.onTimeout === "reject" ? "agents.request.deniesValue" : "agents.request.stopsValue", { time: timeOf(since + task.approvals.timeoutMinutes * 60_000) })
  : "");

/** How long it has waited, and what comes of it without an answer. */
export const requestNote = (task: ScheduleTaskDto, { since }: Waiting, now: number): string =>
  [now - since >= 60_000 ? tr("agents.waitingForValue", { duration: shortDuration(now - since, UNITS()) }) : "", unansweredWords(task, since)].filter(Boolean).join(", ");

type PermissionWords = ReturnType<typeof permissionWords>;

interface AskedRequest {
  request: Waiting;
  sessionId: string;
  /** Its own chat is still being read. */
  reading: boolean;
  question: Parameters<typeof quickAsk>[0] | null;
  /** The question a press can answer. */
  quick: ReturnType<typeof quickAsk>;
  words: PermissionWords | undefined;
  /** The change of Polyth it asks for. */
  change: SettingsChangeCard | undefined;
  /** What a press can answer; empty for what takes more than that. */
  answers: readonly StandingAnswer[];
  answer(answer: StandingAnswer): void;
  /** What it was answered with, in this visit. */
  answered: string | undefined;
  failed: boolean;
  /** The run says the rest itself, a moment later. */
  resolved: boolean;
}

/** A request of a run at work: what it asks, and what a press can answer. It
 *  keeps what it was once the run goes on. `waits`: what is known of it already. */
export function useRequest(requestId: string, waits?: AgentLive["waiting"][number]): AskedRequest | null {
  const { live, answered: said, setAnswered: keep } = useAgentPage();
  const kept = useRef(waits);
  kept.current = live.waiting.find(({ request }) => request.requestId === requestId) ?? kept.current;
  const shown = kept.current;
  const sessionId = shown?.run.sessionId ?? null;
  const { feed, model } = useChatLog(sessionId);
  const guardrails = useGuardrails();
  const [failed, setFailed] = useState(false);
  if (!shown || !sessionId) return null;
  const { request } = shown;
  const asked = model.messages.find((message) => message.kind === "question" && message.requestId === requestId);
  const question = asked?.kind === "question" ? asked : null;
  const quick = question && quickAsk(question);
  const permission = model.permissions.find((one) => one.requestId === requestId);
  const words = permission && permissionWords(permission);
  let answers: StandingAnswer[] = [];
  if (quick) answers = quick.options!.map(({ value, label }, index) => ({ id: value, label: withoutSessionLinks(label), main: index === 0 }));
  // A letter, somebody else's request or one that may not be answered here: the whole card says more than a line can.
  else if (permission && !permission.outgoing && !permission.sourceSessionId && !permission.delegated && guardedMayAllow(guardrails)) {
    // "Always" is this very thing in this project, and only where that is one thing.
    const always = !permission.manual && !words!.risky && permission.patterns.length > 0 && !permission.patterns.some((pattern) => pattern.trim() === "*")
      && !!permission.allowedScopes?.includes("project") && guardedMayAlways(guardrails);
    answers = [
      { id: "once", label: tr("agents.request.once"), main: true },
      ...(always ? [{ id: "always", label: tr("agents.request.always") }] : []),
      { id: "reject", label: tr("agents.request.no"), skip: true },
    ];
  }
  return {
    request, sessionId, question, quick, words, change: permission?.change, answers, failed,
    reading: feed === "loading",
    answered: said.get(requestId),
    resolved: (permission ?? model.secrets.find((one) => one.requestId === requestId))?.status === "resolved",
    answer({ id, label }: StandingAnswer): void {
      keep(requestId, label);
      setFailed(false);
      const sent = quick ? api.answerQuestion(sessionId, requestId, { [quick.id]: id } as JsonObject)
        : api.replyPermission(sessionId, requestId, id as "once" | "always" | "reject", id === "always" ? "project" : undefined);
      sent.catch(() => { keep(requestId, null); setFailed(true); });
    },
  };
}

export function RequestView({ entry }: StandingEntryProps) {
  const { agent, host, openSession } = useAgentPage();
  const { labels } = useStanding();
  const now = useNow(true);
  const { requestId } = entry.data as { requestId: string };
  const shown = useRequest(requestId);
  if (!shown) return null;
  const { request, sessionId, question, quick, words, change, answers, answered } = shown;
  const mine = answered && <StandingYou entry={{ id: `${entry.id}:answer`, kind: "you", at: entry.at, text: answered }} />;
  const note = requestNote(agent, request, now || Date.now());
  const label = `${tr(request.kind === "question" ? "agents.requestQuestion" : "agents.requestPermission")}, ${labels.time(entry.at)}`;
  const mishap = shown.failed && <StandingMishap>{tr("standing.notSent")}</StandingMishap>;
  const card = (slot: "session.permission.requests" | "session.secret.requests") => (
    <>
      {host && <div className="standing-card"><host.ui.Slot slot={slot} context={{ sessionId, requestIds: [requestId] }} /></div>}
      <StandingUnder>{note && <span className="standing-under-note">{note}</span>}<StandingIcon icon={ExternalLinkIcon} label={tr("agents.openSession")} onClick={() => openSession(sessionId)} /></StandingUnder>
    </>
  );

  if (request.kind === "secret") return shown.resolved ? null : card("session.secret.requests");

  if (request.kind === "question") {
    if (question && !quick) return <StandingForm question={question} sessionId={sessionId} />;
    return (
      <>
        <StandingTurn entry={entry} text={quick?.prompt ?? request.title} label={label} always {...(answered ? {} : { note })}>
          <p dir="auto"><TextWithChats text={quick?.prompt ?? request.title} /></p>
          {quick && !answered && <StandingReplies own={false} answers={answers} onAnswer={shown.answer} />}
          {!question && !shown.reading && <StandingReplies own={false} answers={[{ id: "open", label: tr("agents.answerInSession"), main: true }]} onAnswer={() => openSession(sessionId)} />}
        </StandingTurn>
        {mine}{mishap}
      </>
    );
  }

  if (!words && shown.reading) return <StandingWait lines={2} />;
  if (shown.resolved || answered) return words ? <><Asked words={words} change={change} entry={entry} label={label} />{mine}</> : null;
  if (!words || !answers.length) return card("session.permission.requests");
  return (
    <>
      <Asked words={words} change={change} entry={entry} label={label} note={note}><StandingReplies own={false} answers={answers} onAnswer={shown.answer} /></Asked>
      {mishap}
    </>
  );
}

/** A permission as a question: "May I push the branch?" */
export const requestTitle = ({ words, change }: Pick<AskedRequest, "words" | "change">): string => (change ? changeTitle(change)
  : words?.title ? tr("standing.matter.mayI", { what: words.title }) : tr("standing.matter.mayIDo"));

/** Every line of what it would do: what is asked for is never shortened. */
export const factLines = ({ facts }: PermissionWords): string =>
  facts.map(({ name, value }) => (name ? `${name}: ${value}` : value)).join("\n");

function Asked({ words, change, entry, label, note, children }: Pick<AskedRequest, "change"> & { words: PermissionWords; entry: StandingEntryProps["entry"]; label: string; note?: string; children?: ReactNode }) {
  const lines = factLines(words);
  return (
    <StandingTurn entry={entry} text={[words.title, lines].filter(Boolean).join("\n")} label={label} always {...(note ? { note } : {})}>
      <p dir="auto">{requestTitle({ words, change })}</p>
      {change ? <SettingsChange card={change} /> : lines && <pre className="standing-command" dir="ltr">{lines}</pre>}
      {words.risky && <p className="standing-ask-why">{tr("standing.matter.risky")}</p>}
      {children}
    </StandingTurn>
  );
}
