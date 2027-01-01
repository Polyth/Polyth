// Render-model types shared by reduce.ts and the per-family reducers.
import type {
  AttachmentRef,
  FusionDto,
  JsonObject,
  ModelRef,
  MultirunDto,
  OutgoingEffect,
  PermissionHoldCancelledData,
  RateLimitScope,
  SessionPerson,
  SettingsChangeCard,
  TokenUsage,
  WorkflowRunDto,
} from "@polyth/contracts";
import type { PermissionHold } from "@polyth/session/permission-hold";

export interface UserMsg {
  kind: "user";
  id: string;
  eventSeq: number;
  text: string;
  raw?: string;
  attachments?: AttachmentRef[];
  undone?: boolean;
  rewindMarkerSeq?: number;
  time: number;
  /** Who wrote it, in a session several people share. Absent on messages
   *  recorded before authorship and on agent/system prompts. */
  author?: SessionPerson;
  /** Prior-epoch turn-submit whose outcome stayed unknown or was fenced. */
  uncertain?: boolean;
  /** Mutation counter: reduceEvent updates messages IN PLACE, so identity
   *  checks can't see changes. Every in-place mutation bumps `rev`; row
   *  memoization captures it as a scalar prop at render time. */
  rev?: number;
}

export interface AssistantMsg {
  kind: "assistant";
  id: string; // partId
  partId: string;
  eventSeq: number;
  text: string;
  reasoning: string;
  /** Wall-clock bounds of the reasoning stream (first/last reasoning chunk),
   *  used by the collapsed "Thought for …" label. Absent when the log carries
   *  only a final assistant/message with pre-merged reasoning. */
  reasoningStartedAt?: number;
  reasoningEndedAt?: number;
  finalized: boolean; // assistant/message seen
  model?: ModelRef;
  agent?: string;
  harnessId?: string;
  runtimeLegId?: string;
  profileId?: string;
  /** The Relay member account that ran this answer's turn. */
  viaAccount?: string;
  tokens?: TokenUsage;
  cost?: number;
  undone?: boolean;
  rewindMarkerSeq?: number;
  time: number;
  /** Start and first output (chunk, reasoning or tool call) of the turn
   *  this reply belongs to, stamped when the reply appears: an older answer
   *  keeps its time to first token once `RenderModel.turn` moves on. */
  turnStartedAt?: number;
  turnFirstOutputAt?: number;
  /** Final `assistant/message.time` — the semantic completion time, distinct
   *  from `time` (the first streamed chunk) */
  completedAt?: number;
  /** Time of the prompt the chat does not draw (an agent's wake, a hidden
   *  retry) that opened this reply's turn: the turn starts there, as it would
   *  at a drawn prompt, so its footer does not measure from the reply. */
  hiddenPromptAt?: number;
  /** The provider's own limit line ("You've hit your limit · resets …") that
   *  closed a rate-limited turn. The resume notice says the same, so the
   *  timeline does not render it as an answer. */
  providerNotice?: true;
  /** See UserMsg.rev. */
  rev?: number;
}

export interface ToolMsg {
  kind: "tool";
  id: string; // callId
  callId: string;
  eventSeq: number;
  tool: string;
  input: JsonObject;
  output?: string;
  error?: string;
  title?: string;
  metadata?: JsonObject;
  /** `pending` is queued but not started; `running` begins at `tool/started`. */
  status: "pending" | "running" | "done" | "error";
  undone?: boolean;
  rewindMarkerSeq?: number;
  time: number;
  finishTime?: number;
  changedFiles?: string[];
  /** A command the person ran from the composer with `!`: its own timeline
   *  row, never part of an agent's activity block. */
  composerShell?: boolean;
  /** A person pressed Keep running (`tool/keep-running`): the server's silence
   *  stop is off for this call; only the hard ceiling remains. */
  keptRunning?: true;
  /** A judge, not a person, kept it (`tool/keep-running` with `via: "judge"`). */
  keptBy?: "judge";
  /** Stopped while it still waited for approval: it never did anything. */
  neverRan?: true;
  /** See UserMsg.rev. */
  rev?: number;
}

