import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { atomicWriteSync } from "@polyth/plugins";
import type { SpaceStorage } from "@polyth/contracts";
import { failure } from "./policy.ts";

/**
 * An SSH host a project watches without being a project on it. The project
 * owns the server: it is listed, read and alerted on there, and removing the
 * project's server never touches the SSH connection itself.
 */
export interface MonitoredServer {
  /** `srv-` and 16 hex digits; never a project id. */
  id: string;
  name: string;
  /** An SSH Remotes connection the person who added it may use. */
  connectionId: string;
  /** The project that watches it. */
  projectId: string;
  addedBy: string;
  addedAt: number;
}


const SERVER_ID = /^srv-[0-9a-f]{16}$/;
export const isServerId = (value: unknown): value is string => typeof value === "string" && SERVER_ID.test(value);
const SERVER_LIMIT = 64;
const NAME_LIMIT = 80;

interface Stored { v: 1; servers: MonitoredServer[]; hidden: string[] }

const cleanName = (value: unknown): string => {
  if (typeof value !== "string") throw failure("invalid-input", "A server needs a name");
  const name = value.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, NAME_LIMIT);
  if (!name) throw failure("invalid-input", "A server needs a name");
  return name;
};

/** One Space's monitored servers and hidden projects, in the Space's own storage. */
export function serverStore(storage: SpaceStorage) {
  storage.packageDir("monitoring");
  const path = () => storage.path("packages/monitoring/servers.json");
  const read = (): Stored => {
    let value: unknown;
    try { value = JSON.parse(readFileSync(path(), "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { v: 1, servers: [], hidden: [] };
      throw failure("unavailable", "Monitoring server list is unreadable");
    }
    const record = value as Partial<Stored> | null;
    if (!record || record.v !== 1 || !Array.isArray(record.servers) || !Array.isArray(record.hidden)) {
      throw failure("unavailable", "Monitoring server list is invalid");
    }
    return {
      v: 1,
      // A malformed row is dropped rather than trusted.
      servers: record.servers.filter((item): item is MonitoredServer => !!item && isServerId(item.id)
        && typeof item.connectionId === "string" && !!item.connectionId && typeof item.projectId === "string" && !!item.projectId
        && typeof item.name === "string" && typeof item.addedBy === "string" && Number.isFinite(item.addedAt)),
      hidden: record.hidden.filter((item): item is string => typeof item === "string"),
    };
  };
  const write = (next: Stored) => atomicWriteSync(path(), `${JSON.stringify(next, null, 2)}\n`);
  return {
    /** Every server of the Space (the alert loop); `projectId` narrows to one project's. */
    list(projectId?: string): MonitoredServer[] {
      const all = read().servers;
      return projectId === undefined ? all : all.filter((item) => item.projectId === projectId);
    },
    get(id: string): MonitoredServer | undefined {
      return isServerId(id) ? read().servers.find((item) => item.id === id) : undefined;
    },
    project(projectId: string): { hidden: boolean; servers: MonitoredServer[] } {
      const stored = read();
      return { hidden: stored.hidden.includes(projectId), servers: stored.servers.filter((item) => item.projectId === projectId) };
    },
    add(input: { projectId: string; name: unknown; connectionId: string; addedBy: string }, now = Date.now()): MonitoredServer {
      const stored = read();
      const name = cleanName(input.name);
      if (stored.servers.length >= SERVER_LIMIT) throw failure("invalid-input", `A Space watches at most ${SERVER_LIMIT} servers`);
      if (stored.servers.some((item) => item.projectId === input.projectId && item.connectionId === input.connectionId)) {
        throw failure("conflict", "This project already watches that SSH connection");
      }
      const server: MonitoredServer = { id: `srv-${randomBytes(8).toString("hex")}`, name, connectionId: input.connectionId,
        projectId: input.projectId, addedBy: input.addedBy, addedAt: now };
      write({ ...stored, servers: [...stored.servers, server] });
      return server;
    },
    rename(id: string, name: unknown): MonitoredServer {
      const stored = read();
      const server = stored.servers.find((item) => item.id === id);
      if (!server) throw failure("not-found", "Monitored server not found");
      const next = { ...server, name: cleanName(name) };
      write({ ...stored, servers: stored.servers.map((item) => item.id === id ? next : item) });
      return next;
    },
    remove(id: string): MonitoredServer {
      const stored = read();
      const server = stored.servers.find((item) => item.id === id);
      if (!server) throw failure("not-found", "Monitored server not found");
      write({ ...stored, servers: stored.servers.filter((item) => item.id !== id) });
      return server;
    },
    setHidden(projectId: string, hidden: boolean): void {
      const stored = read();
      const rest = stored.hidden.filter((item) => item !== projectId);
      write({ ...stored, hidden: hidden ? [...rest, projectId] : rest });
    },
  };
}
export type ServerStore = ReturnType<typeof serverStore>;
