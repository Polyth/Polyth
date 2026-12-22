// What the project's agents add to its status mark on the rail tile and the
// tree row (`host.sessions.contributeProjectStatus`). An agent's run sessions
// are claimed for its own page (`claimListing`), so the navigator's session
// counts never see them; each agent is counted here once, under the state its
// navigator row shows (agentLive), so the project icon and the Agents section
// agree. A quiet check says nothing and counts nothing: only a report the
// person has not read is a result. What branched off an agent has a chat of its
// own, claimed as well: it is counted here by what that chat does now.
import type { ProjectStatusContribution, ProjectStatusSource } from "@polyth/web-sdk";
import type { SessionProjection } from "@polyth/contracts";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import { getState, subscribeStore } from "../../../apps/web/src/store.ts";
import { AGENT_MATTER_PURPOSE } from "../src/agentSession.ts";
import { agentLive, isScheduledMessage } from "./agentLive.ts";
import { agentsSnapshot, subscribeAgents } from "./agentsStore.ts";

type Counts = Required<ProjectStatusContribution>;
const none = (): Counts => ({ working: 0, permissions: 0, questions: 0, failed: 0, results: 0 });

export function agentProjectStatus(agents: readonly ScheduleTaskDto[]): Map<string, ProjectStatusContribution> {
  const byProject = new Map<string, Counts>();
  for (const agent of agents) {
    // A scheduled message posts into an ordinary chat, which counts itself.
    if (isScheduledMessage(agent)) continue;
    const live = agentLive(agent);
    const counts = byProject.get(agent.projectId) ?? none();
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

/** The same map with the agents' matters counted in, one each. */
export function withAgentMatters(agents: ReadonlyMap<string, ProjectStatusContribution>, sessions: readonly SessionProjection[]): ReadonlyMap<string, ProjectStatusContribution> {
  const all = new Map(agents);
  for (const session of sessions) {
    if (session.purpose !== AGENT_MATTER_PURPOSE || session.status === "archived") continue;
    const what = session.attention?.permissions ? "permissions"
      : session.attention?.questions || session.status === "waiting" ? "questions"
      : session.status === "working" ? "working"
      : session.status === "failed" ? "failed" : null;
    if (!what) continue;
    const counts = { ...none(), ...all.get(session.projectId) };
    counts[what] += 1;
    all.set(session.projectId, counts);
  }
  return all;
}

let cachedFor: readonly ScheduleTaskDto[] | null = null;
let cachedSessions: readonly SessionProjection[] | null = null;
let cached: ReadonlyMap<string, ProjectStatusContribution> = new Map();

/** Subscribing keeps the agents list fresh (agentsStore polls while anything
 *  listens), so the rail stays current while the Agents section is folded. */
export const agentProjectStatusSource: ProjectStatusSource = {
  read() {
    const { agents } = agentsSnapshot();
    const { sessions } = getState();
    if (agents !== cachedFor || sessions !== cachedSessions) {
      cachedFor = agents;
      cachedSessions = sessions;
      cached = withAgentMatters(agents ? agentProjectStatus(agents) : new Map(), sessions);
    }
    return cached;
  },
  subscribe(listener) {
    const stops = [subscribeAgents(listener), subscribeStore(() => { if (getState().sessions !== cachedSessions) listener(); })];
    return () => { for (const stop of stops) stop(); };
  },
};