export interface TaskActivityMsg {
  kind: "task";
  id: string;
  eventSeq: number;
  taskId: string;
  text: string;
  action: "created" | "started" | "completed" | "failed";
  undone?: boolean;
  rewindMarkerSeq?: number;
  time: number;
  /** See UserMsg.rev. */
  rev?: number;
}

export interface GithubConflictMsg {
  kind: "github-conflict";
  id: string;
  eventSeq: number;
  prNumber: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  undone?: boolean;
  rewindMarkerSeq?: number;
  time: number;
  /** See UserMsg.rev. */
  rev?: number;
}

export interface NoticeMsg {
  kind: "notice";
  id: string;
  eventSeq: number;
  topic: "isolation-merged" | "isolation-discarded" | "isolation-started" | "project-moved" | "turn-incomplete" | "turn-stopped-by-chat" | "request-cancelled" | "person-left";
  /** Person left: who it was, as the event named them. */
  person?: string;
  /** Turn stopped by chat: the agent chat that cancelled this turn. */
  bySessionId?: string;
  /** Request cancelled: what the agent had asked for, as its card named it. */
  request?: string;
  /** Turn incomplete: no reply (`empty`) or the output limit (`length`). */
  incompleteKind?: "empty" | "length";
  /** Turn incomplete: Polyth already sent its one hidden continuation. */
  autoContinued?: boolean;
  /** Project moved: names at the time of the move; the log outlives them. */
  fromProject?: string;
  toProject?: string;
  branch?: string;
  commit?: string;
  /** Isolation started: uncommitted paths left in the original checkout. */
  uncommitted?: number;
  /** A discard that left an unchanged isolation: nothing was thrown away. */
  returned?: boolean;
  undone?: boolean;
  rewindMarkerSeq?: number;
  time: number;
  rev?: number;
}

/** An agent's question and the person's reply, kept in the conversation at
 *  the point it was asked. `eventSeq` is the ask; `answeredSeq` is the reply,
 *  which is the rewind point that lets the answer be edited like a prompt. */
export interface QuestionMsg {
  kind: "question";
  id: string;
  eventSeq: number;
  requestId: string;
  questions: JsonObject[];
  status: "pending" | "answered" | "rejected";
  /** Rejected because the work was stopped, not because a person declined. */
  cancelled?: true;
  answers?: JsonObject;
  answeredSeq?: number;
  answeredAt?: number;
  /** Set on a parent's mirror of a subagent's question: the child that asked. */
  sourceSessionId?: string;
  /** The active (or replaced) rewind that cut this answer off. */
  answerRewindMarkerSeq?: number;
  /** The rewound answer was replaced by a later message. */
  answerReplaced?: boolean;
  undone?: boolean;
  rewindMarkerSeq?: number;
  time: number;
  rev?: number;
}

/** People talking to people in a session. Never a prompt, never agent
 *  activity and never model-visible (except an explicit `carryToAgent`). */
export interface PersonMessageMsg {
  kind: "person-message";
  id: string;
  eventSeq: number;
  text: string;
  /** Attachments the author sent with the message, as prepared server-side. */
  attachments?: AttachmentRef[];
  author?: SessionPerson;
  mentions: SessionPerson[];
  carryToAgent?: boolean;
  /** A carried message a later prompt has already handed to the agent. */
  delivered?: boolean;
  /** The message asks someone to open the chat to the people it names. */
  accessRequest?: {
    people: SessionPerson[];
    approver: SessionPerson;
    /** The answer, once there is one. */
    outcome?: "shared" | "declined";
  };
  /** The message asks whoever manages the chat to archive or delete it. */
  chatRequest?: {
    action: "archive" | "delete";
    approver: SessionPerson;
    /** The answer, once there is one; a deleted chat has no history left. */
    outcome?: "archived" | "declined";
    /** Who answered. */
    by?: SessionPerson;
  };
  /** Same author as the message just before, within a few minutes: the row
   *  drops its repeated name. */
  continuation?: boolean;
  /** The next message continues this one's run: only the run's last bubble
   *  carries the tail and the author's mark. */
  continued?: boolean;
  /** The first message, or the first after a quiet stretch or a new day:
   *  a centered time divider opens it. */
  timeBreak?: boolean;
  replyToSeq?: number;
  /** The send's id, when the author's client named one: the local stand-in
   *  shown while the message was in flight carries the same id. */
  clientOperationId?: string;
  /** A local stand-in: sent, its event not back yet. Never in a reduced model. */
  pending?: boolean;
  undone?: boolean;
  rewindMarkerSeq?: number;
  time: number;
  rev?: number;
}


