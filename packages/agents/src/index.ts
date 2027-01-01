// Scheduled prompts. JSON store
// under the data dir, in-process timer. The runner seam is injected: the
// server decides how a due task turns into a session message; this package
// never touches the agent runtime.
//
// Also: cron cadence with IANA time zones (preview and executor share
// one code path), explicit run targets with bounded history, overlap policy,
// and reconciliation of Markdown-managed loops from .agents/loops.
import type { AgentMemory } from "./agentMemory.ts";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AttachmentRef, HarnessSelection, HarnessSnapshot, ModelRef, SettingsAsk, TokenUsage, TurnAdmission } from "@polyth/contracts";
import { harnessSignInExpiry } from "@polyth/contracts";
import { atomicWriteSync, type AgentEventSubscription } from "@polyth/plugins";
import {
  contentTrustMatches,
  issueContentTrustReceipt,
  type ContentTrustReceipt,
  type ContentTrustSubject,
} from "@polyth/permissions";
import { describeCron, nextRun, nextRuns, validateCron } from "./cron.ts";
import type { LoopFileResult } from "./loops.ts";
import { fallbacksFromFile, fallbacksToFile, type AgentFileSpec } from "./agentFile.ts";
import { budgetExceeded, failureStreakReached, pendingFeedback, unheardOf, unheardRuns, untoldLightReports, type AgentTrigger, type AgentWake } from "./agentPrompt.ts";
import { beatNeedKey, beatsRest, computeNextBeat, validateHeartbeat, type AgentHeartbeat, type BeatNeed, type BeatPace } from "./agentHeartbeat.ts";
import { opensDay } from "./agentMorning.ts";
import { addDuty, changeDuty, dropDuty, relayDuties, setDuties, type AgentDuty } from "./agentDuties.ts";
import { eventMarks, heldNote, holdDecision, repeatedReport, type AgentEventMark } from "./agentHold.ts";
import {
  CHANGE_KEPT,
  CHANGE_UNEXPLAINED,
  changeNeed,
  openNeeds,
  sameNeed,
  answerable,
  appendToNotebook,
  clipReport,
  headlineFrom,
  mergeArtifacts,
  NOTEBOOK_LIMIT,
  parseAgentReport,
  unsaidOf,
  withPerson,
  type AgentNeed,
  type AgentReport,
  type NeedAnswer,
  type AgentNotifyPolicy,
  type AgentSignal,
} from "./agentReport.ts";
import {
  describeEvent,
  DEFAULT_PACE,
  MAX_CHAIN_DEPTH,
  MAX_EVENT_TRIGGERS,
  nextChainDepth,
  offerEvent,
  settlePace,
  triggerMatches,
  validateTrigger,
  type AgentEvent,
  type AgentEventTrigger,
  type PaceState,
} from "./agentEvents.ts";
import { AGENT_INPUT_LIMIT, type AgentContinuation, type AgentConversations, type AgentFreshReason, type ThreadTarget } from "./agentThread.ts";
import { RunArchive, archiveFileFor } from "./runArchive.ts";
import type { OutsideOrigin, OutsideTurn, OutsideTurnQuery } from "./outsideTurn.ts";
import type { AgentRunLetter } from "./runLetters.ts";

export * from "./agentDuties.ts";
export * from "./agentEvents.ts";
export * from "./agentHeartbeat.ts";
export * from "./agentReport.ts";
export * from "./agentSession.ts";
export * from "./agentThread.ts";
export type { AgentRunLetter } from "./runLetters.ts";

export {
  budgetExceeded,
  composeAgentPrompt,
  composeResumePrompt,
  estimateTokens,
  failureStreakReached,
  failureWords,
  journalNotes,
  pendingFeedback,
  spendInLastDay,
  unfinishedRun,
  unheardRuns,
  UNHEARD_WINDOW_MS,
  DEFAULT_ROTATE_AT,
  WORKING_REMINDER,
  WORKING_RULES,
} from "./agentPrompt.ts";
export type { AgentSpend, AgentTrigger, AgentWake } from "./agentPrompt.ts";
export { describeCron, nextRun, nextRuns, validateCron } from "./cron.ts";
export { parseLoopFile, scanLoopsDir } from "./loops.ts";
export type { LoopFileResult, LoopSpec } from "./loops.ts";
export { findOutsideTurn, OUTSIDE_TURN_EVENTS, type OutsideOrigin, type OutsideTurn, type OutsideTurnQuery } from "./outsideTurn.ts";
export { DEFAULT_MAX_RESUMES, RUN_RESUMED_EVENT, scanLateReport, settleScheduledRun } from "./runSettlement.ts";
export type { LateReportScan, RunSettlementOptions } from "./runSettlement.ts";
import type { LateReportScan } from "./runSettlement.ts";

export type ScheduleKind = "at" | "every" | "cron";

export type ScheduleCadence =
  | { kind: "at"; at: number }
  | { kind: "every"; everyMinutes: number }
  | { kind: "cron"; expression: string; timeZone: string };

export interface ScheduleTarget {
  mode: "existing-session" | "new-session-per-run" | "dedicated-session";
  sessionId?: string;
  worktreePolicy?: "project-root" | "fresh-worktree";
}

/** Harness-qualified execution model chosen for a planned run. The harness may
 *  be absent on runtime-local catalogs; when present it is authoritative. */
export type ScheduleExecutionModel = ModelRef & { harnessId?: string };

/** Execution route persisted with a task and replayed on every run. */
export interface ScheduleExecutionSelection {
  model?: ScheduleExecutionModel;
  harness?: HarnessSelection;
}

/** Backup routes an agent may use, in priority order. */
export const MAX_FALLBACK_MODELS = 8;

/** How much an agent's sessions may do without asking a person: ask for
 *  everything, approve routine requests, or Full access. Absent = the
 *  session's inherited default. Maps onto the session auto-accept setting. */
export type AgentPermissionLevel = "ask" | "routine" | "all";
export const AGENT_PERMISSION_LEVELS: readonly AgentPermissionLevel[] = ["ask", "routine", "all"];

export type OverlapPolicy = "skip" | "queue" | "parallel";
/** What a run that fell due while Polyth was not running does on the first
 *  tick afterwards: fire once (marked late) or record a skip and wait for the
 *  next regular time. */
export type CatchUpPolicy = "once" | "skip";
export type LoopTrustState = "untrusted" | "trusted-current-version" | "changed-since-trust";

/** Visible metadata for repository content awaiting a trust decision. The
 * unapproved executable prompt is intentionally not duplicated into this
 * record; approval re-reads the repository and validates this digest. */
export interface PendingLoopVersion {
  sourceDigest: string;
  semanticDigest: string;
  changedFields: string[];
  observedAt: number;
}

/** `running` lasts until the admitted turn actually stops, not merely until the
 *  prompt was accepted. `unknown` means the outcome could not be confirmed
 *  (restart before admission, lost session, observation limit) — it is never
 *  guessed as success and never replayed. */
export type ScheduleRunStatus = "running" | "ok" | "failed" | "skipped" | "unknown";

export interface ScheduleRunRecord {
  runId: string;
  startedAt: number;
  finishedAt?: number;
  status: ScheduleRunStatus;
  error?: string;
  sessionId?: string;
  /** UTF-8 bytes of the composed text the run sent. */
  promptBytes?: number;
  /** Of those, what came from the agent's memory. */
  recallBytes?: number;
  /** Seq of this run's `schedule/run-started` event; settlement only reads
   *  the target session's events after it. */
  markerSeq?: number;
  /** Set when the prompt was queued behind other work in the session. */
  queueId?: string;
  turnId?: string;
  /** Fired after its due time passed while Polyth was not running. */
  late?: boolean;
  /** What woke the agent. Absent on runs recorded before agents. */
  trigger?: AgentTrigger;
  /** The person's words (only theirs). */
  input?: string;
  /** The run never started, and a later run was told what the person wrote
   *  to it (`unheardRuns`): no other run is told again. */
  toldLater?: true;
  /** Their messages one by one, when that tells more than `input`: several
   *  that waited together, one the page knows by its id, one said before the
   *  run could begin. */
  messages?: AgentRunMessage[];
  /** Event wakes: the wake script's note. It may quote event data, so it is
   *  never shown or treated as the person's words. Records from before
   *  schema 5 kept it in `input`; loading moves it here once. */
  note?: string;
  /** Journal note: the agent's final message of this run, bounded. Derived
   *  from the session's canonical events, never a source of truth. */
  summary?: string;
  /** Usage summed from the run's `usage/recorded` events. */
  tokens?: TokenUsage;
  cost?: number;
  /** Why a rolling agent started a new session for this run. */
  rotated?: "instructions-changed" | "context-full" | "compacted" | "idle";
  /** Event wakes: one line per event that started this run. */
  events?: string[];
  /** Event wakes: what those events said, to tell later news from a repeat. */
  marks?: AgentEventMark[];
  /** How many agent hops led here (event wakes only); capped at MAX_CHAIN_DEPTH. */
  chainDepth?: number;
  /** Approval requests in this run's session that wait for a person. */
  waiting?: AgentWaitingRequest[];
  /** Letters and invitations it asked to let out, oldest first. */
  letters?: AgentRunLetter[];
  /** What the run's report says it amounts to. Absent on failed, unknown and
   *  legacy runs; an answer without a Report line counts as an update. */
  signal?: AgentSignal;
  /** One line from the report (or the answer's first line). */
  headline?: string;
  /** The report only asked again for what already waited, with the same
   *  figures: filed as quiet. `of` is the run that asked before, `signal` the
   *  one this report gave. */
  repeat?: { of: string; signal: "update" | "alert" };
  /** Notes this run left: in the agent's memory, or in its notebook. */
  remembered?: string[];
  /** Notes on their way into the memory. Saved with the run, so a restart in
   *  between loses none of them. */
  remembering?: string[];
  /** What was set aside for this wake and the run's prompt carried. They
   *  left `ScheduleTask.nextWake` once the run started. */
  carried?: AgentWakeNote[];
  /** `Next wake:` lines this run (a conversation with the person) set aside. */
  setAside?: string[];
  /** It could say the day's hello to its owner (see `opensDay`). */
  opensDay?: boolean;
  /** The person's verdict on this run's report. */
  feedback?: AgentRunFeedback;
  /** The person stopped this run: not a failure of the agent. */
  stopped?: boolean;
  /** Why a run that did not finish ended (see `AgentRunCause`). Absent on
   *  runs that finished and on records from before it was kept. */
  cause?: AgentRunCause;
  /** How often the run continued itself after its turn was cut. */
  resumed?: number;
  /** A person's message in the run's session redirected it; the run went on
   *  with that message and reports its result. */
  steered?: boolean;
  /** 1-based position of the backup model that served the run, when the
   *  main model could not. On a light check of an agent with a `beatModel`
   *  it counts from that model: 1 is then the agent's own route. */
  backup?: number;
  /** A light heartbeat check: it ran in a short conversation of its own and
   *  the rolling one was left as it was. */
  light?: true;
  /** A light check's report was told to the rolling conversation. */
  toldRolling?: true;
  /** `rollingKeyOf` of the task when this run's session started: the
   *  current key for a new session, the earlier run's key when it continued. */
  key?: string;
  /** The run went on in a session an earlier run already used: the rolling
   *  conversation, or the exchange the person's message follows up. */
  continued?: boolean;
  /** Nobody started this run here: its turn began in the agent's session
   *  itself, by the person's words, another chat's or its background work. It
   *  is followed like any other, but only watched: the session, not the run,
   *  continues a turn that was cut. */
  outside?: OutsideOrigin;
  /** The run carried the person's words (or rotated a rolling agent) yet
   *  started a new session: why. */
  fresh?: AgentFreshReason;
  /** Files the person attached to the message that started this run. */
  attachments?: AgentRunAttachment[];
  /** Once finished: what the run produced (see `AgentRunArtifact`),
   *  agent-listed first, bounded. */
  artifacts?: AgentRunArtifact[];
  /** The person closed the conversation (session) this run went on in: the
   *  run only wrote what the next conversation must know into the notebook. */
  closing?: boolean;
  /** While running: the newest step the agent took, read from its session. */
  activity?: AgentRunActivity;
  /** Tool steps the run's turn took (distinct tool calls). */
  steps?: number;
  /** While running: the turn ended to wait for background work the agent
   *  started; the run goes on when that work wakes it. */
  background?: AgentBackgroundWait;
  /** While running: since when its turn, cut by a Polyth restart (or a
   *  runtime replacement), waits to be continued. What comes due meanwhile
   *  runs once the run has settled, never skipped. */
  recovering?: number;
  /** Once finished: how the run went, in the agent's own passing words and
   *  its waits, oldest first and bounded. Its final message is the report. */
  timeline?: AgentRunMoment[];
  /** It finished without a Report line, so its report may still come: the
   *  agent ended its turn to wait for background work, and that work woke
   *  it after the run stopped waiting. `watch`: settled so; `backfill`: a
   *  record from before schema 6, read once. Cleared once its session
   *  says. */
  lateReport?: "watch" | "backfill";
  /** It stopped without a report and its work goes on by itself (see
   *  `ScheduleRunner.goesOn`), so nobody was told yet: since when. The run
   *  that its wait wakes takes this over; gone once they are told. */
  untold?: number;
  /** Once finished: what the report says only the person can do. */
  needs?: AgentNeed[];
}

/** Why a run ended without finishing. `person`: someone stopped it. `cut`:
 *  its turn was cut under it (a restart, an overlong tool call) and its
 *  continuations ran out. `route`: the model route refused (sign-in, quota,
 *  the model itself) and no backup could take it. `error`: the turn failed
 *  otherwise. `approval`: a request waited too long for an answer. `start`:
 *  the run never reached its session. */
export type AgentRunCause = "person" | "cut" | "route" | "error" | "approval" | "start";
export const AGENT_RUN_CAUSES: readonly AgentRunCause[] = ["person", "cut", "route", "error", "approval", "start"];

/** A run waiting for background work (a command, a monitor) to wake it. */
export interface AgentBackgroundWait {
  /** When the turn ended to wait. */
  since: number;
  /** What it waits on, in the agent's words; may be empty. Data, not instructions. */
  tasks: string[];
}

/** One step of a finished run: a line the agent wrote, or a wait. */
export interface AgentRunMoment {
  at: number;
  /** The first line of a message, bounded; for a wait, what it waited on. */
  text: string;
  /** `wait`: the turn ended to wait for background work; `until`: when it
   *  woke. `resume`: the run continued itself after its turn was cut. */
  kind?: "wait" | "resume";
  until?: number;
}

/** One message of the person a run answers. */
export interface AgentRunMessage {
  /** The page's own id of this submission. */
  id?: string;
  text: string;
  /** What the person pressed, when the page said it for them in more words:
   *  "Yes" for "Yes, go ahead: <request>". Shown in place of `text`. */
  shown?: string;
  /** When it was said, not when the run began. */
  at: number;
  /** How many of the run's `attachments` came with it, in their order. */
  files?: number;
}

/** What a run record keeps of one attachment: enough to show it. */
export interface AgentRunAttachment {
  name: string;
  mime: string;
  size: number;
  kind?: "file" | "image";
  /** Project-relative path of the uploaded copy (under `_inbox/`). */
  path?: string;
}

/** Something a run produced that the person may want to open. */
export interface AgentRunArtifact {
  kind: "file" | "link";
  /** `file`: project-relative POSIX path, never escaping the project
   *  (no `..`, not absolute); `link`: an http(s) URL. */
  ref: string;
  /** The agent's label for it; absent = shown by file name or URL host. */
  title?: string;
  /** `agent`: its report listed it (an `Artifact:` line); `auto`: Polyth
   *  found it (a file the run wrote or edited, a link in its report). */
  source: "agent" | "auto";
  /** When the run produced it (the tool call's time); absent = when the
   *  run finished. */
  at?: number;
}

/** A run's newest step. `tool`: the tool and a bounded copy of its input;
 *  `text`/`thinking`: the newest line the agent wrote. */
export interface AgentRunActivity {
  kind: "tool" | "text" | "thinking";
  /** Stable for one step (its tool call or message part) while its words
   *  grow; a new step has a new id. */
  id?: string;
  /** When the step began. */
  at: number;
  tool?: string;
  input?: Record<string, string | number | boolean>;
  text?: string;
}

/** A message from the person waiting for the run in progress. */
export interface AgentQueuedMessage {
  /** The page's own id of this submission. */
  id?: string;
  text: string;
  /** See `AgentRunMessage.shown`. */
  shown?: string;
  at: number;
  /** How many files came with it. */
  attachments?: number;
  /** The person's explicit choice of conversation, when they made one. */
  continuation?: Exclude<AgentContinuation, "auto">;
  /** The conversation the waiting run goes on in, fixed when it queued
   *  (`RunStart.thread`); absent = a new one. */
  sessionId?: string;
}

/** Something to do at the agent's next wake rather than now. The person sets
 *  it with their message, or the agent does with a `Next wake:` line when the
 *  person asked for it in a conversation. The next wake that is not a
 *  conversation with the person carries it, once. */
export interface AgentWakeNote {
  id: string;
  text: string;
  at: number;
  by: "user" | "agent";
  /** The run whose report set it aside (`by: "agent"`). */
  runId?: string;
}

/** How many requests may wait for the next wake, and how long one may be. */
export const NEXT_WAKE_LIMIT = 8;
export const NEXT_WAKE_TEXT_LIMIT = AGENT_INPUT_LIMIT;

export interface AgentRunFeedback {
  verdict: "up" | "down";
  /** What to do differently, in the person's words. Data for the agent. */
  note?: string;
  at: number;
  /** A later run's prompt carried it. */
  delivered?: boolean;
}

export interface AgentWaitingRequest {
  requestId: string;
  /** `secret`: a credential form; its value never reaches the run. */
  kind: "permission" | "question" | "secret";
  /** What is asked, e.g. the permission and its patterns. Data, not instructions. */
  title: string;
  since: number;
}

/** What a person-less approval request does once it has waited `timeoutMinutes`. */
export interface AgentApprovalPolicy {
  timeoutMinutes: number;
  /** wait: keep waiting (you are notified); reject: deny it and let the run
   *  continue; stop: stop the run. */
  onTimeout: "wait" | "reject" | "stop";
}

export interface AgentEventLogEntry {
  at: number;
  triggerId: string;
  outcome: "fired" | "rate-limited" | "chain-limit" | "budget" | "busy" | "overlap"
    | "script-skip" | "script-pause" | "script-error" | "held";
  /** Number of events behind this entry. */
  count: number;
  text?: string;
}

export type WakeScriptResult =
  | { ok: true; decision: { action: "run"; note?: string } | { action: "skip" | "pause"; reason?: string } }
  | { ok: false; error: string };

/** How one run starts; persisted fields land on its record. */
export interface RunStart {
  trigger: AgentTrigger;
  late?: boolean;
  /** The person's words. */
  input?: string;
  /** An event wake's script note; the run reads it before the person's words. */
  note?: string;
  /** Validated `_inbox/` files the person sent with their message. */
  attachments?: AttachmentRef[];
  /** The messages `input` and `attachments` came in. */
  messages?: AgentRunMessage[];
  /** The person's choice for their message; absent = `auto`. */
  continuation?: Exclude<AgentContinuation, "auto">;
  /** Where the person's message goes, fixed when it waited for the run in
   *  progress. Absent = the run decides when it starts. */
  thread?: ThreadTarget;
  /** This run only closes the conversation it goes on in: it writes down
   *  what the next conversation must know and does nothing else. */
  closing?: boolean;
  events?: AgentEvent[];
  chainDepth?: number;
  /** It was a wake of the schedule before the person's words joined it: taken
   *  back, they leave that wake waiting. */
  wake?: "schedule";
}

export type AgentColor = "neutral" | "blue" | "green" | "amber" | "purple" | "red";

/** Daily limits over the last 24 hours, checked before a scheduled run starts,
 *  never in the middle of one. */
export interface AgentBudget {
  runsPerDay?: number;
  tokensPerDay?: number;
  /** In the currency the harness reports (USD), only where it reports cost. */
  costPerDay?: number;
}

/** A tripped agent does not wake on its schedule until the cause clears
 *  (budget) or the user resumes it (failures). */
export interface AgentTrip {
  reason: "budget" | "failures";
  message: string;
  at: number;
}

export interface ScheduleTask {
  id: string;
  projectId: string;
  /** Owning Space; decides which Space's storage persists the task. Absent
   *  only on legacy tasks whose project could not be resolved yet. */
  spaceId?: string;
  /** The person who created the agent — in the Agents page, or through the
   *  `polyth_agents` tool of a chat that acts for them. Its runs act for them,
   *  and stop once they leave the Space. Absent on agents created before
   *  authorship or by a loop file: those runs act for nobody. Never edited. */
  ownerUserId?: string;
  /** Existing session to send into; omitted = create a fresh session per run. */
  sessionId?: string;
  title?: string;
  prompt: string;
  kind: ScheduleKind;
  /** One-shot fire time (epoch ms) for kind "at". */
  at?: number;
  /** Interval for kind "every". */
  everyMinutes?: number;
  /** Source of truth for when the task fires (legacy fields mirror it). */
  cadence: ScheduleCadence;
  target?: ScheduleTarget;
  overlapPolicy?: OverlapPolicy;
  /** Absent = "once". */
  catchUp?: CatchUpPolicy;
  enabled: boolean;
  /** Harness/model to execute with. Absent = inherit the target session or
   *  the auto-resolved default. */
  model?: ScheduleExecutionModel;
  harness?: HarnessSelection;
  /** Harness-qualified backups, highest priority first. A run moves to the
   *  next one only when the route itself fails (refused, unavailable, out of
   *  quota), never after a confirmed answer. */
  fallbackModels?: ScheduleExecutionModel[];
  /** Model light heartbeat checks run on, harness-qualified like a backup.
   *  Only read with `heartbeat.light`. Absent = the agent's own route. */
  beatModel?: ScheduleExecutionModel;
  /** Approval level of the agent's sessions; set by the owner in the app,
   *  never by a repository file. */
  permissions?: AgentPermissionLevel;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  lastError?: string;
  lastSessionId?: string;
  nextRunAt: number | null;
  runs: number;
  history?: ScheduleRunRecord[];
  /** Managed-loop provenance. UI-created tasks are "ui". */
  source?: "ui" | "loop-file";
  sourcePath?: string;
  /** Current observed repository digest, whether trusted or not. */
  sourceDigest?: string;
  parseError?: string;
  loopId?: string;
  /** Pause on a file-managed task overrides the file's enabled flag locally. */
  enabledOverride?: boolean;
  agentProfile?: string;
  /** Authorization for the exact executable snapshot currently stored in
   * prompt/cadence/title/agentProfile. */
  trustReceipt?: ContentTrustReceipt;
  trustState?: LoopTrustState;
  pendingVersion?: PendingLoopVersion;
  rejectedSourceDigest?: string;
  // ---- agent ----------------------------------------------------------------
  // A task is an agent: `title` is its name and `prompt` its charter (standing
  // instructions). `target.mode` is its context policy: new-session-per-run =
  // fresh, dedicated-session = rolling, existing-session = one chosen session.
  /** One sentence on what the agent is for. */
  description?: string;
  /** Glyph id from the agent icon set, shown on a tile in `color`. */
  icon?: string;
  color?: AgentColor;
  /** Wakes only when started by hand; the cadence is kept but never fires. */
  manualOnly?: boolean;
  /** Rolling context: start a new session once occupancy reaches this
   *  fraction (default 0.6). */
  rotateAt?: number;
  budget?: AgentBudget;
  /** Trip after this many failed runs in a row. Absent = never. */
  pauseAfterFailures?: number;
  tripped?: AgentTrip;
  /** `rollingKeyOf` of the charter/route the current rolling session was
   *  started with. */
  rollingKey?: string;
  /** Wakes on Polyth events (sessions finishing, other agents' runs). */
  eventTriggers?: AgentEventTrigger[];
  /** Per trigger id: events waiting out the quiet period, recent wakes. */
  paceState?: Record<string, PaceState>;
  /** Newest first, bounded: what event wakes did and why. */
  eventLog?: AgentEventLogEntry[];
  /** Absent = wait for a person (the session notifies as usual). */
  approvals?: AgentApprovalPolicy;
  /** Rolling context at `rotateAt`: start a new session (default) or ask the
   *  harness to compact the current one and repeat the charter. */
  whenFull?: "new-session" | "compact";
  /** Keep the rolling session's prompt cache warm between scheduled wakes. */
  keepWarm?: "off" | "auto";
  /** `auto`: the person never picks a conversation; Polyth chooses by time,
   *  context and what a small model said of earlier messages' subjects. */
  conversations?: "auto";
  /** The person writes to it in one plain field, without the choice of model
   *  and harness. Absent = the composer of every chat. */
  simpleComposer?: true;
  /** No weekly review of its work (`agentReviews.ts`). Absent = reviewed. */
  review?: "off";
  /** Keep-alives sent, newest last (last 24 h). */
  warmPings?: number[];
  /** Frequent checks inside the rolling conversation, or (`light`) beside it. */
  heartbeat?: AgentHeartbeat;
  nextBeatAt?: number | null;
  lastBeatAt?: number;
  /** Beats in a row that found nothing. Anything the agent reported, and
   *  anything the person wrote to it, starts the count again. */
  quietBeats?: number;
  /** What a decision model made of what the agent looks after; it paces a
   *  random heartbeat while its key still matches (see `paceOf`). */
  beatNeed?: BeatNeed;
  /** Durable notes the agent keeps and the person may edit; every new
   *  session starts with them. */
  notebook?: string;
  /** Bumped on every notebook change. */
  notebookRev?: number;
  /** Revision the current rolling session has seen. */
  notebookSentRev?: number;
  notebookUpdatedAt?: number;
  notebookEditedBy?: "user" | "agent";
  /** The person last read the diary at this time. */
  seenAt?: number;
  /** Which finished runs notify the person. Absent = alerts only. */
  notify?: AgentNotifyPolicy;
  /** The person's messages waiting for the run in progress, oldest first.
   *  They start one run together: `queuedStart`. */
  queued?: AgentQueuedMessage[];
  /** The run the waiting messages start once the run in progress ends.
   *  Saved, so a restart sends it later; never dispatched while it is here,
   *  since the save that records its run removes it. */
  queuedStart?: RunStart;
  /** The person stopped the agent while their messages waited: they are kept
   *  and go only once the person sends them, or writes again. */
  queuedHeld?: boolean;
  /** Requests set aside for the next wake, oldest first. */
  nextWake?: AgentWakeNote[];
  /** What it looks after all the time, in the person's order; every wake of
   *  its own carries the list as it stands. */
  duties?: AgentDuty[];
  /** The last conversation or wake was told of duties: once none are left,
   *  the next one is told that the earlier ones no longer hold. */
  dutiesTold?: true;
}

