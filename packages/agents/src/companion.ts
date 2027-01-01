// The caller's agents for a small screen beside the web (the watch API, which
// finds this by key and may not import the package). It answers with what the
// HTTP routes of `serverEntry.ts` would let the same person see and do; texts
// are data, cleared only of control characters, and never logged.
import type { SettingsAsk, SpaceContext } from "@polyth/contracts";
import { serverServiceKey } from "@polyth/plugins";
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { agentLive, isReport, isScheduledMessage, isUnread, type AgentPhase } from "./agentLive.ts";
import { headlineFrom, waitingNeeds, type AgentNeed, type NeedAnswer } from "./agentReport.ts";
import { AGENT_INPUT_LIMIT } from "./agentThread.ts";
import { validateClientId, type ScheduleRunRecord, type ScheduleService, type ScheduleTask } from "./index.ts";
import { agentsLocales } from "./i18n/index.ts";
import { en } from "./i18n/en.ts";
import { failureDetail, failureTitle, type AgentsWords } from "./runFailure.ts";

export interface AgentGlance {
  id: string; projectId: string; name: string;
  icon?: string; color?: string; description?: string;
  /** The same word the web navigator uses (`agentLive(...).phase`). */
  phase: AgentPhase;
  /** While a run works: its newest step as plain text (`run.activity`, bounded to 160 chars) and since when it runs. */
  activity?: string; since?: number;
  /** Unread reports. */
  unread: number;
  /** One line of the newest report (headline, else first line of the summary; plain text, max 160 chars). */
  headline?: string;
  /** Newest moment of anything it did (ms). */
  at?: number;
  /** Next planned wake (ms), only when active. */
  nextWake?: number;
  /** Live approvals/questions of its running runs, oldest first; answered in the run's own chat. */
  waiting: Array<{ kind: "permission" | "question" | "secret"; requestId: string; sessionId: string; title: string; since: number }>;
  /** Unsettled needs of its newest reports that ask the person something (kind decision/question or plain), newest first, at most 5. */
  needs: AgentNeedGlance[];
}
export interface AgentNeedGlance { runId: string; index: number; text: string; kind?: "decision" | "question"; options?: string[]; many?: boolean; detail?: string }
export interface AgentFeedItem {
  runId: string;
  /** finishedAt, else startedAt. */
  at: number;
  status: "running" | "ok" | "failed" | "skipped" | "unknown";
  signal?: "quiet" | "update" | "alert";
  /** The person's own words that started or joined the run, oldest first (never prompts, wake notes, event data). */
  said: string[];
  headline?: string;
  /** The report as Markdown (run.summary), max 6000 chars; `cut` when shortened. */
  text?: string; cut?: true;
  sessionId?: string;
  unread?: true;
  activity?: string;
  /** Why it did not finish, as the web page puts it (max 200 chars). */
  problem?: string;
  needs?: Array<AgentNeedGlance & { done?: true }>;
}
export interface AgentPage { agent: AgentGlance; feed: AgentFeedItem[]; older: boolean; /** Messages of the person that wait for the run in progress. */ queued: Array<{ id: string; text: string }> }
/** `language`: one of the package's catalogs (`uk`, `pt-BR`, ...) for what it
 *  says itself; English without it. */
export interface AgentsCompanion {
  /** The caller's OWN agents (access `own`) of projects visible to them in this Space, most urgent first (needs-you, review, alert, stopped, working, unread, then newest activity). Scheduled messages (`isScheduledMessage`) are not agents and are left out. */
  list(space: SpaceContext, opts?: { language?: string }): Promise<AgentGlance[]>;
  /** One agent with its newest runs (default 12, max 30), newest first; `before` = runId to page back. Runs that say nothing are left out: skipped runs and quiet checks without the person's words. undefined when it is not the caller's. */
  page(space: SpaceContext, id: string, opts?: { limit?: number; before?: string; language?: string }): Promise<AgentPage | undefined>;
  /** The person's message; empty text = just wake it now. `clientId` makes a repeat land once. */
  say(space: SpaceContext, id: string, input: { text?: string; clientId: string }): Promise<void>;
  /** Stops its runs in progress; how many. */
  stop(space: SpaceContext, id: string): Promise<number>;
  setEnabled(space: SpaceContext, id: string, enabled: boolean): Promise<void>;
  /** Settles one need of a report. `answer` for a decision, `options`/`text` for a question (sent to the agent as the person's message in the SAME wording the web page builds, then marked done), none for a plain need (= done). */
  settle(
    space: SpaceContext, id: string,
    input: { runId: string; index: number; answer?: "yes" | "no"; options?: string[]; text?: string; clientId: string; language?: string },
    /** Makes a change of Polyth an agent asked for, as the caller. */
    allow: (change: SettingsAsk) => Promise<unknown>,
  ): Promise<void>;
  seen(space: SpaceContext, id: string): Promise<void>;
}
/** Key: "agents.companion". */
export const AGENTS_COMPANION = serverServiceKey<AgentsCompanion>("agents.companion");