/** An agent session started from this conversation; rendered as a link card. */
export interface ConversationStartedMsg {
  kind: "conversation-started";
  id: string;
  eventSeq: number;
  sessionId: string;
  title: string;
  sourceSeqs: number[];
  startedBy?: SessionPerson;
  undone?: boolean;
  rewindMarkerSeq?: number;
  time: number;
  rev?: number;
}

/** `session/seed`: the message this chat was started from, shown at its top
 *  as a folded preview of that message. */
export interface SessionSeedMsg {
  kind: "seed";
  id: string;
  eventSeq: number;
  role: "user" | "assistant";
  text: string;
  undone?: boolean;
  rewindMarkerSeq?: number;
  time: number;
  rev?: number;
}

export type RenderMessage = UserMsg | AssistantMsg | ToolMsg | TaskActivityMsg | GithubConflictMsg | NoticeMsg | QuestionMsg | PersonMessageMsg | ConversationStartedMsg | SessionSeedMsg;

export interface PendingPermission {
  sessionId: string;
  requestId: string;
  permission: string;
  patterns: string[];
  tool?: string;
  status: "pending" | "resolved";
  reply?: "once" | "always" | "reject";
  /** Resolved by the session's auto-accept policy, not a human click. */
  auto?: boolean;
  /** No automatic policy answers it, Full access included: a composer-shell
   *  confirmation for the user's own command, or a request the server marked
   *  `manual` (a Credential Vault run). */
  manual?: boolean;
  time: number;
  /** Server-generated, secret-redacted preview (old events lack it).
   *  `reasons` are stable codes for a high risk; Auto-Approve never answers
   *  such a request, so a person sees it even while Auto-Approve is on. */
  preview?: {
    title: string;
    lines: string[];
    risk?: "low" | "medium" | "high";
    reasons?: string[];
    /** Auto-Approve's Judgment second opinion held the request (`outside-task`): its chance, 0..1. */
    scopeCheck?: { probability: number };
  };
  /** A change of Polyth's own settings, which allowing it makes. */
  change?: SettingsChangeCard;
  allowedScopes?: Array<"once" | "session" | "project">;
  /** It reaches somebody outside: `once` holds it for ten seconds first. */
  outgoing?: OutgoingEffect;
  /** Let out and still here: leaves at `until` (server clock), or stands still. */
  held?: PermissionHold;
  /** Held before and open again: a person took it back, or the server says why. */
  back?: "person" | NonNullable<PermissionHoldCancelledData["reason"]>;
  /** When an outgoing one was resolved, by the server's clock. */
  closedAt?: number;
  /** How often a person changed what it sends. */
  edits?: number;
  /** The turned-down request this one rewrites. */
  revises?: string;
  /** Turned down with these words: the agent is asked to rewrite it. */
  revise?: string;
  /** Set on a parent's mirror of a subagent's request: the child that asked. */
  sourceSessionId?: string;
  /** A person handed this request to the parent session's agent. */
  delegated?: boolean;
}

export interface PendingQuestion {
  sessionId: string;
  requestId: string;
  questions: JsonObject[];
  status: "pending" | "answered" | "rejected";
  answers?: JsonObject;
  /** Set on a parent's mirror of a subagent's question: the child that asked. */
  sourceSessionId?: string;
  time: number;
}

export interface PendingSecret {
  sessionId: string;
  requestId: string;
  handle: string;
  label: string;
  purpose?: string;
  kind?: string;
  existing?: boolean;
  status: "pending" | "resolved";
  action?: "saved" | "dismissed";
  time: number;
}