export interface ScheduleTaskInput {
  projectId: string;
  /** Owning Space of `projectId`; resolved through `spaceOf` when omitted. */
  spaceId?: string;
  /** Set by the server from the signed-in person on create; never taken
   *  from request input and ignored on update. */
  ownerUserId?: string;
  prompt: string;
  kind?: ScheduleKind;
  at?: number;
  everyMinutes?: number;
  cadence?: ScheduleCadence;
  target?: ScheduleTarget;
  overlapPolicy?: OverlapPolicy;
  catchUp?: CatchUpPolicy;
  sessionId?: string;
  title?: string;
  enabled?: boolean;
  /** Explicit execution route; `null` clears a previously chosen route. */
  model?: ScheduleExecutionModel | null;
  harness?: HarnessSelection | null;
  /** Replaces the backups; `[]` or `null` removes them. Validated. */
  fallbackModels?: unknown[] | null;
  /** Model of light checks; `null` returns them to the agent's own. Validated. */
  beatModel?: ScheduleExecutionModel | null;
  /** `null` restores the inherited approval level. */
  permissions?: AgentPermissionLevel | null;
  description?: string;
  icon?: string;
  color?: AgentColor;
  manualOnly?: boolean;
  rotateAt?: number;
  /** `null` clears every limit. */
  budget?: AgentBudget | null;
  /** `null` turns tripping on failures off. */
  pauseAfterFailures?: number | null;
  /** Replaces every event trigger; `[]` removes them. Validated. */
  eventTriggers?: unknown[];
  /** `null` restores waiting for a person. */
  approvals?: AgentApprovalPolicy | null;
  whenFull?: "new-session" | "compact";
  keepWarm?: "off" | "auto";
  conversations?: AgentConversations;
  simpleComposer?: boolean;
  review?: "weekly" | "off";
  /** `null` turns the heartbeat off. Validated. */
  heartbeat?: unknown | null;
  /** Replaces the notebook (the person edited it). */
  notebook?: string;
  /** Replaces what it looks after all the time: a list of texts. Validated. */
  duties?: unknown;
  notify?: AgentNotifyPolicy;
}

/** A run acts for the agent's owner; the session facade refuses the run if
 *  that person is no longer a member of the Space. */
export function scheduleTurnAdmission(task: Pick<ScheduleTask, "ownerUserId">): TurnAdmission | undefined {
  return task.ownerUserId ? { author: { userId: task.ownerUserId, via: "schedule" } } : undefined;
}

/** Resolve the send/create fields for one run. An explicit auto selection is
 *  never replayed: it would force an unattended harness re-resolution. When a
 *  model carries its own harness identity, that identity becomes the route. */
export function scheduleExecutionSelection(
  task: Pick<ScheduleTask, "model" | "harness">,
): ScheduleExecutionSelection {
  const harness: HarnessSelection | undefined = task.harness?.mode === "pinned"
    ? task.harness
    : task.model?.harnessId
      ? { mode: "pinned", harnessId: task.model.harnessId }
      : undefined;
  return {
    ...(task.model ? { model: task.model } : {}),
    ...(harness ? { harness } : {}),
  };
}

/** Every route a run may use, main first, then each backup in priority
 *  order. A backup is always pinned to its own harness. A profile decides
 *  the route itself, so a profiled agent has no backups. */
export function scheduleExecutionRoutes(
  task: Pick<ScheduleTask, "model" | "harness" | "fallbackModels" | "agentProfile">,
): ScheduleExecutionSelection[] {
  const main = scheduleExecutionSelection(task);
  if (task.agentProfile) return [main];
  return [
    main,
    ...(task.fallbackModels ?? []).map((model) => scheduleExecutionSelection({ model })),
  ];
}

/** The routes of a light check: the model chosen for checks first, then the
 *  agent's own ones. A profiled agent has only its profile's route. */
export function beatExecutionRoutes(
  task: Parameters<typeof scheduleExecutionRoutes>[0] & Pick<ScheduleTask, "beatModel">,
): ScheduleExecutionSelection[] {
  const own = scheduleExecutionRoutes(task);
  return task.beatModel && !task.agentProfile ? [scheduleExecutionSelection({ model: task.beatModel }), ...own] : own;
}

/** Rejections that mean the route itself cannot serve (refused model, sign-in,
 *  unavailable runtime, provider limits). Anything else — and every error
 *  without a code — may be uncertain, so it is never retried on a backup. */
export const ROUTE_FAILURE_CODES: ReadonlySet<string> = new Set([
  "unsupported", "capability-unsupported", "invalid-model", "invalid-variant", "model-unavailable",
  "discovery-unavailable", "auth", "auth-expired", "runtime-unavailable", "unavailable",
  "native-failure", "runtime-rejected", "rate-limited", "quota-exhausted", "overloaded",
  "profile-harness-mismatch",
]);

/** Start refusals that pass by themselves: the session's runtime is being
 *  replaced after a restart and nothing was sent. */
export const START_RETRY_CODES: ReadonlySet<string> = new Set(["epoch-pending"]);
// Most replacements take a second or two; the last tries are for a slow one.
const DEFAULT_START_RETRY_DELAYS_MS: readonly number[] = [1_000, 4_000, 15_000, 85_000];
/** A start failure that may pass by itself: the harness did not confirm the
 *  new session in time. It is tried again only when the runner proved that no
 *  prompt was sent (`unsent`), and once: the session service has by then
 *  waited for a harness that would not start (`runtime-unavailable`) several
 *  times itself, so that refusal stands. */
export const UNSENT_RETRY_CODES: ReadonlySet<string> = new Set(["outcome-unknown"]);
const DEFAULT_UNSENT_RETRY_DELAYS_MS: readonly number[] = [2_000];
/** The runner's proof that a failed start sent nothing: the failure came
 *  before the prompt was handed to the session. Without it a failure may have
 *  landed, and is never tried again. */
export const startUnsent = (error: unknown): boolean => {
  const failure = error as { unsent?: unknown; code?: unknown } | null;
  return failure?.unsent === true && typeof failure.code === "string" && UNSENT_RETRY_CODES.has(failure.code);
};
/** Wake scripts at work at once; the others wait for one to end. */
const MAX_WAKE_SCRIPTS = 4;
const startRetryable = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && START_RETRY_CODES.has(code);
};

export const isRouteFailure = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && ROUTE_FAILURE_CODES.has(code);
};

/** A route pinned to a harness whose last check says it is signed out, or
 *  whose CLI-reported sign-in has ended, is refused before anything runs.
 *  The refusal is a route failure, so a backup takes over, and without one
 *  the run's error names the login to sign in again. */
export function harnessSignInRefusal(
  row: Pick<HarnessSnapshot, "identity" | "availability">,
  now: number = Date.now(),
): Error | undefined {
  const { availability, identity } = row;
  const ended = harnessSignInExpiry(availability.authExpiresAt, now).level === "ended";
  if (!ended && availability.state !== "auth-required" && availability.authenticated !== false) return undefined;
  // Same naming as the harness picker: a Space title can hide the account.
  const label = identity.accountLabel?.trim();
  const name = label && !identity.name.toLowerCase().includes(label.toLowerCase()) ? `${identity.name} · ${label}` : identity.name;
  return Object.assign(
    new Error(`${name} needs a new sign-in, so this run did not start on it. Sign in again under Settings → Harnesses.`),
    { code: "auth-expired" },
  );
}

/** Validate a backup list: harness-qualified refs, no duplicates, bounded.
 *  `named` words an entry in the errors. */
export function validateFallbackModels(
  raw: unknown,
  named: (index: number) => string = (index) => `backup model ${index + 1}`,
): ScheduleExecutionModel[] {
  if (!Array.isArray(raw)) throw err("fallbackModels must be a list");
  if (raw.length > MAX_FALLBACK_MODELS) throw err(`at most ${MAX_FALLBACK_MODELS} backup models`);
  const seen = new Set<string>();
  return raw.map((item, index) => {
    const ref = item as Partial<ScheduleExecutionModel> | null;
    const text = (value: unknown, max: number) => typeof value === "string" && value.trim() && value.length <= max ? value.trim() : undefined;
    const providerID = text(ref?.providerID, 200);
    const modelID = text(ref?.modelID, 300);
    const harnessId = text(ref?.harnessId, 120);
    if (!providerID || !modelID) throw err(`${named(index)} needs a provider and a model`);
    if (!harnessId) throw err(`${named(index)} needs a harness`);
    const variant = ref?.variant === undefined ? undefined : text(ref.variant, 120);
    if (ref?.variant !== undefined && !variant) throw err(`${named(index)} has an invalid variant`);
    const key = `${harnessId}\u0000${providerID}\u0000${modelID}\u0000${variant ?? ""}`;
    if (seen.has(key)) throw err(`${named(index)} is listed twice`);
    seen.add(key);
    return { providerID, modelID, ...(variant ? { variant } : {}), harnessId };
  });
}

/** Files one message to an agent may carry (the session's own limit). */
export const MAX_RUN_ATTACHMENTS = 50;
const ATTACHMENT_MIME = /^[\w.+-]+\/[\w.+-]+$/;

export const AGENT_CONTINUATIONS: readonly AgentContinuation[] = ["auto", "continue", "new", "close"];
export const isAgentContinuation = (value: unknown): value is AgentContinuation =>
  AGENT_CONTINUATIONS.includes(value as AgentContinuation);

/** Wording for every refusal of a `continuation` value and of the resume
 *  pair (`sessionId` only with `continue`). */
export const CONTINUATION_VALUES = "auto, continue, new or close";

/** Refusal of a conversation choice for an agent whose conversations are
 *  automatic (`ScheduleTask.conversations`). */
export const AUTO_CONVERSATIONS_REFUSAL = "This agent chooses its conversations automatically, so a message cannot pick, start or close one.";

/** Files the person sent with a message, rebuilt from untrusted input: only
 *  uploads in the project's `_inbox/` (file or image), with the same path
 *  rule the session's own message route enforces. The session validates and
 *  materializes them again when the run sends. Throws `invalid-input`. */
export function validateRunAttachments(raw: unknown): AttachmentRef[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw err("attachments must be a list");
  if (raw.length > MAX_RUN_ATTACHMENTS) throw err(`at most ${MAX_RUN_ATTACHMENTS} attachments`);
  return raw.map((item, index) => {
    const a = item as Record<string, unknown> | null;
    if (!a || typeof a !== "object" || Array.isArray(a)) throw err(`attachment ${index + 1} must be an object`);
    const id = typeof a.id === "string" && a.id.trim() && a.id.length <= 100 ? a.id : undefined;
    if (!id) throw err(`attachment ${index + 1} needs an id`);
    const name = typeof a.name === "string" ? a.name.trim() : "";
    if (!name || name.length > 200) throw err(`attachment ${index + 1} needs a name`);
    const mime = typeof a.mime === "string" && a.mime.length <= 100 && ATTACHMENT_MIME.test(a.mime) ? a.mime : undefined;
    if (!mime) throw err(`attachment mime invalid: ${name}`);
    const size = Number(a.size);
    if (!Number.isSafeInteger(size) || size < 0) throw err(`attachment size invalid: ${name}`);
    const kind = a.kind === undefined ? "file" : a.kind;
    if (kind !== "file" && kind !== "image") throw err(`attachment kind must be file or image: ${name}`);
    const path = a.path;
    if (typeof path !== "string" || path.length > 1024 || !path.startsWith("_inbox/") || path.length === "_inbox/".length
      || path.includes("\0") || path.includes("\\")
      || path.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
      throw err(`attachment path must be an upload in _inbox/: ${name}`);
    }
    return { id, name, mime, size, kind, path };
  });
}

/** The page's id of one submission, from untrusted input. Throws `invalid-input`. */
export function validateClientId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || !/^[\w.:-]{1,100}$/.test(raw)) throw err("clientId must be a short id");
  return raw;
}

const SHOWN_LIMIT = 200;
/** What the person pressed (`AgentRunMessage.shown`), from untrusted input. */
export function validateShown(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw err("shown must be a string");
  return raw.replace(/\s+/g, " ").trim().slice(0, SHOWN_LIMIT) || undefined;
}

/** What a run record keeps of the files it was sent. */
const attachmentSummary = (refs: readonly AttachmentRef[]): AgentRunAttachment[] =>
  refs.map((ref) => ({
    name: ref.name,
    mime: ref.mime,
    size: ref.size,
    ...(ref.kind === "file" || ref.kind === "image" ? { kind: ref.kind } : {}),
    ...(ref.path ? { path: ref.path } : {}),
  }));

/** The start waiting behind a task's run in progress. */
interface WaitingStart {
  start: RunStart;
  /** Usually the task; a repository loop's one-off version otherwise. */
  executable: ScheduleTask;
  /** The person's messages in it, oldest first (see `ScheduleTask.queued`). */
  messages: AgentQueuedMessage[];
}

const FRESH_REASONS: readonly AgentFreshReason[] = ["asked", "idle", "instructions-changed", "context-full", "compacted", "unavailable", "none", "closed", "topic-changed"];

/** Saved waiting messages as the page lists them; malformed ones are dropped. */
function restoreQueued(raw: unknown): AgentQueuedMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): AgentQueuedMessage[] => {
    const saved = item as Record<string, unknown> | null;
    if (!saved || typeof saved !== "object" || typeof saved.text !== "string"
      || typeof saved.at !== "number" || !Number.isFinite(saved.at)) return [];
    const files = saved.attachments;
    return [{
      ...(typeof saved.id === "string" && saved.id ? { id: saved.id } : {}),
      text: saved.text.slice(0, AGENT_INPUT_LIMIT),
      ...(typeof saved.shown === "string" && saved.shown ? { shown: saved.shown.slice(0, SHOWN_LIMIT) } : {}),
      at: saved.at,
      ...(typeof files === "number" && Number.isSafeInteger(files) && files > 0 ? { attachments: files } : {}),
      ...(saved.continuation === "continue" || saved.continuation === "new" ? { continuation: saved.continuation } : {}),
      ...(typeof saved.sessionId === "string" && saved.sessionId ? { sessionId: saved.sessionId } : {}),
    }];
  });
}

/** The messages of a saved start; none when any of them is malformed, for the
 *  start's own words and files are whole without them. */
function restoreMessages(raw: unknown): AgentRunMessage[] {
  if (!Array.isArray(raw)) return [];
  const messages = raw.flatMap((item): AgentRunMessage[] => {
    const saved = item as Record<string, unknown> | null;
    if (!saved || typeof saved !== "object" || typeof saved.text !== "string"
      || typeof saved.at !== "number" || !Number.isFinite(saved.at)) return [];
    const files = saved.files;
    return [{
      ...(typeof saved.id === "string" && saved.id ? { id: saved.id } : {}),
      text: saved.text.slice(0, AGENT_INPUT_LIMIT),
      ...(typeof saved.shown === "string" && saved.shown ? { shown: saved.shown.slice(0, SHOWN_LIMIT) } : {}),
      at: saved.at,
      ...(typeof files === "number" && Number.isSafeInteger(files) && files > 0 ? { files } : {}),
    }];
  });
  return messages.length === raw.length ? messages : [];
}

/** A saved `queuedStart`, checked again on load. Only the person's start
 *  (their words or files) is ever saved; anything else is undefined. */
function restoreQueuedStart(raw: unknown): RunStart | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const saved = raw as Record<string, unknown>;
  if (saved.trigger !== "manual" && saved.trigger !== "event") return undefined;
  let attachments: AttachmentRef[];
  try { attachments = validateRunAttachments(saved.attachments); } catch { return undefined; }
  const input = typeof saved.input === "string" ? saved.input.slice(0, AGENT_INPUT_LIMIT) : "";
  if (!input && !attachments.length) return undefined;
  const events = saved.events;
  if (events !== undefined
    && (!Array.isArray(events) || events.some((event) => !event || typeof event !== "object" || Array.isArray(event)))) {
    return undefined;
  }
  const savedThread = saved.thread && typeof saved.thread === "object" ? saved.thread as Record<string, unknown> : undefined;
  const thread: ThreadTarget | undefined = !savedThread ? undefined
    : typeof savedThread.sessionId === "string" && savedThread.sessionId
      ? {
        sessionId: savedThread.sessionId,
        ...(typeof savedThread.key === "string" ? { key: savedThread.key } : {}),
        ...(typeof savedThread.at === "number" && Number.isFinite(savedThread.at) ? { at: savedThread.at } : {}),
        ...(savedThread.resume === true ? { resume: true } : {}),
      }
      : FRESH_REASONS.includes(savedThread.reason as AgentFreshReason)
        ? {
          reason: savedThread.reason as AgentFreshReason,
          ...(typeof savedThread.left === "string" && savedThread.left ? { left: savedThread.left } : {}),
        }
        : undefined;
  const chainDepth = saved.chainDepth;
  const messages = restoreMessages(saved.messages);
  return {
    trigger: saved.trigger,
    ...(saved.late === true ? { late: true } : {}),
    ...(input ? { input } : {}),
    ...(typeof saved.note === "string" && saved.note ? { note: saved.note } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(messages.length ? { messages } : {}),
    ...(saved.continuation === "continue" || saved.continuation === "new" ? { continuation: saved.continuation } : {}),
    ...(thread ? { thread } : {}),
    ...(saved.closing === true ? { closing: true } : {}),
    ...(Array.isArray(events) && events.length ? { events: events as AgentEvent[] } : {}),
    ...(typeof chainDepth === "number" && Number.isSafeInteger(chainDepth) && chainDepth > 0 ? { chainDepth } : {}),
    ...(saved.wake === "schedule" ? { wake: "schedule" as const } : {}),
  };
}

/** What `run` learned at admission; persisted on the run record so the
 *  outcome can still be settled after a restart. */
export interface ScheduleRunOutcome {
  sessionId?: string;
  markerSeq?: number;
  queueId?: string;
  turnId?: string;
  /** Set when a rolling agent started a new session for this run. */
  rollingKey?: string;
  rotated?: ScheduleRunRecord["rotated"];
  /** Notebook revision the run's prompt carried, when it carried one. */
  notebookRev?: number;
  /** UTF-8 bytes of the composed text the run sent. */
  promptBytes?: number;
  recallBytes?: number;
  /** 1-based backup that admitted the run; absent = the main route. */
  backup?: number;
  /** See the run record's fields of the same names. */
  key?: string;
  continued?: boolean;
  fresh?: AgentFreshReason;
}

export interface ScheduleRunSettlement {
  status: "ok" | "failed" | "unknown";
  error?: string;
  summary?: string;
  tokens?: TokenUsage;
  cost?: number;
  /** 1-based backup the run moved to while it ran. */
  backup?: number;
  timeline?: AgentRunMoment[];
  /** What the run produced besides its report: the files its turn wrote or
   *  edited and the links its final words point at (`source: "auto"`). */
  artifacts?: AgentRunArtifact[];
  /** See the run record's fields of the same names. */
  cause?: AgentRunCause;
  resumed?: number;
  steered?: boolean;
  stopped?: boolean;
  /** Which of the requests its final message says nothing of (`unsaidOf`) the
   *  person's words settled, by their text; absent when nobody could tell. */
  settled?: string[];
  /** The newest event of the session the settlement read. What began at or
   *  after it is not this run's. */
  throughSeq?: number;
}

export interface ScheduleRunner {
  /** Admit the run (create/choose the session and submit the prompt).
   *  Resolves once the prompt is accepted, not when the agent finishes. */
  /** `cancel` aborts when the person stops the run before it has a session
   *  on record: nothing more of it may be created or sent. */
  run(task: ScheduleTask, runId: string, wake: AgentWake, cancel?: AbortSignal): Promise<ScheduleRunOutcome | void>;
  /** Resolve when the admitted turn has actually stopped. Rejecting after
   *  `signal` aborts leaves the run `running` for the next start() to resume.
   *  Without `settle`, admission is the outcome. */
  settle?(
    task: ScheduleTask,
    run: ScheduleRunRecord,
    signal: AbortSignal,
    /** Approval requests that currently wait in the run's session. */
    onWaiting?: (waiting: AgentWaitingRequest[]) => void,
    /** The run's newest step, and how many tool steps it took so far. */
    onActivity?: (activity: AgentRunActivity, steps: number) => void,
    /** The run waits for background work to wake it (`null`: no longer). */
    onBackground?: (wait: AgentBackgroundWait | null) => void,
    /** The person asked to stop the run. */
    stopRequested?: () => boolean,
    /** `carriedOver`: start() found the run running, left by the process a
     *  restart replaced (or by an earlier enable). `onRecovery`: its turn,
     *  cut by a restart, waits to be continued (`null`: no longer). */
    recovery?: { carriedOver: boolean; onRecovery: (since: number | null) => void },
    /** What the run asked to let out, and what became of it. */
    onLetters?: (letters: AgentRunLetter[]) => void,
  ): Promise<ScheduleRunSettlement>;
  /** The run's session read again after it settled without a report: the
   *  report it wrote later, if any (`scanLateReport`). Without it, a run's
   *  report is only what its settlement saw. */
  lateReport?(task: ScheduleTask, run: ScheduleRunRecord): Promise<LateReportScan>;
  /** Whether the work of a run that ended without a report goes on by itself:
   *  something will wake its session, or a turn is under way there. The
   *  person is told of such a run only once nothing does. Without it, or
   *  without `lateReport`, every run is told as it ends. */
  goesOn?(task: ScheduleTask, run: ScheduleRunRecord): Promise<boolean>;
  /** A turn of the agent's session `sessionId` that no run started, read from
   *  its events after `afterSeq` (`findOutsideTurn`). Without it such turns
   *  stay out of the agent's journal. */
  outsideTurn?(task: ScheduleTask, sessionId: string, afterSeq: number, query: OutsideTurnQuery): Promise<OutsideTurn | undefined>;
  /** Where a message from the person would go at `at` (the decision the
   *  owner's `followUp` preview shows). Fixes a waiting message's
   *  conversation when it queues; without it the run decides when it starts. */
  thread?(task: ScheduleTask, continuation: AgentContinuation, at: number): Promise<ThreadTarget | undefined>;
}

