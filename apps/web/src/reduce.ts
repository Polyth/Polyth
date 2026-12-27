// DOM-free event → render-model reducer. Pure data in, pure data out; used by
// the store, the views and tests. Replaying the same event list in order
// reconstructs an identical model (session log invariant).
import type {
  AttachmentRef,
  ModelRef,
  RuntimeFeaturesDto,
  SessionEvent,
} from "@polyth/contracts";
import { SESSION_START_FAILED_EVENT } from "@polyth/contracts";
import { runWebReducers } from "./packages/reducers.ts";
import type { ReduceContext } from "./reduce/context.ts";
import { reduceNotices } from "./reduce/notices.ts";
import { reduceMessages } from "./reduce/messages.ts";
import { reduceAssistant } from "./reduce/assistant.ts";
import { reduceTools } from "./reduce/tools.ts";
import { reduceRewind } from "./reduce/rewind.ts";
import { reduceTasks } from "./reduce/tasks.ts";
import { reduceInteraction } from "./reduce/interaction.ts";
import { reduceTurn } from "./reduce/turn.ts";
import { reduceGoal } from "./reduce/goal.ts";
import { reduceRuns } from "./reduce/runs.ts";
import { str, messageIndexes, messageIndex, touch, dropKeepAliveRows, sameContextModel } from "./reduce/helpers.ts";
import { tr } from "./i18n/index.ts";
import type {
  AssistantMsg,
  ContextGauge,
  RenderMessage,
  RenderModel,
  TurnState,
} from "./reduce/types.ts";
export type {
  AssistantMsg,
  ContextGauge,
  ContextUsageState,
  ConversationStartedMsg,
  ForkState,
  GithubConflictMsg,
  GoalState,
  GoalVerdict,
  NoticeMsg,
  PendingPermission,
  PendingQuestion,
  PendingSecret,
  PersonMessageMsg,
  QuestionMsg,
  RenderMessage,
  RenderModel,
  RewindMarkerFiles,
  SeedDraft,
  SubagentState,
  TaskActivityMsg,
  TaskListState,
  ToolMsg,
  Totals,
  TurnLimitState,
  TurnState,
  UserMsg,
} from "./reduce/types.ts";

export function emptyModel(): RenderModel {
  return {
    messages: [],
    permissions: [],
    questions: [],
    secrets: [],
    totals: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    contextUsage: null,
    turn: null,
    goal: null,
    multirun: null,
    workflowRun: null,
    fusion: null,
    fusionPrompt: "",
    tasks: null,
    subagents: null,
    changedFiles: [],
    lastUserMessageHidden: false,
    rewind: null,
    fork: null,
    version: 0,
    queueVersion: 0,
  };
}

const roughTextTokens = (text: string): number => {
  let ascii = 0;
  let wide = 0;
  let other = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) ascii += 1;
    else if (
      (code >= 0x3000 && code <= 0x9fff)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0x1f300 && code <= 0x1faff)
    ) wide += 1;
    else other += 1;
  }
  // Four ASCII characters per token is the usual cross-provider approximation;
  // CJK/emoji are closer to one token per glyph. This is intentionally a
  // provider-neutral lower-bound estimate used only until native usage arrives.
  return Math.ceil(ascii / 4 + wide + other / 2);
};

/** Estimated model-visible content when a harness has not reported usage yet.
 * Tool inputs/results count because the next native request carries them;
 * task projections are excluded because their originating tool call is already
 * represented. Hidden system prompts and provider-only framing remain unknown. */
export function estimatedContextTokens(messages: readonly RenderMessage[], afterSeq = 0): number {
  let tokens = 0;
  for (const message of messages) {
    if (message.undone || message.eventSeq <= afterSeq) continue;
    if (message.kind === "user") {
      tokens += 4 + roughTextTokens(message.text);
      for (const attachment of message.attachments ?? []) tokens += roughTextTokens(attachment.name);
    } else if (message.kind === "assistant") {
      tokens += 4 + roughTextTokens(message.text) + roughTextTokens(message.reasoning);
    } else if (message.kind === "tool") {
      let input = "";
      try { input = JSON.stringify(message.input) ?? ""; } catch { input = ""; }
      tokens += 4 + roughTextTokens(input) + roughTextTokens(message.output ?? "") + roughTextTokens(message.error ?? "");
    } else if (message.kind === "github-conflict") {
      tokens += 4 + roughTextTokens(`${message.title}\n${message.url}\n${message.baseRefName}\n${message.headRefName}`);
    }
  }
  return tokens;
}

