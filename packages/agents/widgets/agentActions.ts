// What a person can do to an agent, from its row in the navigator or from its
// own page. Every action shows at once in the shared agents snapshot and puts
// back the previous state if the server refuses.
import type { AttachmentRef } from "@polyth/contracts";
import { api, type AgentContinuationDto, type ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { PackageIntent } from "@polyth/web-sdk/package-intents";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { setUiError } from "../../../apps/web/src/store.ts";
import { deletePlannerTask } from "./plannerTaskActions.ts";
import { draftFromTask, draftToInput, routeOfTask, sameRoute, type AgentRoute } from "./agentModel.ts";
import { failureDetail, failureTitle } from "./agentFailure.ts";
import { agentSessionIds, isScheduledMessage, newestReportAt } from "./agentLive.ts";
import { agentsSnapshot, dropAgent, optimistic, putAgent, refreshAgents, requestAgentPage, type AgentTab } from "./agentsStore.ts";

/** The page that shows agents in place of Chat. */
export const AGENTS_PAGE_ID = "agents";
/** Resource of the page that creates an agent. */
export const NEW_AGENT_RESOURCE = "new";

export const agentName = (agent: Pick<ScheduleTaskDto, "title" | "prompt">): string =>
  agent.title?.trim() || agent.prompt.split("\n")[0]!.slice(0, 60);

const fail = (cause: unknown): false => {
  setUiError(cause instanceof Error ? cause.message : String(cause));
  return false;
};

/** Show the agent's page in place of Chat, on a tab when one is asked for. */
export function openAgent(host: WebPackageHost, agent: Pick<ScheduleTaskDto, "id" | "projectId">, tab?: AgentTab): boolean {
  if (tab) requestAgentPage(agent.id, tab);
  return host.navigation.openPage?.(AGENTS_PAGE_ID, agent.id, { projectId: agent.projectId }) ?? false;
}

/** «Відкрити» on a reminder (`AgentMatters.pressed`): the page of the matter it is about, the list when it is about several,
 *  or the agent's own page, at the newest, when its reports ask for something too. */
export function openAgentIntent(host: WebPackageHost, { projectId, intent }: PackageIntent): boolean {
  const [, one, matter, several, agent, plan] = /^(?:matter:(.+):([^:]+)|matters:(.+)|agent:(.+)|plan:(.+))$/.exec(intent) ?? [];
  const id = one ?? several ?? agent ?? plan;
  if (!id) return false;
  requestAgentPage(id, plan ? "plan" : "conversation", matter ? { id: matter } : several ? "list" : undefined, !!agent);
  return host.navigation.openPage?.(AGENTS_PAGE_ID, id, { projectId }) ?? false;
}

/** A pressed notification of one of an agent's runs: its conversation, at the
 *  newest. False when no agent here owns the session. */
export async function openAgentNotice(host: WebPackageHost, { sessionId }: { sessionId: string }): Promise<boolean> {
  const owner = () => agentsSnapshot().agents?.find((agent) => !isScheduledMessage(agent) && agentSessionIds(agent).has(sessionId));
  // A run begun since the list was read is not in it yet.
  if (!owner()) await refreshAgents();
  const agent = owner();
  if (!agent) return false;
  requestAgentPage(agent.id, "conversation", undefined, true);
  return openAgent(host, agent);
}

/** Look at the agent's week now, in a chat of its own. */
export async function reviewAgent(agent: Pick<ScheduleTaskDto, "id">): Promise<void> {
  try { putAgent(await api.scheduleReview(agent.id)); } catch (cause) { fail(cause); }
}

/** The person's answer to a proposed change; false when it did not go out. */
export async function answerProposal(agent: Pick<ScheduleTaskDto, "id">, proposalId: string, accepted: boolean | null): Promise<boolean> {
  try {
    putAgent(await api.scheduleProposal(agent.id, proposalId, accepted));
    return true;
  } catch {
    // The agent may have been changed meanwhile: then it is asked no more.
    void refreshAgents();
    return false;
  }
}

/** The agents' home: what waits for the person, across projects. */
export function openAgentsHome(host: WebPackageHost): boolean {
  return host.navigation.openPage?.(AGENTS_PAGE_ID, null) ?? false;
}

export function openNewAgent(host: WebPackageHost, projectId?: string): boolean {
  return host.navigation.openPage?.(AGENTS_PAGE_ID, NEW_AGENT_RESOURCE, projectId ? { projectId } : {}) ?? false;
}

/** Why the agent refused a message it could not take as it stands, in the
 *  person's language; other failures keep the server's words. */
const RUN_REFUSALS: Partial<Record<string, Parameters<typeof tr>[0]>> = {
  /** The waiting messages would pass what one run carries. */
  "payload-too-large": "agents.refusedQueueFull",
  /** A one-off run of a file version waits for the run in progress. */
  conflict: "agents.refusedVersionWaiting",
  /** The agents are stopping or starting again (a wake without words cannot
   *  wait; the person's words are kept and sent after the restart). */
  unavailable: "agents.refusedRestarting",
  /** The older conversation chosen to go back to cannot be continued. */
  "conversation-unavailable": "agents.refusedConversationGone",
  /** Closing waits for nothing: a run works or a message already waits. */
  busy: "agents.refusedCloseBusy",
};

function runRefusal(cause: unknown): unknown {
  const code = (cause as { code?: unknown } | null)?.code;
  const key = typeof code === "string" ? RUN_REFUSALS[code] : undefined;
  return key ? new Error(tr(key)) : cause;
}

/** Start a run now, with the person's words (and files) when there are any.
 *  `continuation` says whether they go on in the current conversation. */
export async function runAgent(
  agent: ScheduleTaskDto,
  input?: string,
  options?: { continuation?: AgentContinuationDto; sessionId?: string; attachments?: AttachmentRef[]; clientId?: string },
): Promise<boolean> {
  try {
    putAgent(await api.scheduleRun(agent.id, input, options));
    void refreshAgents();
    return true;
  } catch (cause) {
    return fail(runRefusal(cause));
  }
}

/** The same from the list of its tasks, where its runs are out of sight: one
 *  that could not even begin is said at once. False: nothing was taken up, so
 *  what was asked stays where it is. */
export async function runTask(agent: ScheduleTaskDto, input?: string): Promise<boolean> {
  const known = new Set(agent.history?.map(({ runId }) => runId));
  try {
    const task = await api.scheduleRun(agent.id, input);
    putAgent(task);
    void refreshAgents();
    const run = task.history?.find(({ runId, trigger, status }) => trigger === "manual" && status === "failed" && !known.has(runId));
    return !run || fail(new Error([failureTitle(run), failureDetail(run)].filter(Boolean).join(": ")));
  } catch (cause) {
    return fail(runRefusal(cause));
  }
}

/** Deliver the person's words from the standing stream: throw on refusal so
 *  the stream keeps the words with their way to try again, and report that
 *  the server queued them behind the run at work. */
export async function deliverAgentMessage(
  agent: ScheduleTaskDto,
  input: string | undefined,
  options: { continuation?: AgentContinuationDto; sessionId?: string; attachments?: AttachmentRef[]; clientId?: string; shown?: string },
): Promise<{ queued: boolean }> {
  try {
    const task = await api.scheduleRun(agent.id, input, options);
    putAgent(task);
    void refreshAgents();
    const queued = (task.queued ?? []).some((message) => !!options.clientId && message.id === options.clientId);
    return { queued };
  } catch (cause) {
    fail(runRefusal(cause));
    throw cause;
  }
}

/** Change one message that waits for the run at work, or take it back. "read"
 *  when the agent has begun with it meanwhile: nothing was changed. */
export async function changeQueuedMessage(agent: ScheduleTaskDto, messageId: string, text: string | null): Promise<"done" | "read"> {
  try {
    putAgent(await api.scheduleQueuedChange(agent.id, messageId, text));
    return "done";
  } catch (cause) {
    void refreshAgents();
    if ((cause as { code?: unknown } | null)?.code === "already-read") return "read";
    fail(cause);
    throw cause;
  }
}

/** The waiting messages go now, whatever the agent is doing. */
export async function sendQueuedMessages(agent: ScheduleTaskDto): Promise<boolean> {
  try {
    putAgent(await api.scheduleQueuedSend(agent.id));
    void refreshAgents();
    return true;
  } catch (cause) {
    return fail(cause);
  }
}

/** Keep the person's words for the agent's next wake; nothing runs now. */
export async function setAsideForNextWake(agent: ScheduleTaskDto, text: string): Promise<boolean> {
  try {
    putAgent(await api.scheduleNextWake(agent.id, text));
    return true;
  } catch (cause) {
    return fail(cause);
  }
}

/** Put a request waiting for the next wake in other words. */
export async function changeWakeNote(agent: ScheduleTaskDto, noteId: string, text: string): Promise<boolean> {
  const nextWake = (agent.nextWake ?? []).map((note) => (note.id === noteId ? { ...note, text } : note));
  try {
    await optimistic(agent.id, { nextWake }, () => api.scheduleNextWakeChange(agent.id, noteId, text));
    return true;
  } catch (cause) {
    return fail(cause);
  }
}

/** Take back a request waiting for the next wake. */
export async function dropWakeNote(agent: ScheduleTaskDto, noteId: string): Promise<boolean> {
  const nextWake = (agent.nextWake ?? []).filter((note) => note.id !== noteId);
  try {
    await optimistic(agent.id, { nextWake }, () => api.scheduleNextWakeDrop(agent.id, noteId));
    return true;
  } catch (cause) {
    return fail(cause);
  }
}

/** Give the agent something to look after all the time. */
export async function addDuty(agent: ScheduleTaskDto, text: string): Promise<boolean> {
  try {
    putAgent(await api.scheduleDutyAdd(agent.id, text));
    return true;
  } catch (cause) {
    return fail(cause);
  }
}

/** Put it in other words; null takes it off the list. */
export async function changeDuty(agent: ScheduleTaskDto, dutyId: string, text: string | null): Promise<boolean> {
  const duties = (agent.duties ?? []).flatMap((duty) => (duty.id !== dutyId ? duty : text === null ? [] : { ...duty, text }));
  try {
    await optimistic(agent.id, { duties }, () => (text === null ? api.scheduleDutyDrop(agent.id, dutyId) : api.scheduleDutyChange(agent.id, dutyId, text)));
    return true;
  } catch (cause) {
    return fail(cause);
  }
}

export async function stopAgent(agent: ScheduleTaskDto): Promise<boolean> {
  try {
    await api.scheduleStop(agent.id);
    void refreshAgents();
    return true;
  } catch (cause) {
    return fail(cause);
  }
}

export async function pauseAgent(agent: ScheduleTaskDto, pause: boolean): Promise<boolean> {
  try {
    await optimistic(agent.id, { enabled: !pause }, () => api.schedulePause(agent.id, pause));
    return true;
  } catch (cause) {
    return fail(cause);
  }
}

/** Everything the agent filed so far counts as read. */
export async function markAgentRead(agent: ScheduleTaskDto): Promise<boolean> {
  const at = newestReportAt(agent);
  if (at === undefined || (agent.seenAt ?? 0) >= at) return true;
  try {
    await optimistic(agent.id, { seenAt: at }, () => api.scheduleSeen(agent.id, at));
    return true;
  } catch (cause) {
    return fail(cause);
  }
}

export async function renameAgent(agent: ScheduleTaskDto, title: string): Promise<boolean> {
  const next = title.trim();
  if (!next || next === agentName(agent)) return true;
  try {
    await optimistic(agent.id, { title: next }, () => api.scheduleUpdate(agent.id, { title: next }));
    return true;
  } catch (cause) {
    return fail(cause);
  }
}

const routeWrites = new Map<string, Promise<boolean>>();
/** The route an agent had before the composer changed it, until its settings have seen the change. */
const routesBefore = new Map<string, AgentRoute>();

/** Choose what the agent runs on, from its composer. Choices are saved one
 *  after another, so the last one made is the one that stays. */
export function setAgentRoute(agent: ScheduleTaskDto, route: AgentRoute): Promise<boolean> {
  const write = async (): Promise<boolean> => {
    const before = routeOfTask(agentsSnapshot().agents?.find((item) => item.id === agent.id) ?? agent);
    const harness = route.harness.mode === "pinned" ? route.harness : undefined;
    try {
      await optimistic(agent.id, { model: route.model, harness }, () => api.scheduleUpdate(agent.id, { model: route.model ?? null, harness: harness ?? null }));
      if (!routesBefore.has(agent.id)) routesBefore.set(agent.id, before);
      return true;
    } catch (cause) {
      return fail(cause);
    }
  };
  const saved = (routeWrites.get(agent.id) ?? Promise.resolve(true)).then(write);
  routeWrites.set(agent.id, saved);
  void saved.then(() => { if (routeWrites.get(agent.id) === saved) routeWrites.delete(agent.id); });
  return saved;
}

/** Words go out on the route shown: false when the choice being saved was refused. */
export const agentRouteSaved = (agentId: string): Promise<boolean> => routeWrites.get(agentId) ?? Promise.resolve(true);

/** The route unsaved settings should follow: the composer changed the one they
 *  began with. Settings with a choice of their own keep it. Asked once per change. */
export function takeRouteChange(agent: ScheduleTaskDto, draft: AgentRoute): AgentRoute | null {
  const before = routesBefore.get(agent.id);
  if (!before || routeWrites.has(agent.id)) return null;
  routesBefore.delete(agent.id);
  const now = routeOfTask(agent);
  return sameRoute(draft, before) && !sameRoute(draft, now) ? now : null;
}

/** A paused copy, so two agents never wake for the same job by accident. */
export async function duplicateAgent(agent: ScheduleTaskDto): Promise<ScheduleTaskDto | null> {
  const draft = draftFromTask(agent, getLocale());
  try {
    const created = await api.scheduleCreate(draftToInput({ ...draft, name: tr("agents.copyOfValue", { name: draft.name }) }, false));
    putAgent(created);
    void refreshAgents();
    return created;
  } catch (cause) {
    fail(cause);
    return null;
  }
}

/** Asks first; repository agents are removed by deleting their file. */
export async function deleteAgent(agent: ScheduleTaskDto): Promise<boolean> {
  if (!await deletePlannerTask(agent)) return false;
  dropAgent(agent.id);
  void refreshAgents();
  return true;
}