export interface ScheduleServiceOptions {
  /** Where `Remember:` lines are kept; without it, or for an agent it does not serve, the notebook. */
  memory?: Pick<AgentMemory, "serves" | "save">;
  /** JSON file path, e.g. `${dataDir}/schedule.json`. With `spaceFile` this
   *  is the legacy shared file: it only keeps tasks whose Space is unknown. */
  file: string;
  /** Per-Space document path. Every task with a `spaceId` persists there. */
  spaceFile?: (spaceId: string) => string;
  /** Spaces whose documents are read at construction. */
  spaceIds?: string[];
  /** Synchronous project → Space lookup for tasks created without one. */
  spaceOf?: (projectId: string) => string | undefined;
  runner: ScheduleRunner;
  now?: () => number;
  /** Timer resolution for start(); due checks also run via tick(). */
  tickMs?: number;
  /** Fastest allowed cron cadence. */
  minCronIntervalMinutes?: number;
  /** A due time older than this when the tick sees it counts as missed. */
  missedGraceMs?: number;
  /** How long a person's message holds the agent's message lock while its
   *  run is admitted; later messages queue after it (default 30 s). */
  admissionWaitMs?: number;
  /** How long start() waits for the observers a stop released before it
   *  reconciles; one that lets go later is followed again once it has
   *  (default 10 s). */
  releaseWaitMs?: number;
  /** Scheduled runs in flight across every agent; a due agent beyond this
   *  records a skip instead of piling more sessions onto the host. */
  maxConcurrentRuns?: number;
  /** Runs a wake script in a sandbox. Without it, a wake with a script never fires. */
  runScript?: (task: ScheduleTask, script: string, events: AgentEvent[]) => Promise<WakeScriptResult>;
  /** Draws the moments of random check-ins, in [0, 1) (default Math.random). */
  random?: () => number;
  /** Judges what a random heartbeat's agent looks after and how soon the
   *  person must know. Undefined = no answer: the default pace holds. */
  assessNeed?: (task: ScheduleTask) => Promise<Omit<BeatNeed, "key"> | undefined>;
  /** A light check ended and its report is final: its session may be put
   *  away. True when the session is gone: the run then names none. */
  lightSettled?: (task: ScheduleTask, run: ScheduleRunRecord) => Promise<boolean>;
  /** A finished run deserves the person's attention: its report met the
   *  agent's notify policy, a failure streak stopped the agent, or the run
   *  did not finish and only the person can clear what stopped it. */
  notify?: (task: ScheduleTask, run: ScheduleRunRecord, reason: "report" | "tripped" | "failed") => void;
  /** One of this person's agents already sent its morning notice that day. */
  dayOpened?: (ownerUserId: string, at: number) => boolean;
  /** How long after a run ended without a report it is asked whether its
   *  work goes on: a wake that waited for the turn to end has begun by then
   *  (default 2 s). */
  untoldCheckMs?: number;
  /** Waits before a refused start is tried again (see `START_RETRY_CODES`);
   *  empty never retries. */
  startRetryDelaysMs?: readonly number[];
  /** Waits before a start that provably sent nothing is tried again (`startUnsent`). */
  unsentRetryDelaysMs?: readonly number[];
  /** The archive of runs beside a document (`archiveFileFor`), when the owner
   *  keeps them itself to read them too. */
  archiveFor?: (file: string) => RunArchive;
  /** An agent was deleted: what is kept beside it goes too. */
  onRemoved?: (task: ScheduleTask) => void;
}

export interface SchedulePreview {
  runs: number[];
  description: string;
}

const PREVIEW_COUNT_LIMIT = 100;
/** A week of runs every five minutes. */
const PREVIEW_UNTIL_LIMIT = 2_016;

/** Persisted.agents/loops scan diagnostic: survives
 *  list refreshes and restarts until a later scan proves the file valid or
 *  the user explicitly dismisses it. */
export interface ScheduleLoopError {
  path: string;
  error: string;
  firstSeenAt: number;
  lastSeenAt: number;
  dismissed?: boolean;
}

export interface ScheduleService {
  list(projectId?: string): ScheduleTask[];
  get(id: string): ScheduleTask | undefined;
  create(input: ScheduleTaskInput): ScheduleTask;
  update(id: string, patch: Partial<ScheduleTaskInput>): ScheduleTask;
  remove(id: string): boolean;
  setEnabled(id: string, enabled: boolean): ScheduleTask;
  /** Fire a task immediately, ignoring its clock and daily limits (the user
   *  asked for it). `input` reaches the agent as text from the user and
   *  `attachments` (validated, see `validateRunAttachments`) as their files;
   *  either makes it the person's message, which waits for a run in progress
   *  instead of being dropped (saved, so a restart sends it later).
   *  `continuation` is their choice of conversation. While the service is
   *  stopped the message is saved and sent after start(). Refuses: `new` for
   *  an agent bound to a chosen session (invalid-input), a message that would
   *  join a loop's waiting one-off version (conflict), one the waiting run
   *  could not carry whole (payload-too-large), and a wake without the
   *  person's words while stopped (unavailable). `sessionId` resumes exactly
   *  that conversation; it is accepted only with `continue`, never for an
   *  agent bound to a chosen session (invalid-input). The caller checks that
   *  the session is one of the agent's own (see the run route). `clientId` is
   *  the page's id of the message: sent again with it, the message is not
   *  said twice. */
  runNow(id: string, opts?: { input?: string; attachments?: unknown[]; continuation?: AgentContinuation; sessionId?: string; clientId?: string; /** See `AgentRunMessage.shown`. */ shown?: string }): Promise<ScheduleTask>;
  /** Change one waiting message, or take it back (`text: null`). Refuses with
   *  `already-read` once its run began. */
  changeQueued(id: string, messageId: string, text: string | null): Promise<ScheduleTask>;
  /** The person's waiting messages go now: what was held is let go, and the
   *  sessions of the runs in their way are returned for the caller to abort. */
  sendQueued(id: string): string[];
  /** Close `sessionId`, the agent's current conversation, and start a new one
   *  for the person's message in a single step under the agent's message
   *  lock. A closing run goes into that session (`closing: true`, no person
   *  input); the person's words are saved as the durable waiting start whose
   *  fixed target is a new session (`fresh: "closed"`), and it runs once the
   *  closing run settles, whatever its outcome. Refuses `busy` while a run
   *  works or a start already waits, `invalid-input` for an agent bound to a
   *  chosen session, and the usual refusals of `runNow`. */
  closeConversation(id: string, opts: { sessionId: string; input?: string; attachments?: unknown[]; clientId?: string }): Promise<ScheduleTask>;
  /** Offer a Polyth event to every agent whose event wake matches it. */
  dispatchEvent(event: AgentEvent): void;
  /** Agent (and chain depth) whose run owns `sessionId`, if any. `trigger`
   *  is what woke the newest run in that session. `scheduledMessage`: the
   *  session is a person's chat the task only posts into. */
  agentForSession(sessionId: string): {
    agentId: string;
    name: string;
    chainDepth: number;
    trigger?: AgentTrigger;
    scheduledMessage?: boolean;
  } | undefined;
  /** A turn began in `sessionId`. When it is an agent's own session and no
   *  run of the agent started the turn, it becomes one: followed on the
   *  agent's page with what it asks, and reported when it ends. */
  turnStarted(sessionId: string, turnId: string): Promise<void>;
  /** Wake event-paced agents whose quiet period ended. Timer + tests use this. */
  flushEvents(): Promise<number>;
  /** An anonymous webhook call; the token is the only authority. */
  receiveWebhook(token: string, input: { title?: string; event?: string; text: string }): "accepted" | "unknown" | "throttled";
  /** Webhook URL tokens minted by the last create/update of `id`; read once. */
  takeIssuedWebhookTokens(id: string): Record<string, string>;
  /** Projects with an active agent waking on integration `source`. */
  subscribed(source: string): Array<{ spaceId: string; projectId: string }>;
  /** Every active agent wake on integration `source`, with its owner,
   *  types and filters, so the source can watch what the wake names. */
  subscriptions(source: string): AgentEventSubscription[];
  /** Turn `id` into a repository-defined agent backed by `file`, which the
   *  person just wrote from it (trusted as exactly these bytes). */
  adoptFile(id: string, spaceId: string, file: LoopFileResult): ScheduleTask;
  /** Forget the rolling session: the next run starts a new one. */
  resetSession(id: string): ScheduleTask;
  /** Record a keep-alive sent to the rolling session. */
  recordWarm(id: string, at: number): void;
  /** Whether a run of `id` is admitted or in progress in this process. */
  isRunning(id: string): boolean;
  /** The person read the diary up to `at` (never moves back). */
  markSeen(id: string, at?: number): ScheduleTask;
  /** Record (or with `null` clear) the person's verdict on one run's report. */
  setFeedback(id: string, runId: string, feedback: { verdict: "up" | "down"; note?: string } | null): ScheduleTask;
  /** The person sets something aside for the agent's next wake (no run
   *  starts now). Refuses empty text and a full list (invalid-input). */
  setAsideForNextWake(id: string, text: string): ScheduleTask;
  /** The person puts a request waiting for the next wake in other words. */
  changeWakeNote(id: string, noteId: string, text: string): ScheduleTask;
  /** The person takes back a request waiting for the next wake. */
  dropWakeNote(id: string, noteId: string): ScheduleTask;
  /** The person gives the agent something to look after all the time, puts it
   *  in other words, or takes it off the list. */
  addDuty(id: string, text: string): ScheduleTask;
  changeDuty(id: string, dutyId: string, text: string): ScheduleTask;
  dropDuty(id: string, dutyId: string): ScheduleTask;
  /** The person settles (or reopens) what a report said only they can do. */
  /** Settle (or reopen) a request; `answer` records that the person said
   *  go ahead or declined, rather than did it themselves. */
  setNeedDone(id: string, runId: string, index: number, done: boolean, answer?: NeedAnswer): ScheduleTask;
  /** Keeps a change of Polyth that the run at work in this session asks for,
   *  as a request of its report, and says what to tell the agent. Nothing when
   *  no agent works there, or when the person who just wrote to it can answer
   *  at once. */
  keepChange(sessionId: string, change: SettingsAsk): string | undefined;
  /** The agent asked for a change again in this session, where somebody was
   *  there to allow it: the request that waits on its page is answered too. */
  changeMade(sessionId: string, change: SettingsAsk): void;
  /** The person stops the runs in progress: marks them and returns their
   *  sessions, which the caller aborts. Their waiting messages are held. */
  requestStop(id: string): string[];
  /** Run everything due; returns how many tasks fired. Timer + tests use this. */
  tick(): Promise<number>;
  /** Next-run preview through the SAME path the executor uses. */
  /** The next `count` runs, or with `until` every run up to that moment (both bounded). */
  preview(cadence: ScheduleCadence, count?: number, until?: number): SchedulePreview;
  /** Bounded run history, newest first. */
  runsOf(id: string, limit?: number): ScheduleRunRecord[];
  /** Reconcile .agents/loops scan results with managed tasks. An explicit
   *  (user-requested) rescan clears dismissals so fresh diagnostics show. */
  syncLoops(projectId: string, scan: LoopFileResult[], opts?: { explicit?: boolean }): { tasks: ScheduleTask[]; errors: Array<{ path: string; error: string }> };
  /** Promote exactly the current repository version to executable state. */
  trustLoopVersion(id: string, spaceId: string, file: LoopFileResult): ScheduleTask;
  /** Execute exactly the current version once without granting persistent trust. */
  runLoopVersionOnce(id: string, spaceId: string, file: LoopFileResult): Promise<ScheduleTask>;
  /** Record an explicit decision to keep this version blocked. */
  rejectLoopVersion(id: string): ScheduleTask;
  /** Visible (non-dismissed) persisted scan diagnostics. */
  loopErrors(projectId?: string): Array<{ path: string; error: string }>;
  /** Hide one diagnostic until its error text changes on a later scan. */
  dismissLoopError(projectId: string, path: string): boolean;
  /** Attach Space ownership to tasks created before their project resolved;
   *  returns how many moved into a Space document. */
  assignSpaces(): number;
  /** Arms the timer, resumes settlement of runs left `running` and sends
   *  the person's saved waiting messages once those runs end. After a
   *  stop(), it does so once the observers that stop released let go. */
  start(): void;
  /** Disarms the timer and detaches settlement observers (runs stay
   *  `running`). Until start(), nothing starts: the person's messages are
   *  saved, clock and event wakes wait, other wakes are refused. */
  stop(): void;
}

const HISTORY_LIMIT = 50;
/** Runs past the limit stay in the document while the archive cannot take
 *  them, up to this many. Past it the oldest are lost: with an archive that is
 *  damaged for good, the document would otherwise grow with every run. */
const HISTORY_CEILING = 200;
/** How long after a run settled without a report its session is still read
 *  for one, and how often. */
const LATE_REPORT_MS = 24 * 60 * 60_000;
const LATE_CHECK_MS = 60_000;
const UNTOLD_CHECK_MS = 2_000;
/** Work that goes on this long without a report is told as it stands. */
const UNTOLD_LIMIT_MS = 6 * 60 * 60_000;
/** Records from before schema 6 read once for a late report: each agent's newest. */
const LATE_BACKFILL_RUNS = 10;
/** Journal note bound; the full answer stays in the session. Room for a
 *  digest's ```ui cards block with its image and article URLs: a cut block
 *  is dropped whole and the page shows only "…". */
const SUMMARY_LIMIT = 8_000;
const DEFAULT_MAX_CONCURRENT_RUNS = 4;
const INPUT_LIMIT = AGENT_INPUT_LIMIT;
const WEBHOOK_PER_MINUTE = 120;
const WEBHOOK_TEXT_LIMIT = 4_000;
const DEFAULT_MISSED_GRACE_MS = 5 * 60_000;
const DEFAULT_ADMISSION_WAIT_MS = 30_000;
/** How long start() waits for the observers a stop() released; a run whose
 *  observer still holds on is skipped, as it was before this wait. */
const RELEASE_WAIT_MS = 10_000;
const FEEDBACK_NOTE_LIMIT = 500;

const targetModeOf = (t: Pick<ScheduleTask, "target" | "sessionId">): NonNullable<ScheduleTarget["mode"]> =>
  t.target?.mode ?? (t.sessionId ? "existing-session" : "new-session-per-run");

/** Whether a finished run reaches the person as a notification. Failures
 *  speak through the failure streak instead (see `pauseAfterFailures`). */
/** A run that did not finish and will not by itself: the person hears of it
 *  at once instead of finding it on the page the next day. A run someone
 *  stopped is their own doing; a wake nobody asked for by hand that merely
 *  was cut retries on its next wake and speaks through the failure streak. */
export function failureNeedsPerson(run: Pick<ScheduleRunRecord, "status" | "cause" | "stopped" | "trigger">): boolean {
  if (run.status !== "failed" || run.stopped) return false;
  return run.cause === "route" || run.cause === "approval" || run.trigger === "manual";
}

export function reportNotifies(
  policy: AgentNotifyPolicy | undefined,
  run: Pick<ScheduleRunRecord, "status" | "signal">,
): boolean {
  const effective = policy ?? "alerts";
  if (effective === "off" || run.status !== "ok") return false;
  return run.signal === "alert" || (effective === "updates" && run.signal === "update");
}

/** Whether a request is for this very change: however its path and value were
 *  written, its card shows the same. */
const asksFor = (change: SettingsAsk) => {
  const shown = ({ card: { area, list, item, rows } }: SettingsAsk): string => JSON.stringify([area, list, item, rows]);
  return (need: AgentNeed): boolean => !!need.change && shown(need.change) === shown(change);
};

const err = (message: string, code = "invalid-input"): Error =>
  Object.assign(new Error(message), { code });

/** One request for the next wake from untrusted text, never empty. */
function wakeNoteText(raw: unknown): string {
  const words = typeof raw === "string" ? raw.trim().slice(0, NEXT_WAKE_TEXT_LIMIT).trimEnd() : "";
  if (!words) throw err("say what to do at the next wake");
  return words;
}

/** Input → canonical cadence, accepting legacy kind/at/everyMinutes. */
function cadenceOf(input: ScheduleTaskInput, minCronMinutes: number): ScheduleCadence {
  if (input.cadence) {
    const c = input.cadence;
    if (c.kind === "at") {
      if (typeof c.at !== "number" || !Number.isFinite(c.at)) throw err("at (epoch ms) is required for one-shot tasks");
      return { kind: "at", at: c.at };
    }
    if (c.kind === "every") {
      if (typeof c.everyMinutes !== "number" || !Number.isFinite(c.everyMinutes) || c.everyMinutes < 1) {
        throw err("everyMinutes must be a finite number >= 1");
      }
      return { kind: "every", everyMinutes: c.everyMinutes };
    }
    if (c.kind === "cron") {
      const v = validateCron(c.expression ?? "", c.timeZone ?? "", { minIntervalMinutes: minCronMinutes });
      if (!v.ok) throw err(v.error!);
      return { kind: "cron", expression: c.expression.trim(), timeZone: c.timeZone };
    }
    throw err(`unknown cadence kind: ${String((c as { kind?: string }).kind)}`);
  }
  // legacy shape
  if (input.kind === "at") {
    if (typeof input.at !== "number" || !Number.isFinite(input.at)) throw err("at (epoch ms) is required for one-shot tasks");
    return { kind: "at", at: input.at };
  }
  if (input.kind === "every") {
    if (typeof input.everyMinutes !== "number" || !Number.isFinite(input.everyMinutes) || input.everyMinutes < 1) {
      throw err("everyMinutes must be a finite number >= 1");
    }
    return { kind: "every", everyMinutes: input.everyMinutes };
  }
  throw err(`unknown kind: ${String(input.kind)}`);
}

const AGENT_COLORS: readonly AgentColor[] = ["neutral", "blue", "green", "amber", "purple", "red"];

const limitOf = (value: unknown, name: string, integer: boolean): number | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    throw err(`${name} must be a positive ${integer ? "whole number" : "number"}`);
  }
  return value;
};

/** Validate and apply the agent fields present on `input` (absent = keep).
 *  Returns webhook URL tokens minted for new webhook wakes, by trigger id;
 *  only their SHA-256 is stored, so this is the one time they exist. */
function applyAgentFields(t: ScheduleTask, input: Partial<ScheduleTaskInput>): Record<string, string> {
  const issued: Record<string, string> = {};
  if (input.description !== undefined) {
    const description = input.description.trim().slice(0, 280);
    if (description) t.description = description;
    else delete t.description;
  }
  if (input.icon !== undefined) {
    const icon = input.icon.trim();
    if (icon && !/^[a-z0-9-]{1,32}$/.test(icon)) throw err("icon must be a short glyph id");
    if (icon) t.icon = icon;
    else delete t.icon;
  }
  if (input.color !== undefined) {
    if (!AGENT_COLORS.includes(input.color)) throw err(`color must be one of ${AGENT_COLORS.join(", ")}`);
    t.color = input.color;
  }
  if (input.manualOnly !== undefined) {
    if (input.manualOnly) t.manualOnly = true;
    else delete t.manualOnly;
  }
  if (input.rotateAt !== undefined) {
    if (typeof input.rotateAt !== "number" || !(input.rotateAt >= 0.2 && input.rotateAt <= 0.9)) {
      throw err("rotateAt must be between 0.2 and 0.9");
    }
    t.rotateAt = input.rotateAt;
  }
  if (input.budget !== undefined) {
    const budget: AgentBudget = {};
    const runs = limitOf(input.budget?.runsPerDay, "runsPerDay", true);
    const tokens = limitOf(input.budget?.tokensPerDay, "tokensPerDay", true);
    const cost = limitOf(input.budget?.costPerDay, "costPerDay", false);
    if (runs !== undefined) budget.runsPerDay = runs;
    if (tokens !== undefined) budget.tokensPerDay = tokens;
    if (cost !== undefined) budget.costPerDay = cost;
    if (Object.keys(budget).length) t.budget = budget;
    else delete t.budget;
    // New limits may lift (or not yet justify) a budget trip; the next tick decides.
  }
  if (input.eventTriggers !== undefined) {
    if (!Array.isArray(input.eventTriggers)) throw err("eventTriggers must be a list");
    if (input.eventTriggers.length > MAX_EVENT_TRIGGERS) throw err(`at most ${MAX_EVENT_TRIGGERS} event wakes`);
    const previous = new Map((t.eventTriggers ?? []).map((trigger) => [trigger.id, trigger]));
    const triggers = input.eventTriggers.map(validateTrigger).map((trigger) => {
      if (trigger.kind !== "webhook") return trigger;
      const kept = previous.get(trigger.id);
      if (kept?.kind === "webhook" && kept.tokenHash) return { ...trigger, tokenHash: kept.tokenHash };
      const token = randomBytes(32).toString("base64url");
      issued[trigger.id] = token;
      return { ...trigger, tokenHash: webhookTokenHash(token) };
    });
    if (new Set(triggers.map((trigger) => trigger.id)).size !== triggers.length) throw err("event wake ids must be unique");
    if (triggers.some((trigger) => trigger.kind === "agent" && trigger.agentId === t.id)) throw err("an agent cannot wake on its own runs");
    if (triggers.length) t.eventTriggers = triggers;
    else delete t.eventTriggers;
    // Pending events of removed triggers go with them.
    const kept = new Set(triggers.map((trigger) => trigger.id));
    for (const id of Object.keys(t.paceState ?? {})) if (!kept.has(id)) delete t.paceState![id];
  }
  if (input.whenFull !== undefined) {
    if (input.whenFull !== "new-session" && input.whenFull !== "compact") throw err("whenFull must be new-session or compact");
    if (input.whenFull === "compact") t.whenFull = "compact";
    else delete t.whenFull;
  }
  if (input.keepWarm !== undefined) {
    if (input.keepWarm !== "off" && input.keepWarm !== "auto") throw err("keepWarm must be off or auto");
    if (input.keepWarm === "auto") t.keepWarm = "auto";
    else delete t.keepWarm;
  }
  if (input.conversations !== undefined) {
    if (input.conversations !== "manual" && input.conversations !== "auto") throw err("conversations must be manual or auto");
    if (input.conversations === "auto") t.conversations = "auto";
    else delete t.conversations;
  }
  if (input.simpleComposer !== undefined) {
    if (typeof input.simpleComposer !== "boolean") throw err("simpleComposer must be true or false");
    if (input.simpleComposer) t.simpleComposer = true;
    else delete t.simpleComposer;
  }
  if (input.review !== undefined) {
    if (input.review !== "weekly" && input.review !== "off") throw err("review must be weekly or off");
    if (input.review === "off") t.review = "off";
    else delete t.review;
  }
  if (input.approvals !== undefined) {
    if (input.approvals === null) delete t.approvals;
    else {
      const minutes = Number(input.approvals.timeoutMinutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 24 * 60) throw err("timeoutMinutes must be 1 to 1440");
      if (!["wait", "reject", "stop"].includes(input.approvals.onTimeout)) throw err("onTimeout must be wait, reject or stop");
      t.approvals = { timeoutMinutes: minutes, onTimeout: input.approvals.onTimeout };
    }
  }
  if (input.pauseAfterFailures !== undefined) {
    const limit = limitOf(input.pauseAfterFailures, "pauseAfterFailures", true);
    if (limit !== undefined) t.pauseAfterFailures = limit;
    else delete t.pauseAfterFailures;
  }
  if (input.heartbeat !== undefined) {
    const beat = input.heartbeat === null ? undefined : validateHeartbeat(input.heartbeat);
    // A quiet streak belongs to the pace it was counted at.
    if (!beat || beat.random !== t.heartbeat?.random) delete t.quietBeats;
    if (beat) t.heartbeat = beat;
    else {
      delete t.heartbeat;
      delete t.beatNeed;
    }
  }
  if (input.notify !== undefined) {
    if (!["alerts", "updates", "off"].includes(input.notify)) throw err("notify must be alerts, updates or off");
    if (input.notify === "alerts") delete t.notify;
    else t.notify = input.notify;
  }
  if (input.fallbackModels !== undefined) {
    const backups = input.fallbackModels === null ? [] : validateFallbackModels(input.fallbackModels);
    if (backups.length) t.fallbackModels = backups;
    else delete t.fallbackModels;
  }
  if (input.beatModel !== undefined) {
    if (input.beatModel === null) delete t.beatModel;
    else t.beatModel = validateFallbackModels([input.beatModel], () => "the model for checks")[0]!;
  }
  // Without a heartbeat there is nothing to run on it.
  if (!t.heartbeat) delete t.beatModel;
  if (input.permissions !== undefined) {
    if (input.permissions === null) delete t.permissions;
    else if (!AGENT_PERMISSION_LEVELS.includes(input.permissions)) throw err("permissions must be ask, routine or all");
    else t.permissions = input.permissions;
  }
  return issued;
}

/** A heartbeat belongs to an agent with one ongoing conversation: its beats
 *  go on in it, or (light ones) report to it. */
function assertHeartbeatContext(t: Pick<ScheduleTask, "heartbeat" | "target" | "sessionId">): void {
  if (t.heartbeat && targetModeOf(t) !== "dedicated-session") {
    throw err("a heartbeat needs the agent's ongoing conversation: set its memory to rolling");
  }
}

/** Stored form of a webhook URL token. */
export const webhookTokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");

/** Mirror cadence back onto the legacy fields the existing UI/API read. */
function mirrorCadence(t: ScheduleTask): void {
  t.kind = t.cadence.kind;
  if (t.cadence.kind === "at") t.at = t.cadence.at;
  if (t.cadence.kind === "every") t.everyMinutes = t.cadence.everyMinutes;
}

/** Everything a file decides about execution. Legacy loops keep their
 *  original shape so existing trust receipts stay valid; agent files add
 *  every setting, so any change to them needs a new approval. */