/** Tokens resident in the model's context window right now, taken from the
 *  latest usage sample: the prompt footprint of the most recent request
 *  (fresh input + cached input read + cache-creation input). This is NOT
 *  `totals.input`, which sums every request's input and therefore counts the
 *  resent conversation history once per turn — that running total blows past
 *  the context window even when the live context is nearly empty. */
const nonNegativeFinite = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
const contextEstimateCache = new WeakMap<object, { version: number; tokens: number }>();

export function contextTokensUsed(model: Partial<Pick<RenderModel, "contextUsage" | "messages" | "version" | "contextEstimateAfterSeq">>): number {
  const u = model.contextUsage;
  if (u) return nonNegativeFinite(u.inputTokens)
    + nonNegativeFinite(u.cacheReadTokens)
    + nonNegativeFinite(u.cacheWriteTokens);
  if (!model.messages) return 0;
  if (typeof model.version !== "number") return estimatedContextTokens(model.messages, model.contextEstimateAfterSeq);
  const cached = contextEstimateCache.get(model);
  if (cached?.version === model.version) return cached.tokens;
  const tokens = estimatedContextTokens(model.messages, model.contextEstimateAfterSeq);
  contextEstimateCache.set(model, { version: model.version, tokens });
  return tokens;
}

/** The streaming cursor says a working turn is producing this answer (`live`),
 *  not that the row is unfinalized: a chunk-only answer of a stopped or failed
 *  turn never finalizes. */
export function showsStreamingCaret(m: Pick<AssistantMsg, "finalized">, live: boolean): boolean {
  return live && !m.finalized;
}

/** The model an answer's footer names: what was recorded for the answer, then
 *  for its turn. The session's current selection only labels an answer still
 *  in flight; a settled answer without a record stays unrecorded (the footer
 *  then says "Auto") so a later model switch cannot re-label it. */
export function answerModelRef(
  m: Pick<AssistantMsg, "model">,
  turn: Pick<TurnState, "model"> | null | undefined,
  sessionModel: ModelRef | undefined,
  inFlight: boolean,
): ModelRef | undefined {
  return m.model ?? turn?.model ?? (inFlight ? sessionModel : undefined);
}

export interface ContextIdentity { model?: ModelRef; harnessId?: string }

