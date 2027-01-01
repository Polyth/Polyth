// Every agent as a face in one row: a widget of the new-chat screen, and on top
// of that screen's full project list. An agent has one conversation, so a tap
// opens it at the newest instead of choosing whom to write to.
import { useMemo } from "react";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { tapFeedback } from "../../../apps/web/src/haptics.ts";
import { useStore } from "../../../apps/web/src/store.ts";
import { AgentMark } from "./AgentGlyph.tsx";
import { agentLive, isScheduledMessage, type AgentLive } from "./agentLive.ts";
import { agentName, openAgent } from "./agentActions.ts";
import { requestAgentPage, useAgents } from "./agentsStore.ts";
import { statusLine } from "./agentText.ts";

/** Who waits for the person, who has news, everyone else, who rests. */
const RANK: Record<AgentLive["phase"], number> = {
  "needs-you": 0, review: 0, stopped: 0, alert: 1, unread: 1, working: 2, idle: 2, paused: 3, draft: 3,
};

export function agentFaces(agents: readonly ScheduleTaskDto[], query = ""): { agent: ScheduleTaskDto; live: AgentLive }[] {
  const words = query.trim().toLocaleLowerCase();
  return agents
    .filter((agent) => !isScheduledMessage(agent) && agentName(agent).toLocaleLowerCase().includes(words))
    .map((agent) => ({ agent, live: agentLive(agent) }))
    .sort((a, b) => RANK[a.live.phase] - RANK[b.live.phase] || a.agent.createdAt - b.agent.createdAt);
}

export default function AgentsRow({ host, placement, query, editing = false, onNavigate }: {
  host: WebPackageHost;
  /** On top of the full project list instead of the new-chat screen. */
  placement?: "picker";
  /** Only the agents whose name holds it. */
  query?: string;
  /** The screen is being arranged: with no agents there is still a tile to hold. */
  editing?: boolean;
  onNavigate?: () => void;
}) {
  const { agents } = useAgents();
  const projects = useStore((state) => state.projectRegistry.projects);
  const faces = useMemo(() => agentFaces(agents ?? [], query), [agents, query]);
  if (faces.length === 0) return editing ? <p className="agents-row-none">{tr("agents.navSection")}</p> : null;
  return (
    <div
      className="agents-row ui-scroll-tabs"
      data-placement={placement}
      // Enough faces to run a phone's line from margin to margin.
      data-full={faces.length > 3 ? "true" : undefined}
      role="group"
      aria-label={tr("agents.navSection")}
    >
      {faces.map(({ agent, live }) => {
        const name = agentName(agent);
        const project = projects.find(({ id }) => id === agent.projectId);
        const who = project ? `${name} · ${project.name || project.path}` : name;
        const state = statusLine(agent, live);
        return (
          <button
            key={agent.id}
            type="button"
            className="agent-chip agents-row-face"
            data-phase={live.phase}
            aria-label={`${tr("agents.navOpenValue", { name: who })}. ${state}`}
            title={`${who} · ${state}`}
            onClick={() => {
              tapFeedback();
              requestAgentPage(agent.id, "conversation", undefined, true);
              if (openAgent(host, agent)) onNavigate?.();
            }}
          >
            <AgentMark icon={agent.icon} color={agent.color} working={live.phase === "working"} />
            <span className="agents-row-name" dir="auto">{name}</span>
          </button>
        );
      })}
    </div>
  );
}
