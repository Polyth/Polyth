// A project's incident survives a restart: its problems (when each began and
// cleared, its peak), the chat that handles it and what that chat was told. It
// lives in the project's Space, so a new process notifies the same chat instead
// of opening a duplicate. A project leaves the record once no problem of any
// type was seen for the quiet window.
import { readFileSync } from "node:fs";
import { atomicWriteSync } from "@polyth/plugins";
import type { SpaceStorage } from "@polyth/contracts";
import type { IncidentProblem } from "./contracts.ts";
import type { ProblemReading } from "./problems.ts";

/** A project's incident ends after this long without any warning of any type. */
export const INCIDENT_QUIET_MS = 2 * 60 * 60_000;
/** A warning-only `lastWarningAt` refresh is written at most this often. */
export const INCIDENT_WRITE_INTERVAL_MS = 5 * 60_000;

interface IncidentRecord {
  /** Chat this package opened for the project's incident; absent while none exists. */
  sessionId?: string;
  /** The Space's Monitoring agent took the incident instead of a chat. */
  agentId?: string;
  openedAt: number;
  /** Last sample where the project had any problem at all. */
  lastWarningAt: number;
  problems: Record<string, StoredProblem>;
  /** What the chat was last sent; absent on a record that predates it (unknown). */
  told?: { at: number; keys: string[] };
  /** When the chat was attached, and who asked for it (a person's "look now"). */
  chatAt?: number;
  askedBy?: string;
}
export interface StoredProblem {
  kind: IncidentProblem["kind"];
  subject?: string;
  since: number;
  clearedAt?: number;
  peak?: number;
}