export function contextGauge(
  model: Partial<Pick<RenderModel, "contextUsage" | "totals" | "messages" | "version" | "contextEstimateAfterSeq" | "contextResetAt">>,
  contextTokens?: number,
  occupancy?: { limitTokens?: number; usedTokens?: number; fraction?: number; source?: string; updatedAt?: number; harnessId?: string; model?: ModelRef } | null,
  identity?: ContextIdentity,
): ContextGauge {
  const usage = model.contextUsage;
  const mismatchedUsageModel = usage?.model && identity?.model && !sameContextModel(usage.model, identity.model);
  const mismatchedUsageHarness = usage?.harnessId && identity?.harnessId && usage.harnessId !== identity.harnessId;
  if (mismatchedUsageModel || mismatchedUsageHarness) {
    model = { ...model, contextUsage: null };
  }
  // Each source owns its identity. A rejected usage sample says nothing about
  // a newer occupancy update, and stale occupancy cannot erase valid usage.
  const mismatchedOccupancyModel = occupancy?.model && identity?.model && !sameContextModel(occupancy.model, identity.model);
  const mismatchedOccupancyHarness = occupancy?.harnessId && identity?.harnessId && occupancy.harnessId !== identity.harnessId;
  if (mismatchedOccupancyModel || mismatchedOccupancyHarness) occupancy = null;
  if (model.contextResetAt !== undefined && occupancy?.updatedAt !== undefined
    && occupancy.updatedAt < model.contextResetAt) occupancy = null;
  // After an acknowledged compaction the live projection intentionally says
  // unknown. Only new canonical visible text may supply a lower-bound estimate.
  if (occupancy?.source === "unknown" && occupancy.fraction === undefined
    && model.contextEstimateAfterSeq !== undefined) occupancy = null;
  if (occupancy?.source === "unknown") {
    return {
      known: false,
      inputTokens: occupancy.usedTokens ?? 0,
      contextTokens: occupancy.limitTokens ?? null,
      percent: occupancy.fraction !== undefined ? Math.min(100, Math.max(0, Math.round(occupancy.fraction * 100))) : null,
      level: occupancy.fraction !== undefined ? "fraction" : "unknown",
      quality: occupancy.fraction !== undefined ? "fraction" : "unknown",
    };
  }
  if (occupancy?.source === "native" || occupancy?.source === "derived") {
    const limit = occupancy.limitTokens ?? contextTokens;
    const used = occupancy.usedTokens;
    if (limit && used !== undefined) {
      const percent = Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
      return { known: true, inputTokens: used, contextTokens: limit, percent, level: percent < 70 ? "green" : percent < 90 ? "yellow" : "red", quality: occupancy.source };
    }
    if (occupancy.fraction !== undefined) {
      const percent = Math.min(100, Math.max(0, Math.round(occupancy.fraction * 100)));
      return { known: false, inputTokens: used ?? 0, contextTokens: limit ?? null, percent, level: "fraction", quality: occupancy.source, ...(used === undefined ? { hasTokenCount: false as const } : {}) };
    }
    return {
      known: false,
      inputTokens: used ?? 0,
      contextTokens: limit ?? null,
      percent: null,
      level: "unknown",
      quality: occupancy.source,
      ...(used === undefined ? { hasTokenCount: false as const } : {}),
    };
  }
  if (occupancy?.source === "estimated" && occupancy.usedTokens !== undefined && (occupancy.limitTokens ?? contextTokens)) {
    const limit = occupancy.limitTokens ?? contextTokens!;
    const percent = Math.min(100, Math.max(0, Math.round((occupancy.usedTokens / limit) * 100)));
    return { known: true, inputTokens: occupancy.usedTokens, contextTokens: limit, percent, level: percent < 70 ? "green" : percent < 90 ? "yellow" : "red", quality: "estimated" };
  }
  if (occupancy && (occupancy.usedTokens === undefined || !occupancy.limitTokens)) {
    const inputTokens = occupancy.usedTokens ?? contextTokensUsed(model);
    const limit = occupancy.limitTokens ?? contextTokens;
    if (limit && limit > 0) {
      const percent = Math.min(100, Math.max(0, Math.round((inputTokens / limit) * 100)));
      return { known: true, inputTokens, contextTokens: limit, percent, level: percent < 70 ? "green" : percent < 90 ? "yellow" : "red", quality: "estimated" };
    }
    return {
      known: false,
      inputTokens,
      contextTokens: limit && limit > 0 ? limit : null,
      percent: null,
      level: "unknown",
      quality: inputTokens > 0 || model.contextUsage || occupancy.source === "estimated" ? "estimated" : "unknown",
    };
  }
  const inputTokens = contextTokensUsed(model);
  if (model.contextEstimateAfterSeq !== undefined && !model.contextUsage && inputTokens === 0) {
    return { known: false, inputTokens: 0, contextTokens: contextTokens ?? null, percent: null, level: "unknown", quality: "unknown", hasTokenCount: false };
  }
  if (!Number.isFinite(contextTokens) || !contextTokens || contextTokens <= 0) {
    return {
      known: false,
      inputTokens,
      contextTokens: null,
      percent: null,
      level: "unknown",
      quality: inputTokens > 0 || model.contextUsage ? "estimated" : "unknown",
    };
  }
  const percent = Math.min(100, Math.max(0, Math.round((inputTokens / contextTokens) * 100)));
  return {
    known: true,
    inputTokens,
    contextTokens,
    percent,
    level: percent < 70 ? "green" : percent < 90 ? "yellow" : "red",
    quality: "estimated",
  };
}

export type ContextTelemetryStatus =
  | NonNullable<RuntimeFeaturesDto["telemetry"]>["context"]["status"]
  | "unknown";

/** Older servers may omit telemetry; keep that distinct from an explicit
 * unsupported/unavailable response while preserving their legacy gauge. */
export function contextTelemetryStatus(
  telemetry: RuntimeFeaturesDto["telemetry"] | undefined,
): ContextTelemetryStatus {
  return telemetry?.context.status ?? "unknown";
}

/** A context sample can be useful even without a denominator. Native and
 * derived counts remain exact; the portable conversation estimate is clearly
 * marked as estimated by its quality. */
