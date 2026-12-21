import type { MonitoredServerView, MonitoringProjectState } from "../src/contracts.ts";
import { api, endpoint } from "./format.ts";
import { forgetMonitoredHosts } from "./MonitoringWidget.tsx";

/**
 * How Monitoring sits in each project the person opened: hidden or not, and
 * the SSH servers it watches. One read per project, shared by the rail entry,
 * the panel and the settings page; a change made here is applied at once.
 */
const states = new Map<string, MonitoringProjectState>();
const reads = new Map<string, Promise<MonitoringProjectState>>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of [...listeners]) listener(); };

export function subscribeProjectScope(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const projectScopeOf = (projectId: string | null | undefined): MonitoringProjectState | undefined =>
  projectId ? states.get(projectId) : undefined;
/** Hidden only once the server said so: an unread project keeps Monitoring where it was. */
export const hiddenIn = (projectId: string | null | undefined): boolean => projectScopeOf(projectId)?.hidden === true;

/** What the server answered, never trusted further than its shape: anything else reads as shown, with no servers. */
const keep = (projectId: string, value: Partial<MonitoringProjectState> | null | undefined): MonitoringProjectState => {
  const state: MonitoringProjectState = { hidden: value?.hidden === true, servers: Array.isArray(value?.servers) ? value.servers : [], canEdit: value?.canEdit === true };
  states.set(projectId, state);
  notify();
  return state;
};

export function loadProjectScope(projectId: string, fresh = false): Promise<MonitoringProjectState> {
  const running = reads.get(projectId);
  if (running && !fresh) return running;
  const read = api.get<MonitoringProjectState>(endpoint("project", projectId), { signal: AbortSignal.timeout(15_000) })
    .then((state) => keep(projectId, state))
    .finally(() => { if (reads.get(projectId) === read) reads.delete(projectId); });
  reads.set(projectId, read);
  return read;
}

export async function setMonitoringHidden(projectId: string, hidden: boolean): Promise<MonitoringProjectState> {
  return keep(projectId, await api.put<MonitoringProjectState>(endpoint("project", projectId), { hidden }, { signal: AbortSignal.timeout(15_000) }));
}

/** An SSH Remotes connection the person may use, as `GET /api/ssh/connections` lists it. */
export interface SshConnectionChoice { id: string; name: string; host: string; user?: string; port?: number }

export async function listSshConnections(signal?: AbortSignal): Promise<SshConnectionChoice[]> {
  const { items } = await api.get<{ items: SshConnectionChoice[] }>("/api/ssh/connections",
    { signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]) });
  return Array.isArray(items) ? items : [];
}

/** What the person typed for a connection that does not exist yet; it is saved as their own. */
export interface NewConnection { name: string; host: string; user: string; port: string }

/**
 * Watch a server from `projectId`: an existing SSH Remotes connection, or a
 * new one saved first as the person's own (SSH Remotes keeps its own rules
 * on who may add one). Keys come from the server's SSH agent or default keys.
 */
export async function addMonitoredServer(projectId: string, input: { connectionId: string; name?: string } | { create: NewConnection }): Promise<MonitoredServerView> {
  let connectionId: string;
  let name: string | undefined;
  if ("create" in input) {
    const { host, user, port } = input.create;
    name = input.create.name.trim() || host.trim();
    const created = await api.post<{ id: string }>("/api/ssh/connections", {
      owner: "person", name, host: host.trim(), authMode: "agent",
      ...(user.trim() ? { user: user.trim() } : {}), ...(port.trim() ? { port: Number(port) } : {}),
    }, { signal: AbortSignal.timeout(20_000) });
    connectionId = created.id;
  } else {
    connectionId = input.connectionId;
    name = input.name?.trim() || undefined;
  }
  const server = await api.post<MonitoredServerView>(endpoint("servers", projectId), { connectionId, ...(name ? { name } : {}) }, { signal: AbortSignal.timeout(20_000) });
  forgetMonitoredHosts();
  await loadProjectScope(projectId, true).catch(() => undefined);
  return server;
}

export async function removeMonitoredServer(projectId: string, serverId: string): Promise<void> {
  await api.delete(`/api/monitoring/servers?${new URLSearchParams({ id: serverId })}`, undefined, { signal: AbortSignal.timeout(15_000) });
  forgetMonitoredHosts();
  await loadProjectScope(projectId, true).catch(() => undefined);
}

/** Test seam. */
export function resetProjectScopeForTest(): void { states.clear(); reads.clear(); notify(); }
