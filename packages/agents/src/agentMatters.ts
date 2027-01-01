// An agent's matters: what branched off its standing conversation. The records
// are one file per agent beside its Space's document; a matter runs with the
// agent's route, profile and approvals, and never with more than the run that
// began it. Server-only.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  AgentCapabilityContribution, HarnessContext, SessionEvent, SessionOrigin, SessionProjection, SessionService, ToolExecutionContext, TurnAdmission,
} from "@polyth/contracts";
import {
  lastEvents, laterAt, matterPrompt, matterTellTool, matterTitle, matterTools, MESSAGE_EVENTS, morningDue, morningWords, openMatters, openMattersBlock, personMessage,
  remindWords, takeReminder, turnMessage,
  type MatterLog, type MatterStart, type MatterStore, type MorningTold, type OpenMatter, type PersonWords, type QuietHours, type RemindFacts, type RemindNotice, type RemindState, type StandingMatters,
} from "@polyth/standing-chat/server";
import { dayOf } from "@polyth/standing-chat";
import type { ServerVoiceNotices, TurnContextInput } from "@polyth/plugins";
import { atomicWriteSync } from "@polyth/plugins/atomic-write";
import { openNeeds, sameNeed } from "./agentReport.ts";
import { saidHello } from "./agentMorning.ts";
import { AGENT_MATTER_PURPOSE } from "./agentSession.ts";
import { agentTimeZone } from "./book.ts";
import { RUN_RESUMED_EVENT } from "./runSettlement.ts";
import type { AgentPermissionLevel, ScheduleExecutionSelection, ScheduleRunRecord, ScheduleTask } from "./index.ts";

const OWNER = "agents";

export interface AgentMattersDeps {
  /** The agents' document of a task's Space. */
  documentOf(task: ScheduleTask): string;
  task(id: string): ScheduleTask | undefined;
  tasks(): readonly ScheduleTask[];
  /** The agent whose own conversation this chat is part of. */
  ownerOf(sessionId: string): { agentId: string; scheduledMessage?: boolean } | undefined;
  /** The sessions its runs go through, as the person it acts for when it has one. */
  sessionsOf(task: ScheduleTask, sessionId?: string): Promise<{ sessions: SessionService; owned: boolean }>;
  /** Refuses an agent whose file is not trusted as it is now. */
  assertMayRun(task: ScheduleTask): Promise<void>;
  routes(task: ScheduleTask): readonly ScheduleExecutionSelection[];
  onRoute<T>(task: ScheduleTask, routes: readonly ScheduleExecutionSelection[], attempt: (execution: ScheduleExecutionSelection) => Promise<T>): Promise<T>;
  applyPermissions(sessions: SessionService, sessionId: string, level: AgentPermissionLevel | undefined, owned: boolean): Promise<void>;
  admission(task: ScheduleTask): TurnAdmission | undefined;
  log: MatterLog;
  /** How far the person has read a chat; undefined when they never opened it. */
  readThrough?(sessionId: string, userId: string): number | undefined;
  /** The person's notices; absent on a host without them. */
  notices?(): Pick<ServerVoiceNotices, "deliver"> | undefined;
  /** The person was told of what waits in this chat. */
  told?(sessionId: string): void;
  now?(): number;
}

/** Agents have no such setting of their own: at night none of them is heard. */
export const AGENT_QUIET_HOURS: QuietHours = { from: 22 * 60, to: 8 * 60 };
const NOTICE_TITLE = 60;

type NoticePress = Parameters<Parameters<NonNullable<ServerVoiceNotices["onAction"]>>[1]>[0];
type NoticeAnswer = Awaited<ReturnType<Parameters<NonNullable<ServerVoiceNotices["onAction"]>>[1]>>;

/** No language is kept for an agent: its own words and its matters' names tell it. */
export function localeOf({ title, prompt }: Pick<ScheduleTask, "title" | "prompt">, names: readonly string[]): "uk" | "en" {
  const words = [title, prompt, ...names].join(" ");
  return /[іїєґ]/i.test(words) || (/[а-я]/i.test(words) && !/[ыэъё]/i.test(words)) ? "uk" : "en";
}

/** An agent that is paused or stopped has no day ahead, and a scheduled message is no agent. */
const hasMorning = (task: ScheduleTask): boolean => task.enabled && !task.tripped && task.target?.mode !== "existing-session" && !task.sessionId;

