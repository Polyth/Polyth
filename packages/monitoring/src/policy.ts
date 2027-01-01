import { readFileSync } from "node:fs";
import { askForSetting, atomicWriteSync } from "@polyth/plugins";
import type { SpaceStorage } from "@polyth/contracts";
import { DEFAULT_REPEAT_MINUTES, HOST_SIGNALS, type EndpointCheck, type HostSignal, type IncidentRules, type MonitoringOperation, type MonitoringPolicy, type MonitoringWatch } from "./contracts.ts";
import { parseEndpoints } from "./endpoints.ts";

export const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const DEFAULT_DISK_WARNING_PERCENT = 90;
export const defaultPolicy = (): MonitoringPolicy => ({
  revision: 0,
  agentAccess: { metrics: false, services: false, logs: false, processes: false },
  serviceUnits: [], logPaths: [], memoryWarningPercent: 85, loadWarningRatio: 1, diskWarningPercent: DEFAULT_DISK_WARNING_PERCENT,
  onIncident: { agent: false },
  watch: { memory: true, load: true, disk: true, service: true }, sustainMinutes: 0, repeatMinutes: DEFAULT_REPEAT_MINUTES, endpoints: [],
});
/** Whether a host signal may raise a warning; a policy stored before `watch` watches all four. */
export const watching = (policy: Pick<MonitoringPolicy, "watch">, signal: HostSignal): boolean => policy.watch?.[signal] !== false;
/** How long a warning lasts before it is news. */
export const sustainMs = (policy: Pick<MonitoringPolicy, "sustainMinutes">): number => (policy.sustainMinutes ?? 0) * 60_000;
/** How long after clearing a returning warning is still the same episode. */
export const repeatMs = (policy: Pick<MonitoringPolicy, "repeatMinutes">): number => (policy.repeatMinutes ?? DEFAULT_REPEAT_MINUTES) * 60_000;
/** Address checks that run: enabled ones. */
export const activeEndpoints = (policy: Pick<MonitoringPolicy, "endpoints">): EndpointCheck[] => (policy.endpoints ?? []).filter((check) => check.enabled);
export const validUnit = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,119}\.service$/.test(value);
export const validLogPath = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 240 && !value.startsWith("/")
  && !/[\\\x00-\x1f\x7f]/.test(value) && value.split("/").every((part) => !!part && part !== "." && part !== ".." && !part.startsWith("."))
  && /\.log$/.test(value);
/**
 * Absolute host log file: anything under `/var/log/`, or any absolute `.log`
 * file. A conservative character set keeps it safe to quote for SSH; `.`/`..`
 * segments and pseudo filesystems are rejected. Collectors validate the
 * resolved target again, so a symlink cannot redirect to another file.
 */
export const validHostLogPath = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 240 && /^\/[A-Za-z0-9._@+\/-]+$/.test(value)
  && value.slice(1).split("/").every((part) => !!part && part !== "." && part !== "..")
  && !/^\/(proc|sys|dev|run)\//.test(value)
  && (value.startsWith("/var/log/") || /\.log$/.test(value));
/** `journal` (whole system journal), `kernel` or `journal:<unit>.service`. */
export const validJournalSource = (value: unknown): value is string =>
  value === "journal" || value === "kernel" || (typeof value === "string" && value.startsWith("journal:") && validUnit(value.slice("journal:".length)));
export const validLogSource = (value: unknown): value is string =>
  validLogPath(value) || validHostLogPath(value) || validJournalSource(value);
const LOG_SOURCE_LIMIT = 24;

/** `keepDisk` answers a writer that predates the disk limit, so it cannot reset it. */
/** Whether an incident starts an agent: an explicit rule, else (a policy stored before the rule) the metrics grant. */
export const incidentAgent = (policy: Pick<MonitoringPolicy, "agentAccess" | "onIncident">): boolean =>
  policy.onIncident?.agent ?? policy.agentAccess.metrics;

/** The browser's view: `notifyUserId` is server-owned and never leaves the server. */
export const publicPolicy = (policy: MonitoringPolicy): MonitoringPolicy => {
  if (!policy.onIncident) return policy;
  const { notifyUserId: _hidden, ...rules } = policy.onIncident;
  return { ...policy, onIncident: rules };
};

