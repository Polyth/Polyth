// The way back to an agent's page in a chat's header: the host's Back control,
// with the agent's mark and name. An agent's own session always leads with it;
// any other chat does when a link on the agent's page opened it.
import { useSyncExternalStore } from "react";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import type { PageBackProps, WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { SessionBackButton, type SessionBackPresentation } from "../../../apps/web/src/components/ui/index.ts";
import { AGENT_REVIEW_PURPOSE, AGENT_SESSION_PURPOSE } from "../src/agentSession.ts";
import { AgentMark } from "./AgentGlyph.tsx";
import { agentSessionIds } from "./agentLive.ts";
import { agentName, openAgent } from "./agentActions.ts";
import { useAgents } from "./agentsStore.ts";

function AgentBackButton({ agent, working, presentation, onBack }: {
  agent: ScheduleTaskDto;
  working: boolean;
  presentation: SessionBackPresentation;
  onBack: () => void;
}) {
  return (
    <SessionBackButton
      presentation={presentation}
      className="agent-chip"
      label={agentName(agent)}
      mark={<AgentMark icon={agent.icon} color={agent.color} working={working} size="sm" />}
      onBack={onBack}
    />
  );
}

/** Back in a chat that a link on the agents' page opened (`PageDefinition.back`). */
export function AgentPageBack({ resource, presentation, onBack }: PageBackProps) {
  const { agents } = useAgents();
  const agent = agents?.find(({ id }) => id === resource);
  if (!agent) return <SessionBackButton presentation={presentation} label={tr("agents.navSection")} onBack={onBack} />;
  const working = agent.history?.some((run) => run.status === "running") ?? false;
  return <AgentBackButton agent={agent} working={working} presentation={presentation} onBack={onBack} />;
}

function BackToAgent({ host, sessionId, presentation }: {
  host: WebPackageHost;
  sessionId: string;
  presentation: SessionBackPresentation;
}) {
  const { agents } = useAgents();
  const openedFor = host.sessions.get(sessionId)?.origin?.id;
  const agent = agents?.find((candidate) => agentSessionIds(candidate).has(sessionId) || candidate.id === openedFor);
  if (!agent) return null;
  const working = agent.history?.some((run) => run.status === "running" && run.sessionId === sessionId) ?? false;
  return <AgentBackButton agent={agent} working={working} presentation={presentation} onBack={() => { openAgent(host, agent); }} />;
}

/** Mounted for every open chat; only an agent's own session and a review of
 *  its work read the agents list (and so start its polling). */
export default function AgentSessionChip({ host, sessionId, presentation = "bar" }: {
  host: WebPackageHost;
  sessionId: string;
  presentation?: SessionBackPresentation;
}) {
  const purpose = useSyncExternalStore(
    host.sessions.subscribe,
    () => host.sessions.get(sessionId)?.purpose,
    () => undefined,
  );
  if (purpose !== AGENT_SESSION_PURPOSE && purpose !== AGENT_REVIEW_PURPOSE) return null;
  return <BackToAgent host={host} sessionId={sessionId} presentation={presentation} />;
}