/** What an agent's day holds beside its matters: what its reports still ask of
 *  the person and, for who hears of every update, what is set aside for a wake
 *  that comes today. */
export function dayOfAgent(task: ScheduleTask, { now, timeZone }: { now: number; timeZone: string }): string[] {
  const needs = openNeeds(task.history, now, Number.MAX_SAFE_INTEGER).map(({ text }) => text);
  const wakes = task.notify === "updates" && typeof task.nextRunAt === "number" && dayOf(task.nextRunAt, timeZone) === dayOf(now, timeZone);
  return [...needs, ...(wakes ? (task.nextWake ?? []).map(({ text }) => text) : [])];
}

/** What stands in a chat for the state it waits in. */
const NEWS: Record<Exclude<RemindState, "late">, readonly string[]> = {
  question: ["question/asked"], permission: ["permission/requested"], result: ["assistant/message"], failed: ["assistant/message", "turn/stopped"],
};

const LEVELS = ["ask", "routine", "all"] as const satisfies readonly AgentPermissionLevel[];

/** What the matter may approve by itself: the agent's level, and no more than
 *  the run has at this moment. Undefined follows the project, as the run does. */
export function matterLevel(level: AgentPermissionLevel | undefined, run?: Pick<SessionProjection, "autoAccept" | "autoAcceptAll" | "autoAcceptSetting">): AgentPermissionLevel | undefined {
  if (!run || (!level && run.autoAcceptSetting === undefined)) return level;
  const now: AgentPermissionLevel = run.autoAcceptAll ? "all" : run.autoAccept ? "routine" : "ask";
  return level && LEVELS.indexOf(level) < LEVELS.indexOf(now) ? level : now;
}

/** The person's last words to a run: what a matter it begins was asked with. */
const askedOf = (run: ScheduleRunRecord | undefined): string | undefined => run?.messages?.at(-1)?.text || run?.input || undefined;

const RUN_STARTED = "schedule/run-started";

/** What the person said in the turn that is running in an agent's chat; null
 *  for a schedule, a watch, an event or another agent. A run is sent under the
 *  person's name whatever began it, so its record decides: only a message that
 *  came through the person's own route has an id there. */
export async function wordsOfTurn(log: MatterLog, task: ScheduleTask, sessionId: string): Promise<PersonWords | null> {
  const types = [...MESSAGE_EVENTS, RUN_STARTED, RUN_RESUMED_EVENT];
  // The engine's own nudge after a cut continues the run it stands in.
  const ofPeople = (events: readonly SessionEvent[]): SessionEvent[] => {
    let resumed = false;
    return events.filter(({ type }) => {
      if (type === RUN_RESUMED_EVENT || type === RUN_STARTED) resumed = type === RUN_RESUMED_EVENT;
      else if (type === "user/message" && resumed) { resumed = false; return false; }
      return true;
    });
  };
  const runOf = (events: readonly SessionEvent[]) => {
    const message = turnMessage(events);
    return message && events.findLast(({ type, seq }) => type === RUN_STARTED && seq < message.seq);
  };
  const events = ofPeople((await lastEvents(log, sessionId, types, (found) => !!runOf(ofPeople(found)))).events);
  const direct = personMessage(events);
  if (direct) return !task.ownerUserId || direct.userId === task.ownerUserId ? direct : null;

  const { data } = turnMessage(events) ?? {};
  const author = data?.author as { userId?: unknown; via?: unknown } | undefined;
  if (!data || data.hiddenUserMessage === true || data.sentBySessionId || (author && author.via !== "schedule")) return null;
  const runId = runOf(events)?.data.runId;
  const record = task.history?.find((one) => one.runId === runId);
  if (!record?.input || data.displayText !== record.input.trim()) return null;
  const said = (record.messages ?? []).filter(({ id, text }) => id && text.trim());
  if (!said.length) return null;
  return {
    id: `run:${record.runId}`, text: said.map(({ text }) => text.trim()).join("\n\n"), at: said.at(-1)!.at,
    ...(task.ownerUserId ? { userId: task.ownerUserId } : {}),
  };
}

const forbidden = (message: string): Error => Object.assign(new Error(message), { code: "forbidden" });

