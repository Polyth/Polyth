// One Space's tasks on disk, and the access rules around them. Every chat and
// project is read through the caller's scoped services, so a person sees and
// moves only what they may; a task of another Space, or one the caller may not
// see, answers exactly like a missing one.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  CONVERSATION_SESSION_STARTED_EVENT,
  PERSON_MESSAGE_EVENT,
  SESSION_PURPOSE_CONVERSATION,
  sessionAccessAtLeast,
  type JsonObject,
  type ProjectService,
  type SessionProjection,
  type SessionService,
  type SpaceContext,
  type SpaceStorage,
} from "@polyth/contracts";
import { atomicWriteSync, type AppendEventOptions } from "@polyth/plugins";
import {
  isTaskPerson,
  isTeamTaskStage,
  parseTeamTask,
  TEAM_TASK_BRIEF_MAX,
  TEAM_TASK_CREATED_EVENT,
  TEAM_TASK_HISTORY_MAX,
  TEAM_TASK_OPERATION_ID_MAX,
  TEAM_TASK_SOURCES_MAX,
  TEAM_TASK_TITLE_MAX,
  TEAM_TASK_UPDATED_EVENT,
  TEAM_TASKS_PACKAGE_ID,
  type TeamTask,
  type TeamTaskStage,
} from "./model.ts";

const DOCUMENT_FILE = "tasks.json";
const ID_MAX = 200;

export interface TeamTasksDeps {
  storage(space: SpaceContext): SpaceStorage;
  /** The caller's own view of the Space's chats and projects. */
  forSpace(space: SpaceContext): { sessions: SessionService; projects: ProjectService };
  /** The host's persist-then-broadcast package event append. */
  append(sessionId: string, type: string, data: JsonObject, opts: AppendEventOptions): Promise<unknown>;
  now?(): number;
  id?(): string;
}

export type TeamTasksQuery = { conversationId: string } | { sessionId: string } | { mine: true };

export interface TeamTasksService {
  create(space: SpaceContext, input: Record<string, unknown>): Promise<TeamTask>;
  list(space: SpaceContext, query: TeamTasksQuery): Promise<TeamTask[]>;
  start(space: SpaceContext, taskId: string, sessionId: unknown): Promise<TeamTask>;
  move(space: SpaceContext, taskId: string, stage: unknown): Promise<TeamTask>;
}

interface TaskDocument {
  version: 1;
  tasks: TeamTask[];
  /** Create receipts: who asked, under which client id, and the task made. */
  operations: Array<{ userId: string; operationId: string; taskId: string }>;
}

const fail = (code: "invalid-input" | "forbidden" | "not-found" | "conflict", message: string): Error =>
  Object.assign(new Error(message), { code });
const invalid = (message: string): Error => fail("invalid-input", message);
const taskNotFound = (): Error => fail("not-found", "Task not found");
const chatNotFound = (): Error => fail("not-found", "Chat not found");
const isNotFound = (cause: unknown): boolean => (cause as { code?: unknown } | null)?.code === "not-found";

const requiredId = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value || value.length > ID_MAX) throw invalid(`${name} is required`);
  return value;
};
const optionalId = (value: unknown, name: string): string | undefined =>
  value === undefined || value === null || value === "" ? undefined : requiredId(value, name);

/** A scoped read has no `sharing` only when there is one person (no canonical
 *  identity) or for server work: both may do anything with the chat. */
const accessOf = (row: SessionProjection) => row.sharing?.access ?? "manage";