export interface AgentsCompanionDeps {
  schedule: ScheduleService;
  /** The projects this Space shows the caller. */
  projects(space: SpaceContext): { list(): Promise<Array<{ id: string }>>; get(id: string): Promise<unknown> };
  /** The HTTP routes' own access check (`agentTaskAccess`). */
  access(space: SpaceContext, task: ScheduleTask, project: (id: string) => Promise<unknown>): Promise<"own" | "admin" | "none">;
  /** The same stop the route runs. */
  stop(task: ScheduleTask): Promise<number>;
  now?: () => number;
}

const LINE_LIMIT = 160;
const TEXT_LIMIT = 6_000;
const PROBLEM_LIMIT = 200;
const PAGE_DEFAULT = 12;
const PAGE_MAX = 30;
const NEEDS_SHOWN = 5;
const OPTIONS_MAX = 12;
const WAKES_KEPT = 200;

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const invalid = (message: string): Error => fail("invalid-input", message);
const notFound = (): Error => fail("not-found", "agent not found");

const clean = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
const line = (text: string | undefined, limit = LINE_LIMIT): string | undefined =>
  clean(text ?? "").replace(/\s+/g, " ").trim().slice(0, limit) || undefined;

export const wordsIn = (language: string | undefined): AgentsWords => {
  const own = language && Object.hasOwn(agentsLocales, language) ? agentsLocales[language as keyof typeof agentsLocales] : undefined;
  return (key, values) => (own?.[key] ?? en[key]).replace(/\{(\w+)\}/g, (all, name: string) => String(values?.[name] ?? all));
};

const dto = (task: ScheduleTask) => task as unknown as ScheduleTaskDto;
const dtoRun = (run: ScheduleRunRecord) => run as unknown as ScheduleRunDto;

const activityOf = (run: ScheduleRunRecord): string | undefined => {
  const step = run.activity;
  if (!step) return undefined;
  if (step.kind === "tool") return line([step.tool, Object.values(step.input ?? {})[0]].filter((part) => part !== undefined).join(" "));
  // Streamed words grow at the end: the newest line is the news.
  return line(step.text?.trim().split("\n").at(-1));
};

/** What a run came to, in a line; one that broke says what happened. */
const headlineOf = (run: ScheduleRunRecord, words: AgentsWords): string | undefined =>
  line(run.headline || headlineFrom(run.summary ?? "") || (run.status === "failed" ? failureTitle(dtoRun(run), words) : ""));

const needGlance = (runId: string, index: number, need: AgentNeed): AgentNeedGlance => ({
  runId,
  index,
  text: clean(need.text),
  ...(need.kind ? { kind: need.kind } : {}),
  ...(need.options ? { options: need.options.map(clean) } : {}),
  ...(need.many ? { many: true } : {}),
  ...(need.detail ? { detail: clean(need.detail) } : {}),
});

const saidOf = (run: ScheduleRunRecord): string[] =>
  (run.messages?.length ? run.messages.map((message) => message.shown ?? message.text) : [run.input ?? ""])
    .map(clean).filter((text) => text.trim());

/** Skips and quiet checks say nothing, unless the person spoke in them. */
const says = (run: ScheduleRunRecord): boolean => {
  if (run.status === "running" || saidOf(run).length) return true;
  if (run.status === "skipped" || run.signal === "quiet") return false;
  return run.status !== "ok" || isReport(dtoRun(run)) || !!run.needs?.length;
};

