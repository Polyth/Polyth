// The browser's copy of the tasks this reader has seen: their own, those of an
// open conversation, and whatever live chat events carry. Rows, the header line
// and the timeline block read this one store.
import { useSyncExternalStore } from "react";
import type { SessionEvent } from "@polyth/contracts";
import { createApiTransport, type Unregister, type WebPackageHost } from "@polyth/web-sdk";
import {
  parseTeamTask,
  TEAM_TASK_CREATED_EVENT,
  TEAM_TASK_UPDATED_EVENT,
  TEAM_TASKS_PATH,
  type TeamTask,
  type TeamTaskCreateInput,
  type TeamTaskStage,
} from "../src/model.ts";
import type { TaskPersonChoice } from "./logic.ts";

const api = createApiTransport();
const POLL_MS = 60_000;

interface State {
  /** The reader's user id, once the server has said it. */
  me: string | undefined;
  tasks: ReadonlyMap<string, TeamTask>;
  /** The task each chat builds, derived once per change for row lookups. */
  bySession: ReadonlyMap<string, TeamTask>;
}

const empty = (): State => ({ me: undefined, tasks: new Map(), bySession: new Map() });
let state: State = empty();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void): Unregister => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Takes tasks from the server or a live event; an older copy never replaces a
 *  newer one. */
export function acceptTasks(incoming: readonly unknown[], me?: string): void {
  let tasks: Map<string, TeamTask> | null = null;
  for (const value of incoming) {
    const task = parseTeamTask(value);
    if (!task) continue;
    const known = (tasks ?? state.tasks).get(task.id);
    if (known && (known.updatedAt > task.updatedAt || JSON.stringify(known) === JSON.stringify(task))) continue;
    tasks ??= new Map(state.tasks);
    tasks.set(task.id, task);
  }
  if (!tasks && (me === undefined || me === state.me)) return;
  const next = tasks ?? state.tasks;
  state = {
    me: me ?? state.me,
    tasks: next,
    bySession: tasks
      ? new Map([...next.values()].flatMap((task) => task.sessionId ? [[task.sessionId, task] as const] : []))
      : state.bySession,
  };
  for (const listener of listeners) listener();
}

export const teamTasksState = (): State => state;

export function useTeamTasks(): State {
  return useSyncExternalStore(subscribe, teamTasksState, teamTasksState);
}

export function useSessionTask(sessionId: string): TeamTask | undefined {
  const read = () => state.bySession.get(sessionId);
  return useSyncExternalStore(subscribe, read, read);
}

export async function refreshTasks(query: string): Promise<void> {
  const result = await api.get<{ tasks: unknown[]; me?: string }>(`${TEAM_TASKS_PATH}?${query}`);
  acceptTasks(Array.isArray(result?.tasks) ? result.tasks : [], result?.me);
}

export const refreshConversationTasks = (sessionId: string): Promise<void> =>
  refreshTasks(`conversationId=${encodeURIComponent(sessionId)}`);

/** Whether the server lets this reader open a chat the shell has not listed. */
export async function canReadChat(sessionId: string): Promise<boolean> {
  try {
    await refreshTasks(`sessionId=${encodeURIComponent(sessionId)}`);
    return true;
  } catch {
    return false;
  }
}

const post = async (path: string, body: object): Promise<TeamTask> => {
  const result = await api.post<{ task: TeamTask }>(path, body);
  acceptTasks([result.task]);
  return result.task;
};

export const createTask = (input: TeamTaskCreateInput): Promise<TeamTask> => post(TEAM_TASKS_PATH, input);
export const startTask = (taskId: string, sessionId: string): Promise<TeamTask> =>
  post(`${TEAM_TASKS_PATH}/${encodeURIComponent(taskId)}/start`, { sessionId });
export const moveTask = (taskId: string, stage: TeamTaskStage): Promise<TeamTask> =>
  post(`${TEAM_TASKS_PATH}/${encodeURIComponent(taskId)}/stage`, { stage });

/** The other people who can open a conversation (the host's mention list). */
export async function loadPeople(sessionId: string): Promise<TaskPersonChoice[]> {
  const result = await api.get<{ items?: TaskPersonChoice[] }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/mention-candidates`,
  );
  return Array.isArray(result?.items) ? result.items.filter((item) => typeof item?.userId === "string") : [];
}

export const ingestEvent = (event: SessionEvent): void => {
  if (event.type !== TEAM_TASK_CREATED_EVENT && event.type !== TEAM_TASK_UPDATED_EVENT) return;
  acceptTasks([(event.data as { task?: unknown }).task]);
};

/** Keep the reader's own tasks current while the package is active. */
export function connectTasks(host: WebPackageHost): Unregister {
  const refresh = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    void refreshTasks("mine=1").catch(() => { /* keep the last known tasks */ });
  };
  refresh();
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", refresh);
  const timer = setInterval(refresh, POLL_MS);
  const offEvents = host.sessions.subscribeEvents(ingestEvent);
  return () => {
    clearInterval(timer);
    offEvents();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", refresh);
  };
}

/** Test seam: forget everything. */
export function resetTeamTasks(): void {
  state = empty();
  for (const listener of listeners) listener();
}