const loopExecutableShape = (loop: NonNullable<LoopFileResult["loop"]>) => ({
  title: loop.title,
  cadence: { kind: "cron" as const, expression: loop.cron, timeZone: loop.timeZone },
  enabled: loop.enabled,
  agentProfile: loop.agentProfile ?? null,
  prompt: loop.prompt,
  ...(loop.file ? { file: loop.file } : {}),
});

/** Content-trust kind of a repository definition, by its directory. */
const sourceKindOf = (path: string): string =>
  path.replace(/\\/g, "/").includes("/.agents/agents/") ? "agents-agent" : "agents-loop";

/** Parse `provider/model#variant` from an agent file. */
function modelFromFile(model: string | undefined, harness: string | undefined): ScheduleExecutionModel | undefined {
  if (!model) return undefined;
  const [ref, variant] = model.split("#");
  const slash = ref!.indexOf("/");
  return {
    providerID: ref!.slice(0, slash),
    modelID: ref!.slice(slash + 1),
    ...(variant ? { variant } : {}),
    ...(harness ? { harnessId: harness } : {}),
  };
}

/** Make `t` exactly what an agent file says; absent settings fall back to defaults. */
function applyFileSpec(t: ScheduleTask, spec: AgentFileSpec): void {
  t.title = spec.name;
  t.prompt = spec.charter;
  if (spec.schedule) {
    t.cadence = { kind: "cron", expression: spec.schedule.cron, timeZone: spec.schedule.timeZone };
    delete t.manualOnly;
  } else {
    t.cadence ??= { kind: "every", everyMinutes: 60 };
    t.manualOnly = true;
  }
  const set = <K extends keyof ScheduleTask>(key: K, value: ScheduleTask[K] | undefined) => {
    if (value === undefined) delete t[key];
    else t[key] = value;
  };
  set("description", spec.description);
  set("icon", spec.icon);
  set("color", spec.color);
  t.target = { mode: spec.context === "rolling" ? "dedicated-session" : "new-session-per-run" };
  delete t.sessionId;
  set("rotateAt", spec.rotateAt);
  set("whenFull", spec.whenFull === "compact" ? "compact" : undefined);
  set("keepWarm", spec.keepWarm === "auto" ? "auto" : undefined);
  set("conversations", spec.conversations === "auto" ? "auto" : undefined);
  set("overlapPolicy", spec.overlap);
  set("catchUp", spec.catchUp);
  set("agentProfile", spec.agentProfile);
  set("model", modelFromFile(spec.model, spec.harness));
  set("harness", spec.harness ? { mode: "pinned", harnessId: spec.harness } : undefined);
  applyAgentFields(t, {
    budget: spec.budget ?? null,
    pauseAfterFailures: spec.pauseAfterFailures ?? null,
    approvals: spec.approvals ?? null,
    eventTriggers: spec.wakes ?? [],
    heartbeat: spec.heartbeat ?? null,
    notify: spec.notify ?? "alerts",
    fallbackModels: fallbacksFromFile(spec.fallbackModels),
    beatModel: fallbacksFromFile(spec.beatModel && [spec.beatModel])[0] ?? null,
  });
  // A repository file never decides how much its agent may do unasked.
  delete t.permissions;
}

/** An agent as an agent/v1 file. Throws when a setting cannot live in a
 *  repository file (a one-off time, a chosen local session, a webhook). */
export function agentSpecOf(t: ScheduleTask, id: string): AgentFileSpec {
  const mode = t.target?.mode ?? (t.sessionId ? "existing-session" : "new-session-per-run");
  if (mode === "existing-session") throw err("an agent that runs in one chosen session cannot be stored in a file", "unsupported");
  if (!t.manualOnly && t.cadence.kind !== "cron") throw err("only weekly or monthly schedules can be stored in a file", "unsupported");
  if (t.eventTriggers?.some((trigger) => trigger.kind === "webhook")) {
    throw err("webhook wakes have a secret URL and cannot be stored in a file; remove them first", "unsupported");
  }
  const model = t.model ? `${t.model.providerID}/${t.model.modelID}${t.model.variant ? `#${t.model.variant}` : ""}` : undefined;
  const harness = t.harness?.mode === "pinned" ? t.harness.harnessId : t.model?.harnessId;
  return {
    id,
    name: t.title?.trim() || id,
    ...(t.description ? { description: t.description } : {}),
    ...(t.icon ? { icon: t.icon } : {}),
    ...(t.color ? { color: t.color } : {}),
    ...(!t.manualOnly && t.cadence.kind === "cron" ? { schedule: { cron: t.cadence.expression, timeZone: t.cadence.timeZone } } : {}),
    enabled: t.enabled,
    context: mode === "dedicated-session" ? "rolling" : "fresh",
    ...(t.rotateAt !== undefined ? { rotateAt: t.rotateAt } : {}),
    ...(t.whenFull === "compact" ? { whenFull: "compact" as const } : {}),
    ...(t.keepWarm === "auto" ? { keepWarm: "auto" as const } : {}),
    ...(t.conversations === "auto" ? { conversations: "auto" as const } : {}),
    ...(t.overlapPolicy ? { overlap: t.overlapPolicy } : {}),
    ...(t.catchUp ? { catchUp: t.catchUp } : {}),
    ...(t.agentProfile ? { agentProfile: t.agentProfile } : {}),
    ...(model ? { model } : {}),
    ...(harness ? { harness } : {}),
    ...(t.fallbackModels?.length ? { fallbackModels: fallbacksToFile(t.fallbackModels) } : {}),
    ...(t.beatModel ? { beatModel: fallbacksToFile([t.beatModel])[0]! } : {}),
    ...(t.budget && Object.keys(t.budget).length ? { budget: t.budget } : {}),
    ...(t.pauseAfterFailures ? { pauseAfterFailures: t.pauseAfterFailures } : {}),
    ...(t.approvals ? { approvals: t.approvals } : {}),
    ...(t.eventTriggers?.length ? { wakes: t.eventTriggers } : {}),
    ...(t.heartbeat ? { heartbeat: t.heartbeat } : {}),
    ...(t.notify ? { notify: t.notify } : {}),
    charter: t.prompt,
  };
}

export function loopSemanticDigest(loop: NonNullable<LoopFileResult["loop"]>): string {
  return createHash("sha256").update(JSON.stringify(loopExecutableShape(loop))).digest("hex");
}

function applyLoopExecutable(task: ScheduleTask, loop: NonNullable<LoopFileResult["loop"]>): void {
  if (loop.file) {
    applyFileSpec(task, loop.file);
    mirrorCadence(task);
    return;
  }
  task.prompt = loop.prompt;
  task.cadence = { kind: "cron", expression: loop.cron, timeZone: loop.timeZone };
  task.title = loop.title;
  if (loop.agentProfile) task.agentProfile = loop.agentProfile;
  else delete task.agentProfile;
  mirrorCadence(task);
}

function changedLoopFields(
  task: ScheduleTask,
  loop: NonNullable<LoopFileResult["loop"]>,
  sourcePath: string,
): string[] {
  const fields: string[] = [];
  if (task.sourcePath && task.sourcePath !== sourcePath) fields.push("sourcePath");
  if (task.prompt !== loop.prompt) fields.push("prompt");
  if (task.title !== loop.title) fields.push("title");
  const scheduleDiffers = loop.cron
    ? task.cadence.kind !== "cron" || task.cadence.expression !== loop.cron || task.cadence.timeZone !== loop.timeZone
      || (loop.file !== undefined && task.manualOnly === true)
    : !task.manualOnly;
  if (scheduleDiffers) fields.push("schedule");
  if ((task.agentProfile ?? "") !== (loop.agentProfile ?? "")) fields.push("agentProfile");
  if (loop.file) {
    // Everything else the file decides, compared through one shape.
    const probe = structuredClone(task);
    try {
      applyFileSpec(probe, loop.file);
      // Name, body, schedule and profile are reported above; `enabled` is a local override.
      const strip = ({ name: _n, charter: _c, schedule: _s, agentProfile: _a, enabled: _e, ...rest }: AgentFileSpec) => rest;
      if (JSON.stringify(strip(agentSpecOf(probe, loop.id))) !== JSON.stringify(strip(agentSpecOf(task, loop.id)))) fields.push("settings");
    } catch {
      fields.push("settings");
    }
  }
  return fields;
}

function trustSubject(task: Pick<ScheduleTask, "projectId">, file: LoopFileResult, spaceId: string): ContentTrustSubject {
  if (!file.loop || !file.digest) throw err("loop version is not executable", "content-trust-changed");
  return {
    spaceId,
    projectId: task.projectId,
    sourceKind: sourceKindOf(file.path),
    sourceIdentity: file.path,
    contentDigest: file.digest,
    semanticDigest: loopSemanticDigest(file.loop),
  };
}

/** Final dispatch-time guard. Git status/diffs are deliberately irrelevant:
 * external edits, pulls, checkouts, merges and rebases all reduce to the bytes
 * currently on disk and therefore the content/semantic digests below. */
export function assertLoopExecutionTrusted(
  task: ScheduleTask,
  file: LoopFileResult | undefined,
  spaceId: string,
): void {
  if (task.source !== "loop-file") return;
  if (!file?.loop || !task.sourcePath || file.path !== task.sourcePath || file.digest !== task.sourceDigest) {
    throw err("Loop content changed since approval. Refresh and review the current version.", "content-trust-changed");
  }
  if (!contentTrustMatches(task.trustReceipt, trustSubject(task, file, spaceId))) {
    throw err("Loop content is not trusted for this exact version.", "content-trust-required");
  }
}

function observedPending(
  file: LoopFileResult,
  observedAt: number,
  changedFields: string[],
): PendingLoopVersion {
  return {
    sourceDigest: file.digest,
    semanticDigest: file.loop ? loopSemanticDigest(file.loop) : "",
    changedFields: changedFields.length ? changedFields : ["content"],
    observedAt,
  };
}

/** Next fire time. One-shots aim at their `at`; intervals run from the last
 *  run; cron next-run comes from the shared cron path (DST-deterministic). */
/** Identity of what a rolling session was started with. A different charter,
 *  model, harness or profile needs a new session: the old one carries stale
 *  instructions and a cache prefix that no longer matches. */
export function rollingKeyOf(task: Pick<ScheduleTask, "prompt" | "model" | "harness" | "agentProfile">): string {
  return createHash("sha256").update(JSON.stringify([
    task.prompt.trim(),
    task.model ?? null,
    task.harness?.mode === "pinned" ? task.harness.harnessId : null,
    task.agentProfile ?? null,
  ])).digest("hex").slice(0, 16);
}

export function computeNextRun(
  task: Pick<ScheduleTask, "cadence" | "enabled" | "lastRunAt" | "runs" | "manualOnly" | "tripped">,
  now: number,
): number | null {
  if (!task.enabled || task.manualOnly || task.tripped) return null;
  const c = task.cadence;
  if (c.kind === "at") return task.runs > 0 || !Number.isFinite(c.at) ? null : c.at;
  if (c.kind === "every") return (task.lastRunAt ?? now) + c.everyMinutes * 60_000;
  try {
    return nextRun(c.expression, c.timeZone, Math.max(task.lastRunAt ?? 0, now));
  } catch {
    return null; // invalid cron cannot fire; parseError surfaces the reason
  }
}

/** `task` as the heartbeat clock reads it: with its judged need, unless that
 *  was made of an earlier charter, checklist or duties. */
export const paceOf = <T extends Pick<ScheduleTask, "prompt" | "heartbeat" | "duties" | "beatNeed">>(task: T): T & Pick<BeatPace, "need"> => {
  const need = task.heartbeat?.random && task.beatNeed?.key === beatNeedKey(task) ? task.beatNeed : undefined;
  return { ...task, ...(need ? { need } : {}) };
};

/** One judgment of the same charter, checklist and duties in this time; sooner
 *  when nobody was there to give one (the use is off, no engine). */
const ASSESS_RETRY_MS = 24 * 60 * 60_000;
const ASSESS_ABSENT_RETRY_MS = 60 * 60_000;

/** Stop both clocks (paused, blocked or tripped). */
function disarm(t: ScheduleTask): void {
  t.nextRunAt = null;
  if (t.heartbeat) t.nextBeatAt = null;
}

/** The person's notebook text replaces the agent's copy. */
function writeNotebook(t: ScheduleTask, text: string, at: number): void {
  const next = text.replace(/\r\n/g, "\n").trim().slice(0, NOTEBOOK_LIMIT);
  if (next === (t.notebook ?? "")) return;
  if (next) t.notebook = next;
  else delete t.notebook;
  t.notebookRev = (t.notebookRev ?? 0) + 1;
  t.notebookUpdatedAt = at;
  t.notebookEditedBy = "user";
}

function writeDuties(t: ScheduleTask, duties: AgentDuty[]): void {
  if (duties.length) t.duties = duties;
  else delete t.duties;
}

