// Which conversation a run joins: a session the agent already talks in, or a
// new one. Browser-safe and pure: the server decides with it when a run starts
// and tells the agent's page the same answer before the person sends.
import type { ContextWindowState } from "@polyth/contracts";
import { DEFAULT_ROTATE_AT } from "./agentPrompt.ts";
import { AGENT_SESSION_PURPOSE } from "./agentSession.ts";
import type { ScheduleTarget, ScheduleTask } from "./index.ts";

/** Where an agent's runs go: a session of their own, an ongoing one, or a chosen one. */
export const contextModeOf = (task: Pick<ScheduleTask, "target" | "sessionId">): ScheduleTarget["mode"] =>
  task.target?.mode ?? (task.sessionId ? "existing-session" : "new-session-per-run");

/** Characters one message to an agent keeps (longer text is cut). The
 *  composer sends no more than this. */
export const AGENT_INPUT_LIMIT = 8_000;

/** What the person asked for with their message. `auto` lets the agent judge;
 *  `close` ends the current conversation (the agent writes down what the next
 *  one must know) and starts a new one for the message. */
export type AgentContinuation = "auto" | "continue" | "new" | "close";

/** Why a run started a new session when it could have continued one. */
export type AgentFreshReason =
  /** The person chose a new conversation. */
  | "asked"
  /** The last exchange ended longer ago than the follow-up window. */
  | "idle"
  /** The charter, model or route changed since that session started. */
  | "instructions-changed"
  /** That session reached the agent's rotation threshold. */
  | "context-full"
  /** That session was compacted and the charter may be gone from it. */
  | "compacted"
  /** The person closed the previous conversation and started this one. */
  | "closed"
  /** That session is gone, archived, outside the agent's project, or (for a
   *  fresh agent) not an agent session. */
  | "unavailable"
  /** There was nothing to continue. */
  | "none"
  /** Automatic conversations: that session went over to another subject, and
   *  then was quiet for `BIG_CELL_IDLE_MS` or had grown by `BIG_CELL_TOKENS`. */
  | "topic-changed";

/** A fresh agent continues the session of its newest exchange this long
 *  after that exchange ended; later, the person's words start a new one. */
export const FOLLOW_UP_WINDOW_MS = 8 * 60 * 60_000;

/** An agent with one owner leaves a session that has grown by this many
 *  tokens, however large the model's window: the next one starts from its
 *  summary. Growth counts from the session's first measure
 *  (`ThreadSession.baseTokens`), so what the harness itself puts in every
 *  session (its prompt, tools, skills) is not held against it. */
export const DEFAULT_CELL_BUDGET_TOKENS = 60_000;
/** A session grown this much is costly to read again once the provider's cache is
 *  gone, so it is left after a shorter quiet time. */
export const BIG_CELL_TOKENS = 20_000;
export const BIG_CELL_IDLE_MS = 60 * 60_000;

/** How an agent's conversations are chosen. `manual` (absent): the person
 *  may pick continue, new, close or an older conversation; `auto`: they never
 *  pick, Polyth decides by time and context. A small model checks each message's
 *  subject after it was sent (`ThreadSession.mixed`), never before. */
export type AgentConversations = "manual" | "auto";

/** What the small model said about a message and the conversation it went
 *  to: `same` subject, a `new` one, or nothing usable (`unknown`: no small
 *  model, a failure, a refusal or an unparsable answer). */
export type TopicVerdict = "same" | "new" | "unknown";

/** The parts of a run record the decision reads. */
export interface ThreadRun {
  runId: string;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "ok" | "failed" | "skipped" | "unknown";
  sessionId?: string;
  input?: string;
  signal?: "quiet" | "update" | "alert";
  summary?: string;
  headline?: string;
  stopped?: boolean;
  /** `rollingKeyOf` of the task when the run's session started. */
  key?: string;
  /** This run only closed the conversation it went on in (see
   *  `ScheduleRunRecord.closing`): `auto` does not follow up its session. */
  closing?: boolean;
  /** A light check: its short conversation is not one to go on in. */
  light?: boolean;
}

/** A run the person can see in the conversation (and so reply to): their own
 *  words, or a report that says something. Quiet checks and skips are not. */
function visible(run: ThreadRun): boolean {
  if (run.input) return true;
  if (run.status === "running") return true;
  if (run.status !== "ok" && !run.stopped) return run.status === "failed";
  if (run.signal) return run.signal !== "quiet";
  return !!(run.summary?.trim() || run.headline);
}

/** The run whose session a fresh agent's next message from the person would
 *  continue: the newest visible exchange that has a session. `history` is
 *  newest first, as tasks keep it. A conversation the agent's newest run
 *  closed is over: only an explicit `continue` naming that session reopens
 *  it, so nothing older in the same conversation is offered either. */
