import type { AgentCapabilityContribution, JsonObject, SessionPrivacy, SessionProjection, ToolExecutionContext } from "@polyth/contracts";
import type { DeviceDebugHub, Owner } from "./hub.ts";
import { DIAGNOSTIC_KINDS, type StoredEvent } from "./protocol.ts";

export const DEVICE_DEBUG_TOOL_NAME = "polyth_device_debug";
export const OUTPUT_CAP = 30_000;
export const REFUSAL = "Device diagnostics are not available in this chat.";
const NOT_FOUND = 'No such device stream. Use action "devices".';
const MAX_HOPS = 16;

type Chain = Pick<SessionProjection, "id" | "parentId" | "origin" | "actor">;

export interface DeviceDebugToolDeps {
  hub: DeviceDebugHub;
  sessionPrivacy(spaceId: string, sessionId: string): SessionPrivacy | undefined;
  /** Resolve a session of the caller's Space; reject or return undefined when unknown. */
  sessionSnapshot(ctx: ToolExecutionContext, sessionId: string): Promise<Chain | undefined>;
}

const DESCRIPTION =
  "Reads the live, redacted diagnostics (snapshot, events, console and errors) of the person's own devices while they have switched sharing on there (Settings → Device diagnostics, lasts 1 hour). Nothing is controlled. Actions: devices, snapshot, events, wait. If `devices` is empty, ask the person to switch Device diagnostics on on the device.";

export function createDeviceDebugTool(deps: DeviceDebugToolDeps): AgentCapabilityContribution {
  return {
    descriptor: {
      id: "device-debug.polyth_device_debug", kind: "tool", owner: "device-debug", scope: "project", revision: "1",
      name: DEVICE_DEBUG_TOOL_NAME, description: DESCRIPTION,
      inputSchema: {
        type: "object", additionalProperties: false, required: ["action"],
        properties: {
          action: { type: "string", enum: ["devices", "snapshot", "events", "wait"] },
          stream: { type: "string", maxLength: 200, description: "A streamId from action devices. Required except for devices." },
          fresh: { type: "boolean", description: "snapshot: ask the device for a new snapshot first." },
          sinceSeq: { type: "integer", minimum: 0, description: "events: only events after this sequence (use the last `next sinceSeq`)." },
          kinds: { type: "array", items: { type: "string", enum: [...DIAGNOSTIC_KINDS] }, maxItems: 16 },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "events: at most this many (default 50)." },
          match: { type: "string", maxLength: 200, description: "wait: case-insensitive text the event name or data must contain." },
          timeoutSec: { type: "integer", minimum: 1, maximum: 120, description: "wait: seconds to wait (default 30)." },
        },
      },
      trust: "pure", mutating: false,
    },
    execute: async (input, ctx) => {
      const owner = await authorize(deps, ctx);
      if (!owner) return { output: REFUSAL };
      return { output: cap(await run(deps.hub, owner, input, ctx)) };
    },
  };
}

const AUTOMATION_VIA = new Set(["schedule", "judge"]);