export type GoalVerdict = "keep" | "done" | "stuck";

export interface GoalState {
  objective: string;
  status: "active" | "paused" | "completed" | "stuck" | "stopped";
  continuations: number;
  maxContinuations: number;
  tokensUsed: number;
  budgetTokens: number;
  lastVerdict?: GoalVerdict;
  lastReason?: string;
  stuckStreak: number;
  updatedAt: number;
  waitingFor?: string[];
  auditRevision?: string;
}

export interface Totals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface ContextUsageState {
  /** Fresh (uncached) input tokens of the most recent request. */
  inputTokens: number;
  /** Cached prompt tokens read back on the most recent request. */
  cacheReadTokens: number;
  /** Prompt tokens written to the cache on the most recent request. */
  cacheWriteTokens: number;
  model?: ModelRef;
  harnessId?: string;
}

export type ContextGauge =
  | {
      known: true;
      inputTokens: number;
      contextTokens: number;
      percent: number;
      level: "green" | "yellow" | "red";
      quality: "native" | "derived" | "estimated";
    }
  | {
      known: false;
      inputTokens: number;
      contextTokens: number | null;
      percent: number | null;
      level: "unknown" | "fraction";
      quality?: "native" | "derived" | "estimated" | "unknown" | "fraction";
      /** Explicitly false when telemetry supplies only a limit or fraction. */
      hasTokenCount?: false;
    };

/** Provider capacity stop with a scheduled server-side auto-resume. Present
 *  on a failed turn only while the wait is pending; cleared when the resend
 *  starts or the user cancels. */
export interface TurnLimitState {
  scope: RateLimitScope;
  provider?: string;
  /** Provider-advised wait in seconds, when the error carried one. */
  retryAfterSec?: number;
  /** ms epoch the server will resend the last message. Absent when the stop is
   *  not auto-resumable and only a model switch can clear it. */
  resumeAt?: number;
  /** 1 on the first hit for this message, higher on repeats. */
  attempt: number;
  /** Bounded retry program: the server stops auto-resending after this many
   *  attempts and the stop settles as an ordinary failure. */
  maxAttempts?: number;
  /** Structured provider refusal that waiting cannot clear. */
  code?: "model-unavailable" | "quota-exhausted";
}

export interface TurnState {
  turnId: string;
  status: "working" | "stopped" | "aborted" | "failed";
  model?: ModelRef;
  agent?: string;
  harnessId?: string;
  runtimeLegId?: string;
  profileId?: string;
  viaAccount?: string;
  reason?: string;
  error?: string;
  /** The harness refused this turn because the conversation no longer fits;
   *  cleared by a compaction, since only that lets the chat continue. */
  contextFull?: true;
  /** Set when `status === "failed"` because the provider is rate-limited. */
  limit?: TurnLimitState;
  /** The stop was a provider limit/refusal. Outlives `limit` (a cancelled
   *  wait or model/harness switch clears that), so the turn never falls back
   *  to the generic failure notice. */
  providerLimited?: true;
  /** Event-derived wall-clock bounds of THIS turn: the footer
   *  duration is `stoppedAt - startedAt`, absent while working or when a
   *  copied/unmatched stop carries no start. */
  startedAt?: number;
  stoppedAt?: number;
  /** First model output of this turn: an assistant or reasoning chunk, a
   *  final message or a tool call. `firstOutputAt - startedAt` is the
   *  turn's time to first token. */
  firstOutputAt?: number;
  /** The turn began before the loaded events, so only the session projection
   *  says it runs (`turnBeforeWindow`). It names no id, model, harness or first
   *  output; every loaded row belongs to it. Never set by a replay. */
  beforeWindow?: true;
  /** This turn's own usage, separate from lifetime totals — a branch child
   *  must not combine inherited totals with a zero-duration pseudo-turn. */
  usage?: { tokens: TokenUsage; cost: number };
}

/** Editable seed carried by an active rewind or a per-message fork marker. */
export interface SeedDraft {
  text: string;
  attachments?: AttachmentRef[];
}