/** The rule as stored; unknown shapes read as absent. */
const storedRules = (value: unknown): IncidentRules | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { agent, notifyUserId } = value as Record<string, unknown>;
  if (typeof agent !== "boolean") return undefined;
  return { agent, ...(typeof notifyUserId === "string" && notifyUserId && notifyUserId.length <= 200 ? { notifyUserId } : {}) };
};

/** What is stored, so a writer that predates a field cannot reset it. */
interface KeptPolicy {
  disk?: number;
  rules?: IncidentRules;
  watch?: MonitoringWatch;
  sustainMinutes?: number;
  repeatMinutes?: number;
  endpoints?: readonly EndpointCheck[];
}

const wholeNumber = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

/**
 * `kept` is what is stored: the disk limit, the incident rule, the watched
 * signals, the timing and the address checks survive a writer that omits
 * them, and `notifyUserId` always comes from there, never from `value`.
 * `network` is what a new or retargeted address check may reach: `any` only
 * for the instance owner.
 */
export function parsePolicy(value: unknown, revision: number, kept: KeptPolicy = {}, network: "public" | "any" = "public"): MonitoringPolicy {
  const keepDisk = kept.disk ?? DEFAULT_DISK_WARNING_PERCENT;
  const keepRules = kept.rules;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failure("invalid-input", "Monitoring policy must be an object");
  const input = value as Record<string, unknown>;
  const access = input.agentAccess as Record<string, unknown> | undefined;
  if (!access || ["metrics", "services", "logs"].some((op) => typeof access[op] !== "boolean")) {
    throw failure("invalid-input", "Explicit agent permissions are required");
  }
  // Newer than the other three: absent is denied, anything else must be explicit.
  if (access.processes !== undefined && typeof access.processes !== "boolean") throw failure("invalid-input", "Explicit agent permissions are required");
  const list = (key: string, valid: (value: unknown) => value is string, limit = 12): string[] => {
    const values = input[key];
    if (!Array.isArray(values) || values.length > limit || !values.every(valid)) throw failure("invalid-input", `Invalid ${key}: use up to ${limit} approved entries`);
    return [...new Set(values)];
  };
  const memory = input.memoryWarningPercent;
  const load = input.loadWarningRatio;
  const disk = input.diskWarningPercent ?? keepDisk;
  if (typeof memory !== "number" || !Number.isFinite(memory) || memory < 1 || memory > 100
    || typeof load !== "number" || !Number.isFinite(load) || load < 0.1 || load > 10
    || typeof disk !== "number" || !Number.isFinite(disk) || disk < 1 || disk > 100) {
    throw failure("invalid-input", "Invalid warning thresholds");
  }
  const metrics = access.metrics as boolean;
  const sent = storedRules(input.onIncident);
  const agent = sent?.agent ?? keepRules?.agent ?? metrics;
  let watch = kept.watch;
  if (input.watch !== undefined) {
    const sentWatch = input.watch as Record<string, unknown> | null;
    if (!sentWatch || typeof sentWatch !== "object" || Array.isArray(sentWatch) || HOST_SIGNALS.some((signal) => typeof sentWatch[signal] !== "boolean")) {
      throw failure("invalid-input", "Say for each of memory, load, disk and service whether it is watched");
    }
    watch = Object.fromEntries(HOST_SIGNALS.map((signal) => [signal, sentWatch[signal] as boolean])) as MonitoringWatch;
  }
  const sustain = input.sustainMinutes ?? kept.sustainMinutes;
  if (sustain !== undefined && !wholeNumber(sustain, 0, 60)) throw failure("invalid-input", "A warning can wait 0 to 60 minutes before it is news");
  const repeat = input.repeatMinutes ?? kept.repeatMinutes;
  if (repeat !== undefined && !wholeNumber(repeat, 5, 1440)) throw failure("invalid-input", "The same episode lasts 5 to 1440 minutes");
  const endpoints = input.endpoints !== undefined ? parseEndpoints(input.endpoints, kept.endpoints ?? [], network) : kept.endpoints ? [...kept.endpoints] : undefined;
  return {
    revision,
    agentAccess: { metrics, services: access.services as boolean, logs: access.logs as boolean, processes: access.processes === true },
    serviceUnits: list("serviceUnits", validUnit), logPaths: list("logPaths", validLogSource, LOG_SOURCE_LIMIT),
    memoryWarningPercent: memory, loadWarningRatio: load, diskWarningPercent: disk,
    onIncident: { agent, ...(keepRules?.notifyUserId ? { notifyUserId: keepRules.notifyUserId } : {}) },
    ...(watch ? { watch } : {}),
    ...(sustain !== undefined ? { sustainMinutes: sustain } : {}),
    ...(repeat !== undefined ? { repeatMinutes: repeat } : {}),
    ...(endpoints ? { endpoints } : {}),
  };
}

