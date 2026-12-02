// Pure decisions behind the interface: the stage line, the card's fold over a
// task's later events, the New task dialog's defaults and what a reader may do.
import { CONVERSATION_SESSION_STARTED_EVENT, PERSON_MESSAGE_EVENT, type SessionEvent } from "@polyth/contracts";
import type { ConversationStartRequest } from "@polyth/web-sdk";
import {
  isTaskPerson,
  parseTeamTask,
  TEAM_TASK_BRIEF_MAX,
  TEAM_TASK_CREATED_EVENT,
  TEAM_TASK_SOURCES_MAX,
  TEAM_TASK_STAGES,
  TEAM_TASK_UPDATED_EVENT,
  type TeamTask,
  type TeamTaskStage,
} from "../src/model.ts";

/** The stages the card draws. "done" is all of them passed, not a sixth step. */
export const STAGE_LINE = TEAM_TASK_STAGES.filter((stage) => stage !== "done");

export type StageState = "done" | "current" | "later";

export function stageLine(stage: TeamTaskStage): Array<{ stage: TeamTaskStage; state: StageState }> {
  const at = stage === "done" ? STAGE_LINE.length : STAGE_LINE.indexOf(stage);
  return STAGE_LINE.map((step, index) => ({
    stage: step,
    state: index < at ? "done" : index === at ? "current" : "later",
  }));
}

const taskOf = (event: SessionEvent): TeamTask | undefined =>
  parseTeamTask((event.data as { task?: unknown }).task);

/** The task a `team-task/created` event started, as its later updates leave it. */
export function foldTask(created: SessionEvent, events: readonly SessionEvent[]): TeamTask | undefined {
  if (created.type !== TEAM_TASK_CREATED_EVENT) return undefined;
  let task = taskOf(created);
  if (!task) return undefined;
  let seq = created.seq;
  for (const event of events) {
    if (event.type !== TEAM_TASK_UPDATED_EVENT || event.sessionId !== created.sessionId || event.seq <= seq) continue;
    const next = taskOf(event);
    if (next?.id !== task.id) continue;
    task = next;
    seq = event.seq;
  }
  return task;
}

/** Host rows the task's block already says, so the conversation does not
 *  repeat the title under it: the message that announced the task and, once
 *  started, the host's link to the chat it is built in (the block opens it). */
export function coveredSeqs(created: SessionEvent, events: readonly SessionEvent[]): number[] {
  const task = foldTask(created, events);
  if (!task) return [];
  const seqs = task.noticeSeq === undefined ? [] : [task.noticeSeq];
  if (task.sessionId) {
    for (const event of events) {
      if (event.type === CONVERSATION_SESSION_STARTED_EVENT && event.sessionId === created.sessionId
        && (event.data as { sessionId?: unknown }).sessionId === task.sessionId) seqs.push(event.seq);
    }
  }
  return seqs;
}

/** The task a chat builds, as the chat's own history last recorded it. */
export function sessionTask(sessionId: string, events: readonly SessionEvent[]): TeamTask | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type !== TEAM_TASK_UPDATED_EVENT || event.sessionId !== sessionId) continue;
    const task = taskOf(event);
    if (task?.sessionId === sessionId) return task;
  }
  return undefined;
}

/** Whichever copy of one task changed last. */
export const newerTask = (task: TeamTask, other: TeamTask | undefined): TeamTask =>
  other && other.id === task.id && other.updatedAt > task.updatedAt ? other : task;

export interface TaskPersonChoice {
  userId: string;
  name?: string;
}

export interface SourceMessage {
  seq: number;
  text: string;
  author?: string;
}

/** The chosen person messages, in conversation order. */
export function sourceMessages(events: readonly SessionEvent[], seqs: readonly number[]): SourceMessage[] {
  const wanted = new Set(seqs);
  return events
    .filter((event) => event.type === PERSON_MESSAGE_EVENT && wanted.has(event.seq))
    .sort((left, right) => left.seq - right.seq)
    .map((event) => {
      const data = event.data as { text?: unknown; author?: { userId?: unknown } };
      return {
        seq: event.seq,
        text: typeof data.text === "string" ? data.text : "",
        ...(typeof data.author?.userId === "string" ? { author: data.author.userId } : {}),
      };
    });
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

export const TITLE_PREFILL_MAX = 80;

/** Cut at a character boundary, never inside a surrogate pair. */
const clip = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const characters = [...text];
  let out = "";
  for (const character of characters) {
    if (out.length + character.length > max - 1) break;
    out += character;
  }
  return `${out.trimEnd()}…`;
};

export interface TaskDraft {
  title: string;
  brief: string;
  builder: string;
  /** Empty means nobody yet. */
  reviewer: string;
}

export function draftDefaults(
  messages: readonly SourceMessage[],
  selfId: string,
  people: readonly TaskPersonChoice[],
): TaskDraft {
  const lines = messages.map((message) => oneLine(message.text)).filter(Boolean);
  const author = messages[0]?.author;
  const builder = author && (author === selfId || people.some((person) => person.userId === author)) ? author : selfId;
  return {
    title: clip(lines[0] ?? "", TITLE_PREFILL_MAX),
    brief: clip(lines.join("\n"), TEAM_TASK_BRIEF_MAX),
    builder,
    reviewer: builder === selfId ? "" : selfId,
  };
}

/** A new builder may not also review. */
export const withBuilder = (draft: TaskDraft, builder: string): TaskDraft => ({
  ...draft,
  builder,
  reviewer: draft.reviewer === builder ? "" : draft.reviewer,
});

/** The most messages one task may be made from. */
export const canMakeTask = (seqs: readonly number[]): boolean =>
  seqs.length > 0 && seqs.length <= TEAM_TASK_SOURCES_MAX;

export interface TaskActions {
  /** The builder, while no chat builds it: the one filled button. */
  start: boolean;
  /** A started task, for a reader who can open its chat. */
  openChat: boolean;
  /** The stages "Move to…" offers; empty for a reader who is not on the task. */
  moves: TeamTaskStage[];
}

export function taskActions(task: TeamTask, selfId: string | undefined, canOpenChat: boolean): TaskActions {
  return {
    start: !task.sessionId && task.stage !== "done" && Boolean(selfId) && task.builder === selfId,
    openChat: Boolean(task.sessionId) && canOpenChat,
    moves: isTaskPerson(task, selfId)
      ? TEAM_TASK_STAGES.filter((stage) => stage !== task.stage && !(stage === "brief" && task.sessionId))
      : [],
  };
}

/** Where a new task is built unless the person says otherwise: the workspace
 *  project, else the first project. Never their personal one while another
 *  exists: the builder and reviewer cannot open it. */
export function defaultProjectId(
  projects: ReadonlyArray<{ id: string; personal?: true }>,
  workspaceId: string | null,
): string | undefined {
  return (projects.find((project) => project.id === workspaceId && !project.personal)
    ?? projects.find((project) => !project.personal)
    ?? projects[0])?.id;
}

/** What Start asks the host's dialog for: the task's messages and words, a chat
 *  that begins private, and one operation id per task, so pressing Start again
 *  answers the same chat instead of making a second one. */
export function startRequest(task: TeamTask): ConversationStartRequest {
  return {
    sessionId: task.conversationId,
    sourceSeqs: task.sourceSeqs,
    title: task.title,
    prompt: task.brief,
    ...(task.projectId ? { projectId: task.projectId } : {}),
    participants: "none",
    clientOperationId: `team-task-start:${task.id}`,
  };
}
