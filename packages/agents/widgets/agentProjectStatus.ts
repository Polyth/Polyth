// What the project's agents add to its status mark on the rail tile and the
// tree row (`host.sessions.contributeProjectStatus`). An agent's run sessions
// are claimed for its own page (`claimListing`), so the navigator's session
// counts never see them; each agent is counted here once, under the state its
// navigator row shows (agentLive), so the project icon and the Agents section
// agree. A quiet check says nothing and counts nothing: only a report the
// person has not read is a result.
import type { ProjectStatusContribution, ProjectStatusSource } from "@polyth/web-sdk";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import { agentLive, isScheduledMessage } from "./agentLive.ts";
import { agentsSnapshot, subscribeAgents } from "./agentsStore.ts";

type Counts = Required<ProjectStatusContribution>;

export function agentProjectStatus(agents: readonly ScheduleTaskDto[]): Map<string, ProjectStatusContribution> {
  const byProject = new Map<string, Counts>();
  for (const agent of agents) {
    // A scheduled message posts into an ordinary chat, which counts itself.
    if (isScheduledMessage(agent)) continue;
    const live = agentLive(agent);
    const counts = byProject.get(agent.projectId) ?? { working: 0, permissions: 0, questions: 0, failed: 0, results: 0 };
    switch (live.phase) {
      case "needs-you":
        if (live.waiting.some(({ request }) => request.kind === "permission")) counts.permissions += 1;
        else counts.questions += 1;
        break;
      case "review":
        counts.questions += 1;
        break;
      case "working":
        counts.working += 1;
        break;
      case "stopped":
      case "alert":
        counts.failed += 1;
        break;
      case "unread":
        counts.results += 1;
        break;
      default:
        continue;
    }
    byProject.set(agent.projectId, counts);
  }
  return byProject;
}

let cachedFor: readonly ScheduleTaskDto[] | null = null;
let cached: ReadonlyMap<string, ProjectStatusContribution> = new Map();

/** Subscribing keeps the agents list fresh (agentsStore polls while anything
 *  listens), so the rail stays current while the Agents section is folded. */
export const agentProjectStatusSource: ProjectStatusSource = {
  read() {
    const agents = agentsSnapshot().agents;
    if (agents !== cachedFor) {
      cachedFor = agents;
      cached = agents ? agentProjectStatus(agents) : new Map();
    }
    return cached;
  },
  subscribe: subscribeAgents,
};