/** The stored policy's own extras, read back as they were written. */
const storedKept = (stored: MonitoringPolicy): KeptPolicy => ({
  rules: storedRules(stored.onIncident),
  ...(stored.watch && typeof stored.watch === "object" ? { watch: stored.watch } : {}),
  ...(typeof stored.sustainMinutes === "number" ? { sustainMinutes: stored.sustainMinutes } : {}),
  ...(typeof stored.repeatMinutes === "number" ? { repeatMinutes: stored.repeatMinutes } : {}),
  ...(Array.isArray(stored.endpoints) ? { endpoints: stored.endpoints } : {}),
});

/** No process-wide tenant cache. Synchronous compare/write prevents lost updates. */
export function policyStore(storage: SpaceStorage) {
  storage.packageDir("monitoring");
  const path = () => storage.path("packages/monitoring/policies.json");
  const read = (): Record<string, MonitoringPolicy> => {
    try {
      const value: unknown = JSON.parse(readFileSync(path(), "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw failure("unavailable", "Monitoring policy storage is invalid");
      return value as Record<string, MonitoringPolicy>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  };
  const get = (projectId: string): MonitoringPolicy => {
    const records = read();
    if (!Object.hasOwn(records, projectId)) return defaultPolicy();
    const stored = records[projectId]!;
    if (!Number.isSafeInteger(stored.revision) || stored.revision < 1) throw failure("unavailable", "Monitoring policy revision is invalid");
    return parsePolicy(stored, stored.revision, storedKept(stored));
  };
  return {
    get,
    /**
     * `saver` is the signed-in person: they are notified when this save leaves
     * the incident agent on without a recipient. `network` is what a new or
     * retargeted address check may reach (`any`: the instance owner).
     */
    put(projectId: string, value: unknown, expectedRevision: unknown, saver?: string, network: "public" | "any" = "public"): MonitoringPolicy {
      const current = get(projectId);
      if (expectedRevision !== current.revision) throw failure("conflict", "Monitoring policy changed; reload before saving");
      const next = parsePolicy(value, current.revision + 1, { ...storedKept(current), disk: current.diskWarningPercent, rules: current.onIncident }, network);
      const turnedOn = next.onIncident!.agent && !incidentAgent(current);
      if (next.onIncident!.agent && saver && (turnedOn || !next.onIncident!.notifyUserId)) next.onIncident!.notifyUserId = saver;
      const records = read();
      Object.defineProperty(records, projectId, { value: next, enumerable: true, configurable: true, writable: true });
      atomicWriteSync(path(), `${JSON.stringify(records, null, 2)}\n`);
      return next;
    },
  };
}

/** Whether the policy names this log; a service unit's journal comes with the unit. */
export const approvedLog = (policy: MonitoringPolicy, source: string): boolean => policy.logPaths.includes(source)
  || (source.startsWith("journal:") && policy.serviceUnits.includes(source.slice("journal:".length)));

/** Refuses an agent what the machine's policy does not allow, and names the
 *  call that asks the person for it: both settings at once for a log. */
export function requireAgentAccess(policy: MonitoringPolicy, machine: string, operation: MonitoringOperation, source?: string): void {
  const path = `monitoring/${machine}`;
  const missing = operation === "logs" && source !== undefined && !approvedLog(policy, source);
  if (!policy.agentAccess[operation]) {
    throw failure("forbidden", `Agent ${operation} access is disabled by Monitoring policy. ${missing
      ? askForSetting(path, { logs: true, logSources: [...policy.logPaths, source] }) : askForSetting(`${path}/${operation}`, "on")}`);
  }
  if (missing) throw failure("forbidden", `Log source is not approved. ${askForSetting(`${path}/logSources`, source, "add")}`);
}
