import { createHash, randomUUID } from "node:crypto";
import { standingRoutes } from "@polyth/standing-chat/server";
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentIdFrom, serializeAgentFile } from "./agentFile.ts";
import { parseAgentDefinition } from "./loops.ts";
import {
  liveBackgroundWork,
  roleAtLeast,
  type AgentCapabilityContributionRegistry,
  type Disposable,
  type HarnessRegistry,
  type JsonObject,
  type RouteHandler,
  type RouteRequest,
  type SessionEvent,
  type SessionProjection,
  type SessionService,
  type SettingsAsk,
  type SpaceContext,
} from "@polyth/contracts";
import { sessionCacheFacts } from "@polyth/usage/session-cache";
import { AGENTS_PACKAGE_ID, agentsSkill, clockTimerAnswer, createAgentsTool, wakes } from "./agentTool.ts";
import { agentsGuide } from "./agentGuide.ts";
import {
  adoptLegacyPackageData,
  localOnlyRemoteAccess,
  packageDataDir,
  serverServiceKey,
  SERVER_ACCOUNT_ACCESS,
  SERVER_ACCOUNT_REMOVAL_BUS,
  SERVER_TURN_STARTED_BUS,
  SERVER_TURN_STOPPED_BUS,
  SERVER_VOICE_NOTICES,
  SERVER_PERSON_NAME,
  SERVER_SETTINGS_TREE,
  SESSION_ATTENTION_SERVICE,
  SESSION_PURPOSES,
  AGENT_EVENT_SOURCES,
  PACKAGE_GUIDES,
  TURN_CONTEXT,
  UNATTENDED_SETTINGS_ASKS,
  type TurnContextInput,
  type AgentEventSourceDescriptor,
  systemAppendSessionEvent,
  systemSessionsForProject,
  systemSessionsForSession,
  type ServerPackage,
  type ServerPackageHost,
  type ServerSessionAttention,
} from "@polyth/plugins";
import { checkWakeScript, runWakeScript, scriptEvents } from "./agentScript.ts";
import { RunArchive, archiveFileFor } from "./runArchive.ts";
import { CellStore } from "./cellStore.ts";
import { DIGEST_MAX_OUTPUT_TOKENS, DIGEST_RESPONSE_SCHEMA } from "./agentDigest.ts";
import { createLibrarian, keepsCells, LIBRARIAN_DAILY_CALLS, type AgentHandover, type Librarian } from "./agentLibrarian.ts";
import type { AgentMemoryOverviewDto, AgentSegmentDto } from "@polyth/session/web-api";
import { createAgentBook } from "./book.ts";
import { createAgentMatters, localeOf } from "./agentMatters.ts";
import { createAgentReviews, type AgentReviews } from "./agentReviews.ts";
import { noticeWords } from "./agentNotice.ts";
import { lastReportOf } from "./agentHold.ts";
import { ANSWER_MAX_OUTPUT_TOKENS, ANSWER_RESPONSE_SCHEMA, ANSWER_SYSTEM_PROMPT, ANSWER_TIMEOUT_MS, answerPrompt, parseSettled } from "./agentAnswer.ts";
import { answerable, askedBefore, openNeeds, UNFINISHED_RUN_CONTEXT, unsaidOf, type OpenNeed } from "./agentReport.ts";
import { AGENTS_COMPANION, createAgentsCompanion } from "./companion.ts";
import { answerForNobody } from "./runSettlement.ts";
import { cacheTelemetry, KEEP_ALIVE_PROMPT, planWarm, runCacheStats } from "./agentCache.ts";
import { JUDGMENT_SERVICE, type JudgmentService } from "@polyth/judgment/server";
import { redactContinuity } from "@polyth/session";
import { agentSessionState, deleteLightSession } from "./agentArchive.ts";
import { CONSOLIDATE_MAX_OUTPUT_TOKENS, CONSOLIDATE_RESPONSE_SCHEMA } from "./agentConsolidate.ts";
import { recallTool } from "./agentRecallTool.ts";
import { AGENT_MEMORY_ACTIONS, createAgentMemory, eraseAgents, eraseForAccount, recallKey, type AgentItemAction, type AgentWriteRefusal, type AgentMemory, type AgentMemoryOwner, type AgentMemoryService, type AgentRecalled } from "./agentMemory.ts";
import { promptLayers, RECALL_FACT_CHARS, RECALL_NEW_BYTES, RECALL_NEW_RECORDS, RECALL_NEXT_BYTES, recalledLines, recallQuery, requestsContext, zoneOf, type AgentWake } from "./agentPrompt.ts";
import { assessNeed, PULSE_NEED_USE } from "./agentNeed.ts";
import { DRAFT_SYSTEM_PROMPT, draftPrompt, parseAgentDraft, type AgentDraft } from "./agentDraft.ts";
import {
  AGENT_SESSION_PURPOSE,
  AGENT_MATTER_PURPOSE,
  AGENT_REVIEW_PURPOSE,
  agentSpecOf,
  assertLoopExecutionTrusted,
  budgetExceeded,
  spendInLastDay,
  composeAgentPrompt,
  composeResumePrompt,
  RUN_RESUMED_EVENT,
  findOutsideTurn,
  OUTSIDE_TURN_EVENTS,
  createScheduleService,
  DEFAULT_ROTATE_AT,
  DEFAULT_PACE,
  describeEvent,
  explainMatch,
  simulateWakes,
  triggerMatches,
  validateTrigger,
  type AgentEvent,
  type AgentEventTrigger,
  isAgentContinuation,
  CONTINUATION_VALUES,
  AUTO_CONVERSATIONS_REFUSAL,
  rollingKeyOf,
  scanLoopsDir,
  harnessSignInRefusal,
  isRouteFailure,
  beatExecutionRoutes,
  scheduleExecutionRoutes,
  scheduleExecutionSelection,
  scanLateReport,
  scheduleTurnAdmission,
  settleScheduledRun,
  type AgentBudget,
  type AgentColor,
  type AgentRunCause,
  type CatchUpPolicy,
  type ScheduleCadence,
  type ScheduleRunner,
  type ScheduleRunOutcome,
  type ScheduleRunRecord,
  type ScheduleTask,
  type AgentPermissionLevel,
  type ScheduleExecutionModel,
  type ScheduleExecutionSelection,
  type ScheduleService,
  type ScheduleTarget,
  type ScheduleTaskInput,
  validateClientId,
  validateShown,
  validateRunAttachments,
} from "./index.ts";
import {
  contextModeOf,
  exchangeAt,
  followUpRun,
  DEFAULT_CELL_BUDGET_TOKENS,
  idleLimit,
  threadDecision,
  type AgentContinuation,
  type AgentFreshReason,
  type ThreadCandidate,
  type ThreadDecision,
  type ThreadInput,
  type ThreadSession,
  type ThreadTarget,
} from "./agentThread.ts";
import {
  parseTopicVerdict,
  TOPIC_MAX_OUTPUT_TOKENS,
  TOPIC_RESPONSE_SCHEMA,
  TOPIC_SYSTEM_PROMPT,
  TOPIC_TIMEOUT_MS,
  topicPrompt,
} from "./agentTopic.ts";
import { settingsPage } from "./settingsPage.ts";

const cadenceOf = (raw: unknown): ScheduleCadence | undefined => {
  const cadence = raw as Record<string, unknown> | undefined;
  if (!cadence || typeof cadence !== "object") return undefined;
  if (cadence.kind === "at") return { kind: "at", at: Number(cadence.at) };
  if (cadence.kind === "every") return { kind: "every", everyMinutes: Number(cadence.everyMinutes) };
  if (cadence.kind === "cron") return {
    kind: "cron",
    expression: String(cadence.expression ?? ""),
    timeZone: String(cadence.timeZone ?? ""),
  };
  return undefined;
};

const targetOf = (raw: unknown): ScheduleTarget | undefined => {
  const target = raw as Record<string, unknown> | undefined;
  if (!target || typeof target !== "object") return undefined;
  if (target.mode !== "existing-session" && target.mode !== "new-session-per-run" && target.mode !== "dedicated-session") return undefined;
  return {
    mode: target.mode,
    ...(target.sessionId ? { sessionId: String(target.sessionId) } : {}),
    ...(target.worktreePolicy === "fresh-worktree" ? { worktreePolicy: "fresh-worktree" as const } : {}),
  };
};

const modelOf = (raw: unknown): ScheduleExecutionModel | undefined => {
  const model = raw as Record<string, unknown> | undefined;
  if (!model || typeof model !== "object") return undefined;
  const providerID = typeof model.providerID === "string" ? model.providerID.trim() : "";
  const modelID = typeof model.modelID === "string" ? model.modelID.trim() : "";
  if (!providerID || !modelID) return undefined;
  return {
    providerID,
    modelID,
    ...(typeof model.variant === "string" && model.variant ? { variant: model.variant } : {}),
    ...(typeof model.harnessId === "string" && model.harnessId ? { harnessId: model.harnessId } : {}),
  };
};

const harnessOf = (raw: unknown): { mode: "auto" } | { mode: "pinned"; harnessId: string } | undefined => {
  const harness = raw as Record<string, unknown> | undefined;
  if (!harness || typeof harness !== "object") return undefined;
  if (harness.mode === "auto") return { mode: "auto" };
  if (harness.mode === "pinned" && typeof harness.harnessId === "string" && harness.harnessId.trim()) {
    return { mode: "pinned", harnessId: harness.harnessId.trim() };
  }
  return undefined;
};

const budgetOf = (raw: unknown): AgentBudget | undefined => {
  const budget = raw as Record<string, unknown> | undefined;
  if (!budget || typeof budget !== "object") return undefined;
  const out: AgentBudget = {};
  for (const key of ["runsPerDay", "tokensPerDay", "costPerDay"] as const) {
    if (budget[key] !== undefined && budget[key] !== null) out[key] = Number(budget[key]);
  }
  return out;
};

/** Write an agent as `.agents/agents/<id>.md` and make the agent follow
 *  that file. `export` turns an app-made agent into a file; `convert`
 *  replaces a trusted legacy loop file with the new format. Never follows
 *  symlinks and never overwrites an existing file. */
export function writeAgentFile(
  schedule: ScheduleService,
  task: ScheduleTask,
  project: { path: string; remote?: unknown },
  action: "export" | "convert",
  spaceId: string,
): ScheduleTask & { filePath: string } {
  const fail = (message: string, code: string) => Object.assign(new Error(message), { code });
  if (project.remote) throw fail("Agent files can only be written in local projects.", "unsupported");
  if (action === "export" && task.source === "loop-file") throw fail("This agent already lives in a file.", "conflict");
  if (action === "convert") {
    if (task.source !== "loop-file" || !task.sourcePath || !/[\\/]\.agents[\\/]loops[\\/][^\\/]+\.md$/.test(task.sourcePath)) {
      throw fail("Only a loop file can be converted.", "invalid-input");
    }
    if (task.trustState !== "trusted-current-version") throw fail("Trust the loop's current version before converting it.", "content-trust-required");
  }
  const agentsRoot = join(project.path, ".agents");
  const dir = join(agentsRoot, "agents");
  for (const path of [agentsRoot, dir]) {
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink() || !st.isDirectory()) throw fail(`${path} is not a plain directory.`, "conflict");
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
      mkdirSync(path);
    }
  }
  const taken = new Set(readdirSync(dir));
  let id = action === "convert" ? task.loopId! : agentIdFrom(task.title ?? task.prompt.slice(0, 40));
  if (action === "export") for (let n = 2; taken.has(`${id}.md`); n += 1) id = `${agentIdFrom(task.title ?? "agent")}-${n}`;
  if (taken.has(`${id}.md`)) throw fail(`.agents/agents/${id}.md already exists.`, "conflict");
  const text = serializeAgentFile(agentSpecOf(task, id));
  const parsed = parseAgentDefinition(text);
  if (!parsed.loop) throw fail(`The agent could not be written as a file: ${parsed.parseError}`, "invalid-input");
  const target = join(dir, `${id}.md`);
  writeFileSync(target, text, { flag: "wx" });
  if (action === "convert") {
    // The new file replaces the loop: both would claim the same id.
    const old = lstatSync(task.sourcePath!);
    if (old.isFile() && !old.isSymbolicLink()) unlinkSync(task.sourcePath!);
  }
  const digest = createHash("sha256").update(text).digest("hex");
  const adopted = schedule.adoptFile(task.id, spaceId, { path: target, digest, loop: parsed.loop });
  return { ...adopted, filePath: `.agents/agents/${id}.md` };
}

/** The agents service other packages resolve by key (the package id). */
export const AGENTS_SERVICE = serverServiceKey<ScheduleService>("agents");
/** Routes and webhook URLs keep their pre-rename name: `/api/agents` is the
 *  host's harness-agent list, and webhook URLs live in other services. */
export const WEBHOOK_PREFIX = "/hooks/schedule/";
const WEBHOOK_BODY_LIMIT = 64 * 1024;

function readLimited(req: import("node:http").IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > limit) return reject(new Error("too large"));
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { req.destroy(); reject(new Error("too large")); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const header = (headers: import("node:http").IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
};

/** A webhook body as event fields: a title, the sender's event name, and
 *  compact text. Never parsed further — it is data for the agent. */
export function webhookInput(raw: string, headers: import("node:http").IncomingHttpHeaders): { title?: string; event?: string; text: string } {
  let parsed: Record<string, unknown> | undefined;
  try {
    const value = JSON.parse(raw) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch { /* plain text */ }
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = parsed?.[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return undefined;
  };
  const event = header(headers, "x-github-event") ?? header(headers, "x-gitlab-event") ?? header(headers, "x-event-key")
    ?? pick("event", "type", "action");
  const title = pick("title", "subject", "name", "summary", "message") ?? event;
  const text = parsed ? JSON.stringify(parsed) : raw;
  return { ...(title ? { title } : {}), ...(event ? { event } : {}), text: text.trim() };
}

/** Replace stored webhook token hashes with a presence flag. */
/**
 * What the caller may do with a task (§14.2): `own` — its owner, server work,
 * a loop file's task (repository content every member can read), or a Space
 * admin for an ownerless legacy task; `admin` — a Space admin looking at
 * someone else's task: its metadata, pause/resume/stop/delete, never its
 * prompt, notebook or runs; `none` — not even its existence.
 */
export type ScheduleTaskAccess = "own" | "admin" | "none";

const isPerson = (space: SpaceContext): boolean =>
  Boolean(space.userId) && !space.userId.startsWith("system:")
  && (space as { authority?: { kind?: unknown } }).authority?.kind !== "system";

export function scheduleTaskAccess(space: SpaceContext, task: Pick<ScheduleTask, "ownerUserId" | "source">): ScheduleTaskAccess {
  if (!isPerson(space) || task.source === "loop-file") return "own";
  if (task.ownerUserId === space.userId) return "own";
  const admin = roleAtLeast(space.role, "admin");
  if (!task.ownerUserId) return admin ? "own" : "none";
  return admin ? "admin" : "none";
}

/** A task recorded under another Space is foreign even if a project id
 *  happens to resolve here. */
const taskInSpace = (space: SpaceContext, task: { spaceId?: string }): boolean => !task.spaceId || task.spaceId === space.spaceId;

/** What the caller may do with a stored task: the one check of every way in
 *  (HTTP routes, the companion service). `project` answers only for projects
 *  the Space shows them. */
export async function agentTaskAccess(
  space: SpaceContext,
  task: Pick<ScheduleTask, "ownerUserId" | "source" | "spaceId" | "projectId">,
  project: (projectId: string) => Promise<unknown>,
): Promise<ScheduleTaskAccess> {
  if (!taskInSpace(space, task) || !(await project(task.projectId))) return "none";
  return scheduleTaskAccess(space, task);
}

/** Someone else's task as a Space admin sees it: what and when, not what it says or did. */
const METADATA_KEYS = [
  "id", "projectId", "spaceId", "ownerUserId", "title", "description", "icon", "color", "kind", "at", "everyMinutes",
  "cadence", "enabled", "manualOnly", "createdAt", "updatedAt", "lastRunAt", "nextRunAt", "runs", "source", "tripped",
] as const;
export const scheduleTaskMetadata = (task: ScheduleTask): ScheduleTask => ({
  ...Object.fromEntries(METADATA_KEYS.filter((key) => task[key] !== undefined).map((key) => [key, task[key]])),
  prompt: "",
}) as ScheduleTask;

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.eventTriggers) && !Array.isArray(record.tasks)) return value;
  if (Array.isArray(record.tasks)) return { ...record, tasks: record.tasks.map(scrub) };
  return {
    ...record,
    eventTriggers: (record.eventTriggers as Array<Record<string, unknown>>).map(({ tokenHash, ...trigger }) =>
      trigger.kind === "webhook" ? { ...trigger, hasToken: Boolean(tokenHash) } : trigger),
  };
}

export interface AgentDraftRequest {
  projectId: string;
  projectPath: string;
  description: string;
  /** Excerpt of a conversation the agent should continue. */
  conversation?: string;
  timeZone: string;
  userId?: string;
}

