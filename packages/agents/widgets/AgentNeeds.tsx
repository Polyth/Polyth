// What a report asks of the person, in a bubble of its own with the answers in
// it, so that a press agrees to what stands right above: a yes or no it then
// acts on, a question, or something only they can do. A pressed answer goes out
// as their words.
import { useState, useSyncExternalStore } from "react";
import type { SettingsChangeCard } from "@polyth/contracts";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { ScheduleRunDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { SessionChatChip, TextWithChats } from "../../../apps/web/src/markdown.tsx";
import { CheckIcon, ExternalLinkIcon, Icon, SettingsChange, settingsChangeTitle, UndoIcon } from "../../../apps/web/src/components/ui/index.ts";
import { StandingIcon, StandingReplies, StandingUnder, useStanding, type StandingAnswer } from "@polyth/standing-chat/widgets";
import type { OpenNeed } from "../src/agentReport.ts";
import { isToday } from "./agentDates.ts";
import { settledWords } from "./needSettled.ts";
import { needKey, useAgentPage } from "./agentPage.tsx";
import { chatLink, isPullRequest, siteOf, useGoing, useNeedWays, webLink } from "./needWays.ts";

export type RunNeed = NonNullable<ScheduleRunDto["needs"]>[number];

/** The request as it stands now: the page knows an answer before the stream is read again. */
export function useNeeds(run: ScheduleRunDto): RunNeed[] {
  const { agent } = useAgentPage();
  return (agent.history ?? []).find(({ runId }) => runId === run.runId)?.needs ?? run.needs ?? [];
}

/** A change of Polyth is drawn under its title, so the agent's reason is title enough. */
export const changeTitle = (card: SettingsChangeCard): string => card.why ?? settingsChangeTitle([card]);
export const needTitle = ({ change, text }: RunNeed): string => (change ? changeTitle(change.card) : text);

/** What it leads to: a chat, or a page of the web. */
export function NeedLinks({ need: { url }, pressed = false }: { need: Pick<RunNeed, "url">; /** The page of the web is a button under it. */ pressed?: boolean }) {
  const link = pressed ? undefined : webLink(url);
  const chat = chatLink(url);
  return (
    <>
      {chat && <p><SessionChatChip sessionId={chat} /></p>}
      {link && (
        <a className="standing-file" href={link} target="_blank" rel="noopener noreferrer">
          <Icon icon={ExternalLinkIcon} size="sm" /><span>{isPullRequest(link) ? tr("agents.openPr") : siteOf(link)}</span>
        </a>
      )}
    </>
  );
}

/** The work it is about has reached its branch. */
export const NeedLanded = ({ branch }: { branch: string }) => (
  <p className="agent-need-landed" role="status"><Icon icon={CheckIcon} size="sm" />{tr("timeline.mergedIntoBranch", { branch })}</p>
);

/** What it asks, inside a bubble. */
export function NeedWords({ need, id }: { need: RunNeed; /** By which the page leads to it. */ id: string }) {
  const { needs } = useAgentPage();
  return (
    <div className="standing-ask" data-guide="agent:ask" data-holds={id}>
      {!need.done && need.kind !== "question" && <p className="standing-kicker">{tr(need.kind === "decision" ? "agents.need.needsOk" : "agents.needsYou")}</p>}
      <p className="standing-ask-what" dir="auto"><TextWithChats text={needTitle(need)} /></p>
      {need.detail && <p className="standing-ask-why" dir="auto"><TextWithChats text={need.detail} /></p>}
      {need.change && <SettingsChange card={need.change.card} />}
      <NeedLinks need={need} pressed={!need.kind && needs.some((one) => needKey(one) === id)} />
    </div>
  );
}

/** What they do themselves: the buttons are the ways to do it, and Done says that it is. */
function TodoAnswers({ need, main }: { need: OpenNeed; main: boolean }) {
  const page = useAgentPage();
  const { ways, reading, landed } = useNeedWays(need);
  const [going, go] = useGoing();
  return (
    <>
      {landed && <NeedLanded branch={landed} />}
      <StandingReplies
        own={false} reading={reading} disabled={going !== null}
        answers={[
          ...ways.map(({ run: _run, leads: _leads, ...way }): StandingAnswer => ({ ...way, main: main && !!way.main, busy: going === way.id })),
          { id: "done", label: tr("agents.need.done"), icon: CheckIcon, main: main && !!landed, quiet: reading || ways.length > 0 },
        ]}
        onAnswer={({ id }) => {
          const way = ways.find((one) => one.id === id);
          if (way) go(way); else void page.finishNeed(need);
        }}
      />
    </>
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
    const words = settledWords(need);
    const today = !!need.done && isToday(need.done.at);
    // How the agent took their answer stays to be read, and can be taken back too; what they did themselves they know.
    if (!words || (!today && need.done?.by === "user")) return null;
    return (
      <StandingUnder>
        <span dir="auto">{words}</span>
        {today && <StandingIcon icon={UndoIcon} label={tr("agents.need.undo")} onClick={() => void page.reopenNeed({ ...need, runId: run.runId, index, since: entry.at })} />}
      </StandingUnder>
    );
  }
  const main = page.main === key;
  if (!need.kind) return <TodoAnswers need={open} main={main} />;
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