export function followUpRun<T extends ThreadRun>(history: readonly T[] | undefined): T | undefined {
  for (const run of history ?? []) {
    if (!run.sessionId || run.light) continue;
    if (run.closing) return undefined;
    if (visible(run)) return run;
  }
  return undefined;
}

/** When the conversation with `run` last moved. */
export const exchangeAt = (run: Pick<ThreadRun, "startedAt" | "finishedAt">): number => run.finishedAt ?? run.startedAt;

/** What the decision knows about the candidate session (its projection). */
export interface ThreadSession {
  status?: string;
  /** `AGENT_SESSION_PURPOSE` on the agent's own sessions. */
  purpose?: string;
  contextWindow?: Pick<ContextWindowState, "fraction" | "compaction" | "usedTokens">;
  /** The `usedTokens` first measured in it; absent: its growth is not known. */
  baseTokens?: number;
  /** The person made the agent forget it. */
  forgotten?: boolean;
  /** Automatic conversations: the small model found that a message sent into
   *  it began another subject, so it is left after the shorter quiet time. A
   *  quick follow-up still finds what it answers, unless the session is big and
   *  leaves a summary: then the next message is told of it there, and does not
   *  carry the earlier subject along. */
  mixed?: boolean;
}

/** Where the person's message waiting for a run in progress goes, fixed when
 *  it queued (what the page promised then): continue `sessionId`, or start a
 *  new conversation for `reason`. A fresh agent's run goes there; when it
 *  starts, only that session's health is checked again. A rolling agent
 *  follows its ongoing conversation (which may have moved on meanwhile) and
 *  uses this target for display only. */
export interface ThreadTarget {
  sessionId?: string;
  /** The key that session's exchange was started with (see `ThreadRun.key`). */
  key?: string;
  /** When that exchange last moved. */
  at?: number;
  reason?: AgentFreshReason;
  /** With a `reason`: the conversation the person leaves. Only the handover
   *  of the new one reads it. */
  left?: string;
  /** The person chose exactly this session to resume: its health is checked
   *  when the run starts, but not the follow-up window, the instructions key
   *  or the occupancy (see `ThreadInput.resume`). */
  resume?: boolean;
}

export type ThreadDecision =
  /** Continue `sessionId`. `resendCharter`: repeat the standing instructions. */
  | { continue: true; sessionId: string; resendCharter: boolean; compactFirst?: boolean }
  | { continue: false; reason: AgentFreshReason };

/** The session a run could go on in. */
export interface ThreadCandidate {
  sessionId: string;
  /** When its exchange last moved. */
  at: number;
  key?: string;
  /** That exchange's run is still at work. */
  running?: boolean;
  /** When the last run that sent a prompt into it started: a compaction
   *  before that was already answered with the standing instructions. */
  toldAt?: number;
}

export interface ThreadInput {
  /** `rolling`: one ongoing conversation; `fresh`: a session per run, with
   *  the person's follow-ups continuing the session they answer. */
  mode: "rolling" | "fresh";
  continuation: AgentContinuation;
  /** The run carries the person's words (only those may follow up a fresh agent's run). */
  personal: boolean;
  now: number;
  /** Rolling: the agent's last session. Fresh: `followUpRun(history)`'s
   *  session, or the one a waiting message was promised (`ThreadTarget`). */
  candidate?: ThreadCandidate;
  /** `rollingKeyOf(task)` now. */
  currentKey: string;
  /** The candidate's projection; absent when it no longer exists. */
  session?: ThreadSession;
  /** Rolling only (a fresh agent uses the default and never compacts). */
  rotateAt?: number;
  whenFull?: "new-session" | "compact";
  /** The person named this exact session (resuming an older conversation):
   *  only existence, archive state and purpose are checked, never the
   *  follow-up window, the instructions key or the occupancy. */
  resume?: boolean;
  /** The message waited for a run: its quiet time was judged when it queued. */
  waited?: boolean;
  /** Agents whose sessions leave a summary for the next one
   *  (`keepsCells`): the session is full after growing by this many tokens
   *  too, unless the person asked to continue it, and a quiet one is left in
   *  either mode (see `idleLimit`). Absent: neither rule. */
  cellBudgetTokens?: number;
  /** The run only closes the candidate: neither the budget nor the idle
   *  rules send it elsewhere, where there would be nothing to close. */
  closing?: boolean;
}

/** Tokens the session gained since it was first measured; 0 while that is not known. */
const growthOf = (session: ThreadSession | undefined): number => {
  const growth = (session?.contextWindow?.usedTokens ?? NaN) - (session?.baseTokens ?? NaN);
  return Number.isFinite(growth) ? growth : 0;
};

