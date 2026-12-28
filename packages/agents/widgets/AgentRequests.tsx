// What a run at work waits for, as the last thing it said: a permission in the
// words of what it would do, or a question with its short answers. Anything
// those cannot carry whole is the product's own card in the same place, and so
// is the form for a key. Typed words are an answer to a question, never a
// permission and never a key.
import { useRef, useState, type ReactNode } from "react";
import { withoutSessionLinks, type JsonObject } from "@polyth/contracts";
import { api, type ScheduleRunDto, type ScheduleTaskDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { guardedMayAllow, guardedMayAlways, useGuardrails } from "../../../apps/web/src/guardrails.ts";
import { TextWithChats } from "../../../apps/web/src/markdown.tsx";
import { ExternalLinkIcon } from "../../../apps/web/src/components/ui/index.ts";
import {
  permissionWords, quickAsk, StandingForm, StandingIcon, StandingMishap, StandingReplies, StandingTurn, StandingUnder, StandingWait, StandingYou, useChatLog, useNow, useStanding,
  type StandingAnswer, type StandingEntryProps,
} from "@polyth/standing-chat/widgets";
import { shortDuration } from "./agentLive.ts";
import { timeOf } from "./agentDates.ts";
import { useAgentPage } from "./agentPage.tsx";

type Waiting = NonNullable<ScheduleRunDto["waiting"]>[number];

const UNITS = () => ({ s: tr("agents.unitSeconds"), min: tr("agents.unitMinutes"), h: tr("agents.unitHours") });

/** What comes of it without an answer, where that has been agreed. */
export const unansweredWords = (task: ScheduleTaskDto, since: number): string => (task.approvals && task.approvals.onTimeout !== "wait"
  ? tr(task.approvals.onTimeout === "reject" ? "agents.request.deniesValue" : "agents.request.stopsValue", { time: timeOf(since + task.approvals.timeoutMinutes * 60_000) })
  : "");

/** How long it has waited, and what comes of it without an answer. */
const waitLine = (task: ScheduleTaskDto, { since }: Waiting, now: number): string =>
  [now - since >= 60_000 ? tr("agents.waitingForValue", { duration: shortDuration(now - since, UNITS()) }) : "", unansweredWords(task, since)].filter(Boolean).join(", ");

export function RequestView({ entry }: StandingEntryProps) {
  const { agent, live, host, openSession, answered: answers, setAnswered: keep } = useAgentPage();
  const { labels } = useStanding();
  const now = useNow(true);
  const { requestId } = entry.data as { requestId: string };
  const waits = live.waiting.find(({ request }) => request.requestId === requestId);
  const kept = useRef(waits);
  if (waits) kept.current = waits;
  const shown = kept.current;
  const sessionId = shown?.run.sessionId ?? null;
  const { feed, model } = useChatLog(sessionId);
  const guardrails = useGuardrails();
  const answered = answers.get(requestId);
  const [failed, setFailed] = useState(false);
  if (!shown || !sessionId) return null;
  const { request } = shown;
  const send = (words: string, work: Promise<unknown>): void => {
    keep(requestId, words);
    setFailed(false);
    work.catch(() => { keep(requestId, null); setFailed(true); });
  };
  const mine = answered && <StandingYou entry={{ id: `${entry.id}:answer`, kind: "you", at: entry.at, text: answered }} />;
  const note = waitLine(agent, request, now || Date.now());
  const label = `${tr(request.kind === "question" ? "agents.requestQuestion" : "agents.requestPermission")}, ${labels.time(entry.at)}`;
  const mishap = failed && <StandingMishap>{tr("standing.notSent")}</StandingMishap>;
  const card = (slot: "session.permission.requests" | "session.secret.requests") => (
    <>
      {host && <div className="standing-card"><host.ui.Slot slot={slot} context={{ sessionId, requestIds: [requestId] }} /></div>}
      <StandingUnder>{note && <span className="standing-under-note">{note}</span>}<StandingIcon icon={ExternalLinkIcon} label={tr("agents.openSession")} onClick={() => openSession(sessionId)} /></StandingUnder>
    </>
  );

  if (request.kind === "secret") {
    // Saved or dismissed: the run says so itself, a moment later.
    return model.secrets.find((one) => one.requestId === requestId)?.status === "resolved" ? null : card("session.secret.requests");
  }

  if (request.kind === "question") {
    const question = model.messages.find((message) => message.kind === "question" && message.requestId === requestId);
    const asked = question?.kind === "question" ? question : null;
    const quick = asked && quickAsk(asked);
    if (asked && !quick) return <StandingForm question={asked} sessionId={sessionId} />;
    return (
      <>
        <StandingTurn entry={entry} text={quick?.prompt ?? request.title} label={label} always {...(answered ? {} : { note })}>
          <p dir="auto"><TextWithChats text={quick?.prompt ?? request.title} /></p>
          {quick && !answered && (
            <StandingReplies
              own={false}
              answers={quick.options!.map(({ value, label: words }, index): StandingAnswer => ({ id: value, label: withoutSessionLinks(words), main: index === 0 }))}
              onAnswer={({ id, label: words }) => send(words, api.answerQuestion(sessionId, requestId, { [quick.id]: id } as JsonObject))}
            />
          )}
          {!asked && feed !== "loading" && <StandingReplies own={false} answers={[{ id: "open", label: tr("agents.answerInSession"), main: true }]} onAnswer={() => openSession(sessionId)} />}
        </StandingTurn>
        {mine}{mishap}
      </>
    );
  }

  const known = model.permissions.find((one) => one.requestId === requestId);
  if (!known && feed === "loading") return <StandingWait lines={2} />;
  if (known?.status === "resolved" || answered) return known ? <><Asked words={permissionWords(known)} entry={entry} label={label} />{mine}</> : null;
  // A letter, somebody else's request or one that may not be answered here: the whole card says more than a line can.
  if (!known || known.outgoing || known.sourceSessionId || known.delegated || !guardedMayAllow(guardrails)) return card("session.permission.requests");
  const words = permissionWords(known);
  // "Always" is this very thing in this project, and only where that is one thing.
  const always = !known.manual && !words.risky && known.patterns.length > 0 && !known.patterns.some((pattern) => pattern.trim() === "*")
    && !!known.allowedScopes?.includes("project") && guardedMayAlways(guardrails);
  return (
    <>
      <Asked words={words} entry={entry} label={label} note={note}>
        <StandingReplies
          own={false}
          answers={[
            { id: "once", label: tr("agents.request.once"), main: true },
            ...(always ? [{ id: "always", label: tr("agents.request.always") }] : []),
            { id: "reject", label: tr("agents.request.no"), skip: true },
          ]}
          onAnswer={({ id, label: said }) => send(said, api.replyPermission(sessionId, requestId, id as "once" | "always" | "reject", id === "always" ? "project" : undefined))}
        />
      </Asked>
      {mishap}
    </>
  );
}

function Asked({ words, entry, label, note, children }: { words: ReturnType<typeof permissionWords>; entry: StandingEntryProps["entry"]; label: string; note?: string; children?: ReactNode }) {
  const { title, facts, risky } = words;
  return (
    <StandingTurn entry={entry} text={[title, ...facts.map(({ name, value }) => (name ? `${name}: ${value}` : value))].filter(Boolean).join("\n")} label={label} always {...(note ? { note } : {})}>
      <p dir="auto">{title ? tr("standing.matter.mayI", { what: title }) : tr("standing.matter.mayIDo")}</p>
      {facts.length > 0 && <pre className="standing-command" dir="ltr">{facts.map(({ name, value }) => (name ? `${name}: ${value}` : value)).join("\n")}</pre>}
      {risky && <p className="standing-ask-why">{tr("standing.matter.risky")}</p>}
      {children}
    </StandingTurn>
  );
}
