// The Space's Monitoring agent: an ordinary agent on the Agents page that
// machines hand their incidents to. Monitoring creates it once per Space,
// remembers its id and otherwise leaves it to the person: its name, charter,
// model, approvals, pace and notifications are edited on the Agents page, and
// pausing or removing it there is respected, never undone by Monitoring.
import { readFileSync } from "node:fs";
import { atomicWriteSync, serverServiceKey, type ServerPackageHost } from "@polyth/plugins";
import type { SpaceStorage } from "@polyth/contracts";
import { DENIED_RULE, SYSTEM_ADMIN_RULES, type MonitoringAgentState } from "./contracts.ts";

/** One agent, as much of it as Monitoring reads. */
export interface AgentLike {
  id: string;
  projectId: string;
  spaceId?: string;
  title?: string;
  prompt?: string;
  enabled: boolean;
  tripped?: unknown;
  lastSessionId?: string;
  eventTriggers?: Array<{ id: string; kind: string; source?: string }>;
}
/** The part of the Agents service Monitoring uses. Resolved by key, never imported. */
export interface MonitoringAgents {
  list(projectId?: string): AgentLike[];
  get(id: string): AgentLike | undefined;
  create(input: Record<string, unknown>): AgentLike;
  update(id: string, patch: { prompt: string }): AgentLike;
  runNow(id: string, opts?: { input?: string }): Promise<unknown>;
  agentForSession(sessionId: string): { agentId: string } | undefined;
}
export const AGENTS_SERVICE_KEY = serverServiceKey<MonitoringAgents>("agents");
/** The event wake Monitoring gives its agent; also how an unrecorded agent is found again. */
export const RESPONDER_TRIGGER_ID = "monitoring-responder";
/** Events for the Monitoring agent carry this field, so a wake on the agent's own project never takes another agent's events. */
export const RESPONDER_ROUTE = { field: "route", value: "agent" } as const;
export const MONITORING_EVENT_TYPES = ["memory-high", "load-high", "disk-high", "service-down", "endpoint-down"] as const;

const CHARTER = [
  "You are this Space's Monitoring agent. Monitoring wakes you when a machine or an address it watches has a new warning, and people ask you to look at one.",
  "Each wake names the machine and its id. Pass that id as `machine` to monitoring_read to read that machine; without it you read the project you live in. Action `machines` lists the machines that hand you their incidents.",
  "Read the machine's policy first (action `policy`): what you may read is that machine's own choice, and it differs between machines.",
  ...SYSTEM_ADMIN_RULES.slice(1),
  "Address checks (sites, APIs, ports) run from the Polyth server; action `endpoints` returns their latest results. Their failure may be the network between, not the address itself.",
  "Keep what lasts in your notebook: what is normal for each machine, recurring problems and what fixed them.",
  "End every report with one line that starts with `Summary:` (keep that word in English) and gives the finding in one sentence, in the language you answer in.",
].join("\n");

/** DENIED_RULE in charters made before an agent could ask for a permission. */
const OLD_DENIED_RULE = "Never bypass a denied Monitoring operation using shell, SSH, files or another agent. Do not change your own access policy.";

/** What a new Monitoring agent is. Its owner is the person it acts for. */
export function responderInput(spaceId: string, projectId: string, ownerUserId: string | undefined, locale?: string): Record<string, unknown> {
  const uk = locale === "uk";
  return {
    projectId, spaceId, ...(ownerUserId ? { ownerUserId } : {}),
    title: uk ? "Моніторинг" : "Monitoring",
    description: uk
      ? "Розбирається з попередженнями Моніторингу на машинах і адресах, які йому доручили, і пише, що знайшов."
      : "Looks into Monitoring warnings on the machines and addresses handed to it, and reports what it finds.",
    icon: "monitor", color: "blue",
    prompt: CHARTER,
    // Event wakes only: the cadence is kept but never fires.
    cadence: { kind: "every", everyMinutes: 60 }, manualOnly: true,
    target: { mode: "dedicated-session" }, overlapPolicy: "queue",
    // Made by the package, not by a person: the person's default is not its.
    conversations: "manual",
    eventTriggers: [{
      id: RESPONDER_TRIGGER_ID, kind: "integration", source: "monitoring", on: [...MONITORING_EVENT_TYPES],
      filters: [{ field: RESPONDER_ROUTE.field, op: "equals", value: RESPONDER_ROUTE.value }],
      pace: { quietMs: 60_000, coalesce: "batch", maxPerHour: 6 },
    }],
    enabled: true,
  };
}

interface ResponderRecord { agentId: string; createdAt: number }

