// The task record, its stages and its two chat events. Browser-safe and pure:
// the server rules and the interface read the same definitions.

export const TEAM_TASKS_PACKAGE_ID = "team-tasks";
export const TEAM_TASKS_PATH = "/api/team-tasks";
export const TEAM_TASK_CREATED_EVENT = "team-task/created";
export const TEAM_TASK_UPDATED_EVENT = "team-task/updated";

export const TEAM_TASK_STAGES = ["brief", "plan", "build", "review", "release", "done"] as const;
export type TeamTaskStage = (typeof TEAM_TASK_STAGES)[number];

export const TEAM_TASK_TITLE_MAX = 200;
export const TEAM_TASK_BRIEF_MAX = 8000;
export const TEAM_TASK_SOURCES_MAX = 50;
export const TEAM_TASK_HISTORY_MAX = 50;
export const TEAM_TASK_OPERATION_ID_MAX = 128;

export interface TeamTaskHistoryEntry {
  stage: TeamTaskStage;
  by: string;
  at: number;
}

export interface TeamTask {
  /** Server-made uuid. */
  id: string;
  /** The people conversation it was made in. */
  conversationId: string;
  /** `person/message` seqs it was made from. */
  sourceSeqs: number[];
  title: string;
  brief: string;
  /** User id from the authenticated context. */
  createdBy: string;
  builder: string;
  /** Never the builder. */
  reviewer?: string;
  /** Where it is built; set at start at the latest. */
  projectId?: string;
  /** The builder's chat, once started. */
  sessionId?: string;
  /** The `person/message` that told the conversation about the task (the
   *  title, mentioning builder and reviewer); absent when it could not post. */
  noticeSeq?: number;
  /** "brief" until started. */
  stage: TeamTaskStage;
  createdAt: number;
  updatedAt: number;
  /** Append-only; the newest `TEAM_TASK_HISTORY_MAX` entries. */
  history: TeamTaskHistoryEntry[];
}

export interface TeamTaskCreateInput {
  conversationId: string;
  sourceSeqs: number[];
  title: string;
  brief?: string;
  builder: string;
  reviewer?: string;
  projectId?: string;
  clientOperationId?: string;
}

export interface TeamTaskCreatedData {
  task: TeamTask;
}

export interface TeamTaskUpdatedData {
  taskId: string;
  stage: TeamTaskStage;
  sessionId?: string;
  projectId?: string;
  by: string;
  task: TeamTask;
}

export const isTeamTaskStage = (value: unknown): value is TeamTaskStage =>
  typeof value === "string" && (TEAM_TASK_STAGES as readonly string[]).includes(value);

/** Builder, reviewer and creator: the three people a task belongs to. */
export const isTaskPerson = (task: TeamTask, userId: string | undefined): boolean =>
  Boolean(userId) && (task.builder === userId || task.reviewer === userId || task.createdBy === userId);

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const time = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A well-formed task from stored or wire data, else undefined. */
export function parseTeamTask(value: unknown): TeamTask | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!text(raw.id) || !text(raw.conversationId) || !text(raw.title) || typeof raw.brief !== "string"
    || !text(raw.createdBy) || !text(raw.builder) || !isTeamTaskStage(raw.stage)
    || !time(raw.createdAt) || !time(raw.updatedAt) || !Array.isArray(raw.sourceSeqs)) return undefined;
  const history = Array.isArray(raw.history)
    ? raw.history.flatMap((entry): TeamTaskHistoryEntry[] => {
      const item = entry as Partial<TeamTaskHistoryEntry> | null;
      return item && isTeamTaskStage(item.stage) && text(item.by) && time(item.at)
        ? [{ stage: item.stage, by: item.by, at: item.at }]
        : [];
    })
    : [];
  return {
    id: raw.id,
    conversationId: raw.conversationId,
    sourceSeqs: raw.sourceSeqs.filter((seq): seq is number => Number.isSafeInteger(seq) && (seq as number) > 0),
    title: raw.title,
    brief: raw.brief,
    createdBy: raw.createdBy,
    builder: raw.builder,
    ...(text(raw.reviewer) ? { reviewer: raw.reviewer } : {}),
    ...(text(raw.projectId) ? { projectId: raw.projectId } : {}),
    ...(text(raw.sessionId) ? { sessionId: raw.sessionId } : {}),
    ...(Number.isSafeInteger(raw.noticeSeq) && (raw.noticeSeq as number) > 0 ? { noticeSeq: raw.noticeSeq as number } : {}),
    stage: raw.stage,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    history,
  };
}
