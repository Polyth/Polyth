import { randomBytes } from "node:crypto";
import type { DiagnosticEvent, ServerFrame, StoredEvent } from "./protocol.ts";

export const GRANT_MS = 60 * 60_000;
export const TICKET_MS = 30_000;
export const STREAMS_PER_OWNER = 8;
export const MAX_EVENTS = 2000;
export const MAX_EVENT_BYTES = 1_000_000;
export const RETAIN_DISCONNECTED_MS = 10 * 60_000;
export const TOMBSTONE_MS = 24 * 60 * 60_000;
const MAX_TOMBSTONES = 64;
const MAX_TICKETS = 1000;
const MAX_READ_EVENTS = 200;
const MAX_SNAPSHOT_WAIT_MS = 5000;
const MAX_WAIT_MS = 120_000;

export interface Owner { spaceId: string; userId: string }
export interface TicketBinding { owner: Owner; deviceKey: string; tabId: string; principalKey: string }

/** What the hub needs from one device socket. */
export interface SocketHandle {
  send(frame: ServerFrame): void;
  close(code: number, reason: string): void;
}

export interface DeviceRow {
  streamId: string; deviceKey: string; tabId: string; platform: string; build: string;
  label: string | null; connected: boolean; msLeft: number;
}
export interface SnapshotResult { snapshot: Record<string, unknown> | null; at: number | null; stale: boolean }
export interface DeviceDebugHub {
  issueTicket(input: TicketBinding & { fresh: boolean }):
    { ok: true; ticket: string; expiresAt: number } | { ok: false; reason: "expired" };
  consumeTicket(ticket: string, principalKey: string): TicketBinding | null;
  attach(binding: TicketBinding, handle: SocketHandle): StreamIngress | { error: "limit" | "expired" };
  stop(owner: Owner, deviceKey: string): number;
  sweep(): void;
  clear(): void;
  devices(owner: Owner): DeviceRow[];
  events(owner: Owner, streamId: string, opts?: { sinceSeq?: number; kinds?: readonly string[]; limit?: number }):
    { events: StoredEvent[]; nextSeq: number } | null;
  snapshot(owner: Owner, streamId: string, opts?: { fresh?: boolean; timeoutMs?: number; signal?: AbortSignal }):
    Promise<SnapshotResult | null>;
  wait(owner: Owner, streamId: string, opts?: { kinds?: readonly string[]; match?: string; timeoutMs?: number; signal?: AbortSignal }):
    Promise<StoredEvent | null>;
  /** Live waiters and timers, for leak tests. */
  pending(): number;
}
export interface StreamIngress {
  hello(info: { platform: string; build: string; label?: string }): void;
  events(events: readonly DiagnosticEvent[], priorPage: boolean): void;
  snapshot(snapshot: Record<string, unknown>): void;
  detach(): void;
}

interface Stream {
  id: string; deviceKey: string; tabId: string; handle: SocketHandle | null;
  connected: boolean; disconnectedAt: number; lastFrameAt: number;
  platform: string; build: string; label: string | null;
  seq: number; ring: StoredEvent[]; sizes: number[]; bytes: number;
  snapshot: { value: Record<string, unknown>; at: number } | null;
  listeners: Set<() => void>;
}
/** `tombstones`: deviceKey -> when its grant ended (expiry or stop). While one
 *  exists only a `fresh` ticket can start sharing again. */
interface OwnerState { grants: Map<string, number>; streams: Map<string, Stream>; tombstones: Map<string, number> }
interface TicketRecord extends TicketBinding { expiresAt: number }

const ownerKey = (owner: Owner) => `${owner.spaceId}\u0000${owner.userId}`;