export function createTeamTasksService(deps: TeamTasksDeps): TeamTasksService {
  const now = deps.now ?? Date.now;
  const newId = deps.id ?? randomUUID;
  // One writer per Space in this process; read-modify-write never interleaves,
  // and a task's events are appended in the order its changes were stored.
  const queues = new Map<string, Promise<unknown>>();
  const serial = <T>(space: SpaceContext, run: () => Promise<T>): Promise<T> => {
    const result = (queues.get(space.spaceId) ?? Promise.resolve()).then(run);
    const settled = result.catch(() => undefined);
    queues.set(space.spaceId, settled);
    void settled.then(() => { if (queues.get(space.spaceId) === settled) queues.delete(space.spaceId); });
    return result;
  };

  const pathFor = (space: SpaceContext): string => {
    const storage = deps.storage(space);
    storage.packageDir(TEAM_TASKS_PACKAGE_ID);
    return storage.path(`packages/${TEAM_TASKS_PACKAGE_ID}/${DOCUMENT_FILE}`);
  };

  // Read from disk every time: the file is the only state.
  const read = (space: SpaceContext): TaskDocument => {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(pathFor(space), "utf8")) as unknown;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, tasks: [], operations: [] };
      throw cause;
    }
    const document = raw as Partial<TaskDocument> | null;
    // A file this version cannot read is never overwritten.
    if (!document || document.version !== 1 || !Array.isArray(document.tasks)) throw new Error("unreadable team tasks file");
    return {
      version: 1,
      tasks: document.tasks.map((item) => {
        const task = parseTeamTask(item);
        if (!task) throw new Error("unreadable team tasks file");
        return task;
      }),
      operations: Array.isArray(document.operations) ? document.operations : [],
    };
  };

  const write = (space: SpaceContext, document: TaskDocument): void => {
    atomicWriteSync(pathFor(space), `${JSON.stringify(document, null, 2)}\n`);
  };

  /** The caller's view of one chat, or undefined when they cannot open it. */
  const openable = async (space: SpaceContext, sessionId: string): Promise<SessionProjection | undefined> => {
    try {
      return await deps.forSpace(space).sessions.snapshot(sessionId) ?? undefined;
    } catch (cause) {
      if (isNotFound(cause)) return undefined;
      throw cause;
    }
  };

  /** The task's three people always see it; others only through its conversation. */
  const visibleTasks = async (space: SpaceContext, tasks: readonly TeamTask[]): Promise<TeamTask[]> => {
    const conversations = new Map<string, boolean>();
    const out: TeamTask[] = [];
    for (const task of tasks) {
      if (!isTaskPerson(task, space.userId)) {
        let open = conversations.get(task.conversationId);
        if (open === undefined) {
          open = Boolean(await openable(space, task.conversationId));
          conversations.set(task.conversationId, open);
        }
        if (!open) continue;
      }
      out.push(task);
    }
    return out;
  };

  /**
   * Whether the caller owns the chat. A reader's view names an owner only when
   * it is another person (`sharing.owner` is absent for their own chats and for
   * chats server work made alike), so absence proves nothing. The proof is the
   * host's own record: the conversation's `conversation/session-started` for
   * this chat, stamped with the person who started it and thereby owns it.
   */
  const ownsChat = async (space: SpaceContext, conversationId: string, chat: SessionProjection): Promise<boolean> => {
    const owner = chat.sharing?.owner;
    if (owner && owner.userId !== space.userId) return false;
    let events;
    try {
      events = await deps.forSpace(space).sessions.events(conversationId);
    } catch (cause) {
      if (isNotFound(cause)) throw chatNotFound();
      throw cause;
    }
    return events.some((event) => {
      if (event.type !== CONVERSATION_SESSION_STARTED_EVENT) return false;
      const data = event.data as { sessionId?: unknown; startedBy?: { userId?: unknown } };
      return data.sessionId === chat.id && data.startedBy?.userId === space.userId;
    });
  };

  const visibleTask = async (space: SpaceContext, taskId: string): Promise<TeamTask> => {
    const task = read(space).tasks.find((item) => item.id === taskId);
    if (!task || (await visibleTasks(space, [task])).length === 0) throw taskNotFound();
    return task;
  };

  // The store is the record; an event that cannot be appended (an archived
  // chat) never undoes a change that already happened.
  const append = async (sessionId: string, type: string, data: object): Promise<void> => {
    try {
      await deps.append(sessionId, type, structuredClone(data) as JsonObject, {
        ignorable: true,
        producerPlugin: TEAM_TASKS_PACKAGE_ID,
      });
    } catch (cause) {
      console.warn(`[polyth] team tasks: ${type} was not appended`, (cause as Error)?.message);
    }
  };

  const appendUpdated = async (task: TeamTask, by: string): Promise<void> => {
    const data = {
      taskId: task.id,
      stage: task.stage,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      ...(task.projectId ? { projectId: task.projectId } : {}),
      by,
      task,
    };
    await append(task.conversationId, TEAM_TASK_UPDATED_EVENT, data);
    if (task.sessionId) await append(task.sessionId, TEAM_TASK_UPDATED_EVENT, data);
  };

  /** Applies one change to a stored task inside the Space's queue. `change`
   *  returns undefined when there is nothing to do. */
  const update = (
    space: SpaceContext,
    taskId: string,
    change: (task: TeamTask, all: readonly TeamTask[], at: number) => TeamTask | undefined,
  ): Promise<TeamTask> => serial(space, async () => {
    const document = read(space);
    const index = document.tasks.findIndex((item) => item.id === taskId);
    const task = document.tasks[index];
    if (!task) throw taskNotFound();
    const at = now();
    const changed = change(task, document.tasks, at);
    if (!changed) return task;
    const next: TeamTask = {
      ...changed,
      updatedAt: at,
      history: changed.stage === task.stage
        ? task.history
        : [...task.history, { stage: changed.stage, by: space.userId, at }].slice(-TEAM_TASK_HISTORY_MAX),
    };
    write(space, { ...document, tasks: document.tasks.with(index, next) });
    await appendUpdated(next, space.userId);
    return next;
  });

  const parseCreate = (input: Record<string, unknown>) => {
    const conversationId = requiredId(input.conversationId, "conversationId");
    const seqs = input.sourceSeqs;
    if (!Array.isArray(seqs) || seqs.length === 0 || seqs.length > TEAM_TASK_SOURCES_MAX
      || !seqs.every((seq) => Number.isSafeInteger(seq) && (seq as number) > 0)
      || new Set(seqs).size !== seqs.length) {
      throw invalid(`sourceSeqs must list 1 to ${TEAM_TASK_SOURCES_MAX} different messages`);
    }
    const sourceSeqs = (seqs as number[]).toSorted((left, right) => left - right);
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title || title.length > TEAM_TASK_TITLE_MAX) throw invalid(`title must be 1 to ${TEAM_TASK_TITLE_MAX} characters`);
    if (input.brief !== undefined && typeof input.brief !== "string") throw invalid("brief must be text");
    const brief = (input.brief ?? "").trim();
    if (brief.length > TEAM_TASK_BRIEF_MAX) throw invalid(`brief must be at most ${TEAM_TASK_BRIEF_MAX} characters`);
    const operationId = input.clientOperationId;
    if (operationId !== undefined
      && (typeof operationId !== "string" || !operationId || operationId.length > TEAM_TASK_OPERATION_ID_MAX)) {
      throw invalid("clientOperationId is not valid");
    }
    return {
      conversationId,
      sourceSeqs,
      title,
      brief,
      builder: requiredId(input.builder, "builder"),
      reviewer: optionalId(input.reviewer, "reviewer"),
      projectId: optionalId(input.projectId, "projectId"),
      operationId: operationId as string | undefined,
    };
  };

  return {
    async create(space, raw) {
      const input = parseCreate(raw);
      const { sessions, projects } = deps.forSpace(space);
      const conversation = await openable(space, input.conversationId);
      if (!conversation) throw chatNotFound();
      if (!sessionAccessAtLeast(accessOf(conversation), "collaborate")) {
        throw fail("forbidden", "You can view this chat but not work in it");
      }
      const replayOf = (document: TaskDocument): TeamTask | undefined => {
        const receipt = input.operationId === undefined ? undefined : document.operations
          .find((item) => item.userId === space.userId && item.operationId === input.operationId);
        if (!receipt) return undefined;
        const task = document.tasks.find((item) => item.id === receipt.taskId);
        if (!task || task.conversationId !== input.conversationId) throw fail("conflict", "clientOperationId was already used");
        return task;
      };
      const replayed = replayOf(read(space));
      if (replayed) return replayed;
      if (conversation.purpose !== SESSION_PURPOSE_CONVERSATION) throw invalid("Tasks are made in a conversation between people");
      if (conversation.status === "archived") throw fail("conflict", "This conversation is archived");

      const events = await sessions.events(input.conversationId, input.sourceSeqs[0]! - 1);
      const messages = new Set(events.filter((event) => event.type === PERSON_MESSAGE_EVENT).map((event) => event.seq));
      if (!input.sourceSeqs.every((seq) => messages.has(seq))) throw invalid("sourceSeqs must be messages of this conversation");

      // The conversation's people: the caller and everyone else who can open it.
      const others = await sessions.mentionCandidates?.(input.conversationId, { userId: space.userId }) ?? [];
      const people = new Set([space.userId, ...others.map((person) => person.userId)]);
      if (!people.has(input.builder)) throw invalid("The builder must be someone in this conversation");
      if (input.reviewer !== undefined) {
        if (!people.has(input.reviewer)) throw invalid("The reviewer must be someone in this conversation");
        if (input.reviewer === input.builder) throw invalid("The reviewer can't be the builder");
      }
      if (input.projectId !== undefined) {
        const project = await projects.get(input.projectId);
        if (!project) throw fail("not-found", "Project not found");
        if (project.people || project.parentProjectId !== undefined) throw invalid("Choose a project, not a private room or Team");
      }

      // One message from the caller tells the builder and reviewer through the
      // ordinary mention and unread chain; the task's block stands for it in
      // the conversation (`noticeSeq`). It goes first so the task can name it,
      // and a retry of the same operation gets the same message back. The task
      // stands if it cannot post.
      const mentions = [...new Set([input.builder, input.reviewer])]
        .filter((userId): userId is string => Boolean(userId) && userId !== space.userId);
      let noticeSeq: number | undefined;
      try {
        const notice = await sessions.postPersonMessage?.(input.conversationId, {
          text: input.title,
          mentions,
          ...(input.operationId === undefined ? {} : { clientOperationId: `team-task:${space.userId}:${input.operationId}` }),
        });
        if (notice && Number.isSafeInteger(notice.seq) && notice.seq > 0) noticeSeq = notice.seq;
      } catch (cause) {
        console.warn("[polyth] team tasks: the message about a new task was not posted", (cause as Error)?.message);
      }

      const { task } = await serial(space, async () => {
        const document = read(space);
        const existing = replayOf(document);
        if (existing) return { task: existing, created: false };
        const at = now();
        const task: TeamTask = {
          id: newId(),
          conversationId: input.conversationId,
          sourceSeqs: input.sourceSeqs,
          title: input.title,
          brief: input.brief,
          createdBy: space.userId,
          builder: input.builder,
          ...(input.reviewer ? { reviewer: input.reviewer } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(noticeSeq === undefined ? {} : { noticeSeq }),
          stage: "brief",
          createdAt: at,
          updatedAt: at,
          history: [{ stage: "brief", by: space.userId, at }],
        };
        write(space, {
          version: 1,
          tasks: [...document.tasks, task],
          operations: input.operationId === undefined
            ? document.operations
            : [...document.operations, { userId: space.userId, operationId: input.operationId, taskId: task.id }],
        });
        await append(task.conversationId, TEAM_TASK_CREATED_EVENT, { task });
        return { task, created: true };
      });
      return task;
    },

    async list(space, query) {
      const tasks = (): TeamTask[] => read(space).tasks;
      if ("mine" in query) return tasks().filter((task) => isTaskPerson(task, space.userId));
      if ("conversationId" in query) {
        if (!await openable(space, query.conversationId)) throw chatNotFound();
        return tasks().filter((task) => task.conversationId === query.conversationId);
      }
      if (!await openable(space, query.sessionId)) throw chatNotFound();
      return visibleTasks(space, tasks().filter((task) => task.sessionId === query.sessionId));
    },

    async start(space, taskId, rawSessionId) {
      const task = await visibleTask(space, taskId);
      if (task.builder !== space.userId) throw fail("forbidden", "Only the builder can start this task");
      const sessionId = requiredId(rawSessionId, "sessionId");
      if (task.sessionId === sessionId) return task;
      const taken = () => fail("conflict", "This task already has a chat");
      if (task.sessionId) throw taken();
      const session = await openable(space, sessionId);
      if (!session) throw chatNotFound();
      if (session.purpose === SESSION_PURPOSE_CONVERSATION || session.parentId) {
        throw invalid("A task is built in an agent chat");
      }
      if (!await ownsChat(space, task.conversationId, session)) {
        throw fail("forbidden", "A task is built in your own chat, started from its conversation");
      }
      if (session.status === "archived") throw fail("conflict", "This chat is archived");
      return update(space, taskId, (current, all) => {
        if (current.sessionId === sessionId) return undefined;
        if (current.sessionId) throw taken();
        if (all.some((other) => other.sessionId === sessionId)) throw fail("conflict", "This chat already builds another task");
        const stage: TeamTaskStage = current.stage === "brief" || current.stage === "plan" ? "build" : current.stage;
        return { ...current, sessionId, projectId: session.projectId, stage };
      });
    },

    async move(space, taskId, stage) {
      const task = await visibleTask(space, taskId);
      if (!isTaskPerson(task, space.userId)) {
        throw fail("forbidden", "Only the builder, reviewer or creator can move this task");
      }
      if (!isTeamTaskStage(stage)) throw invalid("Choose a stage");
      return update(space, taskId, (current) => {
        if (current.stage === stage) return undefined;
        if (stage === "brief" && current.sessionId) throw fail("conflict", "A started task can't go back to Brief");
        return { ...current, stage };
      });
    },
  };
}