export function contextHasSample(gauge: ContextGauge): boolean {
  return gauge.known || (gauge.hasTokenCount !== false && (
    gauge.quality === "native"
    || gauge.quality === "derived"
    || gauge.quality === "estimated"));
}

/** Use live occupancy when present, then fall back to the selected model's
 * context limit. Runtime capability status explains a missing sample; it never
 * erases a partial native/derived count or a portable conversation estimate. */
export function contextGaugeForTelemetry(
  model: Parameters<typeof contextGauge>[0],
  contextTokens: Parameters<typeof contextGauge>[1],
  occupancy: Parameters<typeof contextGauge>[2],
  telemetryStatus: ContextTelemetryStatus,
  identity?: ContextIdentity,
): ContextGauge {
  void telemetryStatus;
  return contextGauge(model, contextTokens, occupancy, identity);
}

export function contextTelemetryNotice(
  telemetryStatus: ContextTelemetryStatus,
  gauge: ContextGauge,
): string | undefined {
  if (contextHasSample(gauge) || gauge.percent !== null) return undefined;
  if (gauge.contextTokens !== null) return tr("context.usageUnavailable");
  if (telemetryStatus === "unsupported") return tr("composer.contextWindowUnsupported");
  if (telemetryStatus === "unavailable") return tr("composer.contextWindowUnavailable");
  return tr("railsurfaces.modelContextMetadataIsUnavailable");
}

/** Warning tone for any measurable share, including a window known only as a
 *  fraction: amber from 70%, red from 90%. */
export function contextTone(gauge: ContextGauge): "green" | "yellow" | "red" | "unknown" {
  if (gauge.known) return gauge.level;
  if (gauge.level !== "fraction" || gauge.percent === null) return "unknown";
  return gauge.percent < 70 ? "green" : gauge.percent < 90 ? "yellow" : "red";
}

/** Percent label for context UI: estimated values carry a ~ prefix. */
export function formatContextPercent(gauge: ContextGauge): string | null {
  if (gauge.percent === null) return null;
  if (!gauge.known && gauge.level !== "fraction") return null;
  const prefix = gauge.quality === "estimated" ? "~" : "";
  return `${prefix}${gauge.percent}%`;
}


type FamilyReducer = (model: RenderModel, ev: SessionEvent, ctx: ReduceContext) => RenderModel;

const on = (types: readonly string[], reducer: FamilyReducer): Array<[string, FamilyReducer]> =>
  types.map((type) => [type, reducer]);

/** Event type → the family reducer that owns it. Types absent here fall through to package reducers. */
const FAMILY_REDUCERS: ReadonlyMap<string, FamilyReducer> = new Map([
  ...on(["isolation/merged",  "isolation/discarded",  "isolation/started",  "session/project-moved",  "turn/incomplete",  "github/conflict-resolution-started",  "mutation/uncertainty-recorded",  "mutation/fenced",  "person/left"], reduceNotices),
  ...on(["user/message", "person/message", "person/access-resolved", "person/chat-request-resolved", "conversation/session-started", "session/seed"], reduceMessages),
  ...on(["assistant/chunk", "assistant/reasoning-chunk", "assistant/message"], reduceAssistant),
  ...on(["tool/call", "tool/started", "tool/result", "tool/keep-running", "tool/error"], reduceTools),
  ...on(["session/rewound", "session/rewind-cleared", "session/forked"], reduceRewind),
  ...on(["task/snapshot", "subagent/snapshot"], reduceTasks),
  ...on(["permission/requested", "permission/delegated", "permission/held", "permission/hold-cancelled", "permission/edited", "permission/resolved", "permission/expired", "question/asked", "question/answered", "question/expired", "secret/requested", "secret/resolved", "secret/expired", "session/compacted", "runtime/epoch-replaced"], reduceInteraction),
  ...on(["turn/started", "turn/stopped", "turn/resume-cancelled", "usage/recorded"], reduceTurn),
  ...on(["goal/attached", "goal/audit", "goal/stopped", "goal/completed", "goal/stuck", "goal/paused", "goal/resumed"], reduceGoal),
  ...on(["multirun/started", "multirun/run-progress", "multirun/completed", "multirun/picked", "workflow/run-started", "workflow/node-progress", "workflow/run-completed", "workflow/run-outcome", "fusion/started", "fusion/completed"], reduceRuns),
]);