/** `packages/monitoring/agent.json` in the Space: which agent is the Monitoring agent. */
export function responderStore(storage: SpaceStorage) {
  storage.packageDir("monitoring");
  const path = () => storage.path("packages/monitoring/agent.json");
  return {
    get(): ResponderRecord | undefined {
      try {
        const value = JSON.parse(readFileSync(path(), "utf8")) as Record<string, unknown>;
        return typeof value.agentId === "string" && value.agentId && value.agentId.length <= 200 && typeof value.createdAt === "number"
          ? { agentId: value.agentId, createdAt: value.createdAt } : undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[monitoring] agent record unreadable", error instanceof Error ? error.message : error);
        return undefined;
      }
    },
    set(record: ResponderRecord): void {
      atomicWriteSync(path(), `${JSON.stringify({ v: 1, ...record }, null, 2)}\n`);
    },
  };
}

/** Where the Space's Monitoring agent stands. `agent` is present while it exists. */
export interface Responder {
  state: MonitoringAgentState["state"];
  agent?: AgentLike;
  agentId?: string;
}

/**
 * The Space's Monitoring agent, for package code. The Agents service is
 * resolved on every call: it may enable after Monitoring, and a disabled
 * Agents package throws `unavailable`, which reads as "no agents".
 */
export function createResponders(host: ServerPackageHost) {
  const stores = new Map<string, ReturnType<typeof responderStore>>();
  const storeFor = (spaceId: string) => {
    let store = stores.get(spaceId);
    if (!store) { store = responderStore(host.spaceStorage(host.systemSpaceContext(spaceId))); stores.set(spaceId, store); }
    return store;
  };
  /** Spaces whose agent this process already tried to create, so an uncertain create is never repeated by the loop. */
  const attempted = new Set<string>();
  const agents = (): MonitoringAgents | undefined => {
    const service = host.services.get(AGENTS_SERVICE_KEY);
    if (!service) return undefined;
    // A disabled Agents package keeps its key but throws on every member.
    try { void service.get; return service; } catch { return undefined; }
  };
  const hasWake = (agent: AgentLike): boolean =>
    !!agent.eventTriggers?.some((trigger) => trigger.id === RESPONDER_TRIGGER_ID && trigger.kind === "integration" && trigger.source === "monitoring");
  const isOurs = (spaceId: string) => (agent: AgentLike) => agent.spaceId === spaceId && hasWake(agent);

  const of = (spaceId: string): Responder & { service?: MonitoringAgents } => {
    const service = agents();
    if (!service) return { state: "unavailable" };
    const store = storeFor(spaceId);
    let record = store.get();
    if (!record) {
      // A record lost after a confirmed create: find the agent again instead of making a second one.
      const found = service.list().find(isOurs(spaceId));
      if (!found) return { state: "none", service };
      record = { agentId: found.id, createdAt: Date.now() };
      try { store.set(record); } catch { /* found again next time */ }
    }
    const agent = service.get(record.agentId);
    if (!agent || agent.spaceId !== spaceId) return { state: "removed", agentId: record.agentId, service };
    // The charter is the person's; only the package's own old rule in it is replaced, word for word.
    if (agent.prompt?.includes(OLD_DENIED_RULE)) {
      try { service.update(agent.id, { prompt: agent.prompt.replace(OLD_DENIED_RULE, DENIED_RULE) }); } catch { /* tried again next time */ }
    }
    // Paused, tripped, or a person took Monitoring's wake off it: Monitoring does not wake it.
    return { state: agent.enabled && !agent.tripped && hasWake(agent) ? "active" : "paused", agent, agentId: agent.id, service };
  };

  return {
    of,
    /**
     * Makes the Space's Monitoring agent in `projectId`, acting for `ownerUserId`.
     * `again` replaces a removed one (a person asked); otherwise an existing
     * record wins. Never called twice for one Space by the loop.
     */
    ensure(spaceId: string, projectId: string, ownerUserId: string | undefined, opts: { locale?: string; again?: boolean; fromLoop?: boolean } = {}): Responder {
      const current = of(spaceId);
      if (current.state === "unavailable" || current.state === "active" || current.state === "paused") return current;
      if (current.state === "removed" && !opts.again) return current;
      if (opts.fromLoop && attempted.has(spaceId)) return current;
      attempted.add(spaceId);
      const agent = current.service!.create(responderInput(spaceId, projectId, ownerUserId, opts.locale));
      try { storeFor(spaceId).set({ agentId: agent.id, createdAt: Date.now() }); }
      catch (error) { console.warn("[monitoring] agent record not saved; it is found again by its wake", error instanceof Error ? error.message : error); }
      return { state: agent.enabled && !agent.tripped && hasWake(agent) ? "active" : "paused", agent, agentId: agent.id };
    },
    /** The Monitoring agent's id when `sessionId` is one of its runs; else undefined. */
    agentOfSession(spaceId: string, sessionId: string): string | undefined {
      const current = of(spaceId);
      if (!current.agent || !current.service) return undefined;
      try { return current.service.agentForSession(sessionId)?.agentId === current.agent.id ? current.agent.id : undefined; }
      catch { return undefined; }
    },
    clear(): void { stores.clear(); attempted.clear(); },
  };
}
export type Responders = ReturnType<typeof createResponders>;