const feedItem = (task: ScheduleTask, run: ScheduleRunRecord, words: AgentsWords): AgentFeedItem => {
  const summary = clean(run.summary ?? "").trim();
  const headline = headlineOf(run, words);
  const activity = run.status === "running" ? activityOf(run) : undefined;
  const problem = run.status === "failed" ? line(failureDetail(dtoRun(run), words) || failureTitle(dtoRun(run), words), PROBLEM_LIMIT)
    : run.status === "unknown" ? line(run.error, PROBLEM_LIMIT) : undefined;
  return {
    runId: run.runId,
    at: run.finishedAt ?? run.startedAt,
    status: run.status,
    ...(run.signal ? { signal: run.signal } : {}),
    said: saidOf(run),
    ...(headline ? { headline } : {}),
    ...(summary ? { text: summary.slice(0, TEXT_LIMIT) } : {}),
    ...(summary.length > TEXT_LIMIT ? { cut: true as const } : {}),
    ...(run.sessionId ? { sessionId: run.sessionId } : {}),
    ...(isUnread(dto(task), dtoRun(run)) ? { unread: true as const } : {}),
    ...(activity ? { activity } : {}),
    ...(problem ? { problem } : {}),
    ...(run.needs?.length ? {
      needs: run.needs.map((need, index) => ({ ...needGlance(run.runId, index, need), ...(need.done ? { done: true as const } : {}) })),
    } : {}),
  };
};

const glance = (task: ScheduleTask, now: number, words: AgentsWords): AgentGlance => {
  const live = agentLive(dto(task));
  const history = task.history ?? [];
  const running = history.find((run) => run.status === "running");
  const activity = running ? activityOf(running) : undefined;
  const report = history.find((run) => isReport(dtoRun(run)));
  const headline = report ? headlineOf(report, words) : undefined;
  const at = Math.max(task.lastRunAt ?? 0, task.lastBeatAt ?? 0, ...history.map((run) => run.finishedAt ?? run.startedAt));
  const description = line(task.description, 500);
  return {
    id: task.id,
    projectId: task.projectId,
    name: line(task.title) ?? line(task.prompt.trim().split("\n")[0], 60) ?? "",
    ...(task.icon ? { icon: task.icon } : {}),
    ...(task.color ? { color: task.color } : {}),
    ...(description ? { description } : {}),
    phase: live.phase,
    ...(activity ? { activity } : {}),
    ...(running ? { since: running.startedAt } : {}),
    unread: live.unread,
    ...(headline ? { headline } : {}),
    ...(at > 0 ? { at } : {}),
    ...(live.nextWake ? { nextWake: live.nextWake.at } : {}),
    waiting: live.waiting.map(({ run, request }) => ({
      kind: request.kind, requestId: request.requestId, sessionId: run.sessionId!, title: clean(request.title), since: request.since,
    })),
    needs: waitingNeeds(task, now, NEEDS_SHOWN).map((need) => needGlance(need.runId, need.index, need)),
  };
};

const URGENCY: AgentPhase[] = ["needs-you", "review", "alert", "stopped", "working", "unread"];
const urgency = (phase: AgentPhase): number => {
  const rank = URGENCY.indexOf(phase);
  return rank < 0 ? URGENCY.length : rank;
};

const requireClientId = (raw: unknown): string => {
  const id = validateClientId(raw);
  if (!id) throw invalid("clientId must be a short id");
  return id;
};

const messageText = (raw: unknown): string => {
  if (raw === undefined) return "";
  if (typeof raw !== "string" || raw.length > AGENT_INPUT_LIMIT) throw invalid(`text must be a string of at most ${AGENT_INPUT_LIMIT} characters`);
  return raw.trim();
};

/** What the web page sends for an answered request (`AgentScreen`). */
function needMessage(need: AgentNeed, answer: NeedAnswer | undefined, said: string, words: AgentsWords): { input: string; shown: string } | undefined {
  if (need.kind === "decision") {
    if (!answer || said) throw invalid("a decision takes yes or no");
    return answer === "yes"
      ? { input: words(need.change ? "agents.need.changedMessageValue" : "agents.need.approveMessageValue", { need: need.text }), shown: words("agents.need.approve") }
      : { input: words("agents.need.declineMessageValue", { need: need.text }), shown: words("agents.need.decline") };
  }
  if (need.kind === "question") {
    if (answer || !said) throw invalid("a question takes options or text");
    return { input: words("agents.need.answerMessageValue", { need: need.text, answer: said }), shown: said };
  }
  if (answer || said) throw invalid("this request can only be marked done");
  return undefined;
}

