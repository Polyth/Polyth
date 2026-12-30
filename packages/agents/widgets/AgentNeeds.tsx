// What a report asks of the person, in a bubble of its own with the answers in
// it, so that a press agrees to what stands right above: a yes or no it then
// acts on, a question, or something only they can do. A pressed answer goes out
// as their words.
import { useState, useSyncExternalStore } from "react";
import { SESSION_MENTION_SCHEME } from "@polyth/contracts";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { ScheduleRunDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { SessionChatChip, TextWithChats } from "../../../apps/web/src/markdown.tsx";
import { ExternalLinkIcon, Icon, UndoIcon } from "../../../apps/web/src/components/ui/index.ts";
import { StandingIcon, StandingReplies, StandingUnder, useStanding, type StandingAnswer } from "@polyth/standing-chat/widgets";
import { isToday } from "./agentDates.ts";
import { needKey, useAgentPage } from "./agentPage.tsx";

export type RunNeed = NonNullable<ScheduleRunDto["needs"]>[number];

const webLink = (url: string | undefined): string | undefined => (url && /^https?:\/\/[^\s]+$/i.test(url) ? url : undefined);
const chatLink = (url: string | undefined): string | undefined => (url?.startsWith(SESSION_MENTION_SCHEME) ? url.slice(SESSION_MENTION_SCHEME.length) : undefined);

/** The request as it stands now: the page knows an answer before the stream is read again. */
export function useNeeds(run: ScheduleRunDto): RunNeed[] {
  const { agent } = useAgentPage();
  return (agent.history ?? []).find(({ runId }) => runId === run.runId)?.needs ?? run.needs ?? [];
}

/** What it leads to: a chat, or a page of the web. */
export function NeedLinks({ need: { url } }: { need: Pick<RunNeed, "url"> }) {
  const link = webLink(url);
  const chat = chatLink(url);
  return (
    <>
      {chat && <p><SessionChatChip sessionId={chat} /></p>}
      {link && (
        <a className="standing-file" href={link} target="_blank" rel="noopener noreferrer">
          <Icon icon={ExternalLinkIcon} size="sm" /><span>{/\/pull\/\d+/.test(link) ? tr("agents.openPr") : link.replace(/^https?:\/\/(?:www\.)?([^/?#]+).*$/i, "$1")}</span>
        </a>
      )}
    </>
  );
}

/** What it asks, inside a bubble. */
export function NeedWords({ need, id }: { need: RunNeed; /** By which the page leads to it. */ id: string }) {
  return (
    <div className="standing-ask" data-guide="agent:ask" data-holds={id}>
      {!need.done && need.kind !== "question" && <p className="standing-kicker">{tr(need.kind === "decision" ? "agents.need.needsOk" : "agents.needsYou")}</p>}
      <p className="standing-ask-what" dir="auto"><TextWithChats text={need.text} /></p>
      {need.detail && <p className="standing-ask-why" dir="auto"><TextWithChats text={need.detail} /></p>}
      <NeedLinks need={need} />
    </div>
  );
}

/** The answers to it, while it is open; for the rest of that day the way back from "no" and "done". */
export function NeedAnswers({ entry, run, need, index }: { entry: StandingEntryDto; run: ScheduleRunDto; need: RunNeed; index: number }) {
  const page = useAgentPage();
  const { say, stream } = useStanding();
  const key = needKey({ runId: run.runId, index });
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  // Its answer is on the way, or waits to be sent again: it stands below as the person's words.
  const answering = page.answering.get(key);
  const onItsWay = useSyncExternalStore(stream.subscribe, () => !!answering && stream.getState().outgoing.some(({ id }) => id === answering));
  const open = !need.done && !onItsWay && page.needs.find((one) => needKey(one) === key);
  if (!open) {
    const no = need.done?.answer === "no";
    if (!need.done || !isToday(need.done.at) || need.done.by !== "user" || (!no && (need.done.answer || need.kind))) return null;
    return (
      <StandingUnder>
        <span>{tr(no ? "agents.need.declined" : "agents.need.done")}</span>
        <StandingIcon icon={UndoIcon} label={tr("agents.need.undo")} onClick={() => void page.reopenNeed({ ...need, runId: run.runId, index, since: entry.at })} />
      </StandingUnder>
    );
  }
  const main = page.main === key;
  if (!need.kind) {
    return <StandingReplies own={false} answers={[{ id: "done", label: tr("agents.need.done"), main }]} onAnswer={() => void page.finishNeed(open)} />;
  }
  if (need.kind === "decision") {
    return (
      <StandingReplies
        answers={[{ id: "yes", label: tr("agents.need.approve"), main }, { id: "no", label: tr("agents.need.decline"), skip: true }]}
        onAnswer={({ id: verdict, label }) => say(label, { deliver: (id) => page.answerNeed(open, verdict as "yes" | "no", label, id) })}
      />
    );
  }
  const options = need.options ?? [];
  const send = (words: string): void => say(words, { deliver: (id) => page.answerNeed(open, "said", words, id) });
  if (!need.many) {
    return <StandingReplies answers={options.map((label, at): StandingAnswer => ({ id: String(at), label, main: main && at === 0 }))} onAnswer={({ label }) => send(label)} />;
  }
  return (
    <>
      <StandingReplies
        answers={options.map((label) => ({ id: label, label }))} chosen={chosen}
        onAnswer={({ id }) => setChosen((now) => { const next = new Set(now); if (!next.delete(id)) next.add(id); return next; })}
      />
      {chosen.size > 0 && (
        <StandingReplies
          answers={[{ id: "send", label: tr("agents.need.sendValue", { count: chosen.size }), main: true }]}
          onAnswer={() => send(options.filter((option) => chosen.has(option)).join(", "))}
        />
      )}
    </>
  );
}
