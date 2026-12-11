// Shared reducer toolkit: field readers, message index and message helpers.
import type {
  JsonObject,
  ModelRef,
} from "@polyth/contracts";
import { normalizeSessionPerson } from "@polyth/contracts";
import type {
  AssistantMsg,
  PersonMessageMsg,
  RenderMessage,
  RenderModel,
  RewindMarkerFiles,
  ToolMsg,
  TurnState,
} from "./types.ts";

/** Consecutive person messages from one author group under one header. */
export const PERSON_MESSAGE_GROUP_MS = 5 * 60_000;
/** A quiet stretch this long between people's messages earns a time divider. */
export const PERSON_MESSAGE_BREAK_MS = 15 * 60_000;

export const sameLocalDay = (a: number, b: number): boolean => new Date(a).toDateString() === new Date(b).toDateString();

export const rewindMarkerFiles = (value: unknown): RewindMarkerFiles | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const files = value as { mode?: unknown; restored?: unknown; kept?: unknown; reason?: unknown };
  if (files.mode !== "restored" && files.mode !== "kept" && files.mode !== "unavailable") return undefined;
  const count = (n: unknown): number => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
  return {
    mode: files.mode,
    restored: count(files.restored),
    kept: count(files.kept),
    ...(typeof files.reason === "string" ? { reason: files.reason } : {}),
  };
};
export function str(d: JsonObject, k: string): string | undefined {
  const v = d[k];
  return typeof v === "string" ? v : undefined;
}
export function num(d: JsonObject, k: string): number | undefined {
  const v = d[k];
  return typeof v === "number" ? v : undefined;
}
export function obj(d: JsonObject, k: string): JsonObject | undefined {
  const v = d[k];
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : undefined;
}
export function strArr(d: JsonObject, k: string): string[] {
  const v = d[k];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

// Lookup indexes (partId → assistant, callId → tool) so streaming reduction is
// O(1) per event instead of a linear scan over all messages. Kept in a WeakMap
// keyed by model so reduceEvent's signature and buildModel's replay purity are
// unchanged: the index is built lazily from messages and maintained on push.
interface MessageIndex {
  assistants: Map<string, AssistantMsg>;
  tools: Map<string, ToolMsg>;
  positions: WeakMap<RenderMessage, number>;
}

export const messageIndexes = new WeakMap<RenderModel, MessageIndex>();

export function messageIndex(m: RenderModel): MessageIndex {
  let idx = messageIndexes.get(m);
  if (!idx) {
    idx = { assistants: new Map(), tools: new Map(), positions: new WeakMap() };
    // First occurrence wins, matching the previous `messages.find(...)` scans.
    for (const [position, msg] of m.messages.entries()) {
      idx.positions.set(msg, position);
      if (msg.kind === "assistant") {
        if (!idx.assistants.has(msg.partId)) idx.assistants.set(msg.partId, msg);
      } else if (msg.kind === "tool") {
        if (!idx.tools.has(msg.callId)) idx.tools.set(msg.callId, msg);
      }
    }
    messageIndexes.set(m, idx);
  }
  return idx;
}

export function findAssistant(m: RenderModel, partId: string): AssistantMsg | undefined {
  return messageIndex(m).assistants.get(partId);
}
export function findTool(m: RenderModel, callId: string): ToolMsg | undefined {
  return messageIndex(m).tools.get(callId);
}
export function pushAssistant(m: RenderModel, msg: AssistantMsg): void {
  m.messages.push(msg);
  const idx = messageIndex(m);
  idx.positions.set(msg, m.messages.length - 1);
  if (!idx.assistants.has(msg.partId)) idx.assistants.set(msg.partId, msg);
}
/** Claude (and similar) can stream a row under one partId and then finalize
 *  the same answer under another. Adopt the live row so replay does not keep
 *  an unfinalized copy plus a second caret-less bubble. */
export function findUnfinalizedAssistantPrefix(model: RenderModel, text: string | undefined): AssistantMsg | undefined {
  if (text === undefined) return undefined;
  for (let i = model.messages.length - 1; i >= 0; i--) {
    const msg = model.messages[i];
    if (!msg || msg.kind !== "assistant") continue;
    if (msg.finalized) return undefined;
    return text.startsWith(msg.text) ? msg : undefined;
  }
  return undefined;
}
export function adoptAssistantPart(model: RenderModel, msg: AssistantMsg, partId: string): void {
  const idx = messageIndex(model);
  if (msg.partId !== partId) {
    idx.assistants.delete(msg.partId);
    msg.partId = partId;
  }
  if (!idx.assistants.has(partId)) idx.assistants.set(partId, msg);
}
export function pushTool(m: RenderModel, msg: ToolMsg): void {
  m.messages.push(msg);
  const idx = messageIndex(m);
  idx.positions.set(msg, m.messages.length - 1);
  if (!idx.tools.has(msg.callId)) idx.tools.set(msg.callId, msg);
}

/** A rate-limited request produces no answer, so a turn that stops with a
 *  resume plan and ends on a bare one-line text ends on the provider's limit
 *  line (logs from before the Claude backend withheld it still carry one). */
/** Records the working turn's first model output (see `TurnState.firstOutputAt`). */
export function markFirstOutput(model: RenderModel, time: number): void {
  const t = model.turn;
  if (t?.status === "working" && t.startedAt !== undefined && t.firstOutputAt === undefined) t.firstOutputAt = time;
}

export function turnTiming(model: RenderModel): Pick<AssistantMsg, "turnStartedAt" | "turnFirstOutputAt"> {
  const t = model.turn;
  if (t?.status !== "working" || t.startedAt === undefined) return {};
  return {
    turnStartedAt: t.startedAt,
    ...(t.firstOutputAt !== undefined ? { turnFirstOutputAt: t.firstOutputAt } : {}),
  };
}

export function markProviderNotice(model: RenderModel, startedAt: number | undefined): void {
  const last = model.messages.at(-1);
  if (startedAt === undefined || last?.kind !== "assistant" || !last.finalized || last.time < startedAt) return;
  const text = last.text.trim();
  if (!text || text.includes("\n") || text.length > 240 || last.reasoning.trim() || last.tokens) return;
  last.providerNotice = true;
  touch(last);
}

/** A `person/message`'s access request, when it carries a well-formed one. */
export function personAccessRequest(value: unknown): PersonMessageMsg["accessRequest"] {
  const raw = value as { people?: unknown; approver?: unknown } | null | undefined;
  const approver = normalizeSessionPerson(raw?.approver);
  const people = (Array.isArray(raw?.people) ? raw.people : []).flatMap((entry) => {
    const person = normalizeSessionPerson(entry);
    return person ? [person] : [];
  });
  return approver && people.length > 0 ? { people, approver } : undefined;
}

/** A `person/message`'s request to archive or delete the chat, when well formed. */
export function personChatRequest(value: unknown): PersonMessageMsg["chatRequest"] {
  const raw = value as { action?: unknown; approver?: unknown } | null | undefined;
  const approver = normalizeSessionPerson(raw?.approver);
  const action = raw?.action;
  return approver && (action === "archive" || action === "delete") ? { action, approver } : undefined;
}

/** In-place message mutation marker (see UserMsg.rev). */
export function touch(m: RenderMessage): void {
  m.rev = (m.rev ?? 0) + 1;
}

/** Display-only settle for tools still open when a turn ends. The event log
 *  correctly leaves incomplete tools incomplete (no invented completion);
 *  the UI model must not keep spinners forever. Reasons stay short and do
 *  not invent tool output. */
export function orphanToolReason(status: TurnState["status"]): string {
  if (status === "aborted") return "Interrupted";
  if (status === "failed") return "Turn ended before tool completed";
  return "Stopped";
}

export function finalizeOrphanedTools(model: RenderModel, status: TurnState["status"], stopTime: number): void {
  const reason = orphanToolReason(status);
  for (const message of model.messages) {
    if (message.kind !== "tool") continue;
    if (message.status !== "pending" && message.status !== "running") continue;
    message.status = "error";
    message.error = reason;
    message.finishTime = stopTime;
    touch(message);
  }
}

/** Forget rows a keep-alive turn produced, including their index entries. */
export function dropKeepAliveRows(model: RenderModel, from: number): void {
  const idx = messageIndex(model);
  for (const msg of model.messages.splice(from)) {
    if (msg.kind === "assistant" && idx.assistants.get(msg.partId) === msg) idx.assistants.delete(msg.partId);
    else if (msg.kind === "tool" && idx.tools.get(msg.callId) === msg) idx.tools.delete(msg.callId);
  }
}
export const sameContextModel = (a: ModelRef, b: ModelRef): boolean =>
  a.providerID === b.providerID && a.modelID === b.modelID && a.variant === b.variant;