const KINDS = new Set(["memory", "load", "disk", "service", "endpoint"]);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const text = (value: unknown, max = 200): string | undefined => typeof value === "string" && value && value.length <= max ? value : undefined;
const KEY_LIMIT = 64;
/** `space:project` state is never shared across Spaces; the file lives per Space. */
export const incidentStore = (storage: SpaceStorage, quietMs = INCIDENT_QUIET_MS) => {
  storage.packageDir("monitoring");
  const path = () => storage.path("packages/monitoring/incidents.json");
  const projectId = (value: string): boolean => value.length > 0 && value.length <= 200 && value !== "__proto__" && value !== "constructor";
  const problem = (value: unknown): StoredProblem | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const { kind, subject, since, clearedAt, peak } = value as Record<string, unknown>;
    if (typeof kind !== "string" || !KINDS.has(kind) || !finite(since)) return undefined;
    return { kind: kind as StoredProblem["kind"], ...(text(subject) ? { subject: subject as string } : {}), since,
      ...(finite(clearedAt) ? { clearedAt } : {}), ...(finite(peak) ? { peak } : {}) };
  };
  /** A v1 record has no problems and no `told`; both read as unknown. */
  const record = (value: unknown): IncidentRecord | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const { sessionId, agentId, openedAt, lastWarningAt, problems, told, chatAt, askedBy } = value as Record<string, unknown>;
    if (sessionId !== undefined && !text(sessionId)) return undefined;
    if (agentId !== undefined && !text(agentId)) return undefined;
    if (!finite(openedAt) || !finite(lastWarningAt)) return undefined;
    const kept = Object.create(null) as Record<string, StoredProblem>;
    if (problems && typeof problems === "object" && !Array.isArray(problems)) {
      for (const [key, item] of Object.entries(problems as Record<string, unknown>)) {
        const valid = problem(item);
        if (projectId(key) && valid && Object.keys(kept).length < KEY_LIMIT) kept[key] = valid;
      }
    }
    const toldValue = told && typeof told === "object" && !Array.isArray(told) ? told as Record<string, unknown> : undefined;
    const keys = toldValue && Array.isArray(toldValue.keys) ? toldValue.keys.filter((key): key is string => !!text(key)).slice(0, KEY_LIMIT) : undefined;
    return { ...(sessionId ? { sessionId: sessionId as string } : {}), ...(agentId ? { agentId: agentId as string } : {}), openedAt, lastWarningAt, problems: kept,
      ...(toldValue && finite(toldValue.at) && keys ? { told: { at: toldValue.at, keys } } : {}),
      ...(finite(chatAt) ? { chatAt } : {}), ...(text(askedBy) ? { askedBy: askedBy as string } : {}) };
  };
  let records: Record<string, IncidentRecord> | null = null;
  /** Last time this store wrote its file, for the throttle. */
  let writtenAt = 0;
  const read = (): Record<string, IncidentRecord> => {
    if (records) return records;
    records = Object.create(null) as Record<string, IncidentRecord>;
    let body: string;
    try {
      body = readFileSync(path(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[monitoring] incident state unreadable; starting empty", error instanceof Error ? error.message : error);
      }
      return records;
    }
    try {
      const value = JSON.parse(body) as unknown;
      const version = value && typeof value === "object" ? (value as { v?: unknown }).v : undefined;
      if (version !== 1 && version !== 2) throw new Error("unsupported incident state");
      const projects = (value as { projects?: unknown }).projects;
      if (!projects || typeof projects !== "object" || Array.isArray(projects)) throw new Error("invalid incident projects");
      for (const [id, item] of Object.entries(projects as Record<string, unknown>)) {
        const valid = record(item);
        if (projectId(id) && valid) Object.defineProperty(records, id, { value: valid, enumerable: true, configurable: true, writable: true });
      }
    } catch (error) {
      // One warning, never a throw out of a tick: a damaged file is empty state.
      console.warn("[monitoring] incident state invalid; starting empty", error instanceof Error ? error.message : error);
      records = Object.create(null) as Record<string, IncidentRecord>;
    }
    return records;
  };
  const changed = (at: number) => {
    const state = read();
    for (const [id, item] of Object.entries(state)) if (at - item.lastWarningAt >= quietMs) delete state[id];
    atomicWriteSync(path(), `${JSON.stringify({ v: 2, projects: state }, null, 2)}\n`);
    writtenAt = at;
  };
  const live = (item: IncidentRecord | undefined, at: number): item is IncidentRecord => !!item && at - item.lastWarningAt < quietMs;
  const create = (id: string, at: number): IncidentRecord => {
    const item: IncidentRecord = { openedAt: at, lastWarningAt: at, problems: Object.create(null) as Record<string, StoredProblem> };
    Object.defineProperty(read(), id, { value: item, enumerable: true, configurable: true, writable: true });
    return item;
  };
  return {
    /** The project's incident inside its window, if any. Reads do not write. */
    active(at: number, id: string): IncidentRecord | undefined {
      const item = read()[id];
      return live(item, at) ? item : undefined;
    },
    /**
     * A chat (`sessionId`) or the Space's Monitoring agent (`opts.agentId`, no
     * chat) now handles the project's incident; a record still inside its
     * window keeps its problems.
     */
    open(id: string, sessionId: string | undefined, at: number, opts: { askedBy?: string; told?: { at: number; keys: string[] }; agentId?: string } = {}): IncidentRecord {
      let item = read()[id];
      if (!live(item, at)) item = create(id, at);
      if (sessionId) item.sessionId = sessionId; else delete item.sessionId;
      if (opts.agentId) item.agentId = opts.agentId; else delete item.agentId;
      item.chatAt = at;
      item.lastWarningAt = Math.max(item.lastWarningAt, at);
      if (opts.askedBy) item.askedBy = opts.askedBy; else delete item.askedBy;
      if (opts.told) item.told = opts.told; else delete item.told;
      changed(at);
      return item;
    },
    /** Record what the chat was sent. */
    setTold(id: string, told: { at: number; keys: string[] }, at: number): void {
      const item = read()[id];
      if (!live(item, at)) return;
      item.told = { at: told.at, keys: told.keys.slice(0, KEY_LIMIT) };
      changed(at);
    },
    /**
     * Fold one reading's problems into the project's incident: a new key starts,
     * a gone key is cleared, a returning key reopens, peaks only rise. A record
     * exists while any problem is open, with or without a chat. Writes happen
     * when the set of open problems changes, otherwise at most every 5 min.
     */
    sync(id: string, current: readonly ProblemReading[], at: number): IncidentRecord | undefined {
      let item = read()[id];
      if (!live(item, at)) item = undefined;
      if (!item && !current.length) return undefined;
      let dirty = false;
      if (!item) { item = create(id, at); dirty = true; }
      const now = new Set<string>();
      for (const reading of current) {
        if (!projectId(reading.key) || (!(reading.key in item.problems) && Object.keys(item.problems).length >= KEY_LIMIT)) continue;
        now.add(reading.key);
        let stored = item.problems[reading.key];
        if (!stored) {
          stored = { kind: reading.kind, ...(reading.subject ? { subject: reading.subject.slice(0, 200) } : {}), since: at };
          Object.defineProperty(item.problems, reading.key, { value: stored, enumerable: true, configurable: true, writable: true });
          dirty = true;
        } else if (stored.clearedAt !== undefined) { delete stored.clearedAt; dirty = true; }
        if (reading.value !== undefined && Number.isFinite(reading.value) && (stored.peak === undefined || reading.value > stored.peak)) stored.peak = reading.value;
      }
      for (const [key, stored] of Object.entries(item.problems)) {
        if (!now.has(key) && stored.clearedAt === undefined) { stored.clearedAt = at; dirty = true; }
      }
      if (now.size) item.lastWarningAt = at;
      if (dirty || (now.size && at - writtenAt >= INCIDENT_WRITE_INTERVAL_MS)) changed(at);
      return item;
    },
    /** A warning was sampled: keep the incident alive, writing at most every 5 min. */
    touch(id: string, at: number): void {
      const item = read()[id];
      if (!live(item, at)) return;
      item.lastWarningAt = at;
      if (at - writtenAt >= INCIDENT_WRITE_INTERVAL_MS) changed(at);
    },
    /** Incidents with a chat still inside their quiet window, for the package-wide chat cap. */
    openCount(at: number): number {
      return Object.values(read()).filter((item) => item.sessionId && live(item, at)).length;
    },
  };
};

export type IncidentStore = ReturnType<typeof incidentStore>;