export function createDeviceDebugHub(deps: { now: () => number }): DeviceDebugHub {
  const owners = new Map<string, OwnerState>();
  const tickets = new Map<string, TicketRecord>();
  let pendingCount = 0;

  const state = (owner: Owner, create = false): OwnerState | undefined => {
    const key = ownerKey(owner);
    let found = owners.get(key);
    if (!found && create) owners.set(key, found = { grants: new Map(), streams: new Map(), tombstones: new Map() });
    return found;
  };
  const tidy = (key: string, st: OwnerState) => {
    if (st.grants.size === 0 && st.streams.size === 0 && st.tombstones.size === 0) owners.delete(key);
  };
  const dropStream = (st: OwnerState, stream: Stream, frame?: ServerFrame, code = 1000, reason = "closed") => {
    st.streams.delete(stream.id);
    const handle = stream.handle;
    stream.handle = null;
    stream.connected = false;
    for (const listener of [...stream.listeners]) listener();
    if (handle) {
      try { if (frame) handle.send(frame); } catch { /* socket may be gone */ }
      try { handle.close(code, reason); } catch { /* socket may be gone */ }
    }
  };
  const purgeDevice = (st: OwnerState, deviceKey: string, frame: ServerFrame, reason: string) => {
    for (const stream of [...st.streams.values()]) {
      if (stream.deviceKey === deviceKey) dropStream(st, stream, frame, 1000, reason);
    }
    st.grants.delete(deviceKey);
    st.tombstones.delete(deviceKey);
    st.tombstones.set(deviceKey, deps.now());
    while (st.tombstones.size > MAX_TOMBSTONES) st.tombstones.delete(st.tombstones.keys().next().value!);
  };
  const sweep = () => {
    const t = deps.now();
    for (const [id, ticket] of tickets) if (ticket.expiresAt <= t) tickets.delete(id);
    for (const [key, st] of [...owners]) {
      for (const [deviceKey, startedAt] of [...st.grants]) {
        if (startedAt + GRANT_MS <= t) purgeDevice(st, deviceKey, { type: "expired" }, "expired");
      }
      for (const [deviceKey, endedAt] of [...st.tombstones]) {
        if (endedAt + TOMBSTONE_MS <= t) st.tombstones.delete(deviceKey);
      }
      for (const stream of [...st.streams.values()]) {
        if (!stream.connected && stream.disconnectedAt + RETAIN_DISCONNECTED_MS <= t) dropStream(st, stream);
      }
      tidy(key, st);
    }
  };

  const visible = (owner: Owner, streamId: string): { st: OwnerState; stream: Stream } | null => {
    sweep();
    const st = state(owner);
    const stream = st?.streams.get(streamId);
    return st && stream ? { st, stream } : null;
  };
  const touch = (stream: Stream) => {
    if (!stream.handle) return;
    try { stream.handle.send({ type: "read" }); } catch { /* ignore */ }
  };
  const matches = (event: StoredEvent, kinds?: readonly string[], match?: string) => {
    if (kinds && kinds.length > 0 && !kinds.includes(event.kind)) return false;
    if (match) {
      const hay = `${event.name} ${event.data ? JSON.stringify(event.data) : ""}`.toLowerCase();
      if (!hay.includes(match.toLowerCase())) return false;
    }
    return true;
  };

  const ingressFor = (st: OwnerState, stream: Stream, handle: SocketHandle): StreamIngress => {
    const live = () => stream.handle === handle && st.streams.get(stream.id) === stream;
    return {
      hello(info) {
        if (!live()) return;
        stream.platform = info.platform;
        stream.build = info.build;
        stream.label = info.label ?? null;
        stream.lastFrameAt = deps.now();
      },
      events(events, priorPage) {
        if (!live()) return;
        stream.lastFrameAt = deps.now();
        for (const event of events) {
          const stored: StoredEvent = { ...event, serverSeq: ++stream.seq, ...(priorPage ? { priorPage: true as const } : {}) };
          const size = JSON.stringify(stored).length;
          stream.ring.push(stored);
          stream.sizes.push(size);
          stream.bytes += size;
          while (stream.ring.length > 0 && (stream.ring.length > MAX_EVENTS || stream.bytes > MAX_EVENT_BYTES)) {
            stream.ring.shift();
            stream.bytes -= stream.sizes.shift()!;
          }
        }
        for (const listener of [...stream.listeners]) listener();
      },
      snapshot(snapshot) {
        if (!live()) return;
        stream.lastFrameAt = deps.now();
        stream.snapshot = { value: snapshot, at: deps.now() };
        for (const listener of [...stream.listeners]) listener();
      },
      detach() {
        if (!live()) return;
        stream.handle = null;
        stream.connected = false;
        stream.disconnectedAt = deps.now();
        for (const listener of [...stream.listeners]) listener();
      },
    };
  };

  return {
    issueTicket(input) {
      const t = deps.now();
      sweep();
      const st = state(input.owner, true)!;
      if (input.fresh) {
        st.tombstones.delete(input.deviceKey);
        st.grants.set(input.deviceKey, t);
      } else if (st.tombstones.has(input.deviceKey)) {
        tidy(ownerKey(input.owner), st);
        return { ok: false, reason: "expired" };
      } else if (!st.grants.has(input.deviceKey)) st.grants.set(input.deviceKey, t);
      const startedAt = st.grants.get(input.deviceKey)!;
      const ticket = randomBytes(32).toString("base64url");
      tickets.set(ticket, {
        owner: { ...input.owner }, deviceKey: input.deviceKey, tabId: input.tabId,
        principalKey: input.principalKey, expiresAt: t + TICKET_MS,
      });
      while (tickets.size > MAX_TICKETS) tickets.delete(tickets.keys().next().value!);
      return { ok: true, ticket, expiresAt: startedAt + GRANT_MS };
    },

    consumeTicket(ticket, principalKey) {
      const record = tickets.get(ticket);
      tickets.delete(ticket);
      if (!record || record.expiresAt <= deps.now() || record.principalKey !== principalKey) return null;
      const { expiresAt: _expiresAt, ...binding } = record;
      return binding;
    },

    attach(binding, handle) {
      sweep();
      const st = state(binding.owner);
      const started = st?.grants.get(binding.deviceKey);
      if (!st || started === undefined || started + GRANT_MS <= deps.now()) return { error: "expired" };
      const id = `${binding.deviceKey}:${binding.tabId}`;
      let stream = st.streams.get(id);
      if (stream) {
        const previous = stream.handle;
        stream.handle = handle;
        if (previous) { try { previous.close(1000, "replaced"); } catch { /* gone */ } }
      } else {
        if (st.streams.size >= STREAMS_PER_OWNER) {
          const oldest = [...st.streams.values()]
            .filter((s) => !s.connected)
            .sort((a, b) => a.disconnectedAt - b.disconnectedAt)[0];
          if (!oldest) return { error: "limit" };
          dropStream(st, oldest);
        }
        stream = {
          id, deviceKey: binding.deviceKey, tabId: binding.tabId, handle,
          connected: true, disconnectedAt: 0, lastFrameAt: deps.now(),
          platform: "", build: "", label: null, seq: 0, ring: [], sizes: [], bytes: 0,
          snapshot: null, listeners: new Set(),
        };
        st.streams.set(id, stream);
      }
      stream.connected = true;
      stream.lastFrameAt = deps.now();
      return ingressFor(st, stream, handle);
    },

    stop(owner, deviceKey) {
      const st = state(owner, true)!;
      const before = st.streams.size;
      purgeDevice(st, deviceKey, { type: "stopped" }, "stopped");
      tidy(ownerKey(owner), st);
      return before - st.streams.size;
    },

    sweep,

    clear() {
      for (const st of owners.values()) {
        for (const stream of [...st.streams.values()]) dropStream(st, stream, undefined, 1001, "shutdown");
      }
      owners.clear();
      tickets.clear();
    },

    devices(owner) {
      sweep();
      const st = state(owner);
      if (!st) return [];
      const t = deps.now();
      return [...st.streams.values()].map((s) => ({
        streamId: s.id, deviceKey: s.deviceKey, tabId: s.tabId, platform: s.platform, build: s.build,
        label: s.label, connected: s.connected,
        msLeft: Math.max(0, (st.grants.get(s.deviceKey) ?? 0) + GRANT_MS - t),
      }));
    },

    events(owner, streamId, opts = {}) {
      const found = visible(owner, streamId);
      if (!found) return null;
      const { stream } = found;
      touch(stream);
      const since = opts.sinceSeq ?? 0;
      const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? MAX_READ_EVENTS)), MAX_READ_EVENTS);
      const events: StoredEvent[] = [];
      for (const event of stream.ring) {
        if (event.serverSeq <= since || !matches(event, opts.kinds)) continue;
        events.push(event);
        if (events.length >= limit) break;
      }
      return { events, nextSeq: events.length > 0 ? events[events.length - 1]!.serverSeq : Math.max(since, stream.seq) };
    },

    snapshot(owner, streamId, opts = {}) {
      const found = visible(owner, streamId);
      if (!found) return Promise.resolve(null);
      const { stream } = found;
      touch(stream);
      const last = (stale: boolean): SnapshotResult => ({
        snapshot: stream.snapshot?.value ?? null, at: stream.snapshot?.at ?? null, stale,
      });
      if (!opts.fresh || !stream.handle || opts.signal?.aborted) return Promise.resolve(last(!!opts.fresh || !stream.snapshot));
      const baselineValue = stream.snapshot?.value;
      return new Promise<SnapshotResult>((resolve) => {
        const timeout = Math.min(Math.max(0, opts.timeoutMs ?? MAX_SNAPSHOT_WAIT_MS), MAX_SNAPSHOT_WAIT_MS);
        pendingCount += 1;
        let done = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (result: SnapshotResult) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          stream.listeners.delete(listener);
          opts.signal?.removeEventListener("abort", onAbort);
          pendingCount -= 1;
          resolve(result);
        };
        const listener = () => {
          if (stream.snapshot && stream.snapshot.value !== baselineValue) settle(last(false));
          else if (!stream.connected) settle(last(true));
        };
        const onAbort = () => settle(last(true));
        stream.listeners.add(listener);
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => settle(last(true)), timeout);
        try { stream.handle!.send({ type: "snapshot/request" }); } catch { settle(last(true)); }
      });
    },

    wait(owner, streamId, opts = {}) {
      const found = visible(owner, streamId);
      if (!found || opts.signal?.aborted) return Promise.resolve(null);
      const { stream } = found;
      touch(stream);
      return new Promise<StoredEvent | null>((resolve) => {
        const timeout = Math.min(Math.max(0, opts.timeoutMs ?? MAX_WAIT_MS), MAX_WAIT_MS);
        const startSeq = stream.seq;
        pendingCount += 1;
        let done = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (value: StoredEvent | null) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          stream.listeners.delete(listener);
          opts.signal?.removeEventListener("abort", onAbort);
          pendingCount -= 1;
          resolve(value);
        };
        const listener = () => {
          for (const event of stream.ring) {
            if (event.serverSeq > startSeq && matches(event, opts.kinds, opts.match)) return settle(event);
          }
          if (found.st.streams.get(stream.id) !== stream) settle(null);
        };
        const onAbort = () => settle(null);
        stream.listeners.add(listener);
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => settle(null), timeout);
      });
    },

    pending: () => pendingCount,
  };
}