export function reduceEvent(model: RenderModel, ev: SessionEvent): RenderModel {
  const d = ev.data;
  const messageCountBefore = model.messages.length;
  if (ev.type === "user/message" && d.keepAlive === true) {
    model.keepAliveTurn = true;
    model.version += 1;
    return model;
  }
  if (model.keepAliveTurn) {
    // A person's message (a steer) ends the maintenance view; the keep-alive's
    // own boundaries and admission records never replace the visible turn.
    if (ev.type === "user/message") delete model.keepAliveTurn;
    else if (ev.type === "turn/started" || ev.type === "turn/stopped" || ev.type.startsWith("mutation/")) {
      if (ev.type === "turn/stopped") delete model.keepAliveTurn;
      model.version += 1;
      return model;
    }
  }
  // Queue events carry no message payload (the durable queue is REST-read);
  // this counter is the refetch signal. They still reach package reducers.
  if (ev.type.startsWith("queue/") || ev.type === "delivery/fallback-queued") {
    model.queueVersion += 1;
  }
  if (ev.type === SESSION_START_FAILED_EVENT) {
    // Ignorable and maybe from a newer server: take only well-formed fields.
    const data = d !== null && typeof d === "object" && !Array.isArray(d) ? d : {};
    const message = str(data, "message");
    const attachments = Array.isArray(data.attachments)
      ? (data.attachments as unknown[]).filter((item): item is AttachmentRef =>
        item !== null && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"
        && typeof (item as { name?: unknown }).name === "string")
      : [];
    const text = str(data, "text");
    const author = data.author !== null && typeof data.author === "object" && !Array.isArray(data.author) ? str(data.author, "userId") : undefined;
    model.startFailure = {
      code: str(data, "code") ?? "start-failed",
      message: message?.trim() ? message : "",
      eventSeq: ev.seq,
      attachments,
      promptReturned: Boolean(text?.trim()) || attachments.length > 0,
      ...(text?.trim() ? { text } : {}),
      ...(author ? { authorId: author } : {}),
    };
  } else if (ev.type === "user/message" && model.startFailure) model.startFailure = null;
  const handler = FAMILY_REDUCERS.get(ev.type);
  // Unregistered session/*, context/*, compaction/*, etc. are ignored.
  if (handler) handler(model, ev, { d, messageCountBefore });
  else runWebReducers(model, ev);
  if (model.keepAliveTurn && model.messages.length > messageCountBefore) dropKeepAliveRows(model, messageCountBefore);
  // A soft rewind may be staged while the runtime is still working. Any new
  // rows from that stale turn remain part of the reversible hidden tail until
  // Restore or the replacement send resolves the marker. Timeline selects the
  // current activity group back out for live presentation without making it
  // effective model history.
  if (model.rewind && ev.seq > model.rewind.markerSeq) {
    for (let index = messageCountBefore; index < model.messages.length; index += 1) {
      const message = model.messages[index]!;
      if (message.undone) continue;
      message.undone = true;
      message.rewindMarkerSeq = model.rewind.markerSeq;
      touch(message);
    }
  }
  model.version += 1;
  return model;
}

export function buildModel(events: readonly SessionEvent[]): RenderModel {
  const model = emptyModel();
  for (const ev of events) reduceEvent(model, ev);
  return model;
}

/** Copy a model so React reference checks observe the update: fresh top-level
 *  object and fresh top-level arrays. Individual message/turn/goal objects are
 *  shared — reduceEvent mutates those in place and nothing in the app keys
 *  memoization off their identity (Timeline keys off `version`, Header off
 *  `model`/`model.messages`). The lookup index carries over so the delta fold
 *  doesn't rescan messages. */
export function cloneModel(src: RenderModel): RenderModel {
  const model: RenderModel = {
    ...src,
    messages: src.messages.slice(),
    permissions: src.permissions.slice(),
    questions: src.questions.slice(),
    secrets: src.secrets.slice(),
    totals: { ...src.totals },
    workflowRun: src.workflowRun
      ? { ...src.workflowRun, layers: src.workflowRun.layers.map((layer) => layer.slice()), nodes: src.workflowRun.nodes.map((node) => ({ ...node })) }
      : null,
    changedFiles: src.changedFiles.slice(),
  };
  const idx = messageIndexes.get(src);
  if (idx) messageIndexes.set(model, { assistants: new Map(idx.assistants), tools: new Map(idx.tools), positions: idx.positions });
  return model;
}