export function createAgentsCompanion(deps: AgentsCompanionDeps): AgentsCompanion {
  const { schedule } = deps;
  const now = deps.now ?? Date.now;
  // A wake without words leaves no message to recognise a repeat by.
  const wakes = new Set<string>();

  const find = async (space: SpaceContext, id: string): Promise<ScheduleTask | undefined> => {
    const task = schedule.get(id);
    if (!task || isScheduledMessage(dto(task))) return undefined;
    const access = await deps.access(space, task, (projectId) => deps.projects(space).get(projectId));
    return access === "own" ? task : undefined;
  };
  const own = async (space: SpaceContext, id: string): Promise<ScheduleTask> => {
    const task = await find(space, id);
    if (!task) throw notFound();
    return task;
  };

  return {
    async list(space, opts) {
      const words = wordsIn(opts?.language);
      const visible = new Set((await deps.projects(space).list()).map((project) => project.id));
      const project = async (projectId: string) => visible.has(projectId) ? projectId : undefined;
      const mine: ScheduleTask[] = [];
      for (const task of schedule.list()) {
        if (!isScheduledMessage(dto(task)) && await deps.access(space, task, project) === "own") mine.push(task);
      }
      return mine.map((task) => glance(task, now(), words))
        .sort((a, b) => urgency(a.phase) - urgency(b.phase) || (b.at ?? 0) - (a.at ?? 0));
    },

    async page(space, id, opts) {
      const task = await find(space, id);
      if (!task) return undefined;
      const limit = Number.isInteger(opts?.limit) ? Math.max(1, Math.min(opts!.limit!, PAGE_MAX)) : PAGE_DEFAULT;
      const history = task.history ?? [];
      let from = 0;
      if (opts?.before !== undefined) {
        const at = history.findIndex((run) => run.runId === opts.before);
        from = at < 0 ? history.length : at + 1;
      }
      const runs = history.slice(from).filter(says);
      const words = wordsIn(opts?.language);
      return {
        agent: glance(task, now(), words),
        feed: runs.slice(0, limit).map((run) => feedItem(task, run, words)),
        older: runs.length > limit,
        queued: (task.queued ?? []).map((message) => ({ id: message.id ?? `queued:${message.at}`, text: clean(message.shown ?? message.text) })),
      };
    },

    async say(space, id, input) {
      const clientId = requireClientId(input.clientId);
      const text = messageText(input.text);
      await own(space, id);
      if (text) {
        await schedule.runNow(id, { input: text, clientId });
        return;
      }
      const wake = `${id}\n${clientId}`;
      if (wakes.has(wake)) return;
      wakes.add(wake);
      if (wakes.size > WAKES_KEPT) wakes.delete(wakes.values().next().value!);
      try {
        await schedule.runNow(id, { clientId });
      } catch (error) {
        wakes.delete(wake);
        throw error;
      }
    },

    async stop(space, id) {
      return deps.stop(await own(space, id));
    },

    async setEnabled(space, id, enabled) {
      if (typeof enabled !== "boolean") throw invalid("enabled must be true or false");
      await own(space, id);
      schedule.setEnabled(id, enabled);
    },

    async settle(space, id, input, allow) {
      const clientId = requireClientId(input.clientId);
      const { runId, index, answer, options } = input;
      if (typeof runId !== "string" || !runId || runId.length > 200) throw invalid("runId must be a run id");
      if (!Number.isInteger(index) || index < 0 || index > 99) throw invalid("index must be a small whole number");
      if (answer !== undefined && answer !== "yes" && answer !== "no") throw invalid("answer must be yes or no");
      if (options !== undefined && (!Array.isArray(options) || options.length > OPTIONS_MAX || options.some((option) => typeof option !== "string"))) {
        throw invalid(`options must be at most ${OPTIONS_MAX} strings`);
      }
      const text = messageText(input.text);
      const task = await own(space, id);
      const need = task.history?.find((run) => run.runId === runId)?.needs?.[index];
      if (!need) throw fail("not-found", "request not found");
      // Settled already (a repeat, or answered elsewhere): said once is enough.
      if (need.done) return;
      // Chosen options go in the order offered, as the page sends them.
      const offered = need.options ?? [];
      const chosen = options ?? [];
      const picked = [...offered.filter((option) => chosen.includes(option)), ...chosen.filter((option) => !offered.includes(option))].join(", ");
      const message = needMessage(need, answer, text || messageText(picked), wordsIn(input.language));
      if (need.change && answer === "yes") await allow(need.change);
      schedule.setNeedDone(id, runId, index, true, need.kind === "decision" ? answer : undefined);
      if (!message) return;
      try {
        await schedule.runNow(id, { ...message, clientId });
      } catch (error) {
        // The agent never heard it, so the request stays open.
        schedule.setNeedDone(id, runId, index, false);
        throw error;
      }
    },

    async seen(space, id) {
      await own(space, id);
      schedule.markSeen(id);
    },
  };
}
