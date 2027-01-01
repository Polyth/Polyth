// The changes a review proposes, in its own chat: what each would do and the
// way to its card, in place of the block the reviewer wrote for the machine.
import { useSyncExternalStore } from "react";
import type { MarkdownFenceRendererProps, WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Icon, JudgeIcon } from "../../../apps/web/src/components/ui/index.ts";
import { reasonsIn } from "../src/agentReview.ts";
import { AGENT_REVIEW_PURPOSE } from "../src/agentSession.ts";
import { openAgent } from "./agentActions.ts";
import { changeWords } from "./agentProposals.ts";
import { useAgents } from "./agentsStore.ts";

function Changes({ host, sessionId, text }: { host: WebPackageHost; sessionId: string; text: string }) {
  const { agents } = useAgents();
  const reasons = reasonsIn(text);
  const agent = agents?.find(({ proposals }) => proposals?.some((one) => one.sessionId === sessionId));
  // A later answer may have put others in their place, and an answered one waits no more.
  const open = agent?.proposals?.filter((one) => one.sessionId === sessionId && reasons.includes(one.why)) ?? [];
  if (!agent || !open.length) {
    if (!agents) return null;
    // They are read once its turn has ended. Later: answered, out of date, or never fit to be made.
    const running = agents.some(({ lastReview }) => lastReview?.sessionId === sessionId && lastReview.state === "running");
    return <p className="agent-changes-over">{tr(running ? "agents.review.running" : "agents.review.over")}</p>;
  }
  return (
    <div className="agent-changes" role="list">
      {open.map(({ id, change, why }) => (
        <div key={id} role="listitem">
          <button type="button" className="agent-task" onClick={() => { openAgent(host, agent, "plan"); }}>
            <Icon icon={JudgeIcon} size="md" />
            <span><strong dir="auto">{changeWords(change).title}</strong><small dir="auto">{why}</small></span>
          </button>
        </div>
      ))}
    </div>
  );
}

export function AgentChangesBlock({ host, text, closed, context, source }: MarkdownFenceRendererProps & { host: WebPackageHost }) {
  const sessionId = context.sessionId ?? "";
  const purpose = useSyncExternalStore(host.sessions.subscribe, () => host.sessions.get(sessionId)?.purpose, () => undefined);
  // Anywhere else it is a block like any other.
  if (purpose !== AGENT_REVIEW_PURPOSE) return <>{source}</>;
  return closed ? <Changes host={host} sessionId={sessionId} text={text} /> : <p className="agent-changes-over">{tr("agents.review.running")}</p>;
}