// Revision metadata is outside the replay model. A stream-only batch mutates
// existing messages with their captured `rev`, but cannot change array shape
// or lookup keys. Views get a fresh array identity without copying its prefix.
const streamArrayRoots = new WeakMap<RenderMessage[], RenderMessage[]>();
const frontiers = new WeakMap<RenderModel, { epoch: object; fromIndex: number; streamOnly?: true }>();
export function modelChangeFrontier(model: RenderModel): { epoch: object; fromIndex: number; streamOnly?: true } {
  let value = frontiers.get(model);
  if (!value) { value = { epoch: {}, fromIndex: 0 }; frontiers.set(model, value); }
  return value;
}

function cloneStreamModel(src: RenderModel, fromIndex: number): RenderModel {
  const root = streamArrayRoots.get(src.messages) ?? src.messages;
  const messages = new Proxy(root, {});
  streamArrayRoots.set(messages, root);
  const model = { ...src, messages };
  const prior = frontiers.get(src);
  const epoch = modelChangeFrontier(src).epoch;
  frontiers.set(model, { epoch, fromIndex: prior?.streamOnly ? Math.min(prior.fromIndex, fromIndex) : fromIndex, streamOnly: true });
  messageIndexes.set(model, messageIndex(src));
  return model;
}

/** The same model under a turn its events do not name (`turnBeforeWindow`).
 *  The replayed model stays as it is, and the copy keeps its change frontier,
 *  so a streamed chunk still re-derives only the end of the timeline. */
export function withTurn(src: RenderModel, turn: TurnState): RenderModel {
  const model = { ...src, turn };
  frontiers.set(model, modelChangeFrontier(src));
  return model;
}

export interface ModelCache {
  /** Render model for exactly this events array. When `events` extends the
   *  last array seen for the session (the common live-append case), only the
   *  new tail is folded via reduceEvent; otherwise a full buildModel replay
   *  runs. The same array in → the same model out (stable references). */
  get(sessionId: string, events: readonly SessionEvent[]): RenderModel;
  /** Release a session's cached model (store eviction of non-active sessions). */
  drop(sessionId: string): void;
}

interface ModelCacheEntry {
  events: readonly SessionEvent[];
  lastSeq: number;
  model: RenderModel;
}

/** The store copies-on-append, so an unchanged prefix keeps the same event
 *  objects; any insert at or before the boundary shifts it to a different
 *  object and fails this identity check (→ full rebuild, which is rare:
 *  only out-of-order gap-fill takes that path). */
function extendsPrefix(prev: readonly SessionEvent[], next: readonly SessionEvent[]): boolean {
  if (next.length < prev.length) return false;
  if (prev.length === 0) return true;
  return next[prev.length - 1] === prev[prev.length - 1];
}

/** Incremental render-model cache (one entry per session). buildModel stays
 *  the pure reference implementation; equivalence is covered by tests. */
export function createModelCache(capacity = 32): ModelCache {
  const bySession = new Map<string, ModelCacheEntry>();
  return {
    get(sessionId, events) {
      const entry = bySession.get(sessionId);
      if (entry) { bySession.delete(sessionId); bySession.set(sessionId, entry); }
      if (entry && entry.events === events) return entry.model;
      let model: RenderModel;
      if (entry && extendsPrefix(entry.events, events)) {
        const index = messageIndex(entry.model);
        let fromIndex = Infinity;
        for (let i = entry.events.length; i < events.length; i++) {
          const event = events[i]!;
          if (event.type !== "assistant/chunk" && event.type !== "assistant/reasoning-chunk") { fromIndex = -1; break; }
          const message = index.assistants.get(str(event.data, "partId") ?? "");
          const position = message && index.positions.get(message);
          if (position === undefined) { fromIndex = -1; break; }
          fromIndex = Math.min(fromIndex, position);
        }
        model = fromIndex >= 0 && Number.isFinite(fromIndex) ? cloneStreamModel(entry.model, fromIndex) : cloneModel(entry.model);
        for (let i = entry.events.length; i < events.length; i += 1) reduceEvent(model, events[i]!);
      } else {
        model = buildModel(events);
      }
      const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
      bySession.set(sessionId, { events, lastSeq, model });
      while (bySession.size > Math.max(1, capacity)) bySession.delete(bySession.keys().next().value!);
      return model;
    },
    drop(sessionId) {
      bySession.delete(sessionId);
    },
  };
}
