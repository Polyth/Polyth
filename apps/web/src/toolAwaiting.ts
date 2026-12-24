// Whether a running tool call is waiting on a person: an open approval card,
// question or Credential Vault form of this session that belongs to the call.
// The server pauses its silence watchdog (and the hard ceiling) for exactly
// these calls (`toolAwaitingRequest` in packages/server/src/sessions.ts), so a
// client must not count down to an auto-stop that will not happen. This file
// mirrors that rule over the session's events, and reads from the same events
// how long the call has waited in all; the server stays authoritative.

export type ToolAwaiting = "approval" | "answer";

interface AwaitingEvent {
  type: string;
  time?: number;
  data: unknown;
}

/** A request and when it was asked and closed; no `to` while it is open. */
type Request = { type: string; requestId: string; data: Record<string, unknown>; from: number; to?: number };

const OPENS = new Set(["permission/requested", "question/asked", "secret/requested"]);
const CLOSES = new Set([
  "permission/resolved", "permission/expired",
  "question/answered", "question/expired",
  "secret/resolved", "secret/expired",
]);

/** Polyth's own agent tools arrive under their MCP-qualified names. */
const agentToolName = (tool: string): string =>
  tool.replace(/^(?:mcp__?)?polyth-agent-tools(?:__|_|-)/, "");

interface TurnFacts {
  requests: Request[];
  tools: Map<string, string>;
  /** When Polyth last saw each call's processes working and let it go on. */
  extended: Map<string, number>;
}

/** One backward pass per events array: the current turn's requests and the
 *  tool name of every call it started. */
const factsCache = new WeakMap<readonly AwaitingEvent[], TurnFacts>();

function turnFacts(events: readonly AwaitingEvent[]): TurnFacts {
  const cached = factsCache.get(events);
  if (cached) return cached;
  const closed = new Map<string, number>();
  const requests: Request[] = [];
  const tools = new Map<string, string>();
  const extended = new Map<string, number>();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === "turn/started" || event.type === "turn/stopped") break;
    const data = (event.data ?? {}) as Record<string, unknown>;
    const requestId = typeof data.requestId === "string" ? data.requestId : "";
    if (CLOSES.has(event.type)) {
      if (requestId) closed.set(requestId, event.time ?? 0);
    } else if (OPENS.has(event.type)) {
      if (requestId) {
        const to = closed.get(requestId);
        requests.push({ type: event.type, requestId, data, from: event.time ?? 0, ...(to === undefined ? {} : { to }) });
        closed.delete(requestId);
      }
    } else if (event.type === "tool/keep-running") {
      if (data.via === "activity" && typeof data.callId === "string" && !extended.has(data.callId)) {
        extended.set(data.callId, event.time ?? 0);
      }
    } else if ((event.type === "tool/started" || event.type === "tool/call")
      && typeof data.callId === "string" && typeof data.tool === "string" && !tools.has(data.callId)) {
      tools.set(data.callId, data.tool);
    }
  }
  const facts = { requests, tools, extended };
  factsCache.set(events, facts);
  return facts;
}

/** The turn's requests that hold this call. */
function requestsOf(facts: TurnFacts, sessionId: string, callId: string): Request[] {
  const tool = facts.tools.get(callId) ?? "";
  return facts.requests.filter((request) => {
    const { data } = request;
    // A parent's mirror of a child's card cannot shelter this call.
    if (typeof data.sourceSessionId === "string" && data.sourceSessionId !== sessionId) return false;
    return request.requestId === callId
      || data.tool === callId
      || ((data.permission === "package-tool" || data.origin === "agent-tool")
        && typeof data.tool === "string"
        && tool !== ""
        && agentToolName(tool) === data.tool)
      || (request.type !== "permission/requested" && tool === "question");
  });
}

/** What the call waits for, or null when nothing of a person's is open for it. */
export function toolAwaiting(
  events: readonly AwaitingEvent[] | undefined,
  sessionId: string | null | undefined,
  callId: string,
): ToolAwaiting | null {
  if (!events?.length || !sessionId) return null;
  const open = requestsOf(turnFacts(events), sessionId, callId).find((request) => request.to === undefined);
  return open ? open.type === "permission/requested" ? "approval" : "answer" : null;
}

export interface ToolTiming {
  /** How long the call has waited for a person so far, waits that overlap
   *  counted once. The server moves its hard ceiling by exactly this. */
  pausedMs: number;
  /** When its last wait ended: its silence window began again then. */
  resumedAt?: number;
  /** When Polyth last saw its processes working and gave it another window. */
  extendedAt?: number;
}

export function toolTiming(
  events: readonly AwaitingEvent[] | undefined,
  sessionId: string | null | undefined,
  callId: string,
  startedAt: number,
): ToolTiming {
  if (!events?.length || !sessionId) return { pausedMs: 0 };
  const facts = turnFacts(events);
  let pausedMs = 0;
  let resumedAt: number | undefined;
  const waits = requestsOf(facts, sessionId, callId).filter((request) => request.to !== undefined).sort((a, b) => a.from - b.from);
  for (const wait of waits) {
    const from = Math.max(wait.from, startedAt, resumedAt ?? 0);
    if (wait.to! > from) pausedMs += wait.to! - from;
    resumedAt = Math.max(resumedAt ?? 0, wait.to!);
  }
  const extendedAt = facts.extended.get(callId);
  return {
    pausedMs,
    ...(resumedAt === undefined ? {} : { resumedAt }),
    ...(extendedAt === undefined ? {} : { extendedAt }),
  };
}