export function createScheduleService(opts: ScheduleServiceOptions): ScheduleService {
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  /** Re-arm both clocks after a change of settings or state. */
  const rearm = (t: ScheduleTask, at: number): void => {
    t.nextRunAt = computeNextRun(t, at);
    if (t.heartbeat) t.nextBeatAt = computeNextBeat(paceOf(t), at, random);
    else delete t.nextBeatAt;
  };
  /** What paces a random heartbeat changed: draw its next beat again. This
   *  stretches the gap, starts a rest or ends one; a fixed beat stays put. */
  const repace = (t: ScheduleTask): void => {
    if (t.heartbeat?.random) t.nextBeatAt = computeNextBeat(paceOf(t), now(), random);
  };
  /** What a random heartbeat looks after changed (duties, requests for the
   *  next wake): its rest starts or ends. A beat already drawn stays put. */
  const rerest = (t: ScheduleTask): void => {
    if (!t.heartbeat?.random || !t.enabled || t.tripped) return;
    if ((typeof t.nextBeatAt !== "number") !== beatsRest(paceOf(t))) repace(t);
  };
  /** When each need may be asked for again, by agent and `beatNeedKey`. */
  const assessAfter = new Map<string, number>();
  const assessing = new Set<string>();
  /** Have what this agent looks after judged, unless it was: in the
   *  background, one at a time per agent. The beat that asks never waits for
   *  the answer, and without one the default pace holds. */
  const assessSoon = (t: ScheduleTask): void => {
    if (!opts.assessNeed || !t.heartbeat?.random || assessing.has(t.id)) return;
    const key = beatNeedKey(t);
    if (t.beatNeed?.key === key) return;
    const at = now();
    for (const [mark, after] of assessAfter) if (at >= after) assessAfter.delete(mark);
    const mark = `${t.id}\0${key}`;
    if (assessAfter.has(mark)) return;
    assessAfter.set(mark, at + ASSESS_RETRY_MS);
    assessing.add(t.id);
    const assess = opts.assessNeed;
    void (async () => {
      try {
        const need = await assess(structuredClone(t));
        if (!need) assessAfter.set(mark, now() + ASSESS_ABSENT_RETRY_MS);
        // Switched off meanwhile: its first beat after that asks again.
        else if (!t.enabled) assessAfter.delete(mark);
        if (!need || !t.enabled || paused() || !tasks.includes(t) || !t.heartbeat?.random || beatNeedKey(t) !== key) return;
        t.beatNeed = { key, watches: need.watches, urgency: need.urgency };
        repace(t);
        save();
      } catch { /* the default pace holds */ } finally {
        assessing.delete(t.id);
      }
    })();
  };
  /** The agent is active again: its quiet streak ends. */
  const endQuiet = (t: ScheduleTask): void => {
    if (t.quietBeats === undefined) return;
    delete t.quietBeats;
    repace(t);
  };
  /** Count a settled run whose signal is final. A quiet beat adds to the
   *  streak and any news or failure ends it; other quiet runs leave it. */
  const countQuiet = (t: ScheduleTask, rec: ScheduleRunRecord): void => {
    if (rec.status !== "ok" || rec.signal !== "quiet") endQuiet(t);
    else if (rec.trigger === "heartbeat" && !rec.steered && t.heartbeat) {
      t.quietBeats = (t.quietBeats ?? 0) + 1;
      repace(t);
    }
  };
  const tickMs = opts.tickMs ?? 15_000;
  const minCronMinutes = opts.minCronIntervalMinutes ?? 1;
  const missedGraceMs = opts.missedGraceMs ?? DEFAULT_MISSED_GRACE_MS;
  const maxConcurrent = opts.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
  const startRetryDelays = opts.startRetryDelaysMs ?? DEFAULT_START_RETRY_DELAYS_MS;
  const unsentRetryDelays = opts.unsentRetryDelaysMs ?? DEFAULT_UNSENT_RETRY_DELAYS_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  const legacy = load(opts.file);
  let tasks: ScheduleTask[] = [];
  // projectId -> persisted scan diagnostics (survive refresh + restart)
  const loopErrorsByProject: Record<string, ScheduleLoopError[]> = {};
  // Spaces that own a document; each one is rewritten on save so removing a
  // Space's last task empties its file instead of leaving it stale.
  const knownSpaces = new Set<string>();
  // A document from before the current schema changed on load: save it once.
  let schemaMoved = legacy.migrated;
  {
    // A Space document wins over the legacy copy of the same task: a crash
    // between writing the Space file and rewriting the legacy file leaves both.
    const byId = new Map<string, ScheduleTask>();
    for (const spaceId of opts.spaceFile ? opts.spaceIds ?? [] : []) {
      const doc = load(opts.spaceFile!(spaceId));
      if (doc.migrated) schemaMoved = true;
      knownSpaces.add(spaceId);
      // The document's location, not a field inside it, decides ownership.
      for (const t of doc.tasks) byId.set(t.id, { ...t, spaceId });
      Object.assign(loopErrorsByProject, doc.loopErrors);
    }
    for (const t of legacy.tasks) if (!byId.has(t.id)) byId.set(t.id, t);
    for (const [projectId, errors] of Object.entries(legacy.loopErrors)) {
      loopErrorsByProject[projectId] ??= errors;
    }
    tasks = [...byId.values()];
  }
  // task id -> in-flight run (admission through settlement); overlap policy consults it
  const running = new Map<string, Promise<void>>();
  // task id -> the one successor waiting under the "queue" policy. The
  // person's later messages join it instead of being dropped; once it carries
  // their words it is saved in the task (`queuedStart`).
  const queuedNext = new Map<string, WaitingStart>();
  // task id -> the person's message being queued or started; one at a time
  // per agent, so each sees where the one before it went.
  const queueLocks = new Map<string, Promise<void>>();
  // Bumped by stop(): a wait set up before it never starts its run.
  let generation = 0;
  // `stopped` from stop() until start(); `starting` while start() waits for
  // the observers a stop released. Meanwhile nothing starts and the person's
  // messages are saved to wait. `idle`: never started (tests drive tick()).
  let phase: "idle" | "starting" | "running" | "stopped" = "idle";
  const paused = (): boolean => phase === "stopped" || phase === "starting";
  // run id -> cancels its admission
  const admitting = new Map<string, AbortController>();
  // run id -> its admission, until it is accepted or refused
  const admissions = new Map<string, Promise<unknown>>();
  // run id -> the observe() in progress for it, with the signal it follows
  // (aborted: a stop released it and it is letting go of the run).
  const watching = new Map<string, { signal: AbortSignal; watched: Promise<void> }>();
  const admissionWaitMs = opts.admissionWaitMs ?? DEFAULT_ADMISSION_WAIT_MS;
  // run ids whose admission or settlement is in progress in this process
  const inFlight = new Set<string>();
  let observers = new AbortController();

  // ---- runs the document no longer holds -------------------------------------
  const ownArchives = new Map<string, RunArchive>();
  const archiveOf = (task: Pick<ScheduleTask, "spaceId">): RunArchive => {
    const file = archiveFileFor(opts.spaceFile && task.spaceId ? opts.spaceFile(task.spaceId) : opts.file);
    if (opts.archiveFor) return opts.archiveFor(file);
    let archive = ownArchives.get(file);
    if (!archive) ownArchives.set(file, archive = new RunArchive(file));
    return archive;
  };

  // One-time migration. Pre-content-trust managed tasks are never grandfathered
  // into execution merely because their old path/digest record exists.
  let migrated = schemaMoved;
  for (const t of tasks) {
    // A waiting start is kept only whole; stray messages without one (older
    // files) are dropped.
    const waiting = restoreQueuedStart(t.queuedStart);
    if (waiting) {
      t.queuedStart = waiting;
      t.queued = restoreQueued(t.queued);
      if (t.queuedHeld !== true) delete t.queuedHeld;
    } else {
      delete t.queuedStart;
      delete t.queued;
      delete t.queuedHeld;
    }
    if (!t.cadence) {
      t.cadence = t.kind === "at"
        ? { kind: "at", at: t.at ?? 0 }
        : { kind: "every", everyMinutes: t.everyMinutes ?? 1 };
      migrated = true;
    }
    if (t.source === "loop-file" && !t.trustReceipt) {
      t.trustState = "untrusted";
      t.enabled = false;
      disarm(t);
      migrated = true;
    }
  }

  const writeDoc = (file: string, doc: Record<string, unknown>): void => {
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteSync(file, JSON.stringify({ v: SCHEMA_VERSION, ...doc }, null, 2));
  };

  // Live activity changes on every streamed chunk; the file follows it at
  // most about once a second (any other save writes it too).
  const ACTIVITY_SAVE_MS = 1_000;
  let activityTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSaveAt = 0;

  const save = (): void => {
    if (activityTimer) clearTimeout(activityTimer);
    activityTimer = null;
    lastSaveAt = Date.now();
    if (!opts.spaceFile) {
      writeDoc(opts.file, { tasks, loopErrors: loopErrorsByProject });
      return;
    }
    const groups = new Map<string | undefined, { tasks: ScheduleTask[]; loopErrors: Record<string, ScheduleLoopError[]> }>();
    const group = (spaceId: string | undefined) => {
      let g = groups.get(spaceId);
      if (!g) groups.set(spaceId, g = { tasks: [], loopErrors: {} });
      return g;
    };
    for (const spaceId of knownSpaces) group(spaceId);
    for (const t of tasks) group(t.spaceId).tasks.push(t);
    for (const [projectId, errors] of Object.entries(loopErrorsByProject)) {
      const spaceId = tasks.find((t) => t.projectId === projectId && t.spaceId)?.spaceId
        ?? opts.spaceOf?.(projectId);
      group(spaceId).loopErrors[projectId] = errors;
    }
    // Space documents first: the legacy file only drops a task after its
    // Space copy is durable.
    for (const [spaceId, doc] of groups) {
      if (spaceId === undefined) continue;
      knownSpaces.add(spaceId);
      writeDoc(opts.spaceFile(spaceId), { spaceId, ...doc });
    }
    const rest = groups.get(undefined);
    if (rest?.tasks.length || Object.keys(rest?.loopErrors ?? {}).length || existsSync(opts.file)) {
      writeDoc(opts.file, rest ?? { tasks: [], loopErrors: {} });
    }
  };

  const saveActivitySoon = (): void => {
    if (activityTimer) return;
    activityTimer = setTimeout(() => {
      activityTimer = null;
      try { save(); } catch (error) { console.error("[agents] saving run activity failed", error); }
    }, Math.max(0, lastSaveAt + ACTIVITY_SAVE_MS - Date.now()));
    activityTimer.unref?.();
  };

  const assignSpaces = (): number => {
    let moved = 0;
    for (const t of tasks) {
      if (t.spaceId) continue;
      const spaceId = opts.spaceOf?.(t.projectId);
      if (!spaceId) continue;
      t.spaceId = spaceId;
      moved += 1;
    }
    if (moved && opts.spaceFile && existsSync(opts.file)) {
      // Keep the pre-split shared document once, byte for byte.
      const backup = `${opts.file}.pre-space-split`;
      if (!existsSync(backup)) copyFileSync(opts.file, backup);
    }
    return moved;
  };
  if (assignSpaces() > 0) migrated = true;
  if (migrated) save();

  const mustGet = (id: string): ScheduleTask => {
    const t = tasks.find((x) => x.id === id);
    if (!t) throw err("task not found", "not-found");
    return t;
  };

  /** Something may still come of this run, it still asks for the person, or the
   *  agent has not heard what they said of it: it stays in the document however
   *  many newer ones there are. */
  const unsettled = (run: ScheduleRunRecord): boolean =>
    run.status === "running" || run.lateReport !== undefined || run.remembering !== undefined || pendingFeedback([run]).length > 0 || openNeeds([run], now(), 1).length > 0;

  /** A run of any age, to change it: an archived one comes back into the
   *  document, where the agent and the page read what is still to be done. */
  const runToChange = (t: ScheduleTask, runId: string): ScheduleRunRecord | undefined => {
    const known = t.history?.find((run) => run.runId === runId);
    if (known) return known;
    const run = archiveOf(t).get(t.id, runId);
    if (run) t.history = [...(t.history ?? []), run].sort((a, b) => b.startedAt - a.startedAt);
    return run;
  };

  const pushHistory = (t: ScheduleTask, rec: ScheduleRunRecord): void => {
    const next = [rec, ...(t.history ?? [])];
    let kept = 0;
    // In the archive before the document without them is saved; one it could
    // not take stays here and is offered again with the next run. After one
    // refusal the rest are not offered now: each may wait for the same lock.
    let taking = true;
    t.history = next.filter((run, index) => {
      if (index < HISTORY_LIMIT || (unsettled(run) && (kept += 1) <= HISTORY_LIMIT)) return true;
      taking = taking && archiveOf(t).put(t.id, run);
      return !taking && index < HISTORY_CEILING;
    });
  };

  /** Notes from a run's report go into the notebook. A rolling session that
   *  wrote them already knows them, so it is not sent the notebook again. */
  const remember = (task: ScheduleTask, rec: ScheduleRunRecord, notes: string[]): void => {
    if (!notes.length) return;
    const { notebook, added } = appendToNotebook(task.notebook, notes);
    if (!added.length) return;
    const before = task.notebookRev ?? 0;
    const seen = task.notebookSentRev === before && rec.sessionId !== undefined && rec.sessionId === task.lastSessionId;
    task.notebook = notebook;
    task.notebookRev = before + 1;
    task.notebookUpdatedAt = now();
    task.notebookEditedBy = "agent";
    if (seen) task.notebookSentRev = task.notebookRev;
    rec.remembered = added;
  };

  /** Runs whose notes are being kept now. */
  const keeping = new Set<ScheduleRunRecord>();
  /** Take a finished run's notes into the agent's memory, or into the notebook
   *  when there is no memory to take them. Not one the person made it forget:
   *  that stays out of both. */
  const keepNotes = async (task: ScheduleTask, rec: ScheduleRunRecord): Promise<void> => {
    if (!rec.remembering || keeping.has(rec)) return;
    keeping.add(rec);
    try {
      while (rec.remembering) {
        const notes: string[] = rec.remembering;
        const result = await opts.memory?.save(task, notes.map((note) => ({
          key: `remember:${task.id}:${rec.runId}`, title: note, body: note, tags: [], lifecycle: "active" as const,
          // The session of a light check may go: a note must not lead there.
          ...(rec.sessionId && !(rec.light && (rec.signal === "quiet" || rec.lateReport)) ? { sessionId: rec.sessionId } : {}),
        }))).catch(() => undefined);
        // A stopped service takes them up again at its next start.
        if (paused() || !tasks.includes(task)) return;
        // A late report brought other notes meanwhile.
        if (rec.remembering !== notes) continue;
        delete rec.remembering;
        const elsewhere = result ? notes.filter((_, index) => result.failed.includes(index)) : notes;
        const kept = result ? notes.filter((_, index) => !result.failed.includes(index) && !result.refused.includes(index)) : [];
        const before = rec.remembered ?? [];
        delete rec.remembered;
        remember(task, rec, elsewhere);
        const all = [...new Set([...before, ...kept, ...(rec.remembered ?? [])])];
        if (all.length) rec.remembered = all;
        save();
      }
    } finally {
      keeping.delete(rec);
    }
  };

  /** `Next wake:` lines of a conversation with the person: only a run that
   *  carries the person's words relays what they asked for later (a
   *  scheduled run's lines are ignored). A report read again replaces what
   *  the same run set aside before. */
  const setAside = (task: ScheduleTask, rec: ScheduleRunRecord, lines: string[]): void => {
    if (!withPerson(rec)) return;
    const others = (task.nextWake ?? []).filter((note) => note.runId !== rec.runId);
    const added: AgentWakeNote[] = [];
    for (const text of lines) {
      if (others.length + added.length >= NEXT_WAKE_LIMIT) break;
      if ([...others, ...added].some((note) => sameNeed(note.text, text))) continue;
      added.push({ id: randomUUID(), text, at: now(), by: "agent", runId: rec.runId });
    }
    const next = [...others, ...added];
    if (next.length) task.nextWake = next;
    else delete task.nextWake;
    rerest(task);
    if (added.length) rec.setAside = added.map((note) => note.text);
    else delete rec.setAside;
  };

  /** `Look after:` and `Let go:` lines, under the same rule: only a
   *  conversation with the person changes what the agent always looks after. */
  const relay = (task: ScheduleTask, rec: ScheduleRunRecord, said: { lookAfter: string[]; letGo: string[] }): void => {
    if (!withPerson(rec)) return;
    writeDuties(task, relayDuties(task.duties ?? [], said, { runId: rec.runId, at: now(), newId: randomUUID }));
    rerest(task);
  };

  const earlierThan = (task: ScheduleTask, rec: ScheduleRunRecord): ScheduleRunRecord[] =>
    (task.history ?? []).filter((run) => run !== rec);
  const readReport = (task: ScheduleTask, rec: ScheduleRunRecord, text: string): AgentReport =>
    parseAgentReport(text, { requests: earlierThan(task, rec).flatMap((run) => (run.needs ?? []).map((need) => need.text)) });

  /** The agent's word on its earlier requests, wherever they were asked: no
   *  longer waiting (`resolved`), or after all still so. What the person
   *  settled stands. */
  const settleNeeds = (task: ScheduleTask, rec: ScheduleRunRecord, said: Pick<AgentReport, "resolved"> & Partial<Pick<AgentReport, "unresolved" | "needs">>): void => {
    // Closed since then, it was closed for this very report before that came.
    const from = rec.untold ?? rec.startedAt;
    for (const need of earlierThan(task, rec).flatMap((run) => run.needs ?? [])) {
      if (need.done?.by === "user") continue;
      const named = ({ text }: { text: string }): boolean => sameNeed(text, need.text);
      const fresh = !need.done || need.done.at >= from;
      const closed = said.resolved.find(named);
      // Asked again in the same breath, it waits after all.
      if (said.unresolved?.some((text) => named({ text })) || (fresh && said.needs?.some(named))) delete need.done;
      else if (closed && fresh) {
        const note = closed.note ?? need.done?.note;
        need.done = { at: now(), by: "agent", ...(note ? { note } : {}) };
      }
    }
  };

  /** A run's final message, as its record keeps it. The report line, notes
   *  and listed artifacts are protocol, not prose: they are kept apart. */
  const applyReport = (task: ScheduleTask, rec: ScheduleRunRecord, text: string, ok: boolean): void => {
    const report = readReport(task, rec, text);
    if (report.body) rec.summary = clipReport(report.body, SUMMARY_LIMIT);
    else delete rec.summary;
    // The report owns what the agent listed; what Polyth found in the run
    // (an earlier settlement, before a late report) stays behind it.
    const found = (rec.artifacts ?? []).filter((artifact) => artifact.source === "auto");
    const artifacts = mergeArtifacts(report.artifacts, found);
    if (artifacts.length) rec.artifacts = artifacts;
    else delete rec.artifacts;
    const signal = report.signal ?? (ok ? "update" : undefined);
    // What it asked to change while it ran stays before what the report asks,
    // and is never filed silently.
    const changes = (rec.needs ?? []).filter((need) => need.change);
    if (signal) rec.signal = signal === "quiet" && changes.some((need) => !need.done) ? "update" : signal;
    else delete rec.signal;
    const headline = report.headline ?? (signal && signal !== "quiet" ? headlineFrom(report.body) : undefined);
    if (headline) rec.headline = headline;
    else delete rec.headline;
    const needs = [...changes, ...report.needs];
    if (needs.length) rec.needs = needs;
    else delete rec.needs;
    // Asking the person again for what already waits, with the same figures,
    // is not news: filed quietly, so it neither lights up nor notifies.
    const repeated = ok && !rec.input ? repeatedReport(rec, earlierThan(task, rec), now()) : undefined;
    if (repeated) {
      rec.repeat = repeated;
      rec.signal = "quiet";
    } else delete rec.repeat;
    if (ok) {
      if (report.remember.length && opts.memory?.serves(task)) rec.remembering = report.remember;
      else remember(task, rec, report.remember);
      setAside(task, rec, report.nextWake);
      relay(task, rec, report);
      settleNeeds(task, rec, report);
    }
  };

  /** `task` owns canonical history/clock state; `executableTask` may be an
   * exact one-shot repository snapshot which must never replace canonical
   * approved prompt/cadence fields. */
  const finish = (task: ScheduleTask, rec: ScheduleRunRecord, result: ScheduleRunSettlement): void => {
    rec.status = result.status;
    rec.finishedAt = now();
    if (result.error) rec.error = result.error;
    else delete rec.error;
    if (result.summary !== undefined) {
      const asked = result.status === "ok" ? answerable(task.history, rec.runId) : [];
      const unsaid = unsaidOf(asked, result.summary);
      applyReport(task, rec, result.summary, result.status === "ok");
      // The person wrote after these and the agent went on without a word on
      // whether that settled them. Where nobody could tell, what it asked last
      // counts as answered; nobody's yes or no is assumed.
      settleNeeds(task, rec, {
        resolved: unsaid.filter((need) => result.settled?.includes(need.text) ?? (need.kind === "question" && need.runId === asked[0]!.runId)),
      });
    } else if (result.status === "ok") {
      rec.signal = "update";
    }
    // Ended without a Report line: background work may still wake the agent
    // to write it (a wait longer than the run's), so its session is read again.
    if (result.status === "ok" && opts.runner.lateReport && rec.sessionId && rec.markerSeq !== undefined
      && !parseAgentReport(result.summary).signal) {
      rec.lateReport = "watch";
    } else delete rec.lateReport;
    // The work it was woken to go on with had not been told either.
    const owed = rec.untold !== undefined;
    // What it asks of the person does not wait for the end of its work.
    if (rec.lateReport && opts.runner.goesOn && !rec.needs?.length) rec.untold ??= rec.finishedAt;
    else delete rec.untold;
    if (result.tokens) rec.tokens = result.tokens;
    if (result.cost !== undefined) rec.cost = result.cost;
    if (result.backup) rec.backup = result.backup;
    if (result.timeline?.length) rec.timeline = result.timeline;
    if (result.artifacts?.length) {
      // Agent-listed first, then what the turn wrote, then the links it gave.
      const artifacts = mergeArtifacts(rec.artifacts ?? [], result.artifacts);
      if (artifacts.length) rec.artifacts = artifacts;
    }
    if (result.stopped) rec.stopped = true;
    if (result.resumed) rec.resumed = result.resumed;
    if (result.steered) rec.steered = true;
    if (result.status === "failed") rec.cause = rec.stopped ? "person" : result.cause ?? "error";
    else delete rec.cause;
    // The newest step only means something while the run works; the count stays.
    delete rec.activity;
    delete rec.background;
    delete rec.recovering;
    // The next run is not told of a light check that did not finish, so what
    // the person asked of it waits for the next wake again.
    if (rec.light && result.status !== "ok" && rec.carried) {
      const back = new Set(rec.carried.map((note) => note.id));
      task.nextWake = [...rec.carried, ...(task.nextWake ?? []).filter((note) => !back.has(note.id))];
      delete rec.carried;
      rerest(task);
    }
    if (result.status === "ok") delete task.lastError;
    else task.lastError = rec.error ?? "The run's result could not be confirmed.";
    let tripped = false;
    if (result.status === "failed" && !task.tripped && failureStreakReached(task.history, task.pauseAfterFailures)) {
      task.tripped = {
        reason: "failures",
        message: `Stopped after ${task.pauseAfterFailures} failed runs in a row.`,
        at: now(),
      };
      disarm(task);
      tripped = true;
    }
    // The person wrote into the run themselves, whatever it then reported.
    if (rec.steered) endQuiet(task);
    // A beat whose report may still come is counted once it is known.
    if (rec.trigger !== "heartbeat" || !rec.lateReport) countQuiet(task, rec);
    delete rec.waiting;
    inFlight.delete(rec.runId);
    save();
    void keepNotes(task, rec);
    settledLight(task, rec);
    if (rec.untold !== undefined) {
      setTimeout(() => { void tellOnceDone(task, rec); }, opts.untoldCheckMs ?? UNTOLD_CHECK_MS).unref?.();
      return;
    }
    // Who hears of every report hears that work they were not told of broke down.
    const failed = failureNeedsPerson(rec) || (owed && rec.status !== "ok" && !rec.stopped && task.notify === "updates");
    tell(task, rec, tripped ? "tripped" : failed ? "failed" : "report");
  };

  /** What came of a run reaches the agents that wait for it, and the person
   *  as their notify policy asks. */
  const tell = (task: ScheduleTask, rec: ScheduleRunRecord, reason: "report" | "tripped" | "failed" = "report"): void => {
    // A quiet run reported that nothing happened: it wakes nobody.
    if ((rec.status === "ok" || rec.status === "failed") && rec.signal !== "quiet") publishRun(task, rec);
    try {
      if (reason === "report" ? reportNotifies(task.notify, rec) : (task.notify ?? "alerts") !== "off") opts.notify?.(task, rec, reason);
    } catch { /* delivery never changes the run's record */ }
  };

  /** Tell of a run that ended without a report as soon as nothing goes on
   *  with its work: until then its words are only a step on the way. */
  const tellOnceDone = async (task: ScheduleTask, rec: ScheduleRunRecord): Promise<void> => {
    const over = (): boolean => rec.untold === undefined || paused() || !tasks.includes(task);
    if (over()) return;
    if (now() - rec.untold! < UNTOLD_LIMIT_MS && await opts.runner.goesOn!(task, { ...rec }).catch(() => false)) return;
    // The wake may have begun its own run while this was asked.
    if (over()) return;
    delete rec.untold;
    save();
    tell(task, rec);
  };

  /** Tell the host of a light check whose report is final. */
  const settledLight = (task: ScheduleTask, rec: ScheduleRunRecord): void => {
    if (!rec.light || !rec.sessionId || rec.lateReport) return;
    const { sessionId } = rec;
    void opts.lightSettled?.(task, rec).then((gone) => {
      if (!gone || rec.sessionId !== sessionId) return;
      // The run stays in the history; nothing may lead to a conversation that is not there.
      delete rec.sessionId;
      save();
    }).catch(() => { /* its session stays where it is */ });
  };

  let lateChecking = false;
  let lateCheckedAt = Number.NEGATIVE_INFINITY;
  /** Runs that settled without a report: their sessions are read again for
   *  the report their background work woke the agent to write after the run
   *  stopped waiting. One pass at a time; a record drops out once its
   *  session says, or after LATE_REPORT_MS. */
  const checkLateReports = async (): Promise<void> => {
    const reader = opts.runner.lateReport;
    if (!reader || lateChecking) return;
    lateChecking = true;
    lateCheckedAt = now();
    try {
      for (const task of [...tasks]) {
        for (const rec of [...(task.history ?? [])]) {
          if (!rec.lateReport) continue;
          if (rec.status !== "ok" || !rec.sessionId || rec.markerSeq === undefined) {
            delete rec.lateReport;
            save();
            continue;
          }
          let scan: LateReportScan;
          try {
            scan = await reader(task, { ...rec });
          } catch {
            continue;
          }
          if (paused()) return;
          // The record may have moved on while its session was read.
          const kind = rec.lateReport;
          if (!kind || rec.status !== "ok" || !tasks.includes(task)) continue;
          const expired = now() - (rec.finishedAt ?? rec.startedAt) >= LATE_REPORT_MS;
          if (!scan.report && !scan.closed && !expired) {
            await tellOnceDone(task, rec);
            continue;
          }
          delete rec.lateReport;
          // Whoever took its session over tells the rest.
          const untold = rec.untold !== undefined;
          delete rec.untold;
          const late = scan.report;
          const adopted = !!late && (untold || clipReport(readReport(task, rec, late.text).body, SUMMARY_LIMIT) !== (rec.summary ?? ""));
          if (adopted) {
            applyReport(task, rec, late.text, true);
            // What was told before it was not this report.
            delete rec.toldRolling;
            if (late.tokens) rec.tokens = late.tokens;
            if (late.cost !== undefined) rec.cost = late.cost;
          }
          if (kind === "watch" && rec.trigger === "heartbeat") countQuiet(task, rec);
          save();
          void keepNotes(task, rec);
          settledLight(task, rec);
          // The person hears of the real report as of any other; an old
          // record put right once is not news.
          if (untold && (late || !scan.closed)) tell(task, rec);
          else if (adopted && kind === "watch") {
            try {
              if (reportNotifies(task.notify, rec)) opts.notify?.(task, rec, "report");
            } catch { /* delivery never changes the run's record */ }
          }
        }
      }
    } finally {
      lateChecking = false;
    }
  };

  /** Follow an admitted run to its real end. A stop() detaches the observer
   * without touching the record, so the next start() resumes it. */
  const observe = (task: ScheduleTask, rec: ScheduleRunRecord, carriedOver = false): Promise<void> => {
    const follower = { signal: observers.signal, watched: follow(task, rec, carriedOver) };
    watching.set(rec.runId, follower);
    const done = (): void => {
      if (watching.get(rec.runId) === follower) watching.delete(rec.runId);
    };
    follower.watched.then(done, done);
    return follower.watched;
  };

  const follow = async (task: ScheduleTask, rec: ScheduleRunRecord, carriedOver: boolean): Promise<void> => {
    const signal = observers.signal;
    inFlight.add(rec.runId);
    try {
      const result = await opts.runner.settle!(task, { ...rec }, signal, (waiting) => {
        if (signal.aborted || rec.status !== "running") return;
        if (JSON.stringify(waiting) === JSON.stringify(rec.waiting ?? [])) return;
        if (waiting.length) rec.waiting = waiting;
        else delete rec.waiting;
        save();
      }, (activity, steps) => {
        if (signal.aborted || rec.status !== "running") return;
        rec.activity = activity;
        if (steps > 0) rec.steps = steps;
        saveActivitySoon();
      }, (wait) => {
        if (signal.aborted || rec.status !== "running") return;
        if (JSON.stringify(wait ?? null) === JSON.stringify(rec.background ?? null)) return;
        if (wait) rec.background = wait;
        else delete rec.background;
        save();
      }, () => rec.stopped === true, {
        carriedOver,
        onRecovery: (since) => {
          if (signal.aborted || rec.status !== "running") return;
          if ((rec.recovering ?? null) === since) return;
          if (since === null) delete rec.recovering;
          else rec.recovering = since;
          save();
        },
      }, (letters) => {
        if (signal.aborted || rec.status !== "running") return;
        if (JSON.stringify(letters) === JSON.stringify(rec.letters ?? [])) return;
        rec.letters = letters;
        save();
      });
      if (signal.aborted) {
        inFlight.delete(rec.runId);
        return;
      }
      // Read first: a light check that settled may name no session any more.
      const { sessionId, markerSeq = 1 } = rec;
      finish(task, rec, result);
      const { throughSeq } = result;
      if (sessionId && throughSeq !== undefined) {
        covered.set(sessionId, Math.max(throughSeq, covered.get(sessionId) ?? 0));
        // What was written meanwhile may have begun its own turn already.
        void followOutside(sessionId, { from: throughSeq }, markerSeq - 1).catch(() => {});
      }
    } catch (e) {
      if (signal.aborted) {
        inFlight.delete(rec.runId);
        return;
      }
      const message = e instanceof Error ? e.message : String(e);
      finish(task, rec, { status: "unknown", error: `Could not confirm the run's result: ${message}` });
    }
  };

  /** Session id -> how far its settled runs read it, in this process. */
  const covered = new Map<string, number>();
  const runsIn = (task: ScheduleTask, sessionId: string): ScheduleRunRecord[] =>
    (task.history ?? []).filter((run) => run.sessionId === sessionId);
  /** An agent's document holds only its newest runs, yet its older
   *  conversations stay its own: the newest run of one in the archive. Not of
   *  a chat the task only posts into. */
  const archivedIn = (task: ScheduleTask, sessionId: string): ScheduleRunRecord | undefined =>
    targetModeOf(task) === "existing-session" ? undefined : archiveOf(task).newestIn(task.id, sessionId);

  /** The turn `query` names in an agent's own session becomes a run of the
   *  agent when none started it, so the page shows it at work, what it asks
   *  and what came of it. The turn itself is left alone. */
  const followOutside = async (sessionId: string, query: OutsideTurnQuery, afterSeq?: number): Promise<void> => {
    const read = opts.runner.outsideTurn;
    if (!read || !opts.runner.settle || paused()) return;
    // A chosen session is the person's chat; the task only posts into it.
    const task = tasks.find((one) => targetModeOf(one) !== "existing-session"
      && (one.lastSessionId === sessionId || runsIn(one, sessionId).length > 0))
      ?? tasks.find((one) => archivedIn(one, sessionId));
    if (!task) return;
    // A run on its way in has yet to say which session it is in.
    await Promise.allSettled((task.history ?? []).flatMap(({ runId }) => admissions.get(runId) ?? []));
    // A run at work there follows its session itself, and looks again when it ends.
    const taken = (): boolean => paused() || !tasks.includes(task)
      || runsIn(task, sessionId).some(({ status }) => status === "running");
    if (taken()) return;
    const older = runsIn(task, sessionId).length ? undefined : archivedIn(task, sessionId);
    const from = afterSeq ?? Math.max(0, ...[older, ...runsIn(task, sessionId)].map((run) => (run?.markerSeq ?? 0) - 1));
    const turn = await read(task, sessionId, from, query);
    if (!turn || taken() || turn.startedSeq < (covered.get(sessionId) ?? 0)) return;
    const prior = runsIn(task, sessionId)[0] ?? older;
    if (runsIn(task, sessionId).some((run) => run.outside && run.markerSeq === turn.afterSeq)) return;
    const wake = turn.origin === "wake";
    if (wake && prior?.lateReport) {
      // A light check's session may be put away once it is read; it stays as it was.
      if (prior.light) return;
      // Its report comes with this run, not as a change of the one before.
      delete prior.lateReport;
      if (prior.trigger === "heartbeat") countQuiet(task, prior);
    }
    // The person hears of the whole work once, from the run that ends it.
    const untold = wake ? prior?.untold : undefined;
    if (untold !== undefined) delete prior!.untold;
    const sender = turn.sentBySessionId ? agentForSession(turn.sentBySessionId) : undefined;
    const chainDepth = wake ? prior?.chainDepth : sender && sender.chainDepth + 1;
    const start: RunStart = {
      trigger: wake ? "event" : "manual",
      ...(turn.text ? { input: turn.text.slice(0, INPUT_LIMIT) } : {}),
      ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
    };
    if (turn.origin === "person") endQuiet(task);
    const rec: ScheduleRunRecord = {
      runId: randomUUID(),
      startedAt: turn.at,
      status: "running",
      trigger: start.trigger,
      outside: turn.origin,
      ...said(start, turn.at),
      ...(chainDepth ? { chainDepth } : {}),
      sessionId,
      markerSeq: turn.afterSeq,
      continued: true,
      ...(prior?.key ? { key: prior.key } : {}),
      ...(untold !== undefined ? { untold } : {}),
    };
    pushHistory(task, rec);
    save();
    const before = running.get(task.id);
    const followed = observe(task, rec);
    track(task.id, before ? Promise.all([before, followed]).then(() => {}) : followed);
  };

  /** Hands the run to its session. A session whose runtime is still being
   *  replaced refuses for a moment and nothing ran, so the same start is
   *  tried again shortly instead of losing the wake until the next one. So is
   *  a start the runner proved sent nothing (`startUnsent`), once. A
   *  failure that may have reached the session is never tried again: its
   *  words go to the next run instead (`unheardRuns`). */
  const admit = async (task: ScheduleTask, runId: string, wake: AgentWake, cancel: AbortSignal): Promise<ScheduleRunOutcome | void> => {
    let unsent = 0;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await opts.runner.run(task, runId, wake, cancel);
      } catch (error) {
        const delay = startRetryable(error) ? startRetryDelays[attempt]
          : startUnsent(error) && !cancel.aborted ? unsentRetryDelays[unsent++]
            : undefined;
        if (delay === undefined || paused()) throw error;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          timer.unref?.();
        });
        if (paused()) throw error;
      }
    }
  };

  /** `task` owns canonical history/clock state; `executableTask` may be an
   * exact one-shot repository snapshot which must never replace canonical
   * approved prompt/cadence fields. `admitted` resolves once the prompt is
   * accepted (or refused); `settled` once the run's outcome is recorded.
   * `dequeued`: the start was the task's waiting one; the save that records
   * this run removes it, so it is never both waiting and sent. */
  const execute = (
    task: ScheduleTask,
    executableTask: ScheduleTask,
    start: RunStart,
    dequeued = false,
  ): { admitted: Promise<void>; settled: Promise<void> } => {
    const runId = randomUUID();
    const { trigger, late, input, note, attachments, continuation, thread, events, chainDepth, closing } = start;
    // Mark before running so a slow runner can never double-fire. An event
    // wake leaves the schedule's own clock alone; a beat moves only its own.
    if (trigger === "manual" || personal(start)) endQuiet(task);
    if (trigger === "heartbeat") {
      task.lastBeatAt = now();
      task.nextBeatAt = computeNextBeat(paceOf(task), now(), random);
    } else if (trigger !== "event") {
      task.lastRunAt = now();
      task.runs += 1;
      if (task.cadence.kind === "at") task.enabled = false;
      task.nextRunAt = computeNextRun(task, now());
    }
    task.updatedAt = now();
    const startedAt = now();
    // It leaves the rolling conversation, and all that is kept of it, alone.
    const light = trigger === "heartbeat" && !!executableTask.heartbeat?.light;
    const rec: ScheduleRunRecord = {
      runId,
      startedAt,
      status: "running",
      trigger,
      ...(light ? { light: true as const } : {}),
      ...(late ? { late: true } : {}),
      ...said(start, startedAt),
      ...(note ? { note } : {}),
      ...(events?.length ? { events: events.map(describeEvent), marks: eventMarks(events) } : {}),
      ...(chainDepth ? { chainDepth } : {}),
      ...(closing ? { closing: true } : {}),
    };
    if (!personal(start) && !closing && opensDay(task, tasks, startedAt) && !opts.dayOpened?.(task.ownerUserId!, startedAt)) rec.opensDay = true;
    const wake: AgentWake = {
      trigger,
      ...(light ? { light: true as const } : {}),
      at: rec.startedAt,
      ...(rec.opensDay ? { opensDay: true } : {}),
      ...(late ? { late: true } : {}),
      ...(input ? { input } : {}),
      ...(note ? { note } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(continuation ? { continuation } : {}),
      ...(thread ? { thread } : {}),
      ...(events?.length ? { events } : {}),
      ...(closing ? { closing: true } : {}),
    };
    // Requests set aside for the next wake: the next wake that is not a
    // conversation with the person carries them; such a conversation is only
    // told they wait. They leave the list once the run is admitted.
    const waitingNotes = task.nextWake ?? [];
    const carried = waitingNotes.length && carriesNextWake(task, start) ? waitingNotes : [];
    if (carried.length) wake.nextWake = carried;
    else if (waitingNotes.length && personal(start)) wake.setAside = waitingNotes;
    // What the person wrote to runs that never started: this run tells it, once.
    const unheard = closing || trigger === "heartbeat" ? [] : unheardRuns(task.history, startedAt);
    if (unheard.length) wake.unheard = unheardOf(unheard);
    const dutiesTold = !!task.duties?.length;
    // Feedback the prompt is about to carry; marked heard once it is admitted.
    const feedbackRuns = pendingFeedback(task.history).map((run) => run.runId);
    // Every report of a light check its prompt is about to tell, or to leave out as too old.
    const checks = light || closing ? [] : untoldLightReports(task.history);
    if (dequeued) {
      delete task.queuedStart;
      delete task.queued;
      delete task.queuedHeld;
    }
    pushHistory(task, rec);
    const asked = answerable(task.history, runId);
    if (asked.length) wake.asked = asked;
    inFlight.add(runId);
    const cancel = new AbortController();
    admitting.set(runId, cancel);
    save();
    const admission = (async (): Promise<boolean> => {
      try {
        const outcome = await admit(executableTask, runId, wake, cancel.signal);
        // The rolling conversation has yet to hear what a light check was told.
        for (const run of light ? [] : task.history ?? []) {
          if (run.feedback && feedbackRuns.includes(run.runId)) run.feedback.delivered = true;
        }
        for (const run of unheard) run.toldLater = true;
        for (const run of checks) run.toldRolling = true;
        if (carried.length) {
          const ids = new Set(carried.map((note) => note.id));
          const left = (task.nextWake ?? []).filter((note) => !ids.has(note.id));
          if (left.length) task.nextWake = left;
          else delete task.nextWake;
          rec.carried = carried;
        }
        // A closing run is only a handover and hears nothing of them.
        if (!closing && !light) {
          if (dutiesTold) task.dutiesTold = true;
          else delete task.dutiesTold;
        }
        if (outcome?.notebookRev !== undefined && !light) task.notebookSentRev = outcome.notebookRev;
        if (outcome?.sessionId) {
          rec.sessionId = outcome.sessionId;
          if (!light) task.lastSessionId = outcome.sessionId;
        }
        if (outcome?.promptBytes !== undefined) rec.promptBytes = outcome.promptBytes;
        if (outcome?.recallBytes !== undefined) rec.recallBytes = outcome.recallBytes;
        if (outcome?.markerSeq !== undefined) rec.markerSeq = outcome.markerSeq;
        if (outcome?.queueId) rec.queueId = outcome.queueId;
        if (outcome?.turnId) rec.turnId = outcome.turnId;
        if (outcome?.rotated) rec.rotated = outcome.rotated;
        if (outcome?.backup) rec.backup = outcome.backup;
        if (outcome?.key) rec.key = outcome.key;
        if (outcome?.continued) rec.continued = true;
        if (outcome?.fresh) rec.fresh = outcome.fresh;
        if (outcome?.rollingKey && !light) task.rollingKey = outcome.rollingKey;
        if (!opts.runner.settle || !rec.sessionId) {
          finish(task, rec, { status: "ok" });
          return false;
        }
        // Admission cleared any earlier dispatch failure; the outcome is pending.
        delete task.lastError;
        save();
        return true;
      } catch (e) {
        finish(task, rec, rec.stopped ? { status: "failed", stopped: true } : {
          status: "failed",
          cause: isRouteFailure(e) ? "route" : "start",
          error: e instanceof Error ? e.message : String(e),
        });
        return false;
      } finally {
        admitting.delete(runId);
        admissions.delete(runId);
      }
    })();
    if (admitting.has(runId)) admissions.set(runId, admission);
    return {
      admitted: admission.then(() => {}),
      settled: admission.then((pending) => pending ? observe(task, rec) : undefined),
    };
  };

  /** Runs still being admitted have no session to abort: their start is
   *  cancelled instead. A closing run is let finish. True when one was. */
  const cancelAdmissions = (task: ScheduleTask): boolean => {
    let any = false;
    for (const run of task.history ?? []) {
      const cancel = run.status === "running" && !run.closing ? admitting.get(run.runId) : undefined;
      if (!cancel || run.sessionId) continue;
      run.stopped = true;
      cancel.abort();
      any = true;
    }
    return any;
  };

  const track = (taskId: string, run: Promise<void>): void => {
    const tracked: Promise<void> = run.catch(() => {}).finally(() => {
      if (running.get(taskId) === tracked) running.delete(taskId);
    });
    running.set(taskId, tracked);
  };

  /** Its run in progress is a turn a restart cut, still to be continued. */
  const runRecovering = (task: ScheduleTask): boolean =>
    (task.history ?? []).some((run) => run.status === "running" && run.recovering !== undefined);

  const recordSkip = (task: ScheduleTask, error: string): void => {
    pushHistory(task, {
      runId: randomUUID(), startedAt: now(), finishedAt: now(),
      status: "skipped", error,
    });
  };

  /** The person's message: their words and/or files. Only they fill `input`
   *  and `attachments` (an event script's words are its `note`). */
  const personal = (start: RunStart): boolean => Boolean(start.input || start.attachments?.length);

  /** What the person sent, as the run's record keeps it. */
  const said = ({ input, attachments, messages = [] }: RunStart, startedAt: number): Pick<ScheduleRunRecord, "input" | "attachments" | "messages"> => ({
    ...(input ? { input } : {}),
    ...(attachments?.length ? { attachments: attachmentSummary(attachments) } : {}),
    ...(messages.length > 1 || messages.some((message) => message.id || message.shown || message.at < startedAt) ? { messages } : {}),
  });

  /** The person's message on its way into a run. */
  const personStart = (input: string | undefined, attachments: AttachmentRef[], id: string | undefined, shown?: string): Pick<RunStart, "input" | "attachments" | "messages"> => ({
    ...(input ? { input } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(input || attachments.length ? {
      messages: [{ ...(id ? { id } : {}), text: input ?? "", ...(input && shown ? { shown } : {}), at: now(), ...(attachments.length ? { files: attachments.length } : {}) }],
    } : {}),
  });

  /** The page sends a message again when it did not hear that it arrived. */
  const alreadyHas = (task: ScheduleTask, id: string | undefined): boolean => id !== undefined && (
    [...(task.queued ?? []), ...(queuedNext.get(task.id)?.messages ?? [])].some((message) => message.id === id)
    || (task.history ?? []).some((run) => run.messages?.some((message) => message.id === id)));

  /** Whether a run is the "next wake" requests wait for: any wake that is
   *  not a conversation with the person (they would be done in the middle of
   *  one, and the person's chat would use them up). A heartbeat is a routine
   *  check between the agent's runs, so it carries them only for an agent
   *  with no scheduled run ahead. */
  const carriesNextWake = (task: ScheduleTask, start: RunStart): boolean => {
    if (personal(start)) return false;
    if (start.trigger !== "heartbeat") return true;
    return !(task.enabled && !task.manualOnly && typeof task.nextRunAt === "number");
  };

  /** Run `op` after every earlier one for the same task has finished. */
  const serially = <T>(taskId: string, op: () => Promise<T>): Promise<T> => {
    const result = (queueLocks.get(taskId) ?? Promise.resolve()).then(op);
    const done: Promise<void> = result.then(() => {}, () => {});
    queueLocks.set(taskId, done);
    void done.then(() => {
      if (queueLocks.get(taskId) === done) queueLocks.delete(taskId);
    });
    return result;
  };

  /** `admitted`, or the admission bound, whichever comes first: a hung
   *  admission must not hold the agent's message lock for good. */
  const admittedOrLate = (admitted: Promise<void>): Promise<void> => new Promise((resolve) => {
    const timer = setTimeout(resolve, admissionWaitMs);
    timer.unref?.();
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    admitted.then(done, done);
  });

  /** A waiting start that may no longer run: removed, with a skip on the
   *  journal that keeps the person's words and says why (one save). */
  const dropWaiting = (task: ScheduleTask, start: RunStart, reason: string): void => {
    delete task.queuedStart;
    delete task.queued;
    delete task.queuedHeld;
    const at = now();
    pushHistory(task, {
      runId: randomUUID(), startedAt: at, finishedAt: at,
      status: "skipped", error: reason, trigger: start.trigger,
      ...said(start, at),
      ...(start.note ? { note: start.note } : {}),
    });
    save();
  };

  /** Start `entry` once the task's run in progress (if any) has ended,
   *  unless the service stopped or the wait was replaced meanwhile. A stop
   *  never starts anything: the person's start stays saved for start(). */
  const waitBehind = (task: ScheduleTask, entry: WaitingStart): void => {
    const gen = generation;
    const before = running.get(task.id) ?? Promise.resolve();
    track(task.id, before.then(() => serially(task.id, async () => {
      if (queuedNext.get(task.id) !== entry) return undefined;
      queuedNext.delete(task.id);
      if (gen !== generation || !tasks.includes(task)) return undefined;
      // The person stopped the agent: their words stay saved until they say so.
      if (task.queuedHeld && entry.executable === task && personal(entry.start)) return undefined;
      // The same rule as runNow: a repository agent runs only its trusted
      // version, and its file may have changed while the start waited.
      if (entry.executable === task && task.source === "loop-file" && task.trustState !== "trusted-current-version") {
        dropWaiting(task, entry.start, personal(entry.start)
          ? "Not sent: this agent's repository file changed while the message waited, and the new version needs review first."
          : "Not run: this agent's repository file changed while the wake waited, and the new version needs review first.");
        return undefined;
      }
      const run = execute(task, entry.executable, entry.start, true);
      // The next message waits for this one's session, so it can follow it.
      await admittedOrLate(run.admitted);
      return { settled: run.settled };
    })).then((run) => run?.settled));
  };

  /** The saved waiting messages as the page lists them, without targets. */
  const messagesOf = (task: ScheduleTask): AgentQueuedMessage[] =>
    (task.queued ?? []).map(({ sessionId: _sessionId, ...message }) => message);

  /** Wait again for the start saved in `task`: after start(), or for a
   *  message saved while the service was stopped. */
  const resumeWaiting = (task: ScheduleTask): void => {
    if (!task.queuedStart || task.queuedHeld) return;
    const entry: WaitingStart = { start: task.queuedStart, executable: task, messages: messagesOf(task) };
    queuedNext.set(task.id, entry);
    waitBehind(task, entry);
  };

  /** Where a waiting message goes, fixed now (see `ScheduleRunner.thread`). */
  const decideThread = (task: ScheduleTask, start: RunStart): Promise<ThreadTarget | undefined> =>
    opts.runner.thread
      ? opts.runner.thread(task, start.continuation ?? "auto", now()).catch(() => undefined)
      : Promise.resolve(undefined);

  /** Save the waiting start with the page's list of its messages, each
   *  showing where the run will go. */
  const keepWaiting = (task: ScheduleTask, start: RunStart, messages: AgentQueuedMessage[]): void => {
    task.queuedStart = start;
    // Words that go now take what was held along.
    delete task.queuedHeld;
    const sessionId = start.thread?.sessionId;
    task.queued = messages.map((message) => ({ ...message, ...(sessionId ? { sessionId } : {}) }));
    save();
  };

  /** One waiting message, as the agent's page lists it. */
  const queuedMessage = (start: RunStart): AgentQueuedMessage => {
    const { id, shown, at = now() } = start.messages?.[0] ?? {};
    return {
      ...(id ? { id } : {}),
      text: start.input ?? "",
      ...(shown ? { shown } : {}),
      at,
      ...(start.attachments?.length ? { attachments: start.attachments.length } : {}),
      ...(start.continuation ? { continuation: start.continuation } : {}),
    };
  };

  /** The person's next message joins the start already waiting: one run
   *  answers both. Their words follow the earlier ones, files add up, and a
   *  later explicit choice of conversation wins. A waiting scheduled wake
   *  becomes the person's run; a waiting event wake stays one (its events,
   *  note and the schedule's clock as they were) and carries their words.
   *  Refuses the message (413) when the run could not carry it whole. */
  const joinStart = (waiting: RunStart, next: RunStart): RunStart => {
    const own = personal(waiting);
    const input = [own ? waiting.input : undefined, next.input].filter(Boolean).join("\n\n");
    if (input.length > INPUT_LIMIT) {
      throw err(`Your messages waiting for this agent would pass ${INPUT_LIMIT} characters together. Send this one once the next run has started.`, "payload-too-large");
    }
    const attachments = [...(own ? waiting.attachments ?? [] : []), ...(next.attachments ?? [])];
    if (attachments.length > MAX_RUN_ATTACHMENTS) {
      throw err(`One run takes at most ${MAX_RUN_ATTACHMENTS} files and the waiting messages would carry ${attachments.length}. Send these once the next run has started.`, "payload-too-large");
    }
    const continuation = next.continuation ?? (own ? waiting.continuation : undefined);
    // A start saved by an older version has its words only as a whole: they are one message then.
    const earlier = !own ? [] : waiting.messages ?? [{
      text: waiting.input ?? "", at: now(), ...(waiting.attachments?.length ? { files: waiting.attachments.length } : {}),
    }];
    const messages = [...earlier, ...(next.messages ?? [])];
    return {
      trigger: waiting.trigger === "event" ? "event" : "manual",
      ...(waiting.late ? { late: true } : {}),
      ...(input ? { input } : {}),
      ...(waiting.note ? { note: waiting.note } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(messages.length ? { messages } : {}),
      ...(continuation ? { continuation } : {}),
      ...(waiting.events?.length ? { events: waiting.events } : {}),
      ...(waiting.chainDepth ? { chainDepth: waiting.chainDepth } : {}),
      ...(waiting.wake || (!own && waiting.trigger === "schedule") ? { wake: "schedule" as const } : {}),
    };
  };

  /** The person's words that wait, put together again after one of them was
   *  changed or taken back. Without any left, what waited before them stays:
   *  an event's or the schedule's wake, in memory as it was. */
  const rewriteWaiting = (task: ScheduleTask, start: RunStart, messages: readonly AgentRunMessage[], attachments: readonly AttachmentRef[], listed: AgentQueuedMessage[]): void => {
    const entry = queuedNext.get(task.id);
    const { input: _input, attachments: _files, messages: _messages, ...rest } = start;
    const input = messages.map((message) => message.text).filter(Boolean).join("\n\n");
    if (input.length > INPUT_LIMIT) {
      throw err(`Your messages waiting for this agent would pass ${INPUT_LIMIT} characters together.`, "payload-too-large");
    }
    if (messages.length) {
      const next: RunStart = { ...rest, ...(input ? { input } : {}), ...(attachments.length ? { attachments: [...attachments] } : {}), messages: [...messages] };
      const held = task.queuedHeld;
      if (entry) { entry.start = next; entry.messages = listed; }
      keepWaiting(task, next, listed);
      if (held) { task.queuedHeld = true; save(); }
      return;
    }
    delete task.queuedStart;
    delete task.queued;
    delete task.queuedHeld;
    if (entry) {
      const { wake, continuation: _continuation, thread: _thread, ...before } = rest;
      if (wake || before.trigger === "event") {
        entry.start = { ...before, ...(wake ? { trigger: wake } : {}) };
        entry.messages = [];
      } else queuedNext.delete(task.id);
    }
    save();
  };

  /** Change or take back one waiting message under the agent's message lock.
   *  Once its run began there is nothing to change: `already-read`. */
  const changeQueued = (task: ScheduleTask, messageId: string, change: (message: AgentRunMessage) => AgentRunMessage | null): Promise<void> => serially(task.id, async () => {
    const start = task.queuedStart;
    const messages = start?.messages ?? [];
    const at = messages.findIndex((message) => message.id === messageId);
    if (!start || at < 0) throw err("The agent has already read this message.", "already-read");
    const files = start.attachments ?? [];
    const before = messages.slice(0, at).reduce((sum, message) => sum + (message.files ?? 0), 0);
    const next = change(messages[at]!);
    const listed = messagesOf(task);
    const listedAt = listed.findIndex((message) => message.id === messageId);
    if (next && !next.text && !next.files) throw err("A message needs words or a file.");
    rewriteWaiting(
      task, start,
      messages.flatMap((message, index) => index !== at ? [message] : next ? [next] : []),
      next ? files : files.filter((_, index) => index < before || index >= before + (messages[at]!.files ?? 0)),
      listed.flatMap((message, index) => {
        if (index !== listedAt) return [message];
        if (!next) return [];
        const { shown: _shown, ...kept } = message;
        return [{ ...kept, text: next.text }];
      }),
    );
  });

  /** The person's message runs now, or waits for the run in progress. One
   *  message at a time per agent, so each sees where the one before went.
   *  Where a waiting message goes is fixed when it queues (what the page
   *  promised), and it is saved with the task until its run is recorded.
   *  `sendPersonal` is this under the agent's message lock; the close flow
   *  runs it inside the same lock, after the closing run it waits behind. */
  const sendPersonalOp = async (task: ScheduleTask, executable: ScheduleTask, start: RunStart): Promise<void> => {
    if (alreadyHas(task, start.messages?.[0]?.id)) return;
    const gen = generation;
    // Stopped, restarting, or a saved start nobody waits on yet (before
    // the first start()): nothing runs ahead of it. The message joins the
    // saved start, which start() sends once the run before it has ended.
    if (paused() || (task.queuedStart && !queuedNext.has(task.id))) {
      const saved = task.queuedStart;
      const joined = saved ? joinStart(saved, start) : start;
      const thread = start.thread ?? (saved?.thread && !start.continuation ? saved.thread : await decideThread(task, joined));
      keepWaiting(task, { ...joined, ...(thread ? { thread } : {}) }, [...messagesOf(task), queuedMessage(start)]);
      if (phase === "running") resumeWaiting(task);
      return;
    }
    if (!running.get(task.id)) {
      const run = execute(task, executable, start);
      track(task.id, run.settled);
      await admittedOrLate(run.admitted);
      return;
    }
    const waiting = queuedNext.get(task.id);
    if (waiting && waiting.executable !== executable) {
      throw err("A one-off run of this loop's file version waits for the run in progress. Send your message once it has started.", "conflict");
    }
    const joined = waiting ? joinStart(waiting.start, start) : start;
    const entry: WaitingStart = waiting ?? { start, executable, messages: [] };
    // Seen by scheduled wakes, and by a stop(), as the person's while the
    // decision below is read.
    entry.start = joined;
    if (!waiting) queuedNext.set(task.id, entry);
    const kept = waiting && personal(waiting.start) ? waiting.start.thread : undefined;
    const thread = start.thread ?? (kept && !start.continuation ? kept : await decideThread(task, joined));
    entry.start = { ...joined, ...(thread ? { thread } : {}) };
    entry.messages = [...entry.messages, queuedMessage(start)];
    if (entry.executable === task) keepWaiting(task, entry.start, entry.messages);
    else save();
    if (gen !== generation) {
      // Stopped meanwhile: the saved start waits for start(), or now if
      // that already ran.
      if (phase === "running") resumeWaiting(task);
      return;
    }
    if (!waiting) waitBehind(task, entry);
  };

  const sendPersonal = (task: ScheduleTask, executable: ScheduleTask, start: RunStart): Promise<void> =>
    serially(task.id, () => sendPersonalOp(task, executable, start));

  /** Fire honoring the overlap policy (default: skip while a run is active).
   * Resolves at admission; a run's own settlement never blocks the tick. */
  const fire = async (
    task: ScheduleTask,
    executableTask: ScheduleTask = task,
    start: RunStart = { trigger: "schedule" },
  ): Promise<void> => {
    // A message from the person is never dropped for being early: it waits
    // for the run in progress.
    if (personal(start)) return sendPersonal(task, executableTask, start);
    if (paused()) {
      // Nothing starts while stopped. A wake the person asked for (a plain
      // wake, or a loop's one-off version) cannot be saved, so it is
      // refused; the clock and waiting events fire after start().
      if (start.trigger === "manual") {
        throw err("Agents are not running right now (Polyth is stopping or restarting them). Try again in a moment.", "unavailable");
      }
      return;
    }
    const policy = task.overlapPolicy ?? "skip";
    const active = running.get(task.id);
    if (active && start.trigger === "heartbeat") {
      // A beat is a glance, not a job: while the agent works, it is skipped
      // without a journal entry.
      task.nextBeatAt = computeNextBeat({ ...paceOf(task), lastBeatAt: now() }, now(), random);
      save();
      return;
    }
    const waiting = queuedNext.get(task.id);
    if (active && policy === "skip" && !waiting && runRecovering(task)) {
      // The run at work is a turn a restart cut, waiting to be continued:
      // what comes due meanwhile is not lost, it runs once that run settles
      // (one at most; any later one is skipped as usual).
      const entry: WaitingStart = { start, executable: executableTask, messages: [] };
      queuedNext.set(task.id, entry);
      waitBehind(task, entry);
      if (start.trigger !== "event") task.nextRunAt = computeNextRun({ ...task, lastRunAt: now() }, now());
      save();
      return;
    }
    if (active && (policy === "skip" || (policy === "queue" && waiting))) {
      recordSkip(task, policy === "skip"
        ? "previous run still active (overlap policy: skip)"
        : "a run is already queued behind the active one (overlap policy: queue)");
      // Still advance the clock so a stuck run does not pile up due-fires.
      if (start.trigger !== "event") task.nextRunAt = computeNextRun({ ...task, lastRunAt: now() }, now());
      save();
      return;
    }
    if (active && policy === "queue") {
      const entry: WaitingStart = { start, executable: executableTask, messages: [] };
      queuedNext.set(task.id, entry);
      waitBehind(task, entry);
      return;
    }
    const run = execute(task, executableTask, start);
    track(task.id, run.settled);
    await run.admitted;
  };

  /** Due time passed long before this tick saw it: Polyth was not running. */
  const missedBy = (task: ScheduleTask, at: number): boolean =>
    task.nextRunAt !== null && at - task.nextRunAt > missedGraceMs;

  const skipMissed = (task: ScheduleTask, at: number): void => {
    recordSkip(task, "missed while Polyth was not running (catch-up: skip)");
    if (task.cadence.kind === "at") {
      task.enabled = false;
      task.nextRunAt = null;
    } else if (task.cadence.kind === "every") {
      task.nextRunAt = at + task.cadence.everyMinutes * 60_000;
    } else {
      task.nextRunAt = computeNextRun(task, at);
    }
    task.updatedAt = at;
    save();
  };

  // ---- event wakes -----------------------------------------------------------
  /** Webhook tokens minted by the last create/update, until the route takes them. */
  const issuedTokens = new Map<string, Record<string, string>>();
  /** Webhook requests per trigger in the current minute (flood guard). */
  const hookHits = new Map<string, { minute: number; count: number }>();
  let eventTimer: ReturnType<typeof setTimeout> | null = null;
  const EVENT_LOG_LIMIT = 30;

  const logEvent = (task: ScheduleTask, entry: AgentEventLogEntry): void => {
    task.eventLog = [entry, ...(task.eventLog ?? [])].slice(0, EVENT_LOG_LIMIT);
  };

  const wakeable = (task: ScheduleTask): boolean =>
    task.enabled && !task.tripped && !task.parseError
    && (task.source !== "loop-file" || task.trustState === "trusted-current-version");

  const agentForSession = (sessionId: string) => {
    const owned = (task: ScheduleTask, run: ScheduleRunRecord | undefined) => ({
      agentId: task.id,
      name: task.title ?? "",
      chainDepth: run?.chainDepth ?? 0,
      ...(run?.trigger ? { trigger: run.trigger } : {}),
      ...(targetModeOf(task) === "existing-session" ? { scheduledMessage: true } : {}),
    });
    for (const task of tasks) {
      const run = task.history?.find((record) => record.sessionId === sessionId);
      if (run || task.lastSessionId === sessionId) return owned(task, run);
    }
    for (const task of tasks) {
      const run = archivedIn(task, sessionId);
      if (run) return owned(task, run);
    }
    return undefined;
  };

  /** Re-arm one timer for the earliest quiet period that ends. */
  const armEvents = (): void => {
    if (eventTimer) clearTimeout(eventTimer);
    eventTimer = null;
    if (phase !== "running") return;
    let due = Infinity;
    for (const task of tasks) {
      for (const state of Object.values(task.paceState ?? {})) {
        if (state.pending.length && state.dueAt !== undefined) due = Math.min(due, state.dueAt);
      }
    }
    if (due === Infinity) return;
    eventTimer = setTimeout(() => { void flushEvents().catch(() => {}); }, Math.max(0, due - now()));
    eventTimer.unref?.();
  };

  const dispatchEvent = (event: AgentEvent): void => {
    let changed = false;
    for (const task of tasks) {
      if (!task.eventTriggers?.length || !wakeable(task)) continue;
      // Session events stay inside their project; agent and integration
      // events inside the Space; a webhook belongs to exactly one agent.
      if (event.kind === "session" && task.projectId !== event.projectId) continue;
      if (event.kind === "webhook" && event.target?.agentId !== task.id) continue;
      if (event.kind === "integration"
        && (task.spaceId !== event.spaceId || (event.projectId && task.projectId !== event.projectId))) continue;
      // A targeted integration event was read for one agent (its owner's account).
      if (event.kind === "integration" && event.target && event.target.agentId !== task.id) continue;
      if (event.kind === "agent") {
        const source = tasks.find((candidate) => candidate.id === event.sourceAgentId);
        if (!source || source.spaceId !== task.spaceId) continue;
      }
      for (const trigger of task.eventTriggers) {
        if (!triggerMatches(trigger, event, task.id)) continue;
        task.paceState = {
          ...task.paceState,
          [trigger.id]: offerEvent(task.paceState?.[trigger.id], event, trigger.pace ?? DEFAULT_PACE, now()),
        };
        changed = true;
      }
    }
    if (!changed) return;
    // Persisted before anything runs: a restart keeps the waiting events.
    save();
    armEvents();
  };

  const publishRun = (task: ScheduleTask, rec: ScheduleRunRecord): void => {
    dispatchEvent({
      id: rec.runId,
      kind: "agent",
      at: rec.finishedAt ?? now(),
      projectId: task.projectId,
      outcome: rec.status === "ok" ? "ok" : "failed",
      sourceAgentId: task.id,
      chainDepth: rec.chainDepth ?? 0,
      fields: {
        agent: task.title ?? "",
        ...(rec.summary ? { summary: rec.summary.slice(0, 600) } : {}),
        ...(rec.error ? { error: rec.error.slice(0, 300) } : {}),
      },
    });
  };

  let scriptsAtWork = 0;
  const scriptsWaiting: Array<() => void> = [];
  /** `opts.runScript`, a bounded number at once. */
  const runScript = async (...args: Parameters<NonNullable<typeof opts.runScript>>): Promise<WakeScriptResult> => {
    if (!opts.runScript) return { ok: false, error: "wake scripts are not available" };
    // A script that ends hands its place to the one that waited longest.
    if (scriptsAtWork >= MAX_WAKE_SCRIPTS) await new Promise<void>((resolve) => { scriptsWaiting.push(resolve); });
    else scriptsAtWork += 1;
    try {
      return await opts.runScript(...args);
    } finally {
      const next = scriptsWaiting.shift();
      if (next) next();
      else scriptsAtWork -= 1;
    }
  };

  /** Fire what is due. Agents do not wait for one another: neither for a
   *  script nor for a slow start. Resolves once every start was admitted. */
  const flushEvents = async (): Promise<number> => {
    const t0 = now();
    const starts: Promise<void>[] = [];
    const flushTask = async (task: ScheduleTask): Promise<number> => {
      let fired = 0;
      for (const trigger of task.eventTriggers ?? []) {
        // Stopped: the waiting events stay saved for after start().
        if (paused()) return fired;
        const state = task.paceState?.[trigger.id];
        const pace = trigger.pace ?? DEFAULT_PACE;
        const result = settlePace(state, pace, t0);
        if (result.kind === "limited") {
          if (state && !state.limited) {
            logEvent(task, { at: t0, triggerId: trigger.id, outcome: "rate-limited", count: state.pending.length });
            task.paceState![trigger.id] = { ...state, limited: true, dueAt: result.until };
            save();
          }
          continue;
        }
        if (result.kind !== "fire") continue;
        task.paceState![trigger.id] = result.state;
        const count = result.events.length;
        if (!wakeable(task)) {
          save();
          continue;
        }
        const chainDepth = nextChainDepth(result.events);
        if (chainDepth === undefined) {
          logEvent(task, { at: t0, triggerId: trigger.id, outcome: "chain-limit", count, text: `more than ${MAX_CHAIN_DEPTH} agents in a row` });
          save();
          continue;
        }
        // The same news while the agent waits for its person: counted, not run.
        const held = holdDecision(task.history, result.events, t0);
        if (held.hold) {
          const newest = task.eventLog?.[0];
          if (newest?.outcome === "held" && newest.triggerId === trigger.id && newest.at > held.since) {
            task.eventLog![0] = { ...newest, count: newest.count + count };
          } else {
            logEvent(task, { at: t0, triggerId: trigger.id, outcome: "held", count, text: held.need.slice(0, 300) });
          }
          save();
          continue;
        }
        const lastRunAt = (task.history ?? []).find((run) => run.status !== "running")?.startedAt ?? 0;
        const heldCount = (task.eventLog ?? [])
          .filter((entry) => entry.outcome === "held" && entry.triggerId === trigger.id && entry.at > lastRunAt)
          .reduce((sum, entry) => sum + entry.count, 0);
        let note: string | undefined = heldCount ? heldNote(heldCount) : undefined;
        if (trigger.script) {
          // A script decides; anything but an explicit "run" leaves the agent asleep.
          const scripted = await runScript(task, trigger.script, result.events);
          if (paused()) {
            // Stopped while the script ran: its events wait for after start(),
            // with any that arrived meanwhile, saved so a shutdown keeps them
            // — unless the wake (or the agent) was removed meanwhile.
            const current = tasks.includes(task) ? task.eventTriggers?.find((item) => item.id === trigger.id) : undefined;
            if (current) {
              const currentPace = current.pace ?? DEFAULT_PACE;
              const arrived = task.paceState?.[trigger.id]?.pending ?? [];
              task.paceState = {
                ...task.paceState,
                [trigger.id]: arrived.reduce((kept, event) => offerEvent(kept, event, currentPace, now()), state!),
              };
              save();
            }
            return fired;
          }
          if (!scripted.ok) {
            logEvent(task, { at: t0, triggerId: trigger.id, outcome: "script-error", count, text: scripted.error.slice(0, 300) });
            save();
            continue;
          }
          if (scripted.decision.action === "skip") {
            logEvent(task, { at: t0, triggerId: trigger.id, outcome: "script-skip", count, ...(scripted.decision.reason ? { text: scripted.decision.reason.slice(0, 300) } : {}) });
            save();
            continue;
          }
          if (scripted.decision.action === "pause") {
            task.enabled = false;
            disarm(task);
            task.updatedAt = t0;
            logEvent(task, { at: t0, triggerId: trigger.id, outcome: "script-pause", count, ...(scripted.decision.reason ? { text: scripted.decision.reason.slice(0, 300) } : {}) });
            save();
            continue;
          }
          const scriptNote = scripted.decision.action === "run" ? scripted.decision.note : undefined;
          note = [note, scriptNote].filter(Boolean).join("\n") || undefined;
        }
        const overBudget = budgetExceeded(task, t0);
        if (overBudget) {
          task.tripped = { reason: "budget", message: overBudget, at: t0 };
          disarm(task);
          logEvent(task, { at: t0, triggerId: trigger.id, outcome: "budget", count, text: overBudget });
          save();
          continue;
        }
        if (running.size >= maxConcurrent && !running.has(task.id)) {
          logEvent(task, { at: t0, triggerId: trigger.id, outcome: "busy", count });
          save();
          continue;
        }
        logEvent(task, { at: t0, triggerId: trigger.id, outcome: "fired", count });
        starts.push(fire(task, task, { trigger: "event", events: result.events, chainDepth, ...(note ? { note } : {}) }));
        fired += 1;
      }
      return fired;
    };
    const fired = (await Promise.all([...tasks].map(flushTask))).reduce((sum, count) => sum + count, 0);
    if (!paused()) armEvents();
    await Promise.all(starts);
    return fired;
  };

  const receiveWebhook = (token: string, input: { title?: string; event?: string; text: string }): "accepted" | "unknown" | "throttled" => {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return "unknown";
    const hash = webhookTokenHash(token);
    for (const task of tasks) {
      const trigger = task.eventTriggers?.find((candidate) => candidate.kind === "webhook" && candidate.tokenHash === hash);
      if (!trigger) continue;
      const minute = Math.floor(now() / 60_000);
      const key = `${task.id}:${trigger.id}`;
      const hits = hookHits.get(key);
      const count = hits?.minute === minute ? hits.count + 1 : 1;
      hookHits.set(key, { minute, count });
      if (count > WEBHOOK_PER_MINUTE) return "throttled";
      dispatchEvent({
        id: randomUUID(),
        kind: "webhook",
        at: now(),
        projectId: task.projectId,
        outcome: "received",
        target: { agentId: task.id, triggerId: trigger.id },
        chainDepth: 0,
        fields: {
          title: (input.title || "Webhook").slice(0, 160),
          ...(input.event ? { event: input.event.slice(0, 80) } : {}),
          ...(input.text ? { text: input.text.slice(0, WEBHOOK_TEXT_LIMIT) } : {}),
        },
      });
      return "accepted";
    }
    return "unknown";
  };

  return {
    dispatchEvent,
    agentForSession,
    turnStarted: (sessionId, turnId) => followOutside(sessionId, { turnId }),
    flushEvents,
    receiveWebhook,
    takeIssuedWebhookTokens(id) {
      const issued = issuedTokens.get(id);
      issuedTokens.delete(id);
      return issued ?? {};
    },
    adoptFile(id, spaceId, file) {
      const t = mustGet(id);
      if (!file.loop || !file.digest) throw err("the agent file is not valid", "invalid-input");
      if (tasks.some((other) => other.id !== id && other.projectId === t.projectId && other.source === "loop-file" && other.loopId === file.loop!.id)) {
        throw err(`another agent already uses the id "${file.loop.id}"`, "conflict");
      }
      t.source = "loop-file";
      t.sourcePath = file.path;
      t.sourceDigest = file.digest;
      t.loopId = file.loop.id;
      // The person just wrote exactly these bytes from this agent: trust them.
      t.trustReceipt = issueContentTrustReceipt(trustSubject(t, file, spaceId), "current-version", now());
      t.trustState = "trusted-current-version";
      delete t.pendingVersion;
      delete t.rejectedSourceDigest;
      delete t.parseError;
      applyLoopExecutable(t, file.loop);
      t.enabledOverride = t.enabled;
      rearm(t, now());
      t.updatedAt = now();
      save();
      return t;
    },
    resetSession(id) {
      const t = mustGet(id);
      delete t.lastSessionId;
      delete t.rollingKey;
      t.updatedAt = now();
      save();
      return t;
    },
    recordWarm(id, at) {
      const t = mustGet(id);
      t.warmPings = [...(t.warmPings ?? []).filter((ping) => ping > at - 24 * 60 * 60_000), at].slice(-200);
      save();
    },
    isRunning(id) {
      return running.has(id);
    },
    requestStop(id) {
      const t = mustGet(id);
      const live = (t.history ?? []).filter((run) => run.status === "running" && run.sessionId);
      for (const run of live) run.stopped = true;
      const unsent = cancelAdmissions(t);
      if (t.queuedStart) t.queuedHeld = true;
      if (live.length || unsent || t.queuedStart) save();
      return live.map((run) => run.sessionId!);
    },
    async changeQueued(id, messageId, text) {
      const t = mustGet(id);
      const words = text === null ? null : text.trim().slice(0, INPUT_LIMIT);
      await changeQueued(t, messageId, (message) => {
        if (words === null) return null;
        const { shown: _shown, ...kept } = message;
        return { ...kept, text: words };
      });
      return t;
    },
    sendQueued(id) {
      const t = mustGet(id);
      if (!t.queuedStart) return [];
      delete t.queuedHeld;
      // A run that closes a conversation writes down what the next one needs: it is let finish.
      const live = (t.history ?? []).filter((run) => run.status === "running" && run.sessionId && !run.closing);
      for (const run of live) run.stopped = true;
      save();
      if (!queuedNext.has(t.id) && phase === "running") resumeWaiting(t);
      return live.map((run) => run.sessionId!);
    },
    markSeen(id, at) {
      const t = mustGet(id);
      const seen = Math.min(at ?? now(), now());
      if (seen > (t.seenAt ?? 0)) {
        t.seenAt = seen;
        save();
      }
      return t;
    },
    setNeedDone(id, runId, index, done, answer) {
      const t = mustGet(id);
      const run = runToChange(t, runId);
      const need = run?.needs?.[index];
      if (!run || !need) throw err("request not found", "not-found");
      // The same request asked in several reports is one to-do: settle (or
      // reopen) every copy, so it does not come back from an older report.
      for (const record of t.history ?? []) {
        for (const other of record.needs ?? []) {
          if (other !== need && !sameNeed(other.text, need.text)) continue;
          if (done) other.done = { at: now(), by: "user", ...(answer ? { answer } : {}) };
          else delete other.done;
        }
      }
      t.updatedAt = now();
      save();
      return t;
    },
    keepChange(sessionId, change) {
      const [task, run] = tasks.flatMap((one) => runsIn(one, sessionId)
        .flatMap((rec): Array<[ScheduleTask, ScheduleRunRecord]> => rec.status === "running" ? [[one, rec]] : []))[0] ?? [];
      if (!task || !run || withPerson(run) || targetModeOf(task) === "existing-session") return undefined;
      if (!change.card.why) return CHANGE_UNEXPLAINED;
      if (![...openNeeds(task.history, now(), Number.MAX_SAFE_INTEGER), ...(run.needs ?? [])].some(asksFor(change))) {
        run.needs = [...(run.needs ?? []), changeNeed(change)];
        save();
      }
      return CHANGE_KEPT;
    },
    changeMade(sessionId, change) {
      for (const task of tasks) {
        if (!runsIn(task, sessionId).length) continue;
        const need = openNeeds(task.history, now(), Number.MAX_SAFE_INTEGER).find(asksFor(change));
        if (need) this.setNeedDone(task.id, need.runId, need.index, true, "yes");
      }
    },
    setFeedback(id, runId, feedback) {
      const t = mustGet(id);
      if (feedback !== null && feedback.verdict !== "up" && feedback.verdict !== "down") throw err("verdict must be up or down");
      const note = feedback !== null && typeof feedback.note === "string"
        ? feedback.note.replace(/\s+/g, " ").trim().slice(0, FEEDBACK_NOTE_LIMIT) : "";
      const run = runToChange(t, runId);
      if (!run) throw err("run not found", "not-found");
      if (feedback === null) delete run.feedback;
      else run.feedback = { verdict: feedback.verdict, ...(note ? { note } : {}), at: now() };
      t.updatedAt = now();
      save();
      return t;
    },
    setAsideForNextWake(id, text) {
      const t = mustGet(id);
      const words = wakeNoteText(text);
      const notes = t.nextWake ?? [];
      if (notes.length >= NEXT_WAKE_LIMIT) {
        throw err(`at most ${NEXT_WAKE_LIMIT} requests can wait for the next wake`);
      }
      t.nextWake = [...notes, { id: randomUUID(), text: words, at: now(), by: "user" }];
      rerest(t);
      t.updatedAt = now();
      save();
      return t;
    },
    changeWakeNote(id, noteId, text) {
      const t = mustGet(id);
      const words = wakeNoteText(text);
      const note = t.nextWake?.find((one) => one.id === noteId);
      if (!note) throw err("request not found", "not-found");
      if (words === note.text) return t;
      // New words make it the person's, so the report that set it aside, read again, leaves it alone.
      t.nextWake = t.nextWake!.map((one) => (one === note ? { id: one.id, text: words, at: one.at, by: "user" } : one));
      t.updatedAt = now();
      save();
      return t;
    },
    dropWakeNote(id, noteId) {
      const t = mustGet(id);
      const notes = t.nextWake ?? [];
      if (!notes.some((note) => note.id === noteId)) throw err("request not found", "not-found");
      const left = notes.filter((note) => note.id !== noteId);
      if (left.length) t.nextWake = left;
      else delete t.nextWake;
      rerest(t);
      t.updatedAt = now();
      save();
      return t;
    },
    addDuty(id, text) {
      const t = mustGet(id);
      writeDuties(t, addDuty(t.duties ?? [], text, { id: randomUUID(), at: now() }));
      rerest(t);
      t.updatedAt = now();
      save();
      return t;
    },
    changeDuty(id, dutyId, text) {
      const t = mustGet(id);
      writeDuties(t, changeDuty(t.duties ?? [], dutyId, text));
      rerest(t);
      t.updatedAt = now();
      save();
      return t;
    },
    dropDuty(id, dutyId) {
      const t = mustGet(id);
      writeDuties(t, dropDuty(t.duties ?? [], dutyId));
      rerest(t);
      t.updatedAt = now();
      save();
      return t;
    },
    subscribed(source) {
      const out = new Map<string, { spaceId: string; projectId: string }>();
      for (const task of tasks) {
        if (!task.spaceId || !wakeable(task)) continue;
        if (task.eventTriggers?.some((trigger) => trigger.kind === "integration" && trigger.source === source)) {
          out.set(`${task.spaceId}:${task.projectId}`, { spaceId: task.spaceId, projectId: task.projectId });
        }
      }
      return [...out.values()];
    },
    subscriptions(source) {
      const out: AgentEventSubscription[] = [];
      for (const task of tasks) {
        if (!task.spaceId || !wakeable(task)) continue;
        for (const trigger of task.eventTriggers ?? []) {
          if (trigger.kind !== "integration" || trigger.source !== source) continue;
          out.push({
            spaceId: task.spaceId,
            projectId: task.projectId,
            agentId: task.id,
            triggerId: trigger.id,
            ...(task.ownerUserId ? { ownerUserId: task.ownerUserId } : {}),
            types: [...trigger.on],
            filters: (trigger.filters ?? []).map((filter) => ({ ...filter })),
          });
        }
      }
      return out;
    },
    list(projectId) {
      const all = [...tasks].sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
      return projectId ? all.filter((t) => t.projectId === projectId) : all;
    },
    get(id) {
      return tasks.find((t) => t.id === id);
    },
    create(input) {
      if (!input.projectId?.trim()) throw err("projectId is required");
      if (!input.prompt?.trim()) throw err("prompt is required");
      const cadence = cadenceOf(input, minCronMinutes);
      const spaceId = input.spaceId ?? opts.spaceOf?.(input.projectId);
      const t: ScheduleTask = {
        id: randomUUID(),
        projectId: input.projectId,
        prompt: input.prompt.trim(),
        kind: cadence.kind,
        cadence,
        enabled: input.enabled ?? true,
        createdAt: now(),
        updatedAt: now(),
        nextRunAt: null,
        runs: 0,
        source: "ui",
        ...(spaceId ? { spaceId } : {}),
        ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.target ? { target: input.target } : {}),
        ...(input.overlapPolicy ? { overlapPolicy: input.overlapPolicy } : {}),
        ...(input.catchUp ? { catchUp: input.catchUp } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.harness ? { harness: input.harness } : {}),
      };
      const issued = applyAgentFields(t, input);
      if (Object.keys(issued).length) issuedTokens.set(t.id, issued);
      // A new agent of one person manages its conversations unless told otherwise.
      // One sent into a chosen session has none to manage.
      if (input.conversations === undefined && t.ownerUserId && t.target?.mode !== "existing-session") t.conversations = "auto";
      mirrorCadence(t);
      assertHeartbeatContext(t);
      if (input.notebook !== undefined) writeNotebook(t, input.notebook, now());
      if (input.duties !== undefined) writeDuties(t, setDuties([], input.duties, () => ({ id: randomUUID(), at: now() })));
      rearm(t, now());
      tasks.push(t);
      save();
      return t;
    },
    update(id, patch) {
      const t = mustGet(id);
      // Refused before anything changes.
      const duties = patch.duties === undefined ? undefined
        : setDuties(t.duties ?? [], patch.duties, () => ({ id: randomUUID(), at: now() }));
      if (t.source === "loop-file") {
        // The file is the definition: only pausing is local.
        // The notebook and what it looks after are its own state, not its definition.
        const local = new Set(["enabled", "spaceId", "projectId", "notebook", "duties"]);
        const edited = Object.entries(patch).some(([key, value]) => value !== undefined && !local.has(key));
        if (edited || (patch.projectId !== undefined && patch.projectId !== t.projectId)) {
          throw err(`this agent is managed by ${t.sourcePath ?? "a repository file"}; edit the file instead`, "conflict");
        }
        if (patch.enabled === true && t.trustState !== "trusted-current-version") {
          throw err("trust the current loop version before activating it", "content-trust-required");
        }
        if (patch.enabled !== undefined) t.enabledOverride = patch.enabled;
      }
      const merged: ScheduleTaskInput = {
        projectId: patch.projectId ?? t.projectId,
        prompt: patch.prompt ?? t.prompt,
        ...(patch.cadence ? { cadence: patch.cadence } : { cadence: t.cadence }),
        sessionId: patch.sessionId ?? t.sessionId,
        title: patch.title ?? t.title,
        enabled: patch.enabled ?? t.enabled,
      };
      // Legacy patches (kind/at/everyMinutes) override the carried cadence.
      if (patch.kind !== undefined || patch.at !== undefined || patch.everyMinutes !== undefined) {
        delete merged.cadence;
        merged.kind = patch.kind ?? t.kind;
        merged.at = patch.at ?? t.at;
        merged.everyMinutes = patch.everyMinutes ?? t.everyMinutes;
      }
      if (!merged.projectId?.trim()) throw err("projectId is required");
      if (!merged.prompt?.trim()) throw err("prompt is required");
      const cadence = cadenceOf(merged, minCronMinutes);
      const probe = structuredClone(t);
      applyAgentFields(probe, patch); // validate before mutating anything
      assertHeartbeatContext({ heartbeat: probe.heartbeat, target: patch.target ?? t.target, sessionId: merged.sessionId });
      if (merged.projectId !== t.projectId) {
        const spaceId = patch.spaceId ?? opts.spaceOf?.(merged.projectId);
        if (spaceId) t.spaceId = spaceId;
        else delete t.spaceId;
      }
      t.projectId = merged.projectId;
      t.prompt = merged.prompt.trim();
      t.cadence = cadence;
      mirrorCadence(t);
      if (merged.sessionId !== undefined) t.sessionId = merged.sessionId;
      if (merged.title !== undefined) t.title = merged.title;
      if (patch.target !== undefined) t.target = patch.target;
      if (patch.overlapPolicy !== undefined) t.overlapPolicy = patch.overlapPolicy;
      if (patch.catchUp !== undefined) t.catchUp = patch.catchUp;
      if (patch.model !== undefined) {
        if (patch.model === null) delete t.model;
        else t.model = patch.model;
      }
      if (patch.harness !== undefined) {
        if (patch.harness === null) delete t.harness;
        else t.harness = patch.harness;
      }
      const issued = applyAgentFields(t, patch);
      if (Object.keys(issued).length) issuedTokens.set(t.id, issued);
      t.enabled = merged.enabled ?? true;
      // An explicit resume clears the breaker, as setEnabled does.
      if (patch.enabled === true) delete t.tripped;
      if (cadence.kind === "at" && (patch.kind !== undefined || patch.at !== undefined || patch.cadence !== undefined)) {
        t.runs = 0; // re-arm one-shots on reschedule
      }
      if (patch.notebook !== undefined) writeNotebook(t, patch.notebook, now());
      if (duties) writeDuties(t, duties);
      rearm(t, now());
      t.updatedAt = now();
      save();
      return t;
    },
    remove(id) {
      const before = tasks.length;
      const removed = tasks.find((t) => t.id === id);
      if (removed) {
        archiveOf(removed).deleteAgent(id);
        tasks = tasks.filter((t) => t.id !== id);
        queuedNext.delete(id);
        save();
        opts.onRemoved?.(removed);
      }
      return tasks.length !== before;
    },
    setEnabled(id, enabled) {
      const t = mustGet(id);
      if (t.source === "loop-file") {
        if (enabled && t.trustState !== "trusted-current-version") {
          throw err("trust the current loop version before activating it", "content-trust-required");
        }
        // Local override; the file's enabled flag stays authoritative on disk.
        t.enabledOverride = enabled;
      }
      t.enabled = enabled;
      // Resuming is the explicit decision a tripped agent waits for.
      if (enabled) delete t.tripped;
      if (enabled && t.cadence.kind === "at") t.runs = 0; // re-enable re-arms the one-shot
      rearm(t, now());
      t.updatedAt = now();
      save();
      return t;
    },
    async runNow(id, runOpts) {
      const t = mustGet(id);
      if (t.source === "loop-file" && t.trustState !== "trusted-current-version") {
        throw err("this repository-managed loop version is blocked pending trust", "content-trust-required");
      }
      const input = runOpts?.input?.trim().slice(0, INPUT_LIMIT);
      const attachments = validateRunAttachments(runOpts?.attachments);
      const clientId = validateClientId(runOpts?.clientId);
      const continuation = runOpts?.continuation;
      if (continuation !== undefined && !isAgentContinuation(continuation)) throw err(`continuation must be ${CONTINUATION_VALUES}`);
      // An explicit session is the person resuming a conversation: only with
      // `continue`, and never for an agent bound to a chosen session.
      const chosen = typeof runOpts?.sessionId === "string" && runOpts.sessionId ? runOpts.sessionId : undefined;
      if (runOpts?.sessionId !== undefined && !chosen) throw err("sessionId must be a session id");
      if (chosen && continuation !== "continue") throw err("sessionId is only accepted with continuation continue");
      if ((continuation === "new" || continuation === "close" || chosen) && targetModeOf(t) === "existing-session") {
        throw err("This agent always works in the session chosen for it, so a message cannot start or close a new conversation.");
      }
      if (((continuation && continuation !== "auto") || chosen) && t.conversations === "auto") {
        throw err(AUTO_CONVERSATIONS_REFUSAL);
      }
      await fire(t, t, {
        trigger: "manual",
        ...personStart(input, attachments, clientId, validateShown(runOpts?.shown)),
        // `auto` is the default, not a choice: it never overrides one.
        ...(continuation && continuation !== "auto" ? { continuation } : {}),
        ...(chosen ? { thread: { sessionId: chosen, resume: true } } : {}),
      });
      return t;
    },
    async closeConversation(id, closeOpts) {
      const t = mustGet(id);
      if (t.conversations === "auto") throw err(AUTO_CONVERSATIONS_REFUSAL);
      if (t.source === "loop-file" && t.trustState !== "trusted-current-version") {
        throw err("this repository-managed loop version is blocked pending trust", "content-trust-required");
      }
      const input = closeOpts.input?.trim().slice(0, INPUT_LIMIT);
      const attachments = validateRunAttachments(closeOpts.attachments);
      const clientId = validateClientId(closeOpts.clientId);
      if (targetModeOf(t) === "existing-session") {
        throw err("This agent always works in the session chosen for it, so its conversation cannot be closed.");
      }
      return serially(t.id, async () => {
        if (alreadyHas(t, clientId)) return t;
        if (paused()) throw err("Agents are not running right now (Polyth is stopping or restarting them). Try again in a moment.", "unavailable");
        // One conversation at a time: a closing run must not land beside a
        // run in progress, and the message must not overtake a waiting start.
        if (running.get(t.id) || queuedNext.has(t.id) || t.queuedStart) {
          throw err("The agent is working or a message already waits for it. Try again once it has started.", "busy");
        }
        if (!closeOpts.sessionId) throw err("There is no conversation to close");
        // The closing run is the only run the person gets here, and the
        // message waits behind it: started directly, not through the
        // overlap policy, which could skip it.
        const closing = execute(t, t, {
          trigger: "manual",
          closing: true,
          thread: { sessionId: closeOpts.sessionId, resume: true },
        });
        track(t.id, closing.settled);
        await admittedOrLate(closing.admitted);
        // Nothing to carry (a close on its own): the closing run is the only
        // thing that starts.
        if (!input && !attachments.length) return t;
        // The person's message: a durable waiting start whose target is a new
        // conversation with the reason "closed". sendPersonalOp joins the
        // queue behind the closing run (or starts it if that already ended).
        await sendPersonalOp(t, t, {
          trigger: "manual",
          ...personStart(input, attachments, clientId),
          thread: { reason: "closed" },
        });
        return t;
      });
    },
    async tick() {
      // Stopped: due runs fire after start(); their clocks did not move.
      if (paused()) return 0;
      const t0 = now();
      if (t0 - lateCheckedAt >= LATE_CHECK_MS) void checkLateReports().catch(() => {});
      // A budget trip lifts by itself once the 24-hour window has room again.
      for (const t of tasks) {
        if (t.tripped?.reason !== "budget" || budgetExceeded(t, t0)) continue;
        delete t.tripped;
        rearm(t, t0);
        t.updatedAt = t0;
        save();
      }
      const due = tasks.filter((t) => t.enabled && !t.parseError && !t.tripped
        && (t.source !== "loop-file" || t.trustState === "trusted-current-version")
        && t.nextRunAt !== null && t.nextRunAt <= t0);
      let fired = 0;
      // Started together: each is marked as running before the next is looked
      // at, and none waits for another's session to be admitted.
      const starts: Promise<void>[] = [];
      for (const t of due) {
        const late = missedBy(t, t0);
        if (late && t.catchUp === "skip") {
          skipMissed(t, t0);
          continue;
        }
        const overBudget = budgetExceeded(t, t0);
        if (overBudget) {
          t.tripped = { reason: "budget", message: overBudget, at: t0 };
          recordSkip(t, overBudget);
          disarm(t);
          t.updatedAt = t0;
          save();
          continue;
        }
        if (running.size >= maxConcurrent && !running.has(t.id)) {
          recordSkip(t, `${running.size} agent runs already in progress; skipped to protect the host.`);
          t.nextRunAt = computeNextRun({ ...t, lastRunAt: t0 }, t0);
          save();
          continue;
        }
        starts.push(fire(t, t, { trigger: "schedule", ...(late ? { late: true } : {}) }));
        fired += 1;
      }
      // Heartbeats: checks inside the rolling conversation, or light ones beside it. A beat
      // missed while Polyth was down is not caught up; the next one is.
      for (const t of tasks) {
        if (!t.heartbeat || typeof t.nextBeatAt !== "number" || t.nextBeatAt > t0 || !wakeable(t)) continue;
        const overBudget = budgetExceeded(t, t0);
        if (overBudget) {
          t.tripped = { reason: "budget", message: overBudget, at: t0 };
          disarm(t);
          t.updatedAt = t0;
          save();
          continue;
        }
        // A beat is a glance: while the agent works, or the host is at its
        // limit, it moves on to the next one without a journal entry.
        if (running.has(t.id) || running.size >= maxConcurrent) {
          t.nextBeatAt = computeNextBeat({ ...paceOf(t), lastBeatAt: t0 }, t0, random);
          save();
          continue;
        }
        assessSoon(t);
        starts.push(fire(t, t, { trigger: "heartbeat" }));
        fired += 1;
      }
      await Promise.all(starts);
      return fired;
    },
    preview(cadence, count = 5, until) {
      const c = cadenceOf({ projectId: "x", prompt: "x", cadence }, minCronMinutes);
      const upTo = until !== undefined && Number.isFinite(until) ? until : null;
      const limit = upTo !== null ? PREVIEW_UNTIL_LIMIT : Number.isFinite(count) ? Math.max(1, Math.min(Math.floor(count), PREVIEW_COUNT_LIMIT)) : 5;
      const within = (runs: number[]) => (upTo === null ? runs : runs.filter((at) => at <= upTo));
      if (c.kind === "at") return { runs: [c.at], description: `Once, at ${new Date(c.at).toISOString()}` };
      if (c.kind === "every") {
        const t0 = now();
        return {
          runs: within(Array.from({ length: limit }, (_, i) => t0 + (i + 1) * c.everyMinutes * 60_000)),
          description: `Every ${c.everyMinutes} minute${c.everyMinutes === 1 ? "" : "s"}`,
        };
      }
      return {
        runs: nextRuns(c.expression, c.timeZone, now(), limit, upTo ?? undefined),
        description: `${describeCron(c.expression)} (${c.timeZone})`,
      };
    },
    runsOf(id, limit = 50) {
      return (mustGet(id).history ?? []).slice(0, Math.max(1, Math.min(limit, HISTORY_LIMIT)));
    },
    syncLoops(projectId, scan, syncOpts) {
      const errors: Array<{ path: string; error: string }> = [];
      const seenIds = new Set<string>();
      // The background scan runs for every project once a minute and almost
      // always finds what it found before. Remember what this project's part
      // of the document looked like, so an unchanged scan writes nothing.
      // `updatedAt` is stamped by every scan, so alone it says nothing changed.
      const loopTasksOf = (): string => JSON.stringify(
        tasks.filter((t) => t.projectId === projectId && t.source === "loop-file"),
        (key, value: unknown) => key === "updatedAt" ? undefined : value);
      const errorsOf = (): string => JSON.stringify((loopErrorsByProject[projectId] ?? [])
        .map((e) => [e.path, e.error, e.firstSeenAt, e.dismissed === true]));
      const before = `${loopTasksOf()}\n${errorsOf()}`;
      for (const file of scan) {
        if (!file.loop) {
          if (file.parseError) {
            errors.push({ path: file.path, error: file.parseError });
            // A broken file keeps its existing last-approved task/history but
            // changed bytes immediately invalidate execution.
            const existing = tasks.find((t) => t.projectId === projectId && t.source === "loop-file" && t.sourcePath === file.path);
            if (existing) {
              existing.parseError = file.parseError;
              if (existing.loopId) seenIds.add(existing.loopId);
              if (file.digest && file.digest !== existing.sourceDigest) {
                existing.sourceDigest = file.digest;
                existing.trustState = existing.trustReceipt ? "changed-since-trust" : "untrusted";
                existing.pendingVersion = observedPending(file, now(), ["content"]);
                existing.enabled = false;
                disarm(existing);
                existing.updatedAt = now();
              }
            }
          }
          continue;
        }
        const loop = file.loop;
        seenIds.add(loop.id);
        let t = tasks.find((x) => x.projectId === projectId && x.source === "loop-file" && x.loopId === loop.id);
        if (!t) {
          const spaceId = opts.spaceOf?.(projectId);
          t = {
            id: randomUUID(),
            projectId,
            ...(spaceId ? { spaceId } : {}),
            prompt: loop.prompt,
            kind: "cron",
            cadence: loop.cron
              ? { kind: "cron", expression: loop.cron, timeZone: loop.timeZone }
              : { kind: "every", everyMinutes: 60 },
            enabled: false,
            createdAt: now(),
            updatedAt: now(),
            nextRunAt: null,
            runs: 0,
            source: "loop-file",
            sourcePath: file.path,
            sourceDigest: file.digest,
            loopId: loop.id,
            trustState: "untrusted",
            pendingVersion: observedPending(file, now(), ["initialVersion"]),
            ...(loop.agentProfile ? { agentProfile: loop.agentProfile } : {}),
            ...(loop.title ? { title: loop.title } : {}),
          };
          // Before the first approval the file's own settings are shown as-is.
          if (loop.file) applyLoopExecutable(t, loop);
          mirrorCadence(t);
          tasks.push(t);
          continue;
        }

        const fields = changedLoopFields(t, loop, file.path);
        const currentSubject: ContentTrustSubject = {
          spaceId: t.trustReceipt?.spaceId ?? "__untrusted__",
          projectId,
          sourceKind: sourceKindOf(file.path),
          sourceIdentity: file.path,
          contentDigest: file.digest,
          semanticDigest: loopSemanticDigest(loop),
        };
        const trustedCurrent = !!t.trustReceipt
          && contentTrustMatches(t.trustReceipt, currentSubject, "current-version");

        t.sourcePath = file.path;
        t.sourceDigest = file.digest;
        delete t.parseError;

        if (trustedCurrent) {
          // Rehydrating from exact approved bytes is safe and repairs stale
          // persisted projections without broadening authorization.
          const beat = JSON.stringify(t.heartbeat);
          const beatAt = t.nextBeatAt;
          applyLoopExecutable(t, loop);
          t.trustState = "trusted-current-version";
          delete t.pendingVersion;
          delete t.rejectedSourceDigest;
          t.enabled = t.enabledOverride ?? loop.enabled;
          rearm(t, now());
          // A scan that changed nothing does not draw a random beat again.
          if (t.heartbeat?.random && t.nextBeatAt && beatAt && JSON.stringify(t.heartbeat) === beat) t.nextBeatAt = beatAt;
        } else {
          // Before the first approval there is no trusted snapshot to preserve,
          // so current parsed content may be displayed. Once a receipt exists,
          // repository changes NEVER replace that executable snapshot.
          if (!t.trustReceipt) applyLoopExecutable(t, loop);
          t.trustState = t.trustReceipt ? "changed-since-trust" : "untrusted";
          t.pendingVersion = observedPending(file, now(), fields);
          if (t.rejectedSourceDigest !== file.digest) delete t.rejectedSourceDigest;
          t.enabled = false;
          disarm(t);
        }
        t.updatedAt = now();
      }
      // Managed tasks whose file/id vanished: preserve the existing explicit
      // remove policy. Changed files above retain the last approved history.
      const gone = tasks.filter((t) =>
        t.projectId === projectId && t.source === "loop-file" && t.loopId && !seenIds.has(t.loopId));
      for (const t of gone) { archiveOf(t).deleteAgent(t.id); opts.onRemoved?.(t); }
      tasks = tasks.filter((t) => !gone.includes(t));
      // Persist diagnostics: a clean scan clears them, an identical error
      // keeps its firstSeenAt (and dismissal, unless the rescan was explicit).
      const prevErrors = loopErrorsByProject[projectId] ?? [];
      loopErrorsByProject[projectId] = errors.map((e) => {
        const old = prevErrors.find((p) => p.path === e.path && p.error === e.error);
        return {
          path: e.path,
          error: e.error,
          firstSeenAt: old?.firstSeenAt ?? now(),
          lastSeenAt: now(),
          ...(old?.dismissed && !syncOpts?.explicit ? { dismissed: true } : {}),
        };
      });
      // `lastSeenAt` and `updatedAt` move on every scan; alone they are not
      // worth a write (the first scan after a restart sets them again).
      if (`${loopTasksOf()}\n${errorsOf()}` !== before) save();
      return {
        tasks: tasks.filter((t) => t.projectId === projectId && t.source === "loop-file"),
        errors,
      };
    },
    trustLoopVersion(id, spaceId, file) {
      const t = mustGet(id);
      if (t.source !== "loop-file" || !t.loopId || !t.sourcePath || !file.loop) {
        throw err("task is not a valid repository-managed loop", "invalid-input");
      }
      if (file.path !== t.sourcePath || file.loop.id !== t.loopId
        || !file.digest || file.digest !== t.sourceDigest) {
        throw err("loop changed again; refresh and review the current version", "content-trust-changed");
      }
      t.trustReceipt = issueContentTrustReceipt(trustSubject(t, file, spaceId), "current-version", now());
      applyLoopExecutable(t, file.loop);
      t.trustState = "trusted-current-version";
      delete t.pendingVersion;
      delete t.rejectedSourceDigest;
      delete t.parseError;
      t.enabled = t.enabledOverride ?? file.loop.enabled;
      t.updatedAt = now();
      rearm(t, now());
      save();
      return t;
    },
    async runLoopVersionOnce(id, spaceId, file) {
      const t = mustGet(id);
      if (t.source !== "loop-file" || !t.loopId || !t.sourcePath || !file.loop) {
        throw err("task is not a valid repository-managed loop", "invalid-input");
      }
      if (file.path !== t.sourcePath || file.loop.id !== t.loopId
        || !file.digest || file.digest !== t.sourceDigest) {
        throw err("loop changed again; refresh and review the current version", "content-trust-changed");
      }
      const executable: ScheduleTask = structuredClone(t);
      applyLoopExecutable(executable, file.loop);
      Object.assign(executable, {
        enabled: true,
        sourceDigest: file.digest,
        trustReceipt: issueContentTrustReceipt(trustSubject(t, file, spaceId), "once", now()),
        trustState: "trusted-current-version",
      });
      await fire(t, executable, { trigger: "manual" });
      // Persistent authorization and executable fields remain exactly as they
      // were before this one-shot execution.
      t.enabled = false;
      disarm(t);
      save();
      return t;
    },
    rejectLoopVersion(id) {
      const t = mustGet(id);
      if (t.source !== "loop-file" || !t.sourceDigest) {
        throw err("task is not a repository-managed loop", "invalid-input");
      }
      t.rejectedSourceDigest = t.sourceDigest;
      t.enabled = false;
      disarm(t);
      t.updatedAt = now();
      save();
      return t;
    },
    loopErrors(projectId) {
      const all = projectId
        ? loopErrorsByProject[projectId] ?? []
        : Object.values(loopErrorsByProject).flat();
      return all.filter((e) => !e.dismissed).map((e) => ({ path: e.path, error: e.error }));
    },
    dismissLoopError(projectId, path) {
      const e = (loopErrorsByProject[projectId] ?? []).find((x) => x.path === path && !x.dismissed);
      if (!e) return false;
      e.dismissed = true;
      save();
      return true;
    },
    assignSpaces() {
      const moved = assignSpaces();
      if (moved) save();
      return moved;
    },
    start() {
      if (phase === "running" || phase === "starting") return;
      const gen = generation;
      // Only a stop() released observers; live ones (a start from `idle`)
      // keep following under their controller.
      const released = observers.signal.aborted;
      if (released) observers = new AbortController();
      phase = "starting";
      const begin = (): void => {
        // A stop() meanwhile cancels this start.
        if (gen !== generation || phase !== "starting") return;
        phase = "running";
        // Runs left `running` by a previous process (or a previous enable):
        // resume following an admitted turn; a run that never confirmed its
        // admission cannot be followed and is never replayed. A run still in
        // admission (`inFlight`) follows itself once admitted.
        let changed = false;
        for (const t of tasks) {
          for (const rec of t.history ?? []) {
            if (rec.status !== "running") continue;
            const letting = watching.get(rec.runId);
            if (letting?.signal.aborted) {
              // Its released observer is still letting go past the wait: the
              // run is followed again once it has, and counts as at work
              // meanwhile, so nothing saved goes ahead of it.
              track(t.id, letting.watched.then(() => {
                if (phase !== "running" || rec.status !== "running") return undefined;
                // Another restart's chain may have followed it first: wait
                // for that follower instead.
                return inFlight.has(rec.runId) ? watching.get(rec.runId)?.watched : observe(t, rec, true);
              }));
              continue;
            }
            if (inFlight.has(rec.runId)) continue;
            if (opts.runner.settle && rec.sessionId) {
              track(t.id, observe(t, rec, true));
            } else {
              rec.status = "unknown";
              rec.finishedAt = now();
              rec.error = "Polyth stopped before this run's result was confirmed.";
              delete rec.activity;
              t.lastError = rec.error;
              changed = true;
            }
          }
        }
        if (changed) save();
        // The person's messages saved while a run worked or the service was
        // stopped: they wait for the resumed run, or start now. Never
        // dispatched yet, so this sends them once; it replays nothing.
        for (const t of tasks) resumeWaiting(t);
        // A turn already open in an agent's newest conversations (started
        // while nothing listened) is followed from here.
        for (const t of tasks) {
          const recent = new Set([t.lastSessionId, ...(t.history ?? []).slice(0, 10).map((run) => run.sessionId)]);
          for (const sessionId of recent) if (sessionId) void followOutside(sessionId, { open: true }).catch(() => {});
        }
        for (const t of tasks) for (const rec of [...(t.history ?? [])]) void keepNotes(t, rec);
        armEvents();
        timer = setInterval(() => {
          void this.tick().catch(() => {});
        }, tickMs);
        timer.unref?.();
      };
      // Observers a stop() released may still be letting go of their runs
      // (and of `inFlight`): reconcile once they have, so each such run is
      // followed again from its session instead of being skipped.
      const releasing = released
        ? [...watching.values()].filter((follower) => follower.signal.aborted).map((follower) => follower.watched)
        : [];
      if (!releasing.length) {
        begin();
        return;
      }
      let bound: ReturnType<typeof setTimeout> | undefined;
      void Promise.race([
        Promise.allSettled(releasing),
        new Promise<void>((resolve) => {
          bound = setTimeout(resolve, opts.releaseWaitMs ?? RELEASE_WAIT_MS);
          bound.unref?.();
        }),
      ]).then(() => {
        clearTimeout(bound);
        begin();
      });
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      phase = "stopped";
      if (eventTimer) clearTimeout(eventTimer);
      eventTimer = null;
      // The newest step is in memory; the next save (or start) writes it.
      if (activityTimer) clearTimeout(activityTimer);
      activityTimer = null;
      // Nothing waiting starts now: the observers' release ends the runs
      // they wait for early. The person's starts stay saved for start();
      // a wake that waited in memory only is gone, and says so.
      generation += 1;
      let dropped = false;
      for (const [taskId, entry] of queuedNext) {
        const task = tasks.find((t) => t.id === taskId);
        // The person's start is saved (or about to be, mid-queueing).
        if (!task || (entry.executable === task && (task.queuedStart || personal(entry.start)))) continue;
        const { trigger, events } = entry.start;
        pushHistory(task, {
          runId: randomUUID(), startedAt: now(), finishedAt: now(), status: "skipped", trigger,
          error: "Not run: Polyth stopped the agents before this queued wake could start.",
          ...(events?.length ? { events: events.map(describeEvent) } : {}),
        });
        dropped = true;
      }
      queuedNext.clear();
      if (dropped) save();
      observers.abort();
      for (const archive of ownArchives.values()) archive.close();
    },
  };
}

/** Schema of the saved documents. 5: an event run's script note is its
 *  `note`, no longer its `input`. 6: a run that settled before its late
 *  report came is read again (`lateReport`). */
const SCHEMA_VERSION = 6;

/** Before schema 5 an event run kept its script's note in `input`. Moves it
 *  to `note`; returns how many records moved. */
function moveScriptNotes(tasks: readonly ScheduleTask[]): number {
  let moved = 0;
  for (const t of tasks) {
    for (const run of t.history ?? []) {
      if (run.trigger !== "event" || run.note !== undefined || typeof run.input !== "string") continue;
      run.note = run.input;
      delete run.input;
      moved += 1;
    }
  }
  return moved;
}

/** Before schema 6 a run settled on the turn that ended to wait for its
 *  background work, so the report written after the wake never reached its
 *  record. Marks each agent's newest finished runs to be read again once;
 *  returns how many. */
function markLateReports(tasks: readonly ScheduleTask[]): number {
  let marked = 0;
  for (const t of tasks) {
    let seen = 0;
    for (const run of t.history ?? []) {
      if (run.status !== "ok" || !run.sessionId || run.markerSeq === undefined || run.lateReport) continue;
      if (seen++ >= LATE_BACKFILL_RUNS) break;
      run.lateReport = "backfill";
      marked += 1;
    }
  }
  return marked;
}

/** A saved document. `migrated`: it predates the current schema and loading
 *  changed it, so it should be saved again (once). */
function load(file: string): { tasks: ScheduleTask[]; loopErrors: Record<string, ScheduleLoopError[]>; migrated: boolean } {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      v?: unknown;
      tasks?: ScheduleTask[];
      loopErrors?: Record<string, ScheduleLoopError[]>;
    };
    const tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
    const current = typeof parsed.v === "number" && parsed.v >= SCHEMA_VERSION;
    // Both run: neither may be skipped because the other changed something.
    const moved = current ? 0 : moveScriptNotes(tasks);
    const marked = current ? 0 : markLateReports(tasks);
    return {
      tasks,
      loopErrors: parsed.loopErrors && typeof parsed.loopErrors === "object" ? parsed.loopErrors : {},
      migrated: moved + marked > 0,
    };
  } catch {
    return { tasks: [], loopErrors: {}, migrated: false };
  }
}