/** How long after its last exchange a session is still gone on in, unless the
 *  person asks for it; undefined: however long. */
export function idleLimit(input: Pick<ThreadInput, "mode" | "candidate" | "session" | "whenFull" | "cellBudgetTokens">): number | undefined {
  const rolling = input.mode === "rolling";
  const budgeted = input.cellBudgetTokens !== undefined;
  // One that compacts keeps its one conversation.
  if (rolling && (!budgeted || input.whenFull === "compact")) return undefined;
  const big = budgeted && growthOf(input.session) >= BIG_CELL_TOKENS;
  return !input.candidate?.running && (big || input.session?.mixed) ? BIG_CELL_IDLE_MS : FOLLOW_UP_WINDOW_MS;
}

/** Continue a session or start a new one, and why. The same rules serve the
 *  run and the owner's `followUp` preview (both on the server). */
export function threadDecision(input: ThreadInput): ThreadDecision {
  const rolling = input.mode === "rolling";
  if (!rolling && !input.personal) return { continue: false, reason: "none" };
  // `close` is the page's command to end a conversation, never a run's own
  // decision; the run it starts for the message begins a new one.
  if (input.continuation === "new" || input.continuation === "close") return { continue: false, reason: "asked" };
  const candidate = input.candidate;
  if (!candidate) return { continue: false, reason: "none" };
  const session = input.session;
  if (!session || session.status === "archived") return { continue: false, reason: "unavailable" };
  // A fresh agent follows up only its own sessions, never a chat it once
  // posted into (an agent that used to work in a chosen session).
  if (!rolling && session.purpose !== AGENT_SESSION_PURPOSE) return { continue: false, reason: "unavailable" };
  // An explicit resume keeps the conversation as it is: the person chose it,
  // so a stale instructions key, a compaction or full occupancy does not
  // take the choice away from them.
  if (input.resume && !rolling) {
    return {
      continue: true,
      sessionId: candidate.sessionId,
      resendCharter: Boolean(session.contextWindow?.compaction?.lastAt),
    };
  }
  // A forgotten one is not gone on in unless they pick that very chat.
  if (session.forgotten && !input.resume) return { continue: false, reason: "unavailable" };
  // A rolling agent always knows the key its session started with. A fresh
  // run recorded before runs kept one is taken as compatible: the person is
  // answering what that run said, so the reply belongs with it.
  const keyChanged = rolling
    ? candidate.key !== input.currentKey
    : candidate.key !== undefined && candidate.key !== input.currentKey;
  if (keyChanged) return { continue: false, reason: "instructions-changed" };
  const window = session.contextWindow;
  // Only a rolling agent set to compact compacts; a fresh one never does on
  // its own, and a full session means a new conversation.
  const compacting = rolling && input.whenFull === "compact";
  const compacted = Boolean(window?.compaction?.lastAt);
  if (compacted && rolling && !compacting) return { continue: false, reason: "compacted" };
  const fraction = window?.fraction;
  const rotateAt = rolling ? input.rotateAt ?? DEFAULT_ROTATE_AT : DEFAULT_ROTATE_AT;
  const full = (typeof fraction === "number" && Number.isFinite(fraction) && fraction >= rotateAt)
    || (input.cellBudgetTokens !== undefined && input.continuation !== "continue" && !input.closing && growthOf(session) >= input.cellBudgetTokens);
  if (full && !compacting) return { continue: false, reason: "context-full" };
  const judged = input.continuation === "auto" && !input.resume && !input.waited && !input.closing;
  if (judged && session.mixed && input.cellBudgetTokens !== undefined && !candidate.running && growthOf(session) >= BIG_CELL_TOKENS) {
    return { continue: false, reason: "topic-changed" };
  }
  const limit = judged ? idleLimit(input) : undefined;
  if (limit !== undefined && input.now - candidate.at > limit) {
    return { continue: false, reason: session.mixed && input.now - candidate.at <= FOLLOW_UP_WINDOW_MS ? "topic-changed" : "idle" };
  }
  // A compaction may have summarised the charter away: repeat it, once. A
  // rolling agent also repeats it when the occupancy is unknown. A session that
  // is only full still holds everything: told to start over, the agent
  // would take what was said in it for lost.
  const lost = window?.compaction?.active === true
    || (compacted && !(candidate.toldAt !== undefined && candidate.toldAt > window!.compaction!.lastAt!));
  const unknown = typeof fraction !== "number" || !Number.isFinite(fraction);
  return {
    continue: true,
    sessionId: candidate.sessionId,
    resendCharter: lost || (rolling && unknown),
    ...(full && compacting ? { compactFirst: true } : {}),
  };
}