/** The four who-may-read checks, in order; every failure is the same refusal. */
async function authorize(deps: DeviceDebugToolDeps, ctx: ToolExecutionContext): Promise<Owner | null> {
  try {
    // 1. A real person in a real Space.
    const { spaceId, actorUserId } = ctx;
    if (!spaceId || !actorUserId || actorUserId.startsWith("system:")) return null;
    // 2. The chat is private to that person (delegated children resolve to the share root).
    if (deps.sessionPrivacy(spaceId, ctx.sessionId)?.privateTo !== actorUserId) return null;
    // 3. No automation anywhere on the parent chain.
    const session = await deps.sessionSnapshot(ctx, ctx.sessionId);
    if (!session) return null;
    if (session.actor?.via && AUTOMATION_VIA.has(session.actor.via)) return null;
    let current: Chain = session;
    for (let hop = 0; ; hop += 1) {
      if (current.origin) return null;
      if (!current.parentId) break;
      if (hop >= MAX_HOPS) return null;
      const parent = await deps.sessionSnapshot(ctx, current.parentId);
      if (!parent) return null;
      current = parent;
    }
    if (current.actor?.via && AUTOMATION_VIA.has(current.actor.via)) return null;
    // 4. The chat's own actor is the caller.
    if (session.actor?.userId && session.actor.userId !== actorUserId) return null;
    return { spaceId, userId: actorUserId };
  } catch {
    return null;
  }
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
function clock(at: number): string {
  const d = new Date(at);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}
function eventLine(event: StoredEvent): string {
  const data = event.data ? Object.entries(event.data).map(([key, value]) => ` ${key}=${JSON.stringify(value)}`).join("") : "";
  return `#${event.serverSeq} ${clock(event.at)} ${event.kind}/${event.name}${data}${event.priorPage ? " [prior page]" : ""}`;
}
function cap(text: string): string {
  return text.length <= OUTPUT_CAP ? text : `${text.slice(0, OUTPUT_CAP)}\n… [output cut at ${OUTPUT_CAP} chars]`;
}

function kindsOf(input: JsonObject): string[] | undefined {
  if (!Array.isArray(input.kinds)) return undefined;
  const kinds = input.kinds.filter((kind): kind is string => typeof kind === "string" && DIAGNOSTIC_KINDS.includes(kind));
  return kinds.length > 0 ? kinds : undefined;
}
function intOf(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}

async function run(hub: DeviceDebugHub, owner: Owner, input: JsonObject, ctx: ToolExecutionContext): Promise<string> {
  const action = input.action;
  if (action === "devices") {
    const rows = hub.devices(owner);
    if (rows.length === 0) return "No device is sharing diagnostics. Ask the person to switch on Device diagnostics on the device (it lasts 1 hour).";
    return rows.map((row) =>
      `${row.streamId} · ${row.platform} · ${row.build} · ${row.label ?? "-"} · ${row.connected ? "connected" : "disconnected"} · ${Math.ceil(row.msLeft / 60_000)}m left`,
    ).join("\n");
  }
  const stream = typeof input.stream === "string" ? input.stream : "";
  if (action !== "snapshot" && action !== "events" && action !== "wait") return 'Unknown action. Use "devices", "snapshot", "events" or "wait".';
  if (!stream) return 'Missing `stream`. Use action "devices".';
  if (action === "snapshot") {
    const result = await hub.snapshot(owner, stream, { fresh: input.fresh === true, timeoutMs: 5000, ...(ctx.signal ? { signal: ctx.signal } : {}) });
    if (!result) return NOT_FOUND;
    if (!result.snapshot) return "No snapshot yet.";
    const head = result.stale ? `Snapshot at ${new Date(result.at ?? 0).toISOString()} (stale)\n` : "";
    return `${head}${JSON.stringify(result.snapshot, null, 1)}`;
  }
  const kinds = kindsOf(input);
  if (action === "events") {
    const read = hub.events(owner, stream, {
      sinceSeq: intOf(input.sinceSeq, 0, Number.MAX_SAFE_INTEGER, 0), limit: intOf(input.limit, 1, 200, 50), ...(kinds ? { kinds } : {}),
    });
    if (!read) return NOT_FOUND;
    return [...read.events.map(eventLine), `next sinceSeq: ${read.nextSeq}`].join("\n");
  }
  if (!hub.devices(owner).some((row) => row.streamId === stream)) return NOT_FOUND;
  const seconds = intOf(input.timeoutSec, 1, 120, 30);
  const match = typeof input.match === "string" && input.match ? input.match.slice(0, 200) : undefined;
  const event = await hub.wait(owner, stream, {
    timeoutMs: seconds * 1000, ...(kinds ? { kinds } : {}), ...(match ? { match } : {}), ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  return event ? eventLine(event) : `No matching event within ${seconds}s.`;
}