/** Lineage/draft state owned by a `session/forked` marker (per-message fork).
 *  `seedConsumed` flips when a child-origin user/message lands after the
 *  marker, so reload seeds the composer at most once. */
export interface ForkState {
  fromSessionId: string;
  markerSeq: number;
  sourceAtSeq?: number;
  draft?: SeedDraft;
  seedConsumed: boolean;
}

export interface TaskListState {
  listId: string;
  revision: number;
  items: Array<{ id: string; text: string; status: "pending" | "active" | "done" | "failed" }>;
}

export interface SubagentState {
  revision: number;
  agents: Array<{ sessionId: string; label: string; status: string; currentTask?: string }>;
}

/** What an active rollback did to the files on disk (`session/rewound.files`),
 *  reduced to what the marker says. Absent on markers older than file
 *  rollback, and when the files were simply not involved. */
export interface RewindMarkerFiles {
  mode: "restored" | "kept" | "unavailable";
  restored: number;
  kept: number;
  reason?: string;
}


export interface RenderModel {
  messages: RenderMessage[];
  permissions: PendingPermission[];
  questions: PendingQuestion[];
  /** Open questions a package asks the person in this chat (`ask/opened`), by
   *  request. The package draws them; the chat only counts as waiting. */
  asks?: string[];
  secrets: PendingSecret[];
  totals: Totals;
  /** Latest usage sample for the active/last turn; model selection metadata. */
  contextUsage: ContextUsageState | null;
  /** Compacted history stays visible, but is no longer a resident-text estimate. */
  contextEstimateAfterSeq?: number;
  /** Occupancy older than this canonical boundary belongs to the previous context. */
  contextResetAt?: number;
  /** Context-pressure level the server last told the model about since the
   *  latest compaction (user/message `contextPressure`). */
  contextPressureLevel?: number;
  turn: TurnState | null;
  goal: GoalState | null;
  multirun: MultirunDto | null;
  workflowRun: WorkflowRunDto | null;
  /** Sequence of the run's `workflow/run-started`: the card's place in history. */
  workflowRunSeq?: number;
  fusion: FusionDto | null;
  fusionPrompt: string;
  /** Latest revisioned task/subagent snapshots; replay-deterministic. */
  tasks: TaskListState | null;
  subagents: SubagentState | null;
  /** Edit-tool paths from the current/last turn; cleared by the next prompt. */
  changedFiles: string[];
  /** The latest canonical user/message was intentionally omitted from chat. */
  lastUserMessageHidden: boolean;
  /** Time of that omitted prompt while it is the latest (an agent's wake, a
   *  hidden retry); replies it opens carry it as `hiddenPromptAt`. */
  hiddenPromptAt?: number;
  /** A prompt-cache keep-alive turn is open (`user/message.keepAlive`): its
   *  prompt, turn boundaries and reply are maintenance, not conversation, so
   *  they stay out of the chat; its usage still updates context and totals. */
  keepAliveTurn?: boolean;
  /** Active rewind marker. `draft` is replay-derived from the target
   *  `user/message` (raw ?? text + attachments); `restoredText` only appears
   *  when an old marker carried it (compat). */
  rewind: { markerSeq: number; atSeq: number; restoredText?: string; draft?: SeedDraft; files?: RewindMarkerFiles } | null;
  /** Lineage of a `session/forked` child (per-message forks carry a draft). */
  fork: ForkState | null;
  version: number; // bumps on every applied event (cheap change signal)
  /** Bumps only on queue-affecting events (queue/*, delivery/fallback-queued)
   *  so the queue badge refetches per queue change, not per streamed chunk. */
  queueVersion: number;
  /** `session/start-failed`: why a started chat never got its runtime. Gone
   *  once a later prompt is admitted. `promptReturned`: the failure handed a
   *  first prompt (text or attachments) back to the composer; a chat created
   *  without one (an automation's direct create) has nothing to hand back.
   *  `text` is that prompt and `authorId` whose it was, when the event says. */
  startFailure?: {
    code: string; message: string; eventSeq: number; attachments: AttachmentRef[]; promptReturned: boolean;
    text?: string; authorId?: string;
  } | null;
}