const validZone = (zone: unknown): string => {
  if (typeof zone !== "string" || !zone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
};

/** A run that starts anew for one of these reasons leaves the session it could have continued. */
const LEAVING: ReadonlySet<AgentFreshReason> = new Set<AgentFreshReason>([
  "asked", "context-full", "compacted", "instructions-changed", "topic-changed", "idle", "closed",
]);

/** Reads a session a run might continue: undefined when it is gone or is
 *  not in the agent's project and Space. */
export type ThreadSessionReader = (task: ScheduleTask, sessionId: string) => Promise<ThreadSession | undefined>;

export interface AgentThreadChoice {
  decision: ThreadDecision;
  /** `rollingKeyOf(task)` now. */
  currentKey: string;
  /** The session the run could continue, when there is one. */
  candidate?: ThreadCandidate;
  /** How long after its last exchange that session is continued by itself
   *  (`idleLimit`); undefined: however long. */
  idleAfterMs?: number;
  /** Fresh agents: the run the person's message follows up. */
  run?: ScheduleRunRecord;
}

/** Whether a rolling or fresh agent's run continues a session or starts a
 *  new one. The run and the owner's preview (`followUp`) share it, so the
 *  person is told what the run will do. `existing-session` agents always go
 *  to their chosen session and never ask. `fixed`: where a fresh agent's
 *  waiting message was promised to go when it queued; only that session's
 *  health is checked again. A rolling agent always follows its ongoing
 *  conversation, which may have moved on while the message waited. */
export async function chooseThread(
  task: ScheduleTask,
  input: { continuation: AgentContinuation; personal: boolean; now: number; excludeRunId?: string; fixed?: ThreadTarget; closing?: boolean },
  sessionOf: ThreadSessionReader,
): Promise<AgentThreadChoice> {
  const mode = contextModeOf(task) === "dedicated-session" ? "rolling" : "fresh";
  const currentKey = rollingKeyOf(task);
  let waited = false;
  let run: ScheduleRunRecord | undefined;
  let candidate: AgentThreadChoice["candidate"];
  let resume = false;
  if (mode === "rolling") {
    if (task.lastSessionId) {
      const last = task.history?.find((record) => record.sessionId === task.lastSessionId && record.status !== "skipped");
      candidate = {
        sessionId: task.lastSessionId,
        at: last ? exchangeAt(last) : task.lastRunAt ?? 0,
        ...(task.rollingKey ? { key: task.rollingKey } : {}),
        ...(last?.status === "running" ? { running: true } : {}),
      };
    }
  } else if (input.fixed) {
    const fixed = input.fixed;
    if (!fixed.sessionId) return { decision: { continue: false, reason: fixed.reason ?? "none" }, currentKey };
    run = task.history?.find((record) => record.sessionId === fixed.sessionId && record.runId !== input.excludeRunId);
    candidate = {
      sessionId: fixed.sessionId,
      at: fixed.at ?? (run ? exchangeAt(run) : input.now),
      ...(fixed.key ? { key: fixed.key } : {}),
    };
    // The follow-up window was judged when the message queued, not now.
    waited = true;
    // The person chose this exact session (resuming an older conversation).
    resume = fixed.resume === true;
  } else if (input.personal) {
    // Only the person's words follow up a fresh agent's run; nothing else reads a session.
    run = followUpRun(task.history?.filter((record) => record.runId !== input.excludeRunId));
    if (run?.sessionId) {
      candidate = {
        sessionId: run.sessionId,
        at: exchangeAt(run),
        ...(run.key ? { key: run.key } : {}),
        ...(run.status === "running" ? { running: true } : {}),
      };
    }
  }
  if (candidate) {
    const { sessionId } = candidate;
    const told = (task.history ?? []).flatMap((record) =>
      record.sessionId === sessionId && record.runId !== input.excludeRunId && record.promptBytes !== undefined ? [record.startedAt] : []);
    if (told.length) candidate.toldAt = Math.max(...told);
  }
  const session = candidate ? await sessionOf(task, candidate.sessionId) : undefined;
  const thread: ThreadInput = {
    mode,
    continuation: input.continuation,
    personal: input.personal,
    now: input.now,
    currentKey,
    ...(candidate ? { candidate } : {}),
    ...(session ? { session } : {}),
    // Rolling-only settings: a fresh agent never rotates or compacts by them.
    ...(mode === "rolling" && task.rotateAt !== undefined ? { rotateAt: task.rotateAt } : {}),
    ...(mode === "rolling" && task.whenFull ? { whenFull: task.whenFull } : {}),
    ...(resume ? { resume: true } : {}),
    ...(waited ? { waited: true } : {}),
    ...(input.closing ? { closing: true } : {}),
    // Only a session that leaves a summary may be left early.
    ...(keepsCells(task) ? { cellBudgetTokens: DEFAULT_CELL_BUDGET_TOKENS } : {}),
  };
  const idleAfterMs = idleLimit(thread);
  return {
    decision: threadDecision(thread),
    currentKey,
    ...(candidate ? { candidate } : {}),
    ...(idleAfterMs !== undefined ? { idleAfterMs } : {}),
    ...(run ? { run } : {}),
  };
}

/** Where the person's message would go now, as a waiting message keeps it
 *  (`ScheduleRunner.thread`). */
export async function messageThread(
  task: ScheduleTask,
  continuation: AgentContinuation,
  sessionOf: ThreadSessionReader,
  now: number,
): Promise<ThreadTarget> {
  if (contextModeOf(task) === "existing-session") {
    const sessionId = task.target?.sessionId ?? task.sessionId;
    return sessionId ? { sessionId } : { reason: "unavailable" };
  }
  const { decision, candidate, run } = await chooseThread(task, { continuation, personal: true, now }, sessionOf);
  if (!decision.continue) {
    // A wake still at work that nobody wrote to is not what the person was
    // in: they leave the exchange before it.
    const written = (record: ScheduleRunRecord): boolean => record.status !== "running" || Boolean(record.input || record.attachments?.length);
    const before = run && !written(run) ? followUpRun(task.history?.filter(written)) : undefined;
    const left = before?.sessionId ?? candidate?.sessionId;
    return { reason: decision.reason, ...(left ? { left } : {}) };
  }
  return {
    sessionId: decision.sessionId,
    ...(candidate?.key ? { key: candidate.key } : {}),
    ...(candidate ? { at: candidate.at } : {}),
  };
}

/** Where the person's next message goes (`ScheduleTaskDto.followUp`). */
export interface AgentFollowUp {
  sessionId?: string;
  at?: number;
  /** After this the next message starts a new conversation; null = no limit. */
  until?: number | null;
  reason?: AgentFreshReason;
}

export async function agentFollowUp(task: ScheduleTask, sessionOf: ThreadSessionReader, now = Date.now()): Promise<AgentFollowUp> {
  const mode = contextModeOf(task);
  // While messages wait, the next one joins them and goes where they go.
  const waiting = task.queuedStart?.thread;
  if (task.queuedStart && waiting) {
    return waiting.sessionId
      ? { sessionId: waiting.sessionId, ...(waiting.at !== undefined ? { at: waiting.at } : {}), until: null }
      : { reason: waiting.reason ?? "none" };
  }
  if (mode === "existing-session") {
    const sessionId = task.target?.sessionId ?? task.sessionId;
    return sessionId ? { sessionId, until: null } : { reason: "unavailable" };
  }
  const { decision, candidate, idleAfterMs } = await chooseThread(task, { continuation: "auto", personal: true, now }, sessionOf);
  if (!decision.continue) return { reason: decision.reason };
  const at = candidate?.at ?? now;
  return { sessionId: decision.sessionId, at, until: idleAfterMs !== undefined ? at + idleAfterMs : null };
}

/** What `work` answers without being waited for: an answer that is there, or
 *  comes within this turn of the event loop. Undefined when it is still to
 *  come. Only for work that never rejects. A run's start uses it for all that
 *  helps the run but is not needed to begin it. */
const atOnce = <T>(work: Promise<T>): Promise<{ value: T } | undefined> => Promise.race([
  work.then((value) => ({ value })),
  new Promise<undefined>((resolve) => { setImmediate(resolve, undefined); }),
]);

/** Sessions remembered for their next run; the oldest are let go of past this many. */
const NOTED_SESSIONS = 500;
const noteSession = (noted: Set<string>, key: string): void => {
  noted.add(key);
  if (noted.size > NOTED_SESSIONS) noted.delete(noted.values().next().value!);
};

/** The task as a prompt may quote it: its journal notes, open questions and run errors hold no secrets. */
const withCleanNotes = (task: ScheduleTask): ScheduleTask => ({
  ...task,
  ...(task.history ? {
    history: task.history.map((run) => ({
      ...run,
      ...(run.headline ? { headline: redactContinuity(run.headline) } : {}),
      ...(run.summary ? { summary: redactContinuity(run.summary) } : {}),
      ...(run.error ? { error: redactContinuity(run.error) } : {}),
      ...(run.needs ? { needs: run.needs.map((need) => ({ ...need, text: redactContinuity(need.text) })) } : {}),
    })),
  } : {}),
});

const MEMORY_PAGE_MAX = 50;
const MEMORY_OFFSET_MAX = 10_000;
const MEMORY_QUERY_MAX = 200;
const MEMORY_COST_RUNS = 30;
const MEMORY_TITLE_MAX = 200;
const MEMORY_BODY_MAX = 4000;
const MEMORY_ID = /^[A-Za-z0-9-]{1,64}$/;
const MEMORY_REFUSALS: Record<AgentWriteRefusal, number> = {
  "not-found": 404, invalid: 400, conflict: 409, forgotten: 409, "memory-off": 409, "no-owner": 409, failed: 503,
};
/** A whole number from the query; undefined when it is given and is not one. */
const countParam = (url: URL, name: string, fallback: number): number | undefined => {
  const raw = url.searchParams.get(name);
  return raw === null ? fallback : /^\d{1,6}$/.test(raw) ? Number(raw) : undefined;
};

export function scheduleRoutes(deps: {
  schedule: ScheduleService;
  forSpace: ServerPackageHost["forSpace"];
  /** Small-model agent draft; undefined = the model's answer was unusable. */
  draft?: (request: AgentDraftRequest) => Promise<AgentDraft | undefined>;
  /** Bounded excerpt of a session's conversation for "Make agent". */
  conversationOf?: (sessionId: string) => Promise<string>;
  /** Session stops in one project since `since`, as agent events. */
  recentSessionEvents?: (projectId: string, spaceId: string, since: number) => Promise<AgentEvent[]>;
  /** Integration events one source published in a Space since `since`. */
  recentIntegrationEvents?: (spaceId: string, source: string, since: number) => AgentEvent[];
  /** Registered integration sources, for the editor. */
  sources?: () => AgentEventSourceDescriptor[];
  /** Live context and cache state of an agent (its rolling session). */
  context?: (task: ScheduleTask) => Promise<unknown>;
  /** Ask the harness to compact the agent's current session. */
  compact?: (task: ScheduleTask) => Promise<void>;
  /** Run a wake script on sample events (no agent state is changed). */
  testScript?: (script: string, events: AgentEvent[]) => Promise<unknown>;
  /** Syntax check of a wake script; undefined when it compiles. */
  checkScript?: (script: string) => Promise<string | undefined>;
  /** Stop the agent's runs in progress; resolves with how many were stopped. */
  stop?: (task: ScheduleTask, sendQueued?: boolean) => Promise<number>;
  /** The read runs use to decide whether to continue a session, so the
   *  owner's `followUp` preview matches them. Default: the caller's own
   *  Space-scoped session snapshot. */
  /** Forgets one conversation of an agent (`Librarian.forget`). */
  forget?: Librarian["forget"];
  threadSession?: ThreadSessionReader;
  /** The owner's side of agent memory, the agent's conversations and how many
   *  runs each had. Without them the memory routes are unavailable. */
  memory?: AgentMemoryOwner;
  /** Makes a change of Polyth an agent asked for, as the caller who allows it.
   *  Absent only where no agent can have asked for one. */
  allowChange?: (rc: RouteRequest, change: SettingsAsk) => Promise<unknown>;
  cells?: (task: ScheduleTask) => CellStore;
  sessionRuns?: (task: ScheduleTask, sessionId: string) => number;
  /** The weekly reviews of the agents' work. */
  reviews?: Pick<AgentReviews, "shown" | "start" | "answer">;
}): RouteHandler {
  const inputOf = (input: Record<string, unknown>): Partial<ScheduleTaskInput> => {
    const model = input.model === null ? null : modelOf(input.model);
    const harness = input.harness === null ? null : harnessOf(input.harness);
    return {
      ...(input.projectId !== undefined ? { projectId: String(input.projectId) } : {}),
      ...(input.prompt !== undefined ? { prompt: String(input.prompt) } : {}),
      ...(input.kind !== undefined ? { kind: input.kind as ScheduleTaskInput["kind"] } : {}),
      ...(input.at !== undefined ? { at: Number(input.at) } : {}),
      ...(input.everyMinutes !== undefined ? { everyMinutes: Number(input.everyMinutes) } : {}),
      ...(cadenceOf(input.cadence) ? { cadence: cadenceOf(input.cadence)! } : {}),
      ...(targetOf(input.target) ? { target: targetOf(input.target)! } : {}),
      ...(input.overlapPolicy === "skip" || input.overlapPolicy === "queue" || input.overlapPolicy === "parallel" ? { overlapPolicy: input.overlapPolicy } : {}),
      ...(input.catchUp === "once" || input.catchUp === "skip" ? { catchUp: input.catchUp as CatchUpPolicy } : {}),
      ...(input.sessionId !== undefined && input.sessionId !== "" ? { sessionId: String(input.sessionId) } : {}),
      ...(input.title !== undefined && input.title !== "" ? { title: String(input.title) } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled === true } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(harness !== undefined ? { harness } : {}),
      ...(input.fallbackModels === null || Array.isArray(input.fallbackModels) ? { fallbackModels: input.fallbackModels as unknown[] | null } : {}),
      // The service validates it.
      ...(input.beatModel !== undefined ? { beatModel: input.beatModel as ScheduleTaskInput["beatModel"] } : {}),
      ...(input.permissions === null || input.permissions === "ask" || input.permissions === "routine" || input.permissions === "all"
        ? { permissions: input.permissions as ScheduleTaskInput["permissions"] }
        : {}),
      ...(typeof input.description === "string" ? { description: input.description } : {}),
      ...(typeof input.icon === "string" ? { icon: input.icon } : {}),
      ...(typeof input.color === "string" ? { color: input.color as AgentColor } : {}),
      ...(typeof input.manualOnly === "boolean" ? { manualOnly: input.manualOnly } : {}),
      ...(input.whenFull === "new-session" || input.whenFull === "compact" ? { whenFull: input.whenFull } : {}),
      ...(input.keepWarm === "off" || input.keepWarm === "auto" ? { keepWarm: input.keepWarm } : {}),
      ...(input.conversations === "manual" || input.conversations === "auto" ? { conversations: input.conversations } : {}),
      ...(typeof input.simpleComposer === "boolean" ? { simpleComposer: input.simpleComposer } : {}),
      ...(input.review === "weekly" || input.review === "off" ? { review: input.review } : {}),
      ...(input.rotateAt !== undefined ? { rotateAt: Number(input.rotateAt) } : {}),
      ...(input.budget === null ? { budget: null } : budgetOf(input.budget) ? { budget: budgetOf(input.budget)! } : {}),
      ...(Array.isArray(input.eventTriggers) ? { eventTriggers: input.eventTriggers } : {}),
      ...(input.approvals === null
        ? { approvals: null }
        : input.approvals && typeof input.approvals === "object"
          ? { approvals: input.approvals as ScheduleTaskInput["approvals"] }
          : {}),
      ...(input.pauseAfterFailures === null
        ? { pauseAfterFailures: null }
        : input.pauseAfterFailures !== undefined ? { pauseAfterFailures: Number(input.pauseAfterFailures) } : {}),
      ...(input.heartbeat === null
        ? { heartbeat: null }
        : input.heartbeat && typeof input.heartbeat === "object" ? { heartbeat: input.heartbeat } : {}),
      ...(typeof input.notebook === "string" ? { notebook: input.notebook } : {}),
      ...(input.notify === "alerts" || input.notify === "updates" || input.notify === "off" ? { notify: input.notify } : {}),
    };
  };

  return async (rc) => {
    const { path, method, url, json: rawJson } = rc;
    // Anonymous webhook ingress. Outside /api the host offers the request
    // without a tenant; the URL token is the only authority, so this branch
    // never reads `rc.space` and answers unknown and disabled hooks alike.
    if (path.startsWith(WEBHOOK_PREFIX)) {
      const token = path.slice(WEBHOOK_PREFIX.length);
      if (method !== "POST") { rawJson(405, { error: "method-not-allowed" }); return true; }
      let raw: string;
      try { raw = await readLimited(rc.req, WEBHOOK_BODY_LIMIT); } catch {
        rawJson(413, { error: "too-large", message: `Webhook bodies are limited to ${WEBHOOK_BODY_LIMIT / 1024} KB.` });
        return true;
      }
      const outcome = deps.schedule.receiveWebhook(token, webhookInput(raw, rc.req.headers));
      if (outcome === "unknown") rawJson(404, { error: "not-found" });
      else if (outcome === "throttled") rawJson(429, { error: "too-many-requests" });
      else rawJson(202, { ok: true });
      return true;
    }
    if (!path.startsWith("/api/schedule")) return false;
    const body = rc.body;
    // Task responses never carry webhook token hashes.
    const json = (code: number, value: unknown) => rawJson(code, scrub(value));
    const scoped = deps.forSpace(rc.space);
    const project = async (projectId: string) => scoped.projects.get(projectId);
    const inSpace = (task: { spaceId?: string }) => taskInSpace(rc.space, task);
    const accessOf = (task: ScheduleTask) => scheduleTaskAccess(rc.space, task);
    const sessionOf: ThreadSessionReader = deps.threadSession ?? (async (task, sessionId) => {
      try {
        const session = await scoped.sessions.snapshot(sessionId);
        return session.projectId === task.projectId ? session : undefined;
      } catch {
        return undefined;
      }
    });
    /** A task as the caller may see it. Only its owner learns where their
     *  next message goes (one session read per agent); anyone else gets the
     *  metadata view. Callers pass tasks already checked to be in this Space. */
    const view = async (task: ScheduleTask): Promise<ScheduleTask> => {
      if (accessOf(task) !== "own") return scheduleTaskMetadata(task);
      const followUp = await agentFollowUp(task, sessionOf).catch((): AgentFollowUp => ({ reason: "unavailable" }));
      // The waiting start is the server's record; the page reads `queued`.
      const { queuedStart: _queuedStart, ...shown } = task;
      return { ...shown, followUp, ...deps.reviews?.shown(task) } as ScheduleTask;
    };
    /** A task the caller may see; `own` also demands full access (else 403). */
    const allowedTask = async (id: string, need: ScheduleTaskAccess = "own") => {
      const task = deps.schedule.get(id);
      if (!task) return undefined;
      const access = await agentTaskAccess(rc.space, task, project);
      if (access === "none") return undefined;
      if (need === "own" && access !== "own") {
        json(403, { error: "forbidden", message: "Only the person who owns this agent can change or read it." });
        return null;
      }
      return task;
    };
    const validateTarget = async (input: Partial<ScheduleTaskInput>, fallbackProjectId?: string): Promise<boolean> => {
      const projectId = input.projectId ?? fallbackProjectId;
      if (!projectId || !(await project(projectId))) return false;
      const sessionId = input.target?.sessionId ?? input.sessionId;
      if (sessionId) {
        try {
          const session = await scoped.sessions.snapshot(sessionId);
          if (session.projectId !== projectId) return false;
        } catch { return false; }
      }
      return true;
    };

    if (path === "/api/schedule" && method === "GET") {
      const requested = url.searchParams.get("projectId") ?? undefined;
      if (requested && !(await project(requested))) {
        json(200, { tasks: [], loopErrors: [] });
        return true;
      }
      const allowedIds = requested
        ? new Set([requested])
        : new Set((await scoped.projects.list()).map((item) => item.id));
      json(200, {
        tasks: await Promise.all(deps.schedule.list(requested)
          .filter((task) => allowedIds.has(task.projectId) && inSpace(task) && accessOf(task) !== "none")
          .map(view)),
        loopErrors: requested
          ? deps.schedule.loopErrors(requested)
          : [...allowedIds].flatMap((projectId) => deps.schedule.loopErrors(projectId)),
      });
      return true;
    }
    /** Reject a wake script that does not compile before anything is saved. */
    const scriptProblem = async (input: Partial<ScheduleTaskInput>): Promise<string | undefined> => {
      if (!deps.checkScript || !Array.isArray(input.eventTriggers)) return undefined;
      for (const raw of input.eventTriggers) {
        const script = (raw as { script?: unknown; id?: unknown }).script;
        if (typeof script !== "string" || !script.trim()) continue;
        const problem = await deps.checkScript(script);
        if (problem) return `Wake "${String((raw as { id?: unknown }).id)}": ${problem}`;
      }
      return undefined;
    };
    if (path === "/api/schedule" && method === "POST") {
      const { ownerUserId: _callerOwner, ...input } = inputOf(await body()) as ScheduleTaskInput;
      const problem = await scriptProblem(input);
      if (problem) { json(400, { error: "invalid-input", message: problem }); return true; }
      if (!(await validateTarget(input))) {
        json(404, { error: "not-found", message: "project or target session not found" });
        return true;
      }
      // The signed-in person owns the agent; its runs act for them.
      const person = isPerson(rc.space);
      const created = deps.schedule.create({
        ...input,
        spaceId: rc.space.spaceId,
        ...(person ? { ownerUserId: rc.space.userId } : {}),
      });
      json(200, { ...(await view(created)), webhookTokens: deps.schedule.takeIssuedWebhookTokens(created.id) });
      return true;
    }
    if (path === "/api/schedule/draft" && method === "POST") {
      if (!deps.draft) { json(503, { error: "unavailable", message: "Drafting is not available." }); return true; }
      const input = await body();
      const owned = await project(String(input.projectId ?? ""));
      if (!owned) { json(404, { error: "not-found", message: "project not found" }); return true; }
      let conversation: string | undefined;
      if (typeof input.sessionId === "string" && input.sessionId) {
        try {
          const session = await scoped.sessions.snapshot(input.sessionId);
          if (session.projectId !== owned.id) throw new Error("foreign session");
        } catch {
          json(404, { error: "not-found", message: "session not found" });
          return true;
        }
        conversation = await deps.conversationOf?.(input.sessionId);
      }
      const description = typeof input.description === "string" ? input.description.trim() : "";
      if (!description && !conversation) {
        json(400, { error: "invalid-input", message: "Describe what the agent should do." });
        return true;
      }
      const draft = await deps.draft({
        projectId: owned.id,
        projectPath: owned.path,
        description: description || "Turn the conversation below into a recurring agent.",
        ...(conversation ? { conversation } : {}),
        timeZone: validZone(input.timeZone),
        ...(rc.space.userId ? { userId: rc.space.userId } : {}),
      });
      if (!draft) {
        json(502, { error: "draft-unusable", message: "The model's answer could not be used. Fill the agent in by hand." });
        return true;
      }
      json(200, draft);
      return true;
    }
    /** Real events of the last day a trigger's kind could have seen. */
    const eventsFor = async (trigger: AgentEventTrigger, owned: { id: string }, spaceId: string): Promise<AgentEvent[]> => {
      const since = Date.now() - 24 * 60 * 60_000;
      let events: AgentEvent[] = [];
      if (trigger.kind === "session") {
        events = await deps.recentSessionEvents?.(owned.id, spaceId, since) ?? [];
      } else if (trigger.kind === "integration") {
        // A targeted event was fetched for one agent with its owner's
        // account: only that owner may see it, whatever agent id is asked.
        events = deps.recentIntegrationEvents?.(spaceId, trigger.source, since)
          .filter((event) => !event.projectId || event.projectId === owned.id)
          .filter((event) => !event.target || deps.schedule.get(event.target.agentId)?.ownerUserId === rc.space.userId) ?? [];
      } else if (trigger.kind === "agent") {
        const source = deps.schedule.get(trigger.agentId);
        if (source && inSpace(source) && accessOf(source) === "own" && (await project(source.projectId))) {
          events = (source.history ?? [])
            .filter((run) => run.startedAt >= since && (run.status === "ok" || run.status === "failed"))
            .map((run) => ({
              id: run.runId, kind: "agent" as const, at: run.finishedAt ?? run.startedAt, projectId: source.projectId,
              outcome: run.status === "ok" ? "ok" as const : "failed" as const, sourceAgentId: source.id, chainDepth: run.chainDepth ?? 0,
              fields: { agent: source.title ?? "", ...(run.summary ? { summary: run.summary } : {}), ...(run.error ? { error: run.error } : {}) },
            }));
        }
      }
      return events;
    };

    if (path === "/api/schedule/script-test" && method === "POST") {
      const input = await body();
      const owned = await project(String(input.projectId ?? ""));
      if (!owned) { json(404, { error: "not-found", message: "project not found" }); return true; }
      let trigger: AgentEventTrigger;
      try { trigger = validateTrigger(input.trigger); } catch (error) {
        json(400, { error: "invalid-input", message: error instanceof Error ? error.message : String(error) });
        return true;
      }
      if (!trigger.script || !deps.testScript) { json(400, { error: "invalid-input", message: "the wake has no script" }); return true; }
      const self = typeof input.agentId === "string" && input.agentId ? input.agentId : "__draft__";
      const matching = (await eventsFor(trigger, owned, rc.space.spaceId))
        .filter((event) => triggerMatches(trigger, event, self))
        .sort((a, b) => a.at - b.at);
      // The script sees what the pace would hand it: the newest event, or the batch.
      const batch = (trigger.pace ?? DEFAULT_PACE).coalesce === "batch" ? matching.slice(-20) : matching.slice(-1);
      if (!batch.length) { json(200, { events: 0 }); return true; }
      json(200, { events: batch.length, result: await deps.testScript(trigger.script, batch) });
      return true;
    }
    if (path === "/api/schedule/sources" && method === "GET") {
      json(200, deps.sources?.() ?? []);
      return true;
    }
    if (path === "/api/schedule/trigger-preview" && method === "POST") {
      const input = await body();
      const owned = await project(String(input.projectId ?? ""));
      if (!owned) { json(404, { error: "not-found", message: "project not found" }); return true; }
      let trigger: AgentEventTrigger;
      try { trigger = validateTrigger(input.trigger); } catch (error) {
        json(400, { error: "invalid-input", message: error instanceof Error ? error.message : String(error) });
        return true;
      }
      const selfId = typeof input.agentId === "string" ? input.agentId : "";
      const events = await eventsFor(trigger, owned, rc.space.spaceId);
      const self = selfId || "__draft__";
      const matching = events.filter((event) => triggerMatches(trigger, event, self)).sort((a, b) => a.at - b.at);
      json(200, {
        events: matching.length,
        wakes: simulateWakes(matching, trigger.pace ?? DEFAULT_PACE),
        samples: matching.slice(-3).reverse().map((event) => ({ at: event.at, text: describeEvent(event) })),
        // Dry run: the latest events of this kind, and why each would (not) wake the agent.
        recent: [...events].sort((a, b) => b.at - a.at).slice(0, 6).map((event) => ({
          at: event.at,
          text: describeEvent(event),
          ...explainMatch(trigger, event, self),
        })),
      });
      return true;
    }
    if (path === "/api/schedule/preview" && method === "POST") {
      const input = await body();
      const cadence = cadenceOf(input.cadence);
      if (!cadence) { json(400, { error: "invalid-input", message: "cadence is required" }); return true; }
      json(200, deps.schedule.preview(cadence, input.count !== undefined ? Number(input.count) : 5, typeof input.until === "number" ? input.until : undefined));
      return true;
    }
    if (path === "/api/schedule/loops" && method === "GET") {
      const projectId = url.searchParams.get("projectId") ?? "";
      if (!projectId || !(await project(projectId))) { json(200, []); return true; }
      json(200, await Promise.all(deps.schedule.list(projectId).filter((task) => task.source === "loop-file" && inSpace(task)).map(view)));
      return true;
    }
    if (path === "/api/schedule/loops/rescan" && method === "POST") {
      const input = await body();
      const projectId = String(input.projectId ?? "");
      const owned = await project(projectId);
      if (!owned) { json(404, { error: "not-found", message: "project not found" }); return true; }
      const synced = deps.schedule.syncLoops(projectId, scanLoopsDir(owned.path), { explicit: true });
      json(200, { ...synced, tasks: await Promise.all(synced.tasks.filter(inSpace).map(view)) });
      return true;
    }
    if (path === "/api/schedule/loops/errors/dismiss" && method === "POST") {
      const input = await body();
      const projectId = String(input.projectId ?? "");
      if (!(await project(projectId))) { json(404, { error: "not-found", message: "project not found" }); return true; }
      json(200, { ok: deps.schedule.dismissLoopError(projectId, String(input.path ?? "")) });
      return true;
    }

    const trustMatch = path.match(/^\/api\/schedule\/([^/]+)\/trust$/);
    if (trustMatch && method === "POST") {
      const id = trustMatch[1]!;
      const task = await allowedTask(id);
      if (task === null) return true;
      if (!task || task.source !== "loop-file" || !task.sourcePath || !task.loopId) {
        json(404, { error: "not-found", message: "managed loop task not found" });
        return true;
      }
      const owned = await project(task.projectId);
      if (!owned) { json(404, { error: "not-found", message: "project not found" }); return true; }
      const scan = scanLoopsDir(owned.path);
      const current = scan.find((file) => file.path === task.sourcePath && file.loop?.id === task.loopId);
      if (!current?.loop || current.digest !== task.sourceDigest) {
        deps.schedule.syncLoops(task.projectId, scan, { explicit: true });
        json(409, { error: "content-trust-changed", message: "Loop changed again. Refresh and review the current version." });
        return true;
      }
      const input = await body();
      const action = String(input.action ?? "");
      if (action === "trust-current") { json(200, await view(deps.schedule.trustLoopVersion(id, rc.space.spaceId, current))); return true; }
      if (action === "run-once") { json(200, await view(await deps.schedule.runLoopVersionOnce(id, rc.space.spaceId, current))); return true; }
      if (action === "reject") { json(200, await view(deps.schedule.rejectLoopVersion(id))); return true; }
      json(400, { error: "invalid-input", message: "action must be trust-current, run-once, or reject" });
      return true;
    }

    const fileMatch = path.match(/^\/api\/schedule\/([^/]+)\/file$/);
    if (fileMatch && method === "POST") {
      const task = await allowedTask(fileMatch[1]!);
      if (task === null) return true;
      const owned = task ? await project(task.projectId) : undefined;
      if (!task || !owned) { json(404, { error: "not-found" }); return true; }
      const action = String((await body()).action ?? "");
      if (action !== "export" && action !== "convert") {
        json(400, { error: "invalid-input", message: "action must be export or convert" });
        return true;
      }
      const written = writeAgentFile(deps.schedule, task, owned, action, rc.space.spaceId);
      json(200, { ...(await view(written)), filePath: written.filePath });
      return true;
    }
    const contextMatch = path.match(/^\/api\/schedule\/([^/]+)\/context$/);
    if (contextMatch) {
      const task = await allowedTask(contextMatch[1]!);
      if (task === null) return true;
      if (!task) { json(404, { error: "not-found" }); return true; }
      if (method === "GET") {
        json(200, await deps.context?.(task) ?? null);
        return true;
      }
      if (method === "POST") {
        const action = String((await body()).action ?? "");
        if (action === "new-session") { json(200, await view(deps.schedule.resetSession(task.id))); return true; }
        if (action === "compact") {
          if (!deps.compact) { json(503, { error: "unavailable" }); return true; }
          await deps.compact(task);
          json(200, { ok: true });
          return true;
        }
        json(400, { error: "invalid-input", message: "action must be new-session or compact" });
        return true;
      }
    }

    const forgetMatch = path.match(/^\/api\/schedule\/([^/]+)\/cells\/([^/]{1,128})\/forget$/);
    if (forgetMatch && method === "POST") {
      const task = await allowedTask(forgetMatch[1]!);
      if (task === null) return true;
      if (!task) { json(404, { error: "not-found" }); return true; }
      const input = await body();
      if (input.deleteConversation !== undefined && typeof input.deleteConversation !== "boolean") {
        json(400, { error: "invalid-input", message: "deleteConversation must be true or false" });
        return true;
      }
      if (!deps.forget) { json(503, { error: "unavailable" }); return true; }
      const forgotten = await deps.forget(task, forgetMatch[2]!, { deleteConversation: input.deleteConversation === true });
      if (forgotten === "not-found") json(404, { error: "not-found" });
      else if (forgotten === "failed") json(503, { error: "unavailable", message: "Not everything was forgotten yet. Try again." });
      else if (forgotten.running) {
        json(409, {
          error: "conversation-running", records: forgotten.records,
          message: "It is forgotten, but the conversation was not deleted because it is running. Try again when it has finished.",
        });
      } else json(200, { ok: true, records: forgotten.records });
      return true;
    }

    const memoryMatch = path.match(/^\/api\/schedule\/([^/]+)\/memory(?:\/(items|segments))?$/);
    if (memoryMatch && method === "GET") {
      const task = await allowedTask(memoryMatch[1]!);
      if (task === null) return true;
      if (!task) { json(404, { error: "not-found" }); return true; }
      // Contents are the owner's alone, whoever else may run the agent.
      if (keepsCells(task) && task.ownerUserId !== rc.space.userId) { json(403, { error: "forbidden" }); return true; }
      const { memory, cells } = deps;
      if (!memory || !cells) { json(503, { error: "unavailable" }); return true; }
      const part = memoryMatch[2];
      const offset = countParam(rc.url, "offset", 0);
      const limit = countParam(rc.url, "limit", 20);
      const kind = rc.url.searchParams.get("kind") ?? undefined;
      const review = rc.url.searchParams.get("review") ?? "false";
      const q = (rc.url.searchParams.get("q") ?? "").trim();
      if (part && (offset === undefined || offset > MEMORY_OFFSET_MAX || limit === undefined
        || (kind !== undefined && kind !== "fact" && kind !== "thread" && kind !== "summary")
        || (review !== "true" && review !== "false") || q.length > MEMORY_QUERY_MAX)) {
        json(400, { error: "invalid-input", message: "kind, review, q, offset or limit is not valid" });
        return true;
      }
      const page = { offset: offset!, limit: Math.max(1, Math.min(limit!, MEMORY_PAGE_MAX)) };
      const state = await memory.state(task);
      if (!state) { json(503, { error: "unavailable" }); return true; }
      const off = state === "ready" ? undefined : { available: false as const, reason: state };
      if (part && off) { json(200, { ...off, items: [], total: 0 }); return true; }
      if (part === "items") {
        const found = await memory.page(task, { ...(kind ? { kind: kind as "fact" } : {}), review: review === "true", q, ...page, forgotten: cells(task).forgottenIds(task.id) });
        json(found ? 200 : 503, found ?? { error: "unavailable" });
        return true;
      }
      if (part === "segments") {
        const only = rc.url.searchParams.get("sessionId");
        if (only !== null && (!only || only.length > MEMORY_QUERY_MAX)) {
          json(400, { error: "invalid-input", message: "sessionId is not valid" });
          return true;
        }
        const texts = await memory.segmentTexts(task);
        // Looked up under this agent alone, so another's session id finds nothing.
        const one = only === null ? undefined : cells(task).get(task.id, only);
        const found = only === null ? cells(task).page(task.id, page.offset, page.limit)
          : one && one.state !== "forgotten" ? { cells: [one], total: 1 } : { cells: [], total: 0 };
        if (!texts || !found) { json(503, { error: "unavailable" }); return true; }
        json(200, {
          total: found.total,
          items: found.cells.map((cell): AgentSegmentDto => ({
            sessionId: cell.sessionId, openedAt: cell.openedAt,
            ...(cell.closedAt !== undefined ? { closedAt: cell.closedAt } : {}),
            state: cell.state === "digested" ? "summarised" : cell.state === "light" ? "closed" : cell.state as "open" | "closed" | "archived",
            ...texts(cell),
            runs: deps.sessionRuns?.(task, cell.sessionId) ?? 0,
          })),
        });
        return true;
      }
      const counts = off ? { facts: 0, review: 0, threads: 0 } : await memory.counts(task, cells(task).forgottenIds(task.id));
      const conversations = off ? { total: 0 } : cells(task).page(task.id, 0, 1);
      if (!counts || !conversations) { json(503, { error: "unavailable" }); return true; }
      const chars = task.notebook?.length ?? 0;
      const history = [...task.history ?? []].sort((a, b) => a.startedAt - b.startedAt);
      const runs = history.slice(-MEMORY_COST_RUNS);
      const firstOf = new Map<string, (typeof history)[number]>();
      for (const run of history) if (run.sessionId && !firstOf.has(run.sessionId)) firstOf.set(run.sessionId, run);
      // Only a run that began its session sent what a new conversation starts with.
      const began = runs.filter((run) => !run.continued && (!run.sessionId || firstOf.get(run.sessionId) === run));
      const overview: AgentMemoryOverviewDto = {
        available: !off,
        ...(off ? { reason: off.reason } : {}),
        core: { chars, tokens: Math.ceil(chars / 4) },
        counts: { ...counts, segments: conversations.total },
        costs: {
          promptBytes: began.flatMap((run) => run.promptBytes ?? []),
          recallBytes: runs.flatMap((run) => run.recallBytes ?? []),
          summaryCallsToday: cells(task).spent(task.id, new Date().toISOString().slice(0, 10)),
          summaryCallsLimit: LIBRARIAN_DAILY_CALLS,
        },
      };
      json(200, overview);
      return true;
    }

    const memoryWrite = path.match(/^\/api\/schedule\/([^/]+)\/memory\/items(?:\/([^/]+))?$/);
    if (memoryWrite && method === "POST") {
      const task = await allowedTask(memoryWrite[1]!);
      if (task === null) return true;
      if (!task) { json(404, { error: "not-found" }); return true; }
      // The record is written as the person, so it has to be their own agent.
      if (keepsCells(task) && task.ownerUserId !== rc.space.userId) { json(403, { error: "forbidden" }); return true; }
      if (!deps.memory || !deps.cells) { json(503, { error: "unavailable" }); return true; }
      const recordId = memoryWrite[2];
      const input = await body();
      const text = (value: unknown, max: number): value is string | undefined =>
        value === undefined || (typeof value === "string" && value.length <= max);
      const { title, body: words, action, expectedRevision } = input as Record<string, unknown>;
      const named = AGENT_MEMORY_ACTIONS.find((name) => name === action);
      const valid = text(title, MEMORY_TITLE_MAX) && text(words, MEMORY_BODY_MAX) && (recordId === undefined
        ? Boolean((words as string | undefined)?.trim())
        : named !== undefined && Number.isSafeInteger(expectedRevision) && (expectedRevision as number) > 0
          && (named !== "edit" || title !== undefined || words !== undefined));
      if (!valid) { json(400, { error: "invalid-input", message: "action, expectedRevision, title or body is not valid" }); return true; }
      if (recordId !== undefined && !MEMORY_ID.test(recordId)) { json(404, { error: "not-found" }); return true; }
      const worded = { ...(title !== undefined ? { title: title as string } : {}), ...(words !== undefined ? { body: words as string } : {}) };
      const done = recordId === undefined
        ? await deps.memory.add(task, worded as { body: string }, rc.space.userId)
        : await deps.memory.act(task, recordId, { ...worded, action: named!, expectedRevision: expectedRevision as number } satisfies AgentItemAction, rc.space.userId, deps.cells(task).forgottenIds(task.id));
      if (typeof done === "string") json(MEMORY_REFUSALS[done], { error: done === "invalid" ? "invalid-input" : done === "failed" ? "unavailable" : done });
      else json(200, { ok: true, ...done });
      return true;
    }

    const needMatch = path.match(/^\/api\/schedule\/([^/]+)\/runs\/([^/]+)\/needs\/(\d{1,2})$/);
    if (needMatch && method === "POST") {
      const task = await allowedTask(needMatch[1]!);
      if (task === null) return true;
      if (!task) { json(404, { error: "not-found" }); return true; }
      const input = await body();
      if (typeof input.done !== "boolean") {
        json(400, { error: "invalid-input", message: "done must be true or false" });
        return true;
      }
      const answer: unknown = input.answer;
      if (answer !== undefined && answer !== "yes" && answer !== "no") {
        json(400, { error: "invalid-input", message: "answer must be yes or no" });
        return true;
      }
      const [runId, index] = [needMatch[2]!, Number(needMatch[3])];
      const need = task.history?.find((run) => run.runId === runId)?.needs?.[index];
      // The change comes first: what refuses it leaves the request open.
      if (input.done && answer === "yes" && need?.change && !need.done) await deps.allowChange!(rc, need.change);
      json(200, await view(deps.schedule.setNeedDone(task.id, runId, index, input.done, input.done ? answer : undefined)));
      return true;
    }

    const feedbackMatch = path.match(/^\/api\/schedule\/([^/]+)\/runs\/([^/]+)\/feedback$/);
    if (feedbackMatch && method === "POST") {
      const task = await allowedTask(feedbackMatch[1]!);
      if (task === null) return true;
      if (!task) { json(404, { error: "not-found" }); return true; }
      const input = await body();
      const verdict = input.verdict;
      if (verdict !== null && verdict !== "up" && verdict !== "down") {
        json(400, { error: "invalid-input", message: "verdict must be up, down or null" });
        return true;
      }
      json(200, await view(deps.schedule.setFeedback(task.id, feedbackMatch[2]!, verdict === null
        ? null
        : { verdict, ...(typeof input.note === "string" ? { note: input.note } : {}) })));
      return true;
    }

    // A review of its week, and the person's answer to what one proposed.
    const reviewMatch = path.match(/^\/api\/schedule\/([^/]+)\/(?:review|proposals\/([^/]+))$/);
    if (reviewMatch && method === "POST") {
      const task = await allowedTask(reviewMatch[1]!);
      if (task === null) return true;
      if (!task) { json(404, { error: "not-found" }); return true; }
      if (!deps.reviews) { json(503, { error: "unavailable" }); return true; }
      try {
        if (reviewMatch[2]) {
          const { accepted } = await body();
          if (accepted !== true && accepted !== false && accepted !== null) {
            json(400, { error: "invalid-input", message: "accepted must be true, false or null" });
            return true;
          }
          deps.reviews.answer(task, decodeURIComponent(reviewMatch[2]), accepted);
        } else await deps.reviews.start(task, "manual");
        json(200, await view(deps.schedule.get(task.id) ?? task));
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        const status = code === "conflict" ? 409 : code === "not-found" ? 404 : code === "invalid-input" ? 400 : undefined;
        if (!status) throw error;
        json(status, { error: code, message: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }

    // What the agent looks after all the time: the owner's, like its notebook.
    const dutyMatch = path.match(/^\/api\/schedule\/([^/]+)\/duties(?:\/([^/]+))?$/);
    if (dutyMatch && (dutyMatch[2] ? method === "PATCH" || method === "DELETE" : method === "POST")) {
      const task = await allowedTask(dutyMatch[1]!);
      if (task === null) return true;
      if (!task) { json(404, { error: "not-found" }); return true; }
      try {
        const words = method === "DELETE" ? "" : (await body().catch(() => ({} as Record<string, unknown>))).text;
        const text = typeof words === "string" ? words : "";
        json(200, await view(method === "POST" ? deps.schedule.addDuty(task.id, text)
          : method === "PATCH" ? deps.schedule.changeDuty(task.id, dutyMatch[2]!, text)
            : deps.schedule.dropDuty(task.id, dutyMatch[2]!)));
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        const status = code === "invalid-input" ? 400 : code === "not-found" ? 404 : undefined;
        if (!status) throw error;
        json(status, { error: code, message: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }

    // Requests set aside for the agent's next wake: the owner's, like a message.
    const wakeMatch = path.match(/^\/api\/schedule\/([^/]+)\/next-wake(?:\/([^/]+))?$/);
    if (wakeMatch && (wakeMatch[2] ? method === "PATCH" || method === "DELETE" : method === "POST")) {
      const task = await allowedTask(wakeMatch[1]!);
      if (task === null) return true;
      if (!task) { json(404, { error: "not-found" }); return true; }
      try {
        const words = method === "DELETE" ? "" : (await body().catch(() => ({} as Record<string, unknown>))).text;
        const text = typeof words === "string" ? words : "";
        json(200, await view(method === "POST" ? deps.schedule.setAsideForNextWake(task.id, text)
          : method === "PATCH" ? deps.schedule.changeWakeNote(task.id, wakeMatch[2]!, text)
            : deps.schedule.dropWakeNote(task.id, wakeMatch[2]!)));
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        const status = code === "invalid-input" ? 400 : code === "not-found" ? 404 : undefined;
        if (!status) throw error;
        json(status, { error: code, message: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }

    // The person's messages that wait behind the run at work: changed or taken
    // back one by one, or sent now together.
    const queuedMatch = path.match(/^\/api\/schedule\/([^/]+)\/queued(?:\/([^/]+))?$/);
    if (queuedMatch && (queuedMatch[2] ? method === "PATCH" || method === "DELETE" : method === "POST")) {
      const task = await allowedTask(queuedMatch[1]!);
      if (task === null) return true;
      if (!task) { json(404, { error: "not-found" }); return true; }
      if (!queuedMatch[2]) {
        if (!deps.stop) { json(503, { error: "unavailable" }); return true; }
        await deps.stop(task, true);
        json(200, await view(deps.schedule.get(task.id) ?? task));
        return true;
      }
      try {
        const messageId = validateClientId(decodeURIComponent(queuedMatch[2]));
        const input = method === "PATCH" ? await body().catch(() => ({} as Record<string, unknown>)) : undefined;
        if (!messageId || (input && typeof input.text !== "string")) {
          json(400, { error: "invalid-input", message: "text must be a string" });
          return true;
        }
        json(200, await view(await deps.schedule.changeQueued(task.id, messageId, input ? input.text as string : null)));
      } catch (error) {
        const code = error instanceof URIError ? "invalid-input" : (error as { code?: unknown })?.code;
        const status = code === "invalid-input" ? 400 : code === "already-read" ? 409 : code === "payload-too-large" ? 413 : undefined;
        if (!status) throw error;
        json(status, { error: code, message: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }

    const match = path.match(/^\/api\/schedule\/([^/]+)(?:\/(pause|resume|run|runs|seen|stop))?$/);
    if (!match) return false;
    const id = match[1]!;
    const action = match[2];
    // An admin may pause, resume, stop or delete someone else's agent; every
    // other action reads or changes what it says, so it is the owner's.
    const governs = (!action && method === "DELETE")
      || (method === "POST" && (action === "pause" || action === "resume" || action === "stop"));
    const task = await allowedTask(id, governs ? "admin" : "own");
    if (task === null) return true;
    if (!task) { json(404, { error: "not-found" }); return true; }
    if (!action && method === "PATCH") {
      const input = inputOf(await body());
      const problem = await scriptProblem(input);
      if (problem) { json(400, { error: "invalid-input", message: problem }); return true; }
      if (!(await validateTarget(input, task.projectId))) { json(404, { error: "not-found" }); return true; }
      const updated = deps.schedule.update(id, { ...input, spaceId: rc.space.spaceId });
      json(200, { ...(await view(updated)), webhookTokens: deps.schedule.takeIssuedWebhookTokens(id) });
      return true;
    }
    if (!action && method === "DELETE") { json(200, { ok: deps.schedule.remove(id) }); return true; }
    if (method === "GET" && action === "runs") { json(200, deps.schedule.runsOf(id, Number(url.searchParams.get("limit") ?? 50))); return true; }
    // An admin pausing someone else's agent gets its metadata back, never its content.
    if (method === "POST" && (action === "pause" || action === "resume")) { json(200, await view(deps.schedule.setEnabled(id, action === "resume"))); return true; }
    if (method === "POST" && action === "run") {
      const input = await body().catch(() => ({} as Record<string, unknown>));
      const text = typeof input.input === "string" ? input.input : undefined;
      let attachments: ReturnType<typeof validateRunAttachments>;
      let clientId: string | undefined;
      let shown: string | undefined;
      try {
        attachments = validateRunAttachments(input.attachments);
        clientId = validateClientId(input.clientId);
        shown = validateShown(input.shown);
      } catch (error) {
        json(400, { error: "invalid-input", message: error instanceof Error ? error.message : String(error) });
        return true;
      }
      const continuation = input.continuation ?? undefined;
      if (continuation !== undefined && !isAgentContinuation(continuation)) {
        json(400, { error: "invalid-input", message: `continuation must be ${CONTINUATION_VALUES}` });
        return true;
      }
      // Resuming: an explicit session, and only with `continue`.
      const rawSession = input.sessionId;
      if (rawSession !== undefined && (typeof rawSession !== "string" || !rawSession.trim() || continuation !== "continue")) {
        json(400, { error: "invalid-input", message: "sessionId is only accepted with continuation continue" });
        return true;
      }
      const chosen = typeof rawSession === "string" ? rawSession.trim() : undefined;
      if ((continuation === "new" || continuation === "close" || chosen) && contextModeOf(task) === "existing-session") {
        json(400, { error: "invalid-input", message: "This agent always works in the session chosen for it, so a message cannot start or close a new conversation." });
        return true;
      }
      if (((continuation !== undefined && continuation !== "auto") || chosen) && task.conversations === "auto") {
        json(400, { error: "invalid-input", message: AUTO_CONVERSATIONS_REFUSAL });
        return true;
      }
      // An unknown, foreign and unhealthy session are one answer: the page
      // must not learn whether another agent's or another project's ids exist.
      if (chosen) {
        const own = (task.history ?? []).some((record) => record.sessionId === chosen);
        const session = own ? await sessionOf(task, chosen).catch(() => undefined) : undefined;
        if (!session || session.status === "archived" || session.purpose !== AGENT_SESSION_PURPOSE) {
          json(409, { error: "conversation-unavailable" });
          return true;
        }
      }
      const message = {
        ...(text ? { input: text } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(clientId ? { clientId } : {}),
        ...(shown ? { shown } : {}),
      };
      let updated: ScheduleTask;
      try {
        if (continuation === "close") {
          // What the agent would continue now: with none, closing is a plain
          // new conversation (nothing to hand over).
          const current = await agentFollowUp(task, sessionOf).catch((): AgentFollowUp => ({ reason: "unavailable" }));
          updated = current.sessionId
            ? await deps.schedule.closeConversation(id, { sessionId: current.sessionId, ...message })
            : await deps.schedule.runNow(id, { ...message, continuation: "new" });
        } else {
          updated = await deps.schedule.runNow(id, {
            ...message,
            ...(continuation ? { continuation } : {}),
            ...(chosen ? { sessionId: chosen } : {}),
          });
        }
      } catch (error) {
        // A refused message: the page keeps the person's text and shows why.
        const code = (error as { code?: unknown })?.code;
        const status = code === "invalid-input" ? 400 : code === "conflict" || code === "busy" ? 409 : code === "payload-too-large" ? 413
          : code === "unavailable" ? 503 : undefined;
        if (!status) throw error;
        json(status, { error: code, message: error instanceof Error ? error.message : String(error) });
        return true;
      }
      json(200, await view(updated));
      return true;
    }
    if (method === "POST" && action === "seen") {
      const input = await body().catch(() => ({} as Record<string, unknown>));
      const at = typeof input.at === "number" && Number.isFinite(input.at) ? input.at : undefined;
      json(200, await view(deps.schedule.markSeen(id, at)));
      return true;
    }
    if (method === "POST" && action === "stop") {
      if (!deps.stop) { json(503, { error: "unavailable" }); return true; }
      json(200, { stopped: await deps.stop(task) });
      return true;
    }
    return false;
  };
}

/** Run `attempt` on each route from `from` on, moving to the next only when
 *  a route is refused outright (see `isRouteFailure`). The last refusal is
 *  rethrown; any other error is never retried, since it may have landed. */
export async function withRouteFailover<T>(
  routes: readonly ScheduleExecutionSelection[],
  from: number,
  attempt: (execution: ScheduleExecutionSelection) => Promise<T>,
): Promise<{ value: T; route: number }> {
  for (let route = from; ; route += 1) {
    try {
      return { value: await attempt(routes[route] ?? {}), route };
    } catch (error) {
      if (route + 1 >= routes.length || !isRouteFailure(error)) throw error;
    }
  }
}

const AUTO_ACCEPT_OF = { ask: "off", routine: "on", all: "all" } as const;

/** Give the run's session the agent's approval level. The agent's own
 *  sessions follow it exactly (unset = inherit); a person's chosen session
 *  changes only when a level is set. Raising the level acts for the owner,
 *  so it goes through their guarded session service: an account that may
 *  not auto-approve is refused and the run does not start. */
export async function applyPermissions(
  sessions: Pick<SessionService, "autoAcceptSet">,
  sessionId: string,
  level: AgentPermissionLevel | undefined,
  opts: { ownSession: boolean; owned: boolean },
): Promise<void> {
  if (!level && !opts.ownSession) return;
  const setting = level ? AUTO_ACCEPT_OF[level] : "inherit";
  if ((setting === "on" || setting === "all") && !opts.owned) {
    throw Object.assign(new Error("Only an agent that acts for a person can approve requests on its own"), { code: "forbidden" });
  }
  if (!sessions.autoAcceptSet) {
    if (setting === "inherit") return;
    throw Object.assign(new Error("This server cannot set an agent's approval level"), { code: "unsupported" });
  }
  await sessions.autoAcceptSet(sessionId, setting);
}

/** Runs with a pinned profile resolve model/agent through it. The profile is
 *  passed on create (so the session starts on the profile's harness) and on
 *  send (so an existing target session switches to it explicitly). */
const profileOf = (task: ScheduleTask): { agentProfileId: string } | Record<string, never> =>
  task.agentProfile ? { agentProfileId: task.agentProfile } : {};

/** A conversation set to be compacted when full is compacted once the person
 *  has been quiet this long after their run, not at once: the session holds
 *  what is sent meanwhile behind its compaction, and the person most often
 *  writes again right after an answer. Shorter than the shortest provider
 *  cache (five minutes), so the summary still reads the conversation from it. */
const COMPACT_QUIET_MS = 3 * 60_000;
/** A conversation this full is compacted at once all the same: the harness
 *  would soon do it itself, in the middle of a turn. */
const COMPACT_NOW_FRACTION = 0.85;
/** The most events of chosen types the store reads at once. */
const OUTSIDE_PAGE = 500;
/** The part of the wait package's service (`WaitConditionRegistry`) used here. */
const WAIT_CONDITIONS = serverServiceKey<{
  guardTimers?(guard: (timer: { seconds: number; earlier: readonly number[]; context: { spaceId: string; projectId: string; sessionId: string } }) => string | undefined): Disposable;
}>("wait.conditions");

export default function registerPackage(
  host: ServerPackageHost,
  options: { compactQuietMs?: number; unsentRetryDelaysMs?: readonly number[]; untoldCheckMs?: number } = {},
): ServerPackage {
  // projectId -> owning Space; refreshed from the canonical project list.
  const projectSpaces = new Map<string, string>();
  const rememberProjects = (projects: Array<{ id: string; spaceId?: string }>): void => {
    for (const project of projects) if (project.spaceId) projectSpaces.set(project.id, project.spaceId);
  };
  const spaceFile = (spaceId: string): string =>
    join(host.spaceStorage(host.systemSpaceContext(spaceId)).packageDir(host.pluginId), "schedule.json");
  const dataDir = packageDataDir(host);
  // Adopt the legacy shared file first; the Space split below then runs on the
  // adopted path exactly as it did before the package owned a directory.
  adoptLegacyPackageData(host, ["schedule.json"]);
  // One archive beside each Space's document, for the service that fills it and the page that reads it.
  const runArchives = new Map<string, RunArchive>();
  const archiveAt = (file: string): RunArchive => {
    let archive = runArchives.get(file);
    if (!archive) {
      archive = new RunArchive(file);
      runArchives.set(file, archive);
    }
    return archive;
  };

  /** The session service a task's runs create and send through: its owner's
   *  own context when it has an owner, so it can use only what that person
   *  could (their private assistant accounts, chats they can open). A task
   *  whose owner is no longer a member of its Space refuses to run. Undefined
   *  for tasks without an owner, which keep the system context. */
  const ownerSessions = async (task: ScheduleTask): Promise<SessionService | undefined> => {
    if (!task.ownerUserId || !host.personSpaceContext) return undefined;
    const spaceId = task.spaceId ?? (await host.projects.get(task.projectId))?.spaceId;
    const person = spaceId ? host.personSpaceContext(task.ownerUserId, spaceId) : undefined;
    if (!person) {
      throw Object.assign(new Error("The person this agent acts for is no longer a member of this Space"), { code: "forbidden" });
    }
    return host.forSpace(person).sessions;
  };

  /** Nothing starts for a person whose account is paused, disabled or gone,
   *  even if someone switches their agent on again. */
  const assertAccountActive = (task: ScheduleTask): void => {
    if (!task.ownerUserId || host.services.get(SERVER_ACCOUNT_ACCESS)?.active(task.ownerUserId) !== false) return;
    throw Object.assign(new Error("The account of the person this agent acts for is paused or disabled"), { code: "forbidden" });
  };

  /** An agent kept in a file runs only as the version the person trusted. */
  const assertTrusted = async (task: ScheduleTask): Promise<void> => {
    if (task.source !== "loop-file") return;
    const project = await host.projects.get(task.projectId);
    if (!project || !task.sourcePath || !task.loopId) {
      throw Object.assign(new Error("managed loop project/source is unavailable"), { code: "content-trust-changed" });
    }
    const current = scanLoopsDir(project.path).find((file) => file.path === task.sourcePath && file.loop?.id === task.loopId);
    const owningSpaceId = project.spaceId ?? task.trustReceipt?.spaceId ?? "";
    assertLoopExecutionTrusted(task, current, owningSpaceId);
  };

  /** What is remembered in memory of an agent, or of one of its sessions, is
   *  kept under its Space too, so no Space reads what another left. */
  const spaceKey = (task: ScheduleTask, sessionId = ""): string =>
    JSON.stringify([task.spaceId ?? projectSpaces.get(task.projectId) ?? "", task.id, sessionId]);
  const documentOf = (task: ScheduleTask): string => (task.spaceId ? spaceFile(task.spaceId) : join(dataDir, "schedule.json"));
  /** The sessions of a task's chats, as the person it acts for when it has one. */
  const sessionsOf = async (task: ScheduleTask, sessionId?: string) => {
    const own = await ownerSessions(task);
    return {
      sessions: own ?? await (sessionId ? systemSessionsForSession(host, sessionId) : systemSessionsForProject(host, task.projectId)),
      owned: !!own,
    };
  };
  const onRoute = async <T>(
    task: ScheduleTask, routes: readonly ScheduleExecutionSelection[], attempt: (execution: ScheduleExecutionSelection) => Promise<T>,
  ): Promise<T> => (await withRouteFailover(routes, 0, (execution) => signedInAttempt(task, execution, () => attempt(execution)))).value;
  /** What branched off the agents' conversations. */
  const matters = createAgentMatters({
    documentOf,
    task: (id) => schedule?.get(id),
    tasks: () => schedule?.list() ?? [],
    ownerOf: (sessionId) => schedule?.agentForSession(sessionId),
    sessionsOf,
    assertMayRun: assertTrusted,
    routes: scheduleExecutionRoutes,
    onRoute,
    applyPermissions: (sessions, sessionId, level, owned) => applyPermissions(sessions, sessionId, level, { ownSession: true, owned }),
    admission: scheduleTurnAdmission,
    log: host.store,
    readThrough: (sessionId, userId) => host.store.personStates?.([sessionId], userId)[sessionId]?.readSeq,
    notices: () => host.services.get(SERVER_VOICE_NOTICES),
    told: (sessionId) => { notificationClaim?.told?.(sessionId); },
  });

  /** Once a week a chat of its own looks at each agent's work. */
  const reviews = createAgentReviews({
    documentOf,
    task: (id) => schedule?.get(id),
    tasks: () => schedule?.list() ?? [],
    runs: (task, from, to) => {
      const runs = new Map(archiveAt(archiveFileFor(documentOf(task))).runs(task.id, from, to).map((run) => [run.runId, run]));
      for (const run of task.history ?? []) runs.set(run.runId, run);
      return [...runs.values()];
    },
    wakes,
    update: (id, patch) => current().update(id, patch),
    abort: (sessionId) => abortForAgent(sessionId),
    decline: (sessions, sessionId, request) => answerForNobody(sessions, sessionId, request, "reject"),
    sessionsOf,
    assertMayRun: async (task) => { assertAccountActive(task); await assertTrusted(task); },
    routes: scheduleExecutionRoutes,
    onRoute,
    applyPermissions: (sessions, sessionId, level, owned) => applyPermissions(sessions, sessionId, level, { ownSession: true, owned }),
    admission: scheduleTurnAdmission,
    log: host.store,
    notices: () => host.services.get(SERVER_VOICE_NOTICES),
  });

  /** When `compactWhenFull` last compacted a session, by `spaceKey`. The
   *  session's own mark of it is on its context gauge and is gone with the
   *  harness's next measure, which may come before the next run looks. */
  const compactedBy = new Map<string, number>();
  /** When the session was last compacted, as far as its gauge or this package knows. */
  const compactedAtOf = (task: ScheduleTask, sessionId: string, window: { compaction?: { lastAt?: number } } | undefined): number | undefined => {
    const noted = compactedBy.get(spaceKey(task, sessionId));
    const gauged = window?.compaction?.lastAt;
    return noted === undefined ? gauged : Math.max(noted, gauged ?? 0);
  };

  /** A session an agent's run may continue: one of its own, so it must still
   *  be in the agent's project and Space. */
  const threadSessionOf: ThreadSessionReader = async (task, sessionId) => {
    const projection = await host.store.projection(sessionId);
    if (!projection || projection.projectId !== task.projectId) return undefined;
    if (task.spaceId && projection.spaceId && projection.spaceId !== task.spaceId) return undefined;
    // The one reader behind every thread decision, so all of them count
    // growth from the same baseline.
    const baseTokens = librarianOf(task).baseline(task, sessionId, projection.contextWindow?.usedTokens);
    const forgotten = librarianEntry(task).cells.get(task.id, sessionId)?.state === "forgotten";
    const compactedAt = compactedAtOf(task, sessionId, projection.contextWindow);
    return {
      ...projection,
      ...(compactedAt !== undefined && projection.contextWindow?.compaction?.lastAt !== compactedAt ? {
        contextWindow: {
          ...(projection.contextWindow ?? { source: "unknown" as const, updatedAt: compactedAt }),
          compaction: { ...projection.contextWindow?.compaction, lastAt: compactedAt },
        },
      } : {}),
      ...(baseTokens !== undefined ? { baseTokens } : {}),
      ...(forgotten ? { forgotten } : {}),
      ...(task.conversations === "auto" && mixed.has(spaceKey(task, sessionId)) ? { mixed: true } : {}),
    };
  };

  /** Why a route pinned to a signed-out or ended login is refused, from the
   *  registry's latest check of that harness (the same cached evidence the
   *  runtime resolver itself trusts), so the run says which login to sign in
   *  again instead of a generic "unavailable". Undefined without a registry,
   *  an answer or a reason. Never rejects. An old check is made anew, which
   *  can start the harness's own program: see `signedInAttempt`. */
  const signInRefusal = async (task: ScheduleTask, execution: ScheduleExecutionSelection): Promise<Error | undefined> => {
    const harnessId = execution.harness?.mode === "pinned" ? execution.harness.harnessId : undefined;
    const registry = harnessId ? host.services.get(serverServiceKey<HarnessRegistry>("harnesses")) : undefined;
    if (!harnessId || !registry) return undefined;
    try {
      const project = await host.projects.get(task.projectId);
      if (!project) return undefined;
      const rows = await registry.snapshots({
        spaceId: project.spaceId ?? task.spaceId ?? "",
        projectId: task.projectId,
        cwd: project.path,
        ...(project.remote ? { remote: true } : {}),
      }, { harnessId });
      const row = rows.find((candidate) => candidate.identity.id === harnessId);
      return row ? harnessSignInRefusal(row) : undefined;
    } catch {
      return undefined;
    }
  };

  /** `attempt` on a route, unless its login is known to be signed out. A check
   *  still under way holds nothing up: the runtime makes its own, and when it
   *  refuses the route, the answer that came meanwhile says why. */
  const signedInAttempt = async <T>(task: ScheduleTask, execution: ScheduleExecutionSelection, attempt: () => Promise<T>): Promise<T> => {
    const check = signInRefusal(task, execution);
    const known = (await atOnce(check))?.value;
    if (known) throw known;
    try {
      return await attempt();
    } catch (error) {
      throw (isRouteFailure(error) ? (await atOnce(check))?.value : undefined) ?? error;
    }
  };

  /** One direct completion on the small model of the agent's owner; undefined without its project. */
  const askSmallModel = async (
    task: ScheduleTask,
    request: { systemPrompt: string; prompt: string; maxOutputTokens: number; timeoutMs: number; responseSchema: JsonObject; purpose: string },
  ): Promise<string | undefined> => {
    const project = await host.projects.get(task.projectId);
    if (!project) return undefined;
    const model = host.smallModel(task.ownerUserId);
    const runtime = await host.runtimes.forProject(task.projectId, project.path, model?.harnessId);
    const result = await host.smallModelComplete(runtime, {
      cwd: project.path,
      ...request,
      ...(model ? { model } : {}),
      requireDirect: true,
    });
    return result.text;
  };

  // The agent comes from its Space's own document, so its Space and id are the server's word.
  const agentMemory = createAgentMemory({
    service: () => host.services.get(serverServiceKey<AgentMemoryService>("memory")),
    spaceOf: (task) => (task.spaceId ? host.systemSpaceContext(task.spaceId) : undefined),
    erasures: (spaceId) => join(dirname(spaceFile(spaceId)), "agent-memory-erase.json"),
  });
  const spaceIds = (): string[] => [...new Set(projectSpaces.values())];

  /** What a run reports of a conversation the person forgot is refused, as forgotten words are. */
  const reportMemory: AgentMemory = {
    ...agentMemory,
    save: async (task, records) => {
      const { cells } = librarianEntry(task);
      const forgot = records.map((record) => !!record.sessionId && cells.get(task.id, record.sessionId)?.state === "forgotten");
      const saved = await agentMemory.save(task, records.filter((_, index) => !forgot[index]));
      if (!saved) return undefined;
      const at = records.map((_, index) => index).filter((index) => !forgot[index]);
      return {
        refused: [...records.map((_, index) => index).filter((index) => forgot[index]), ...saved.refused.map((index) => at[index]!)],
        failed: saved.failed.map((index) => at[index]!),
      };
    },
  };

  /** The document's copy of a run wins over the archived one. */
  const sessionRuns = (agent: ScheduleTask, sessionId: string) => {
    const kept = (agent.history ?? []).filter((run) => run.sessionId === sessionId);
    const here = new Set(kept.map((run) => run.runId));
    const older = archiveAt(archiveFileFor(documentOf(agent))).bySession(agent.id, sessionId);
    return { runs: [...kept, ...(older ?? []).filter((run) => !here.has(run.runId))], whole: older !== undefined };
  };

  // One librarian beside each Space's document, over the file its run archive is in.
  const librarians = new Map<string, { cells: CellStore; librarian: Librarian }>();
  const librarianEntry = (task: ScheduleTask): { cells: CellStore; librarian: Librarian } => {
    const file = archiveFileFor(documentOf(task));
    let entry = librarians.get(file);
    if (!entry) {
      const cells = new CellStore(file);
      const librarian = createLibrarian({
        cells,
        runsOf: sessionRuns,
        archived: (agent, after, limit) => archiveAt(file).page(agent.id, after, limit),
        complete: async (agent, systemPrompt, prompt, timeoutMs, job) => {
          try {
            return await askSmallModel(agent, {
              systemPrompt,
              prompt,
              timeoutMs,
              ...(job === "month" ? {
                maxOutputTokens: CONSOLIDATE_MAX_OUTPUT_TOKENS,
                responseSchema: CONSOLIDATE_RESPONSE_SCHEMA as unknown as JsonObject,
                purpose: "agent-month-summary",
              } : {
                maxOutputTokens: DIGEST_MAX_OUTPUT_TOKENS,
                responseSchema: DIGEST_RESPONSE_SCHEMA as unknown as JsonObject,
                purpose: "agent-cell-digest",
              }),
            });
          } catch (error) {
            // The person's model or harness has no direct completion: there is none to ask.
            if ((error as { code?: unknown } | null)?.code === "unsupported") return undefined;
            throw error;
          }
        },
        memory: agentMemory,
        sessions: {
          state: async (agent, sessionId) => agentSessionState(agent, sessionId, await host.store.projection(sessionId),
            async () => await ownerSessions(agent) ?? await systemSessionsForSession(host, sessionId)),
          archive: async (agent, sessionId) => {
            const sessions = await ownerSessions(agent) ?? await systemSessionsForSession(host, sessionId);
            await sessions.archive(sessionId);
            return true;
          },
          deleteLight: async (agent, run) => deleteLightSession(agent, run, (sessionId) => host.store.projection(sessionId),
            async () => await ownerSessions(agent) ?? await systemSessionsForSession(host, run.sessionId!)),
          delete: async (agent, sessionId) => {
            const sessions = await ownerSessions(agent) ?? await systemSessionsForSession(host, sessionId);
            if (!sessions.delete) throw Object.assign(new Error("This session cannot be deleted."), { code: "unsupported" });
            await sessions.delete(sessionId);
          },
        },
        now: () => Date.now(),
      });
      entry = { cells, librarian };
      librarians.set(file, entry);
    }
    return entry;
  };
  const librarianOf = (task: ScheduleTask): Librarian => librarianEntry(task).librarian;
  let librarianTimer: ReturnType<typeof setInterval> | null = null;
  let librarianBusy = false;
  /** The agent the last tick asked the model for: the next one starts after it, so each has its turn. */
  let lastAsked = "";
  const librarianTick = async (): Promise<void> => {
    if (librarianBusy || !schedule) return;
    librarianBusy = true;
    try {
      await agentMemory.retryErases(spaceIds());
      const agents = schedule.list().sort((a, b) => (a.id < b.id ? -1 : 1));
      const turn = [...agents.filter((task) => task.id > lastAsked), ...agents.filter((task) => task.id <= lastAsked)];
      const share = { ask: true, backfill: true, archive: true };
      for (const { id } of turn) {
        // The agent may be deleted, or the package stopped, during a model call.
        const task = librarianTimer ? schedule.get(id) : undefined;
        if (!task) continue;
        const mayAsk = share.ask;
        await librarianOf(task).tick([task], share);
        if (mayAsk && !share.ask) lastAsked = id;
      }
    } catch (error) {
      console.warn("[schedule] librarian tick failed", error instanceof Error ? error.message : error);
    } finally {
      librarianBusy = false;
    }
  };

  /** Automatic conversations that went over to another subject (see `ThreadSession.mixed`), by `spaceKey`. */
  const mixed = new Set<string>();
  /** Automatic conversations: did the person's message stay on the subject of
   *  `sessionId`, where it was just sent? One direct small-model completion
   *  (never an agent turn: the excerpt quotes agent output), which no run waits
   *  for: the answer is for where the next message goes, and without a clear
   *  one the time rules stand alone. Never rejects. */
  const noteTopic = async (task: ScheduleTask, sessionId: string, message: string, runId: string): Promise<void> => {
    if (mixed.has(spaceKey(task, sessionId))) return;
    try {
      const prompt = topicPrompt(message, (task.history ?? []).filter((record) => record.sessionId === sessionId && record.runId !== runId));
      if (!prompt) return;
      const verdict = parseTopicVerdict(await askSmallModel(task, {
        systemPrompt: TOPIC_SYSTEM_PROMPT,
        prompt,
        maxOutputTokens: TOPIC_MAX_OUTPUT_TOKENS,
        timeoutMs: TOPIC_TIMEOUT_MS,
        responseSchema: TOPIC_RESPONSE_SCHEMA as unknown as JsonObject,
        purpose: "agent-conversation-topic",
      }));
      if (verdict === "new") noteSession(mixed, spaceKey(task, sessionId));
    } catch (error) {
      console.warn("[schedule] conversation topic check failed", error instanceof Error ? error.message : error);
    }
  };

  /** Which of `asked` the person's message settled, when the agent's reply
   *  says nothing of them: one direct small-model completion, like the topic
   *  check. Undefined when nobody can tell. Never rejects. */
  const settledBy = async (task: ScheduleTask, asked: readonly OpenNeed[], message: string, reply: string): Promise<string[] | undefined> => {
    try {
      return parseSettled(await askSmallModel(task, {
        systemPrompt: ANSWER_SYSTEM_PROMPT,
        prompt: answerPrompt(asked, message, reply),
        maxOutputTokens: ANSWER_MAX_OUTPUT_TOKENS,
        timeoutMs: ANSWER_TIMEOUT_MS,
        responseSchema: ANSWER_RESPONSE_SCHEMA as unknown as JsonObject,
        purpose: "agent-request-answer",
      }), asked);
    } catch (error) {
      console.warn("[schedule] request answer check failed", error instanceof Error ? error.message : error);
      return undefined;
    }
  };

  /** What the agent's previous session leaves the new one. A run goes on
   *  without it when it cannot be had. */
  const handoverFor = async (task: ScheduleTask, sessionId: string, prefer: string | undefined, personal: boolean): Promise<AgentHandover | undefined> => {
    try {
      return await librarianOf(task).handover(task, sessionId, prefer, personal);
    } catch (error) {
      console.warn("[schedule] handover could not be read", error instanceof Error ? error.message : error);
      return undefined;
    }
  };

  /** Sessions whose first run started before the memory was open, by `spaceKey`. */
  const unrecalled = new Set<string>();
  /** Agents whose memory is slow to open, told of once until it is, by `spaceKey`. */
  const slowMemory = new Set<string>();
  /** What the agent's memory gives this run, and the note to make once it was
   *  sent. A session is shown a record once; one that is new, or was compacted
   *  since it was last shown any, holds none of them. `opening`: the memory,
   *  which began to open when the run did. One that is still not open is not
   *  waited for: the session's next run is then given what this one missed. */
  const recallFor = async (
    task: ScheduleTask, wake: AgentWake, sessionId: string, created: boolean, handedFrom: string | undefined,
    opening: ReturnType<AgentMemory["reader"]> | undefined,
  ): Promise<{ records: AgentRecalled[]; answered: boolean; sent(): void }> => {
    const nothing = { records: [], answered: false, sent: () => {} };
    if (!opening) return nothing;
    const agentKey = spaceKey(task);
    const sessionKey = spaceKey(task, sessionId);
    try {
      const opened = await atOnce(opening);
      if (!opened) {
        if (created) noteSession(unrecalled, sessionKey);
        if (!slowMemory.has(agentKey)) {
          console.warn("[schedule] an agent's memory was not open in time; its run started without it");
          slowMemory.add(agentKey);
          void opening.then(() => slowMemory.delete(agentKey));
        }
        return nothing;
      }
      if (!opened.value) return nothing;
      const { cells } = librarianEntry(task);
      const shown = cells.shown(task.id, sessionId);
      const compactedAt = created ? undefined : compactedAtOf(task, sessionId, (await host.store.projection(sessionId))?.contextWindow);
      const anew = created || unrecalled.has(sessionKey) || (compactedAt !== undefined && compactedAt > shown.at);
      const records = opened.value.recall(recallQuery(task, wake), {
        records: RECALL_NEW_RECORDS,
        bytes: anew ? RECALL_NEW_BYTES : RECALL_NEXT_BYTES,
        toldOf: [sessionId, ...(handedFrom ? [handedFrom] : [])],
        forgotten: cells.forgottenIds(task.id),
        ...(anew ? { factChars: RECALL_FACT_CHARS } : { sessionId, shown: new Set(shown.keys) }),
      });
      if (!records) return nothing;
      if (!records.length) return { ...nothing, answered: true, sent: () => { unrecalled.delete(sessionKey); } };
      return {
        records,
        answered: true,
        sent: () => {
          unrecalled.delete(sessionKey);
          cells.markShown(task.id, sessionId, records.map(recallKey), Date.now(), anew);
        },
      };
    } catch (error) {
      console.warn("[schedule] memory could not be read for a run", error instanceof Error ? error.name : "unknown error");
      return nothing;
    }
  };

  /** Close the cell of the session a new one leaves, as `runStarted` will,
   *  before there is a new session: its handover is then told from all its runs. */
  const closeLeft = (task: ScheduleTask, left: { sessionId: string; reason: string }, at: number): void => {
    if (!keepsCells(task) || agentMemory.mark(task)?.erased) return;
    if (task.history?.some((run) => run.sessionId === left.sessionId && run.status === "running")) return;
    try {
      const { cells } = librarianEntry(task);
      // A record made only now is dated by the session's own runs, so it does not rank as just used.
      const ran = (task.history ?? []).filter((run) => run.sessionId === left.sessionId).map((run) => run.finishedAt ?? run.startedAt);
      cells.open(task.id, left.sessionId, ran.length ? Math.max(...ran) : at);
      cells.close(task.id, left.sessionId, at, left.reason);
    } catch (error) {
      console.warn("[schedule] could not close a session", error instanceof Error ? error.message : error);
    }
  };

  /** Conversations `compactWhenFull` is at work on, by `spaceKey`. */
  const compacting = new Set<string>();
  /** Compact a conversation set to be compacted when it is full, after a run
   *  in it has ended (`compactWhenQuiet` says when): the next run then finds
   *  room, and none waits for the summary. A message that comes meanwhile is
   *  queued by the session behind the compaction. Never rejects. */
  const compactWhenFull = async (task: ScheduleTask, sessionId: string): Promise<void> => {
    if (task.whenFull !== "compact" || contextModeOf(task) !== "dedicated-session") return;
    // Before anything is awaited: a run that starts now must know of it.
    const mark = spaceKey(task, sessionId);
    compacting.add(mark);
    try {
      const { decision } = await chooseThread(task, { continuation: "auto", personal: false, now: Date.now() }, threadSessionOf);
      if (!schedule || !decision.continue || !decision.compactFirst || decision.sessionId !== sessionId) return;
      const sessions = await systemSessionsForSession(host, sessionId);
      // The harness cannot compact: the next run starts a new session.
      if (!sessions.compact) return;
      // What the compaction appends is read after it: the summary it made of
      // what it drops goes to the agent's memory.
      const before = keepsCells(task) ? await host.store.latestSeq(sessionId).catch(() => undefined) : undefined;
      await sessions.compact(sessionId);
      compactedBy.delete(mark);
      compactedBy.set(mark, Date.now());
      if (compactedBy.size > NOTED_SESSIONS) compactedBy.delete(compactedBy.keys().next().value!);
      if (before === undefined) return;
      const appended = (await host.store.events(sessionId, before)).slice(-50);
      const data = appended.findLast((event) => event.type === "session/compacted")?.data as
        { summary?: unknown; epochMarkerSeq?: unknown } | undefined;
      if (typeof data?.summary === "string" && typeof data.epochMarkerSeq === "number") {
        await librarianOf(task).compacted(task, sessionId, data.summary, data.epochMarkerSeq);
      }
    } catch (error) {
      console.warn("[schedule] could not compact an agent's session", error instanceof Error ? error.message : error);
    } finally {
      compacting.delete(mark);
    }
  };

  /** Compactions waiting for a quiet moment, by the agent's `spaceKey`. */
  const quiet = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
  const compactQuietMs = options.compactQuietMs ?? COMPACT_QUIET_MS;
  /** The agent is spoken to again, or stops: what waited for quiet waits for the next run's end. */
  const notQuiet = (task: ScheduleTask): void => {
    const key = spaceKey(task);
    clearTimeout(quiet.get(key)?.timer);
    quiet.delete(key);
  };
  /** `compactWhenFull` after `run` ended: at once when nobody is in the
   *  conversation (a wake of the agent's own) or it is nearly out of room,
   *  otherwise once the person has been quiet for `compactQuietMs`. A run that
   *  starts meanwhile goes first, and its own end decides again. */
  const compactWhenQuiet = async (task: ScheduleTask, run: Pick<ScheduleRunRecord, "sessionId" | "input" | "trigger">): Promise<void> => {
    const sessionId = run.sessionId;
    if (!sessionId || task.whenFull !== "compact" || contextModeOf(task) !== "dedicated-session") return;
    notQuiet(task);
    const personal = run.trigger === "manual" || Boolean(run.input?.trim());
    if (!personal || compactQuietMs <= 0) return compactWhenFull(task, sessionId);
    const key = spaceKey(task);
    const waiting: { timer?: ReturnType<typeof setTimeout> } = {};
    quiet.set(key, waiting);
    const fraction = (await host.store.projection(sessionId).catch(() => undefined))?.contextWindow?.fraction;
    if (quiet.get(key) !== waiting) return;
    if (typeof fraction === "number" && fraction >= COMPACT_NOW_FRACTION) {
      quiet.delete(key);
      return compactWhenFull(task, sessionId);
    }
    waiting.timer = setTimeout(() => {
      if (quiet.get(key) !== waiting) return;
      quiet.delete(key);
      const current = schedule?.get(task.id);
      // A run at work ends with its own decision.
      // (A light check is not in this conversation and decides nothing of it.)
      if (!current || current.history?.some((entry) => entry.status === "running" && !entry.light)) return;
      // Nor is a model asked for a person whose account was paused meanwhile.
      try { assertAccountActive(current); } catch { return; }
      void compactWhenFull(current, sessionId);
    }, compactQuietMs);
    waiting.timer.unref?.();
  };

  /** The notes set aside for the next wake, less those a run of a forgotten
   *  conversation left. */
  const toldNotes = (task: ScheduleTask, notes: AgentWake["nextWake"]): AgentWake["nextWake"] => {
    if (!notes?.length) return notes;
    const forgotten = librarianEntry(task).cells.forgottenIds(task.id);
    if (!forgotten.size) return notes;
    const archive = archiveAt(archiveFileFor(documentOf(task)));
    const runs = new Set([
      ...(task.history ?? []).filter((run) => run.sessionId && forgotten.has(run.sessionId)),
      ...[...forgotten].flatMap((sessionId) => archive.bySession(task.id, sessionId) ?? []),
    ].map((run) => run.runId));
    return notes.filter((note) => !note.runId || !runs.has(note.runId));
  };

  const withoutForgottenNotes = (task: ScheduleTask, wake: AgentWake): AgentWake => {
    if (!wake.nextWake?.length && !wake.setAside?.length) return wake;
    const { nextWake, setAside, ...rest } = wake;
    const next = toldNotes(task, nextWake);
    const aside = toldNotes(task, setAside);
    return { ...rest, ...(next?.length ? { nextWake: next } : {}), ...(aside?.length ? { setAside: aside } : {}) };
  };

  /** What a session opens is found by its agent's id, which a conversation
   *  begun before the id was kept does not carry. */
  const nameOpener = async (sessionId: string, agentId: string): Promise<void> => {
    const row = await host.store.projection(sessionId);
    if (row?.origin?.source !== AGENTS_PACKAGE_ID || row.origin.id === agentId) return;
    await host.store.patchProjection?.(sessionId, (current) => (current.origin ? { ...current, origin: { ...current.origin, id: agentId } } : current));
  };

  /** The chats the agent opened, and when its last run in the conversation
   *  that goes on (`sessionId`) began. */
  const openedFor = async (sessions: SessionService, task: ScheduleTask, sessionId: string | undefined, runId: string) => {
    const page = await sessions.summaries?.({ openedBy: { source: AGENTS_PACKAGE_ID, id: task.id }, archived: false, limit: 50 });
    if (!page?.sessions.length) return undefined;
    const last = sessionId ? task.history?.find((run) => run.runId !== runId && run.sessionId === sessionId && run.status !== "skipped") : undefined;
    return { chats: page.sessions, ...(last ? { since: last.startedAt } : {}) };
  };

  /** Runs whose prompt was handed to a session. Until then nothing was sent,
   *  and a failed start says so (`startUnsent`). */
  const sending = new Set<string>();
  /** The routes `backup` counts in. */
  const routesOf = (task: ScheduleTask, light: boolean | undefined) => (light ? beatExecutionRoutes(task) : scheduleExecutionRoutes(task));
  const runner: ScheduleRunner = {
    thread: (task, continuation, at) => messageThread(task, continuation, threadSessionOf, at),
    run: async (task, runId, asked, cancel) => {
      const wake = withoutForgottenNotes(task, asked);
      // A light check leaves the ongoing conversation alone, all the way down.
      const light = wake.light === true;
      if (!light) notQuiet(task);
      await assertTrusted(task);
      // Resolved before anything runs, so a refused owner leaves no trace.
      assertAccountActive(task);
      const asOwner = await ownerSessions(task);
      const mode = contextModeOf(task);
      // Main route first, then each backup; a backup is tried only after the
      // previous route was refused outright, so nothing ran on it.
      const routes = routesOf(task, light);
      let route = 0;
      // Begun now and not waited for: most often both are there by the time
      // the session is.
      const opening = wake.closing || !agentMemory.serves(task) ? undefined : agentMemory.reader(task);
      void signInRefusal(task, routes[0] ?? {});
      let sessionId: string | undefined;
      // A chosen session keeps its own history: it gets the charter every run.
      let continuing = false;
      let rollingKey: string | undefined;
      let rotated: ScheduleRunOutcome["rotated"];
      let key: string | undefined;
      let continued = false;
      let fresh: AgentFreshReason | undefined;
      // Set when a fresh agent continues an older session than its newest one.
      let followedAt: number | undefined;
      // The session this run could have gone on in and did not.
      let left: { sessionId: string; reason: AgentFreshReason } | undefined;
      // The run carries the person's words.
      let personal = false;
      // The session the person's message answers, should this run not go on in it.
      let answered: string | undefined;
      // The run goes on in a conversation whose subject Polyth watches.
      let watched = false;
      let createdSession = false;
      if (light) {
        // A new session, whatever the ongoing one holds; nothing is left or handed over.
      } else if (mode === "existing-session") {
        sessionId = task.target?.sessionId ?? task.sessionId;
        if (!sessionId || !(await host.store.projection(sessionId))) throw Object.assign(new Error("target session no longer exists"), { code: "not-found" });
      } else {
        // Rolling: continue the last session while it is healthy. Fresh: a
        // new session per run, except that the person's message continues
        // the exchange it answers while that is recent and healthy. A message
        // that waited for a run carries where it was promised to go, and its
        // words even when it joined an event wake.
        personal = Boolean(wake.thread)
          || (wake.trigger === "manual" && Boolean(wake.input?.trim() || wake.attachments?.length));
        // Automatic conversations decide when the run starts, not when a
        // waiting message queued: the person was never shown a promise.
        const automatic = task.conversations === "auto" && mode === "new-session-per-run";
        // Asked on both sides of the read: the compaction may end during it.
        const summarised = () => compacting.has(spaceKey(task, task.lastSessionId));
        const before = summarised();
        const choice = await chooseThread(task, {
          continuation: automatic ? "auto" : wake.continuation ?? "auto", personal, now: wake.at, excludeRunId: runId,
          ...(wake.thread && !automatic ? { fixed: wake.thread } : {}),
          ...(wake.closing ? { closing: true } : {}),
        }, threadSessionOf);
        const { decision, currentKey } = choice;
        key = currentKey;
        if (decision.continue) {
          sessionId = decision.sessionId;
          // Queued behind the compaction of a full session, the message
          // arrives after the standing instructions were summarised away.
          continuing = !decision.resendCharter && !(decision.compactFirst && (before || summarised()));
          continued = true;
          watched = automatic && personal;
          key = choice.candidate?.key ?? currentKey;
          if (mode !== "dedicated-session" && choice.run && sessionId !== task.lastSessionId) followedAt = choice.run.startedAt;
          if (decision.compactFirst) {
            const sessions = await systemSessionsForSession(host, sessionId);
            if (!sessions.compact) {
              // The harness cannot compact: fall back to a new session.
              left = { sessionId, reason: "context-full" };
              if (personal) answered = sessionId;
              sessionId = undefined;
              continuing = false;
              continued = false;
              key = currentKey;
              fresh = "context-full";
              if (mode === "dedicated-session") {
                rollingKey = currentKey;
                rotated = "context-full";
              }
            }
            // Otherwise it is compacted once this run ends (`compactWhenFull`).
          }
        } else {
          if (choice.candidate && LEAVING.has(decision.reason)) left = { sessionId: choice.candidate.sessionId, reason: decision.reason };
          // A waiting message promised a new conversation has no candidate: it kept what it leaves.
          if (personal) answered = choice.candidate?.sessionId ?? wake.thread?.left;
          if (mode === "dedicated-session") {
            rollingKey = currentKey;
            if (decision.reason === "instructions-changed" || decision.reason === "context-full"
              || decision.reason === "compacted" || decision.reason === "idle") {
              rotated = decision.reason;
            }
          }
          // A first run (or a scheduled fresh one) has nothing to explain.
          if (decision.reason !== "none" || personal) fresh = decision.reason;
        }
      }

      // What the person leaves is summarised from its runs, as they are now.
      // The model's better summary is for the sessions after this one.
      const early = !sessionId && !wake.closing && personal;
      let handover: AgentHandover | undefined;
      if (early) {
        if (left) closeLeft(task, left, wake.at);
        handover = await handoverFor(task, "", answered, true);
      }
      cancel?.throwIfAborted();
      let sessions = asOwner ?? (sessionId ? await systemSessionsForSession(host, sessionId) : await systemSessionsForProject(host, task.projectId));
      const ownSession = !sessionId || mode !== "existing-session";
      if (!sessionId) {
        const creator = sessions;
        const created = await matters.makingRun(task.projectId, () => withRouteFailover(routes, route, (execution) =>
          signedInAttempt(task, execution, () => creator.create({
            projectId: task.projectId,
            title: task.title ?? `Scheduled: ${task.prompt.slice(0, 48)}`,
            // The agent's own session: its page lists it, the session list does not.
            purpose: AGENT_SESSION_PURPOSE,
            // Lists draw it as the agent's work, not as a person's chat.
            origin: { source: AGENTS_PACKAGE_ID, wake: wake.trigger, label: task.title?.trim() || "Agent", id: task.id },
            ...execution,
            ...profileOf(task),
          }))));
        route = created.route;
        sessionId = created.value.id;
        createdSession = true;
        matters.runMade(sessionId, task.id);
        sessions = asOwner ?? await systemSessionsForSession(host, sessionId);
      } else if (ownSession) await nameOpener(sessionId, task.id).catch(() => undefined);
      await applyPermissions(sessions, sessionId, task.permissions, { ownSession, owned: !!asOwner });
      const marker = await systemAppendSessionEvent(host, sessionId, "schedule/run-started", {
        taskId: task.id,
        runId,
        trigger: wake.trigger,
        ...(rotated ? { rotated } : {}),
        ...(task.title ? { taskTitle: task.title } : {}),
        ...(task.source === "loop-file" ? { source: "loop-file", ...(task.loopId ? { loopId: task.loopId } : {}) } : {}),
      }, { ignorable: true, producerPlugin: host.pluginId });
      if (!light) librarianOf(task).runStarted(task, sessionId, wake.at, left);
      // A continuing session already holds the notebook unless the person
      // changed it since; a new session always starts with it. The revision
      // the agent last sent tracks its newest session; for an older one any
      // change since that exchange started is news.
      const notebookRev = task.notebookRev ?? 0;
      const notebookChanged = continuing && (followedAt !== undefined
        ? (task.notebookUpdatedAt ?? 0) > followedAt
        : notebookRev > 0 && task.notebookSentRev !== notebookRev);
      if (createdSession && !early && !wake.closing && !light) handover = await handoverFor(task, sessionId, answered, false);
      const recalled = await recallFor(task, wake, sessionId, createdSession, handover?.sessionId, opening);
      // A light check only looks, and a closing run only hands over.
      const opened = light || wake.closing ? undefined : await openedFor(sessions, task, continuing ? sessionId : undefined, runId);
      const personName = wake.opensDay && task.ownerUserId ? host.services.get(SERVER_PERSON_NAME)?.(task.ownerUserId) : undefined;
      const text = composeAgentPrompt(remembered(withCleanNotes(task)), wake, {
        continuing, notebookChanged, recalled: recalled.records, recallTool: recalled.answered && capabilities.length > 0,
        // The tool acts for a person only, and a file agent is changed in its file.
        ...(capabilities.length > 0 && task.ownerUserId && task.source !== "loop-file" ? { self: { id: task.id, name: task.title || "Untitled", wakes: wakes(task) } } : {}),
        ...(opened ? { opened } : {}), ...(personName ? { personName } : {}), ...(fresh ? { fresh } : {}), ...(handover ? { handover } : {}),
      });
      const sender = sessions;
      const target = sessionId;
      // The session validates the files again and hands them to the model.
      const attachments = wake.attachments?.length ? { attachments: wake.attachments } : {};
      // The composed wake (charter, notebook, journal, events) is the agent's
      // machinery: the chat shows only what the person wrote, or nothing.
      const displayText = wake.input?.trim() ?? "";
      cancel?.throwIfAborted();
      const delivered = await withRouteFailover(routes, route, (execution) => signedInAttempt(task, execution, () => {
        sending.add(runId);
        return sender.send(target, { text, displayText, ...attachments, ...execution, ...profileOf(task) }, scheduleTurnAdmission(task));
      }));
      route = delivered.route;
      const sent = delivered.value;
      recalled.sent();
      // Small-model work for the runs after this one, now that nothing waits.
      if (early && handover) librarianOf(task).digestSoon(task, handover.sessionId);
      if (watched) void noteTopic(task, target, displayText, runId);
      // Stopped while the prompt was on its way: the turn it started is ended.
      if (cancel?.aborted) await sender.abort(target, { source: "agent-stop" });
      return {
        ...(route > 0 ? { backup: route } : {}),
        sessionId,
        markerSeq: marker.seq,
        promptBytes: Buffer.byteLength(text, "utf8"),
        ...(recalled.records.length ? { recallBytes: Buffer.byteLength(recalledLines(recalled.records, zoneOf(task)).join("\n"), "utf8") } : {}),
        ...((!continuing || notebookChanged) && !light ? { notebookRev } : {}),
        ...(rollingKey ? { rollingKey } : {}),
        ...(rotated ? { rotated } : {}),
        ...(key ? { key } : {}),
        ...(continued ? { continued: true } : {}),
        ...(fresh ? { fresh } : {}),
        ...(sent?.queued && sent.queueId ? { queueId: sent.queueId } : {}),
        ...(sent?.turnId ? { turnId: sent.turnId } : {}),
      };
    },
    outsideTurn: async (_task, sessionId, afterSeq, query) => {
      if ("open" in query) {
        const status = (await host.store.projection(sessionId))?.status;
        if (status !== "working" && status !== "waiting") return undefined;
      }
      const through = await host.store.latestSeq(sessionId);
      const events: SessionEvent[] = [];
      for (let after = afterSeq; ;) {
        const page = host.store.eventsOfTypes
          ? await host.store.eventsOfTypes(sessionId, OUTSIDE_TURN_EVENTS, after, through, OUTSIDE_PAGE)
          : (await host.store.events(sessionId, after)).filter(({ type }) => OUTSIDE_TURN_EVENTS.includes(type));
        events.push(...page);
        if (!host.store.eventsOfTypes || page.length < OUTSIDE_PAGE) break;
        after = page.at(-1)!.seq;
      }
      return findOutsideTurn(events, query, (text) => text === KEEP_ALIVE_PROMPT);
    },
    lateReport: async (_task, run) => scanLateReport(await host.store.events(run.sessionId!, run.markerSeq), run.queueId),
    goesOn: async (_task, run) => {
      const projection = await host.store.projection(run.sessionId!);
      return !!projection && (projection.status === "working" || projection.status === "waiting"
        || !!projection.waits?.length || liveBackgroundWork(projection) !== undefined);
    },
    settle: async (task, run, signal, onWaiting, onActivity, onBackground, stopRequested, recovery, onLetters) => {
      const settlement = await settleScheduledRun(run, {
        signal,
        events: (sessionId, afterSeq) => host.store.events(sessionId, afterSeq),
        projectRoot: async () => (await host.projects.get(task.projectId))?.path,
        ...(onWaiting ? { onWaiting } : {}),
        ...(onLetters && run.sessionId ? {
          letters: {
            ...(run.letters ? { known: run.letters } : {}),
            read: async (requestId: string) =>
              (await ownerSessions(task) ?? await systemSessionsForSession(host, run.sessionId!)).permissionInput?.(run.sessionId!, requestId),
            changed: onLetters,
          },
        } : {}),
        ...(onActivity ? { onActivity } : {}),
        ...(onBackground ? { onBackground } : {}),
        ...(stopRequested ? { stopRequested } : {}),
        ...(recovery ? {
          carriedOver: recovery.carriedOver,
          onRecovery: recovery.onRecovery,
          // A restart leaves a cut turn's session `unknown` (or being
          // recovered), never `working`: that is how the run tells a turn the
          // restart cut from one that outlived it.
          sessionStatus: async () => (await host.store.projection(run.sessionId!))?.status,
        } : {}),
        // A turn begun in the session itself is the session's to continue.
        ...(run.sessionId && !run.outside ? {
          // The turn was cut under the agent (a restart, an overlong tool
          // call, a failed request) and nothing continued it: the run sends
          // its own continuation into the same session, on the route it was
          // on. The marker goes first, so a later pass over the same events
          // sees that it was sent and never sends it twice.
          onCut: async (attempt: number, cause: AgentRunCause) => {
            const sessionId = run.sessionId!;
            const routes = routesOf(task, run.light);
            const execution = routes[run.backup ?? 0] ?? routes[0]!;
            const sessions = await ownerSessions(task) ?? await systemSessionsForSession(host, sessionId);
            await systemAppendSessionEvent(host, sessionId, RUN_RESUMED_EVENT, {
              taskId: task.id, runId: run.runId, attempt, cause,
            }, { ignorable: true, producerPlugin: host.pluginId });
            await sessions.send(sessionId, {
              text: composeResumePrompt(cause, attempt),
              // The engine's own nudge: the chat shows no message for it.
              displayText: "",
              ...execution,
              ...profileOf(task),
            }, scheduleTurnAdmission(task));
            return true;
          },
        } : {}),
        ...(run.sessionId && !run.outside && routesOf(task, run.light).length > 1 ? {
          backup: run.backup ?? 0,
          // The provider refused or ran out mid-run: continue the same turn on
          // the next backup through the session's own resume path, which
          // re-sends the run's prompt on the chosen route.
          onRouteFailure: async (next: number) => {
            const routes = routesOf(task, run.light);
            const execution = routes[next];
            if (!execution) return false;
            const sessions = await ownerSessions(task) ?? await systemSessionsForSession(host, run.sessionId!);
            if (!sessions.resumeNow) return false;
            await sessions.resumeNow(run.sessionId!, {
              ...(execution.model ? { model: execution.model } : {}),
              ...(execution.harness ? { harness: execution.harness } : {}),
            });
            return true;
          },
        } : {}),
        ...(task.approvals && task.approvals.onTimeout !== "wait" && run.sessionId ? {
          approvalTimeoutMs: task.approvals.timeoutMinutes * 60_000,
          onApprovalTimeout: async (request) => {
            const sessionId = run.sessionId!;
            await answerForNobody(await systemSessionsForSession(host, sessionId), sessionId, request, task.approvals!.onTimeout);
          },
        } : {}),
      });
      if (run.sessionId && !run.light && !signal.aborted) void compactWhenQuiet(task, run).catch(() => {});
      const { status, summary } = settlement;
      const unsaid = status === "ok" && run.input && summary && !signal.aborted ? unsaidOf(answerable(task.history, run.runId), summary) : [];
      const settled = unsaid.length ? await settledBy(task, unsaid, run.input!, summary!) : undefined;
      return settled ? { ...settlement, settled } : settlement;
    },
  };
  const startRun = runner.run;
  runner.run = async (task, runId, wake, cancel) => {
    try {
      return await startRun(task, runId, wake, cancel);
    } catch (error) {
      // Proof for the scheduler that this start may be tried again.
      if (!sending.has(runId) && error && typeof error === "object") Object.assign(error, { unsent: true });
      throw error;
    } finally {
      sending.delete(runId);
    }
  };

  const draft = async (request: AgentDraftRequest): Promise<AgentDraft | undefined> => {
    const model = host.smallModel(request.userId);
    const runtime = await host.runtimes.forProject(request.projectId, request.projectPath, model?.harnessId);
    const result = await host.smallModelComplete(runtime, {
      cwd: request.projectPath,
      systemPrompt: DRAFT_SYSTEM_PROMPT,
      prompt: draftPrompt(request),
      ...(model ? { model } : {}),
      maxOutputTokens: 1_200,
      timeoutMs: 60_000,
      purpose: "agent-draft",
    });
    return parseAgentDraft(result.text, request.timeZone);
  };
  const recentSessionEvents = async (projectId: string, spaceId: string, since: number): Promise<AgentEvent[]> => {
    const projections = (await host.store.projections(projectId, { spaceId }))
      .filter((projection) => !projection.parentId && projection.updatedAt >= since)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 200);
    const events: AgentEvent[] = [];
    for (const projection of projections) {
      const latest = await host.store.latestSeq(projection.id);
      const stops = host.store.eventsOfTypes
        // ponytail: the newest 5000 events per session; a day of stops fits.
        ? await host.store.eventsOfTypes(projection.id, ["turn/stopped"], Math.max(0, latest - 5_000), latest, 200)
        : (await host.store.events(projection.id, Math.max(0, latest - 2_000))).filter((event) => event.type === "turn/stopped");
      const owner = schedule?.agentForSession(projection.id);
      for (const stop of stops) {
        if (stop.time < since) continue;
        const data = stop.data as { reason?: string; error?: unknown; retry?: unknown };
        const outcome = data.reason === "completed" ? "completed" : data.reason === "aborted" ? "stopped" : data.retry ? undefined : "failed";
        if (!outcome) continue;
        events.push({
          id: stop.id, kind: "session", at: stop.time, projectId, outcome,
          sessionId: projection.id,
          ...(owner ? { sourceAgentId: owner.agentId } : {}), chainDepth: owner?.chainDepth ?? 0,
          fields: {
            title: projection.title ?? "",
            ...(typeof data.error === "string" ? { error: data.error.slice(0, 300) } : {}),
            ...(projection.resolvedHarnessId ? { harness: projection.resolvedHarnessId } : {}),
            ...(projection.model?.modelID ? { model: projection.model.modelID } : {}),
            ...(owner?.name ? { agent: owner.name } : {}),
          },
        });
      }
    }
    return events;
  };
  const conversationOf = async (sessionId: string): Promise<string> => {
    const latest = await host.store.latestSeq(sessionId);
    const head = host.store.eventsOfTypes
      ? await host.store.eventsOfTypes(sessionId, ["user/message"], 0, latest, 1)
      : [];
    const tail = (await host.store.events(sessionId, Math.max(0, latest - 400)))
      .filter((event) => event.type === "user/message" || event.type === "assistant/message");
    const seen = new Set<number>();
    const lines: string[] = [];
    for (const event of [...head, ...tail.slice(-4)]) {
      if (seen.has(event.seq)) continue;
      seen.add(event.seq);
      const text = (event.data as { text?: unknown }).text;
      if (typeof text !== "string" || !text.trim()) continue;
      lines.push(`${event.type === "user/message" ? "User" : "Agent"}: ${text.trim().slice(0, 1_500)}`);
    }
    return lines.join("\n\n");
  };

  /** The agent with no run of a forgotten conversation: what its own words
   *  are told from. The person's list of runs is the task's own. */
  const remembered = (task: ScheduleTask): ScheduleTask => {
    const forgotten = task.history?.length ? librarianEntry(task).cells.forgottenIds(task.id) : undefined;
    if (!forgotten?.size) return task;
    return { ...task, history: task.history!.filter((run) => !run.sessionId || !forgotten.has(run.sessionId)) };
  };

  const scriptInput = (task: ScheduleTask, events: AgentEvent[]) => {
    const { history } = remembered(task);
    return {
      events: scriptEvents(events),
      agent: {
        name: task.title ?? "",
        runsToday: spendInLastDay(task.history, Date.now()).runs,
        lastRunAt: task.lastRunAt ?? null,
        waitingFor: openNeeds(history, Date.now()).map((need) => need.text),
        lastReport: lastReportOf(history),
      },
    };
  };

  // Built on first enable: Space documents can only be located once the
  // canonical project list (and therefore every owning Space) is readable.
  let schedule: ScheduleService | null = null;
  const current = (): ScheduleService => {
    if (!schedule) throw Object.assign(new Error("planner is not enabled"), { code: "unavailable" });
    return schedule;
  };
  const facade = new Proxy({} as ScheduleService, {
    get(_target, property) {
      // Shutdown stops every package service, enabled or not.
      if (!schedule && (property === "stop" || property === "start")) return () => {};
      const service = current();
      const value = Reflect.get(service, property) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(service) : value;
    },
  });
  host.services.provide(AGENTS_SERVICE, facade);
  // Before agents are first turned on, no session is a run of theirs.
  host.services.provide(UNATTENDED_SETTINGS_ASKS, {
    keep: (sessionId, ask) => schedule?.keepChange(sessionId, ask),
    made: (sessionId, ask) => schedule?.changeMade(sessionId, ask),
  });
  host.services.provide(AGENTS_COMPANION, createAgentsCompanion({
    schedule: facade,
    projects: (space) => host.forSpace(space).projects,
    access: agentTaskAccess,
    stop: (task) => stopRuns(task),
  }));
  // ---- integration event sources --------------------------------------------
  const sources = new Map<string, AgentEventSourceDescriptor>();
  const recentIntegration: AgentEvent[] = [];
  host.services.provide(AGENT_EVENT_SOURCES, {
    register(source) {
      if (!/^[a-z0-9-]{1,40}$/.test(source.id)) throw Object.assign(new Error("invalid source id"), { code: "invalid-input" });
      sources.set(source.id, source);
      return { dispose: () => { if (sources.get(source.id) === source) sources.delete(source.id); } };
    },
    publish(input) {
      if (!sources.has(input.source) || !/^[a-z0-9-]{1,40}$/.test(input.type)) return;
      const event: AgentEvent = {
        id: randomUUID(),
        kind: "integration",
        at: Date.now(),
        projectId: input.projectId ?? "",
        spaceId: input.spaceId,
        source: input.source,
        outcome: input.type,
        ...(input.target && typeof input.target.agentId === "string" && typeof input.target.triggerId === "string"
          ? { target: { agentId: input.target.agentId, triggerId: input.target.triggerId } }
          : {}),
        chainDepth: 0,
        fields: {
          ...Object.fromEntries(Object.entries(input.fields ?? {}).map(([key, value]) => [key, String(value).slice(0, 2_000)])),
          title: input.title.slice(0, 160),
        },
      };
      recentIntegration.push(event);
      const cutoff = Date.now() - 24 * 60 * 60_000;
      while (recentIntegration.length && (recentIntegration.length > 2_000 || recentIntegration[0]!.at < cutoff)) recentIntegration.shift();
      schedule?.dispatchEvent(event);
    },
    subscribed: (source) => schedule?.subscribed(source) ?? [],
    subscriptions: (source) => schedule?.subscriptions(source) ?? [],
  });
  const recentIntegrationEvents = (spaceId: string, source: string, since: number): AgentEvent[] =>
    recentIntegration.filter((event) => event.spaceId === spaceId && event.source === source && event.at >= since);

  // ---- context and cache ------------------------------------------------------
  let warmTimer: ReturnType<typeof setInterval> | null = null;
  /** Sessions whose current turn is a keep-alive: its stop is not an event. */
  const pinging = new Set<string>();
  const rolling = (task: ScheduleTask): boolean =>
    (task.target?.mode ?? (task.sessionId ? "existing-session" : "new-session-per-run")) === "dedicated-session";
  /** The runs the rolling session's cache is told from: a light check never read it. */
  const ownRuns = (task: ScheduleTask) => task.history?.filter((run) => !run.light);
  const lastActivity = (task: ScheduleTask): number | undefined => {
    const finished = ownRuns(task)?.find((run) => run.finishedAt && run.status !== "skipped")?.finishedAt;
    const pinged = task.warmPings?.at(-1);
    return Math.max(finished ?? 0, pinged ?? 0) || undefined;
  };
  /** Measured cache lifetime per session, re-read only when the session moved. */
  const measuredTtl = new Map<string, { stamp: number; ttlMs: number | null }>();
  const sessionTtlMs = async (projection: SessionProjection): Promise<number | null> => {
    const known = measuredTtl.get(projection.id);
    if (known && known.stamp === projection.updatedAt) return known.ttlMs;
    const health = sessionCacheFacts(projection, await host.store.events(projection.id))?.health;
    const ttlMs = health && health.ttlBasis !== "provider-default" ? health.ttlMs : null;
    measuredTtl.delete(projection.id);
    measuredTtl.set(projection.id, { stamp: projection.updatedAt, ttlMs });
    while (measuredTtl.size > 200) measuredTtl.delete(measuredTtl.keys().next().value!);
    return ttlMs;
  };
  const warmPlanOf = async (task: ScheduleTask) => {
    const projection = task.lastSessionId ? await host.store.projection(task.lastSessionId) : undefined;
    // The next thing that wakes it reads the cache: the run or a heartbeat, unless that is a light one.
    const wakes = [task.manualOnly ? null : task.nextRunAt, task.heartbeat && !task.heartbeat.light ? task.nextBeatAt : null]
      .filter((at): at is number => typeof at === "number");
    const nextWakeAt = wakes.length ? Math.min(...wakes) : null;
    const input = {
      ...(task.keepWarm ? { keepWarm: task.keepWarm } : {}),
      rolling: rolling(task) && !!projection,
      nextRunAt: nextWakeAt,
      lastActivityAt: lastActivity(task),
      providerId: projection?.model?.providerID ?? task.model?.providerID,
      telemetry: cacheTelemetry(ownRuns(task)),
    };
    const plan = planWarm(input, Date.now());
    // Only an agent the lifetime matters for pays for reading its session's log.
    if (!projection || plan.reason === "off" || plan.reason === "not-rolling" || plan.reason === "no-telemetry") return plan;
    // What the run at the next wake will decide. The quiet time counts from
    // the last exchange: a keep-alive is none. An agent without a cell budget
    // is planned for as before.
    const reused = input.nextRunAt === null || !keepsCells(task)
      || (await chooseThread(task, { continuation: "auto", personal: false, now: Math.max(input.nextRunAt, Date.now()) }, threadSessionOf)).decision.continue;
    return planWarm({ ...input, ttlMs: await sessionTtlMs(projection), reused }, Date.now());
  };
  /** Send keep-alives that the plan says pay for themselves. */
  const keepWarm = async (): Promise<void> => {
    if (!schedule) return;
    for (const task of schedule.list()) {
      if (task.keepWarm !== "auto" || !task.enabled || task.tripped || !task.lastSessionId) continue;
      if (schedule.isRunning(task.id) || budgetExceeded(task, Date.now())) continue;
      const plan = await warmPlanOf(task);
      if (plan.reason !== "due") continue;
      const projection = await host.store.projection(task.lastSessionId);
      if (!projection || projection.status !== "idle") continue;
      // A keep-alive is a send like a run's: it acts for the owner too, and
      // is skipped while the owner may not act in the Space.
      const asOwner = await ownerSessions(task).catch(() => null);
      if (asOwner === null) continue;
      const sessions = asOwner ?? await systemSessionsForSession(host, task.lastSessionId);
      schedule.recordWarm(task.id, Date.now());
      pinging.add(task.lastSessionId);
      await sessions.send(task.lastSessionId, { text: KEEP_ALIVE_PROMPT, ...scheduleExecutionSelection(task), ...profileOf(task) });
    }
  };
  const context = async (task: ScheduleTask) => {
    const projection = task.lastSessionId && task.target?.mode !== "new-session-per-run"
      ? await host.store.projection(task.lastSessionId)
      : undefined;
    const window = projection?.contextWindow;
    const plan = await warmPlanOf(task);
    // What a new session would be handed now, without asking the model.
    const handover = await handoverFor(task, "", undefined, false);
    return {
      mode: rolling(task) ? "rolling" : task.target?.mode === "existing-session" || task.sessionId ? "session" : "fresh",
      rotateAt: task.rotateAt ?? DEFAULT_ROTATE_AT,
      whenFull: task.whenFull ?? "new-session",
      session: projection ? {
        id: projection.id,
        title: projection.title ?? "",
        status: projection.status,
        ...(typeof window?.fraction === "number" ? { fraction: window.fraction } : {}),
        ...(typeof window?.usedTokens === "number" ? { usedTokens: window.usedTokens } : {}),
        ...(typeof window?.limitTokens === "number" ? { limitTokens: window.limitTokens } : {}),
        ...(window?.compaction?.lastAt ? { compactedAt: window.compaction.lastAt } : {}),
        telemetry: window?.source ?? "unknown",
      } : null,
      layers: promptLayers(task, { trigger: "schedule", at: Date.now() }, handover),
      cache: {
        telemetry: cacheTelemetry(ownRuns(task)),
        runs: runCacheStats(ownRuns(task)),
        ttlMs: plan.ttlMs ?? null,
        lastActivityAt: lastActivity(task) ?? null,
      },
      warm: { ...plan, pings24h: (task.warmPings ?? []).filter((at) => at > Date.now() - 24 * 60 * 60_000).length },
    };
  };
  const compact = async (task: ScheduleTask): Promise<void> => {
    if (!task.lastSessionId) throw Object.assign(new Error("This agent has no session to compact yet."), { code: "invalid-input" });
    const sessions = await systemSessionsForSession(host, task.lastSessionId);
    if (!sessions.compact) throw Object.assign(new Error("This harness cannot compact a session."), { code: "unsupported" });
    await sessions.compact(task.lastSessionId);
  };

  /** A finished run that met the agent's notify policy reaches the person
   *  through the host's notification centre and push. */
  const notifyRun = (task: ScheduleTask, run: ScheduleRunRecord, reason: "report" | "tripped" | "failed"): void => {
    const attention = host.services.get(SESSION_ATTENTION_SERVICE);
    const sessionId = run.sessionId ?? task.lastSessionId;
    if (!attention?.notify || !sessionId) return;
    // The run's session was started by server work, not typed by a person,
    // so it has no notification owner of its own: the agent's owner is told.
    attention.notify(sessionId, {
      kind: reason === "report" ? "completed" : "failed",
      statusText: noticeWords(run, reason, localeOf(task, run.headline ? [run.headline] : [])),
      // The agent speaks, so the notification carries its name and no other.
      title: task.title?.trim() || "Agent",
      key: reason === "report" ? run.runId : `${reason}:${run.runId}`,
      ...(task.ownerUserId ? { recipient: { userId: task.ownerUserId } } : {}),
    });
  };
  const abortForAgent = async (sessionId: string): Promise<void> => {
    await (await systemSessionsForSession(host, sessionId)).abort(sessionId, { source: "agent-stop" });
  };
  /** The person stops the agent's runs; they are marked first so the abort
   *  never counts as the agent failing. */
  const stopRuns = async (task: ScheduleTask, sendQueued = false): Promise<number> => {
    const service = current();
    const sessionIds = [...new Set(sendQueued ? service.sendQueued(task.id) : service.requestStop(task.id))];
    for (const sessionId of sessionIds) await abortForAgent(sessionId);
    return sessionIds.length;
  };
  /** Matters and a review go on without the agent's runs. */
  const stopMatters = async (task: ScheduleTask): Promise<void> => {
    const review = reviews.running(task);
    for (const sessionId of [...matters.mattersOf(task).list().map((matter) => matter.sessionId), ...(review ? [review] : [])]) {
      const chat = await host.store.projection(sessionId);
      // One held by a provider's limit would go on by itself.
      if (chat?.resume || chat?.status === "working" || chat?.status === "waiting") await abortForAgent(sessionId);
    }
  };
  /** A person's agents stop with their account: none wakes again, and what
   *  they are doing ends. They are off first, so a stop that fails leaves
   *  nothing that starts by itself. An account that comes back finds them
   *  off: switching one on is the person's decision. */
  const stopForAccount = async (userId: string): Promise<void> => {
    const theirs = (schedule?.list() ?? []).filter((task) => task.ownerUserId === userId);
    for (const task of theirs) schedule!.setEnabled(task.id, false);
    const stopped = await Promise.allSettled(theirs.flatMap((task) => [stopRuns(task), stopMatters(task)]));
    const failures = stopped.filter((result) => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Not every agent of a closed account could be stopped");
  };

  const agentsTool = createAgentsTool({
    service: facade,
    personSpace: (userId, spaceId) => host.personSpaceContext?.(userId, spaceId),
    project: (space, projectId) => host.forSpace(space).projects.get(projectId),
    access: scheduleTaskAccess,
    sources: () => [...sources.values()],
    notes: (task) => toldNotes(task, task.nextWake),
  });
  // Registered on enable, or at the first question when Judgment came later.
  let enabled = false;
  let pulseUse: { service: JudgmentService; off: () => void } | undefined;
  const judgment = (): JudgmentService | undefined => {
    const service = enabled ? host.services.get(JUDGMENT_SERVICE) : undefined;
    if (pulseUse && pulseUse.service !== service) {
      pulseUse.off();
      pulseUse = undefined;
    }
    if (service && !pulseUse) {
      try {
        pulseUse = { service, off: service.registerUse(PULSE_NEED_USE) };
      } catch (error) {
        console.warn("[schedule] Judgment use registration failed", error);
      }
    }
    return service;
  };
  /** Judgment answers for the agent's owner, as its runs act for them. */
  const needContext = async (task: ScheduleTask) => {
    assertAccountActive(task);
    const spaceId = task.spaceId ?? (await host.projects.get(task.projectId))?.spaceId;
    if (!spaceId) return undefined;
    const space = task.ownerUserId && host.personSpaceContext
      ? host.personSpaceContext(task.ownerUserId, spaceId)
      : host.systemSpaceContext(spaceId);
    return space ? { space, projectId: task.projectId } : undefined;
  };
  let capabilities: Disposable[] = [];
  let guideRegistration: Disposable | null = null;
  let openMattersContext: Disposable | null = null;
  let unfinishedContext: Disposable | null = null;
  let requestsToldContext: Disposable | null = null;
  let timerGuard: Disposable | null = null;
  let purposeRegistration: Disposable | null = null;
  let routes: RouteHandler | null = null;
  let standing: RouteHandler | null = null;
  let startSubscription: { dispose(): void } | null = null;
  let stopSubscription: { dispose(): void } | null = null;
  let accountListeners: Disposable[] = [];
  let notificationClaim: ReturnType<NonNullable<ServerSessionAttention["claimTurnNotifications"]>> | null = null;
  let stopPresses: (() => void) | null = null;
  /** What wakes an agent to go on with its work says nothing of the report
   *  that work still owes: said again before each such turn. */
  const unfinished = ({ space: { spaceId }, sessionId, projectId }: TurnContextInput): string => {
    const run = matters.conversationTask({ spaceId, sessionId, projectId })?.history?.find((one) => one.sessionId === sessionId);
    return run?.untold !== undefined || run?.background ? UNFINISHED_RUN_CONTEXT : "";
  };
  /** Words the person writes straight into the agent's conversation come
   *  without a wake, which would tell the agent what it still waits for. Its
   *  requests are its owner's alone to see and to answer. */
  const requests = ({ space: { spaceId }, sessionId, projectId, userId }: TurnContextInput): string => {
    const task = userId ? matters.conversationTask({ spaceId, sessionId, projectId }) : null;
    if (!task || (task.ownerUserId && userId !== task.ownerUserId)) return "";
    // A chosen session is the person's chat: the agent's runs are not followed there.
    if (contextModeOf(task) === "existing-session") return "";
    // A run of its own on the way in, or continued after a cut, was told already.
    if (task.history?.some((run) => run.status === "running" && !run.outside && (run.sessionId ?? sessionId) === sessionId)) return "";
    const { history } = withCleanNotes(task);
    const now = Date.now();
    return requestsContext(openNeeds(history, now), askedBefore(history, now).filter(({ kind }) => kind), zoneOf(task));
  };
  const OUTCOME = { completed: "completed", error: "failed", aborted: "stopped" } as const;
  /** A session's turn stopped: offer it to agents as a session event. */
  const onTurnStopped = async ({ sessionId, reason }: { sessionId: string; reason: keyof typeof OUTCOME }) => {
    if (pinging.delete(sessionId)) return;
    if (!schedule) return;
    matters.turnEnded(sessionId);
    // A review speaks of the agent's work and is never news that wakes agents.
    if (await reviews.turnEnded(sessionId, reason === "completed")) return;
    // Asked first: a light check that found nothing soon names no session any more.
    const known = schedule.agentForSession(sessionId);
    const projection = await host.store.projection(sessionId);
    // Delegated children report to their parent; a pending provider-limit
    // resume is not a real stop.
    if (!projection || projection.parentId || projection.resume) return;
    // A matter's stop is the agent's own work going on, never news that wakes
    // agents; nor is a review's, also once its agent is gone.
    if (projection.purpose === AGENT_MATTER_PURPOSE || projection.purpose === AGENT_REVIEW_PURPOSE) return;
    let error: string | undefined;
    if (reason === "error") {
      const latest = await host.store.latestSeq(sessionId);
      const tail = await host.store.events(sessionId, Math.max(0, latest - 20));
      const stop = tail.filter((event) => event.type === "turn/stopped").at(-1);
      const text = (stop?.data as { error?: unknown } | undefined)?.error;
      if (typeof text === "string") error = text.slice(0, 300);
    }
    const owner = known ?? schedule.agentForSession(sessionId);
    // A heartbeat is a glance, not news: its result reaches other agents as
    // the agent's own run event, and only when it was not quiet.
    if (owner?.trigger === "heartbeat") return;
    schedule.dispatchEvent({
      id: `${sessionId}:${projection.lastTurnAt ?? Date.now()}`,
      kind: "session",
      at: Date.now(),
      projectId: projection.projectId,
      outcome: OUTCOME[reason],
      sessionId,
      ...(owner ? { sourceAgentId: owner.agentId } : {}),
      chainDepth: owner?.chainDepth ?? 0,
      fields: {
        title: projection.title ?? "",
        ...(error ? { error } : {}),
        ...(projection.resolvedHarnessId ? { harness: projection.resolvedHarnessId } : {}),
        ...(projection.model?.modelID ? { model: projection.model.modelID } : {}),
        ...(owner?.name ? { agent: owner.name } : {}),
      },
    });
  };
  let loopTimer: ReturnType<typeof setInterval> | null = null;
  // Background scan: a listing failure must degrade this sync, never crash the server.
  const loopSync = async () => {
    const projects = await host.projects.list().catch(() => []);
    rememberProjects(projects);
    if (!schedule) return;
    schedule.assignSpaces();
    for (const project of projects) {
      try { schedule.syncLoops(project.id, scanLoopsDir(project.path)); } catch { /* keep scanning other projects */ }
    }
  };
  return {
    remoteAccess: localOnlyRemoteAccess(["schedule", "agent-standing"]),
    settings: settingsPage,
    routes: async (request) => {
      if (standing && await standing(request)) return true;
      return routes ? routes(request) : false;
    },
    async onEnable() {
      enabled = true;
      judgment();
      if (!schedule) {
        rememberProjects(await host.projects.list().catch(() => []));
        schedule = createScheduleService({
          ...(options.unsentRetryDelaysMs ? { unsentRetryDelaysMs: options.unsentRetryDelaysMs } : {}),
          ...(options.untoldCheckMs !== undefined ? { untoldCheckMs: options.untoldCheckMs } : {}),
          runScript: async (task, script, events) => runWakeScript(script, scriptInput(task, events)),
          file: join(dataDir, "schedule.json"),
          spaceFile,
          archiveFor: archiveAt,
          memory: reportMemory,
          onRemoved: (task) => {
            // A failed erase is listed and tried again.
            void eraseAgents([task], agentMemory, () => librarianOf(task).agentRemoved(task.id)).catch(() => undefined);
            // Its id is not used again.
            agentMemory.dropMark(task);
            matters.removed(task);
            reviews.removed(task);
          },
          spaceIds: [...new Set(projectSpaces.values())],
          spaceOf: (projectId) => projectSpaces.get(projectId),
          runner,
          assessNeed: (task) => assessNeed(task, judgment(), needContext),
          lightSettled: (task, run) => librarianOf(task).lightSettled(task, run),
          notify: notifyRun,
          dayOpened: matters.dayOpened,
        });
      }
      matters.load();
      reviews.load();
      routes ??= scheduleRoutes({
        schedule: facade, forSpace: host.forSpace, draft, conversationOf, recentSessionEvents,
        recentIntegrationEvents, sources: () => [...sources.values()], context, compact,
        testScript: (script, events) => runWakeScript(script, { events: scriptEvents(events), agent: { name: "", runsToday: 0, lastRunAt: null } }),
        checkScript: checkWakeScript,
        stop: stopRuns,
        threadSession: threadSessionOf,
        forget: (task, sessionId, options) => librarianOf(task).forget(task, sessionId, options),
        memory: agentMemory,
        allowChange: async (rc, change) => host.services.get(SERVER_SETTINGS_TREE)!.allow(rc, change),
        cells: (task) => librarianEntry(task).cells,
        sessionRuns: (task, sessionId) => sessionRuns(task, sessionId).runs.length,
        reviews,
      });
      standing ??= standingRoutes({
        prefix: "/api/agent-standing",
        open: async (request) => {
          if (!schedule) return null;
          const agentId = request.url.searchParams.get("agent") ?? "";
          const task = schedule.get(agentId);
          if (!task) return null;
          if (task.spaceId && task.spaceId !== request.space.spaceId) return null;
          if (!(await host.forSpace(request.space).projects.get(task.projectId).catch(() => undefined))) return null;
          if (scheduleTaskAccess(request.space, task) !== "own") return null;
          return createAgentBook(task, {
            archive: archiveAt(archiveFileFor(documentOf(task))),
            markSeen: (at) => { schedule?.markSeen(task.id, at); },
            matters: matters.mattersOf(task),
          });
        },
        sessions: (request) => host.forSpace(request.space).sessions,
      });
      if (warmTimer) clearInterval(warmTimer);
      warmTimer = setInterval(() => { void keepWarm().catch((error) => console.error("[schedule] keep-alive failed", error)); }, 30_000);
      warmTimer.unref?.();
      schedule.start();
      // Their agents' memory ends only with the account itself, like the notes
      // the memory package holds.
      for (const listener of accountListeners) listener.dispose();
      accountListeners = [
        host.services.get(SERVER_ACCOUNT_ACCESS)?.onClosed(stopForAccount),
        host.services.get(SERVER_ACCOUNT_REMOVAL_BUS)?.subscribe(({ userId }) =>
          eraseForAccount((schedule?.list() ?? []).filter((task) => task.ownerUserId === userId), agentMemory,
            (task) => librarianOf(task).agentRemoved(task.id, task.ownerUserId))),
      ].filter((listener) => listener !== undefined);
      startSubscription?.dispose();
      startSubscription = host.services.get(SERVER_TURN_STARTED_BUS)?.subscribe(({ sessionId, turnId }) =>
        schedule?.turnStarted(sessionId, turnId).catch((error) => console.error("[schedule] turn start failed", error))) ?? null;
      stopSubscription?.dispose();
      stopSubscription = host.services.get(SERVER_TURN_STOPPED_BUS)?.subscribe((event) =>
        onTurnStopped(event).catch((error) => console.error("[schedule] session event failed", error))) ?? null;
      // An agent's own sessions report through the agent's notify policy, so
      // a quiet heartbeat never becomes a "finished" notification.
      notificationClaim?.dispose();
      notificationClaim = host.services.get(SESSION_ATTENTION_SERVICE)?.claimTurnNotifications?.((sessionId) => {
        // Without reminders a matter tells as any chat does.
        if (matters.agentOfMatter(sessionId)) return matters.tellsItself(sessionId);
        // What a review proposes is told once it is known (`AgentReviews.turnEnded`).
        if (reviews.isReview(sessionId)) return true;
        const owner = schedule?.agentForSession(sessionId);
        return !!owner && !owner.scheduledMessage;
      }, { attention: (request) => reviews.asks(request) || matters.asks(request.sessionId) }) ?? null;
      stopPresses ??= host.services.get(SERVER_VOICE_NOTICES)?.onAction?.(AGENTS_PACKAGE_ID, async (press) =>
        (press.notification.key.startsWith(`${AGENTS_PACKAGE_ID}:review:`) ? reviews.pressed(press) : matters.pressed(press))) ?? null;
      void loopSync();
      if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
      loopTimer = setInterval(() => { void loopSync(); void matters.remind(); void reviews.look(); }, 60_000);
      loopTimer.unref?.();
      if (librarianTimer) clearInterval(librarianTimer);
      librarianTimer = setInterval(() => { void librarianTick(); }, 60_000);
      librarianTimer.unref?.();
      const recall = recallTool({
        taskOf: matters.conversationTask,
        offered: (context) => matters.conversationTasks(context).some((task) => agentMemory.serves(task)),
        memory: agentMemory,
        cells: (task) => librarianEntry(task).cells,
        store: host.store,
      });
      const registry = host.services.get(serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"));
      if (registry && capabilities.length === 0) {
        capabilities = [registry.register(AGENTS_PACKAGE_ID, agentsSkill), registry.register(AGENTS_PACKAGE_ID, agentsTool), ...matters.tools.map((tool) => registry.register(AGENTS_PACKAGE_ID, tool)), registry.register(AGENTS_PACKAGE_ID, recall)];
      }
      // Its letters wait ten seconds after the press, as those of a matter do.
      purposeRegistration ??= host.services.get(SESSION_PURPOSES)?.register(AGENT_SESSION_PURPOSE, () => "", { holdsOutgoing: true }) ?? null;
      openMattersContext ??= host.services.get(TURN_CONTEXT)?.register(matters.context) ?? null;
      unfinishedContext ??= host.services.get(TURN_CONTEXT)?.register(unfinished) ?? null;
      requestsToldContext ??= host.services.get(TURN_CONTEXT)?.register(requests) ?? null;
      timerGuard ??= host.services.get(WAIT_CONDITIONS)?.guardTimers?.((timer) => {
        const task = matters.conversationTask(timer.context);
        return task ? clockTimerAnswer(task, timer) : undefined;
      }) ?? null;
      // The handbook page Start's agent reads on demand (absent Start: no-op).
      const guides = host.services.get(PACKAGE_GUIDES);
      if (guides && !guideRegistration) guideRegistration = guides.register(agentsGuide);
    },
    async onDisable() {
      enabled = false;
      judgment();
      for (const listener of accountListeners) listener.dispose();
      accountListeners = [];
      for (const capability of capabilities.toReversed()) await capability.dispose();
      capabilities = [];
      await purposeRegistration?.dispose();
      purposeRegistration = null;
      await openMattersContext?.dispose();
      openMattersContext = null;
      await unfinishedContext?.dispose();
      unfinishedContext = null;
      await requestsToldContext?.dispose();
      requestsToldContext = null;
      await timerGuard?.dispose();
      timerGuard = null;
      await guideRegistration?.dispose();
      guideRegistration = null;
      if (warmTimer) clearInterval(warmTimer);
      warmTimer = null;
      startSubscription?.dispose();
      startSubscription = null;
      stopSubscription?.dispose();
      stopSubscription = null;
      notificationClaim?.dispose();
      notificationClaim = null;
      stopPresses?.();
      stopPresses = null;
      schedule?.stop();
      if (librarianTimer) clearInterval(librarianTimer);
      librarianTimer = null;
      for (const waiting of quiet.values()) clearTimeout(waiting.timer);
      quiet.clear();
      for (const { cells, librarian } of librarians.values()) {
        librarian.stop();
        cells.release();
      }
      librarians.clear();
      for (const archive of runArchives.values()) archive.close();
      runArchives.clear();
      if (loopTimer) clearInterval(loopTimer);
      loopTimer = null;
    },
  };
}
