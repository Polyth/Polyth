// Where a guide can lead inside an agent's page (`host.onboarding.guidePlace`,
// used by the steps in ../src/agentNews.ts).
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import type { Unregister, WebPackageHost } from "@polyth/web-sdk";
import { AGENTS_PAGE_ID, openAgent } from "./agentActions.ts";
import { agentsSnapshot, requestAgentSettingsRow, type AgentTab } from "./agentsStore.ts";

/** The agent on screen; else one that runs, of the open project if it has any. */
export function guideAgent(
  agents: readonly ScheduleTaskDto[],
  shown: string | null,
  projectId: string | null,
): ScheduleTaskDto | null {
  const open = agents.find(({ id }) => id === shown);
  if (open) return open;
  const ready = agents.filter(({ enabled }) => enabled);
  return ready.find((agent) => agent.projectId === projectId) ?? ready[0] ?? agents[0] ?? null;
}

export function registerAgentPlaces(host: WebPackageHost): Unregister {
  const register = host.onboarding?.guidePlace;
  if (!register) return () => {};
  const place = (id: string, tab: AgentTab, row?: string): Unregister => register(`agents/${id}`, () => {
    const { activePage, activeProjectId } = host.store.getSnapshot();
    const shown = activePage?.pageId === AGENTS_PAGE_ID ? activePage.resource : null;
    const agent = guideAgent(agentsSnapshot().agents ?? [], shown, activeProjectId ?? null);
    if (!agent) return false;
    if (row) requestAgentSettingsRow(agent.id, row);
    return openAgent(host, agent, tab);
  });
  const offs = [
    place("talk", "conversation"), place("plan", "plan"), place("memory", "memory"), place("settings", "settings"),
    place("model", "settings", "model"),
  ];
  return () => { for (const off of offs) off(); };
}