export function createAgentMatters(deps: AgentMattersDeps) {
  const clock = deps.now ?? Date.now;
  const stores = new Map<string, MatterStore>();
  /** Matter chats and the agents' own, by chat, from the moment they are made:
   *  the tools a chat gets are settled while it is being made. */
  const matterChats = new Map<string, string>();
  const runChats = new Map<string, string>();
  const making = { run: new Map<string, number>(), matter: new Map<string, number>() };

  /** Chats whose turn ended since the last look: one at rest may have woken. */
  let woken = new Set<string>();
  let looking = false;

  const fileOf = (task: ScheduleTask): string => join(dirname(deps.documentOf(task)), "matters", `${encodeURIComponent(task.id)}.json`);
  const storeOf = (task: ScheduleTask): MatterStore => {
    const file = fileOf(task);
    let store = stores.get(file);
    if (!store) stores.set(file, store = openMatters(file));
    return store;
  };

  /** What each agent's morning notice was, kept beside its matters. */
  const mornings = new Map<string, MorningTold | undefined>();
  const morningFile = (task: ScheduleTask): string => fileOf(task).replace(/\.json$/, ".morning");
  const morningOf = (task: ScheduleTask): MorningTold | undefined => {
    const file = morningFile(task);
    if (!mornings.has(file)) {
      let told: MorningTold | undefined;
      try {
        const value = JSON.parse(readFileSync(file, "utf8")) as MorningTold | null;
        if (typeof value?.day === "string") told = value;
      } catch { /* none yet, or damaged: the next one starts anew */ }
      mornings.set(file, told);
    }
    return mornings.get(file);
  };
  const keepMorning = (task: ScheduleTask, told: MorningTold): void => {
    const file = morningFile(task);
    // Known at once: a disk that refuses it must not ring every minute.
    mornings.set(file, told);
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteSync(file, JSON.stringify(told));
  };

  const whileMaking = async <T>(kind: "run" | "matter", projectId: string, work: () => Promise<T>): Promise<T> => {
    const count = making[kind];
    count.set(projectId, (count.get(projectId) ?? 0) + 1);
    try { return await work(); } finally {
      const left = count.get(projectId)! - 1;
      if (left) count.set(projectId, left); else count.delete(projectId);
    }
  };

  /** Begun by the person from the page (`run` absent) or by one of its runs. */
  const start = async (task: ScheduleTask, input: MatterStart, run?: SessionProjection) => {
    await deps.assertMayRun(task);
    const title = input.title?.trim() || matterTitle(input.text);
    const { sessions: creator } = await deps.sessionsOf(task);
    const record = run && task.history?.find((one) => one.sessionId === run.id);
    // A run hands on the route it is on, not the first one the agent has.
    const routes = run ? [{ ...(run.model ? { model: run.model } : {}), ...(run.harness ? { harness: run.harness } : {}) }] : deps.routes(task);
    const profile = run ? run.agentProfileId : task.agentProfile;
    const origin: SessionOrigin = { ...(run?.origin ?? { source: OWNER, wake: "manual", label: task.title?.trim() || "Agent" }), id: task.id };
    const { id } = await whileMaking("matter", task.projectId, () => deps.onRoute(task, routes, (execution) => creator.create({
      projectId: task.projectId, title, purpose: AGENT_MATTER_PURPOSE, origin, ...execution, ...(profile ? { agentProfileId: profile } : {}),
    })));
    const store = storeOf(task);
    const { sessions, owned } = await deps.sessionsOf(task, id);
    // The record is there before anything runs, so no work goes on unseen.
    let matter;
    try {
      const asked = run ? askedOf(record) : input.text;
      const from = input.from ?? (run && record ? `${record.runId}:you` : undefined);
      matter = store.add({
        sessionId: id, title, at: clock(), ...(asked ? { asked } : {}), ...(from ? { from } : {}), ...(input.begun ? { begun: input.begun } : {}),
      });
      matterChats.set(id, task.id);
      await deps.applyPermissions(sessions, id, matterLevel(task.permissions, run), owned);
      const text = [
        `You are ${task.title?.trim() || "an agent"}. Your standing instructions:`, task.prompt,
        ...(task.notebook?.trim() ? ["", "Your notebook:", task.notebook.trim()] : []),
        "", matterPrompt(OWNER, title, input.text),
      ].join("\n");
      await deps.onRoute(task, routes, (execution) => sessions.send(id, {
        text, displayText: input.text, ...execution, ...(profile ? { agentProfileId: profile } : {}),
      }, deps.admission(task)));
    } catch (error) {
      if (matter) store.drop(matter.id);
      matterChats.delete(id);
      await sessions.archive(id).catch(() => undefined);
      throw error;
    }
    const { begun: _begun, ...shown } = matter;
    return shown;
  };

  const mattersOf = (task: ScheduleTask, run?: SessionProjection): StandingMatters => ({
    ...storeOf(task), start: (input) => start(task, input, run),
  });

  /** The agent a call's chat belongs to, in the Space and project of the call. */
  const taskIn = (ctx: Pick<ToolExecutionContext, "projectId" | "spaceId">, id: string | undefined): ScheduleTask | null => {
    const task = id ? deps.task(id) : undefined;
    if (!task || task.projectId !== ctx.projectId || (task.spaceId && task.spaceId !== ctx.spaceId)) return null;
    return task;
  };

  const agentOf = (sessionId: string): string | undefined => {
    if (matterChats.has(sessionId)) return undefined;
    const owner = deps.ownerOf(sessionId);
    // A scheduled message stands in a person's own chat, which is no agent's conversation.
    return owner ? (owner.scheduledMessage ? undefined : owner.agentId) : runChats.get(sessionId);
  };

  const place = {
    owner: OWNER,
    target: { scope: "deployment" as const },
    now: clock,
    assertTarget(ctx: ToolExecutionContext) {
      if (!ctx.spaceId) throw forbidden("Matters need an active Space");
      const id = matterChats.get(ctx.sessionId) ?? agentOf(ctx.sessionId);
      const task = taskIn(ctx, id);
      if (id && !task) throw forbidden("This agent belongs to another project");
      // It runs as the agent's person: nobody else's words in its chat begin one.
      if (task?.ownerUserId && ctx.actorUserId && ctx.actorUserId !== task.ownerUserId) throw forbidden("Only the person this agent acts for can do this");
    },
    async conversation(ctx: ToolExecutionContext) {
      const task = taskIn(ctx, agentOf(ctx.sessionId));
      if (!task) return null;
      const { sessions } = await deps.sessionsOf(task, ctx.sessionId);
      return { matters: mattersOf(task, await sessions.snapshot(ctx.sessionId)), sessions, timeZone: agentTimeZone(task) };
    },
    async matter(ctx: ToolExecutionContext) {
      const task = taskIn(ctx, matterChats.get(ctx.sessionId));
      if (!task) return null;
      return { matters: storeOf(task), sessions: (await deps.sessionsOf(task, ctx.sessionId)).sessions };
    },
  };
  const tools: AgentCapabilityContribution[] = [...matterTools(place), matterTellTool({
    ...place,
    log: deps.log,
    async words(ctx) {
      const task = taskIn(ctx, agentOf(ctx.sessionId));
      return task && wordsOfTurn(deps.log, task, ctx.sessionId);
    },
  })].map((contribution) => Object.assign(contribution, {
    // Offered in an agent's conversation and in its matters, not in every chat there is.
    resolveCapabilities({ sessionId, projectId, likeSessionId }: HarnessContext) {
      const forMatter = !/matter-(start|tell)$/.test(contribution.descriptor.id);
      const here = !sessionId
        // A runtime shared by the chats of a project: the call still decides.
        ? deps.tasks().some((task) => task.projectId === projectId)
        : forMatter
          ? matterChats.has(likeSessionId ?? sessionId) || (making.matter.has(projectId) && !agentOf(sessionId))
          : agentOf(likeSessionId ?? sessionId) !== undefined || (making.run.has(projectId) && !matterChats.has(sessionId));
      return here ? [contribution.descriptor] : [];
    },
  }));

  const factsOf = (userId: string) => async ({ matter }: OpenMatter, state: RemindState): Promise<RemindFacts> => {
    if (state === "late") return {};
    const news = (await lastEvents(deps.log, matter.sessionId, NEWS[state], (events) => events.length > 0)).events.at(-1);
    if (!news) return {};
    const read = deps.readThrough?.(matter.sessionId, userId);
    const asks = state === "question" || state === "permission";
    return {
      seen: read !== undefined && read >= news.seq,
      ...(asks ? { asked: { id: news.seq, at: news.time } } : {}),
    };
  };

  /** Whom an agent's reminders reach; null when it is to be silent or acts for nobody. */
  const reminded = (task: ScheduleTask): { userId: string; spaceId: string } | null =>
    (task.notify !== "off" && task.ownerUserId && task.spaceId ? { userId: task.ownerUserId, spaceId: task.spaceId } : null);
  const clockOf = (task: ScheduleTask) => ({ now: clock(), timeZone: agentTimeZone(task), quiet: AGENT_QUIET_HOURS });

  /** `sweep`: the look of the minute, which also says good morning. */
  const remindOf = async (task: ScheduleTask, ended: ReadonlySet<string>, sweep = false): Promise<void> => {
    const account = reminded(task);
    const notices = deps.notices?.();
    const matters = storeOf(task);
    if (!account || !notices) return;
    const time = clockOf(task);
    const before = morningOf(task);
    // An agent that wrote its day itself, or is writing it now, sends no list of it too.
    const morning = sweep && hasMorning(task) && morningDue(before, time) && !saidHello(task, time.now, time.timeZone);
    let notice: RemindNotice | null = null;
    if (matters.list().length) {
      const { sessions } = await deps.sessionsOf(task);
      ({ notice } = await takeReminder({ matters, sessions, facts: factsOf(account.userId), woken: ended, heard: before?.at !== undefined ? [before.at] : [], ...time }));
    } else if (!morning) return;
    const lines = notice?.lines ?? [];
    const others = morning ? dayOfAgent(task, time).filter((text) => !lines.some(({ title }) => sameNeed(title, text))) : [];
    let at = notice?.at ?? time.now;
    if (!notice) for (const heard = new Set(matters.list().flatMap(({ sounds }) => sounds ?? [])); heard.has(at);) at += 1;
    // Written down before it goes out, also when there is nothing to say.
    if (morning) {
      const said = lines.length + others.length ? { at, ...(others.length ? { others: true } : {}) } : {};
      keepMorning(task, { day: dayOf(time.now, time.timeZone), ...said });
    }
    if (!lines.length && !others.length) return;
    const items = [...lines, ...others.map((title) => ({ title }))];
    const locale = localeOf(task, items.map(({ title }) => title));
    const words = morning ? morningWords(items, locale) : remindWords(notice!, locale);
    const records = new Map(matters.list().map((matter) => [matter.id, matter]));
    const only = items.length === 1 && lines.length ? records.get(lines[0]!.id) : undefined;
    await notices.deliver(account, {
      key: `${OWNER}:matters:${encodeURIComponent(task.id)}:${at}`,
      title: (task.title?.trim() || "Agent").slice(0, NOTICE_TITLE), body: words.body, projectId: task.projectId,
      ...(only ? { sessionId: only.sessionId } : {}),
      actions: [{ id: "open", title: words.open, mode: "open" }, { id: "later", title: words.later, mode: "background" }],
      tap: "open",
    });
    for (const { id } of lines) if (records.has(id)) deps.told?.(records.get(id)!.sessionId);
  };

  return {
    /** Whether one of the person's agents already sent its morning notice that day. */
    dayOpened: (userId: string, now: number): boolean => deps.tasks().some((task) => {
      if (task.ownerUserId !== userId) return false;
      const told = morningOf(task);
      return !!told && (told.at !== undefined || told.later !== undefined) && told.day === dayOf(now, agentTimeZone(task));
    }),
    tools,
    mattersOf,
    /** One look at what waits for the agents' people. Never two at a time. */
    async remind(): Promise<void> {
      if (looking) return;
      looking = true;
      const ended = woken;
      woken = new Set();
      try {
        for (const task of deps.tasks()) {
          await remindOf(task, ended, true).catch((error: unknown) => console.error(`[schedule] reminder of ${task.id} failed`, error));
        }
      } finally { looking = false; }
    },
    turnEnded(sessionId: string): void { if (matterChats.has(sessionId)) woken.add(sessionId); },
    /** Its reminders tell how it ended, so the chat's own notice does not. */
    tellsItself(sessionId: string): boolean {
      const task = deps.task(matterChats.get(sessionId) ?? "");
      return !!task && (task.notify === "off" || (!!reminded(task) && !!deps.notices?.()));
    },
    /** A matter asks: told now by day, in the morning at night. What cannot be
     *  read throws, and then the host tells. */
    asks(sessionId: string): "held" | "done" | false {
      const task = deps.task(matterChats.get(sessionId) ?? "");
      if (!task || !this.tellsItself(sessionId)) return false;
      const matter = storeOf(task).bySession(sessionId);
      if (!matter) return false;
      if (task.notify === "off" || matter.muted) return "done";
      void remindOf(task, new Set([sessionId])).catch((error: unknown) => console.error(`[schedule] reminder of ${task.id} failed`, error));
      return "held";
    },
    /** A press on one of the reminders. It opens or waits, and does nothing else. */
    async pressed({ account, notification, actionId }: NoticePress): Promise<NoticeAnswer> {
      const [, kind, id, at] = notification.key.split(":");
      const task = kind === "matters" ? deps.task(decodeURIComponent(id ?? "")) : undefined;
      if (!task || task.ownerUserId !== account.userId || task.spaceId !== account.spaceId) return { status: "stale" };
      const store = storeOf(task);
      const told = morningOf(task);
      const morning = told?.at === Number(at) ? told : undefined;
      if (actionId === "later") {
        const time = clockOf(task);
        const matters = store.later(Number(at), time);
        if (morning) keepMorning(task, { day: morning.day, later: laterAt(time) });
        return { status: matters || morning ? "done" : "stale" };
      }
      if (actionId !== "open") return { status: "stale" };
      // What its reports ask stands on the agent's page, not among its matters.
      if (morning?.others) return { status: "done", open: { projectId: task.projectId, intent: `agent:${task.id}` } };
      const about = store.list().filter(({ sounds }) => sounds?.includes(Number(at)));
      const only = about.length === 1 ? about[0]! : undefined;
      if (only) store.looked([only.id], clock());
      return {
        status: "done",
        open: { projectId: task.projectId, intent: only ? `matter:${task.id}:${only.id}` : `matters:${task.id}` },
      };
    },
    /** Before each turn of an agent's conversation: its open matters, for its own person only. */
    async context({ space, sessionId, projectId, userId }: TurnContextInput): Promise<string> {
      const task = taskIn({ spaceId: space.spaceId, projectId }, agentOf(sessionId));
      if (!task || (task.ownerUserId && userId !== task.ownerUserId)) return "";
      return openMattersBlock(storeOf(task), (await deps.sessionsOf(task, sessionId)).sessions, deps.log, clock());
    },
    /** Known again after a restart. */
    load(): void {
      for (const task of deps.tasks()) {
        try { for (const { sessionId } of storeOf(task).list()) matterChats.set(sessionId, task.id); } catch { /* reported by the store; the agent goes on without them */ }
      }
    },
    /** The agent whose own conversation (not a matter) a call is made from, in the call's Space and project. */
    conversationTask: (ctx: Pick<ToolExecutionContext, "sessionId" | "projectId" | "spaceId">): ScheduleTask | null => taskIn(ctx, agentOf(ctx.sessionId)),
    /** The agents a runtime of this chat may be: its own; any of the project's
     *  when it is shared or an agent's run is being made. */
    conversationTasks({ sessionId, projectId }: Pick<HarnessContext, "sessionId" | "projectId">): ScheduleTask[] {
      const own = sessionId ? agentOf(sessionId) : undefined;
      const any = !sessionId || (!own && making.run.has(projectId) && !matterChats.has(sessionId));
      const found = any ? deps.tasks() : own ? [deps.task(own)] : [];
      return found.filter((task): task is ScheduleTask => task?.projectId === projectId);
    },
    /** The agent whose matter this chat is. */
    agentOfMatter: (sessionId: string): string | undefined => matterChats.get(sessionId),
    makingRun: <T>(projectId: string, work: () => Promise<T>): Promise<T> => whileMaking("run", projectId, work),
    runMade(sessionId: string, agentId: string): void { runChats.set(sessionId, agentId); },
    /** The agent is gone: its records go, its chats stay as its runs' do. */
    removed(task: ScheduleTask): void {
      const file = fileOf(task);
      stores.delete(file);
      rmSync(file, { force: true });
      mornings.delete(morningFile(task));
      rmSync(morningFile(task), { force: true });
      rmSync(file.replace(/\.json$/, ".results"), { recursive: true, force: true });
      for (const chats of [matterChats, runChats]) for (const [sessionId, id] of chats) if (id === task.id) chats.delete(sessionId);
    },
  };
}

export type AgentMatters = ReturnType<typeof createAgentMatters>;
