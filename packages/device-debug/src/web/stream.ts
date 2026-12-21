import type { ClientDiagnosticEvent, ClientDiagnosticSnapshot } from "@polyth/web-sdk";

/** The device side of the diagnostics bridge: one stream per tab. Everything
 *  the environment provides (network, socket, storage, timers, page
 *  visibility) is injected so the lifecycle is testable without a browser. */

export const STORAGE_KEY = "polyth.deviceDebug";
export const TAB_KEY = "polyth.deviceDebug.tab";
export const PRIOR_KEY = "polyth.deviceDebug.prior";
export const MAX_EVENTS_PER_FRAME = 200;
export const MAX_FRAME_BYTES = 64 * 1024;
export const PRIOR_LIMIT = 100;
export const FLUSH_MS = 250;
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_MAX_MS = 30_000;
/** Events held while no socket is open; the oldest go first. */
const QUEUE_LIMIT = 1000;
const GRANT_MS = 60 * 60_000;

export type StreamStatus = "off" | "connecting" | "connected" | "reconnecting";
export type StreamStopReason = "forbidden" | "expired" | "stopped" | "failed" | "user";

export interface StreamState {
  status: StreamStatus;
  /** When this device's one-hour grant ends (ms epoch), or null while off. */
  expiresAt: number | null;
  /** Why sharing last ended on its own; cleared on the next start. */
  reason: StreamStopReason | null;
}

export interface StreamSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export interface StreamStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StreamDeps {
  diagnostics: {
    subscribe(listener: (event: ClientDiagnosticEvent) => void): () => void;
    snapshot(): ClientDiagnosticSnapshot;
  };
  /** POST JSON to a package route; resolves the HTTP status and parsed body. */
  post(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }>;
  /** `/ws/device-debug?ticket=…` resolved against the page origin. */
  socketUrl(ticket: string): string;
  openSocket(url: string): StreamSocket;
  local: StreamStorage;
  session: StreamStorage;
  now(): number;
  random(): number;
  randomUUID(): string;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  visibility(): "visible" | "hidden";
  onVisibility(listener: () => void): () => void;
  onPageHide(listener: () => void): () => void;
}

export interface Stream {
  getState(): StreamState;
  subscribe(listener: () => void): () => void;
  /** Called whenever an agent reads from this device. */
  onRead(listener: () => void): () => void;
  /** Person switched sharing on: a fresh one-hour grant. */
  start(): void;
  /** Person stopped sharing: tell the server, then switch off. */
  stop(): Promise<void>;
  /** Resume after a reload or app restart when stored state is still valid. */
  boot(): void;
  dispose(): void;
}

const SOCKET_OPEN = 1;
const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

function readJson(storage: StreamStorage, key: string): unknown {
  try {
    const raw = storage.getItem(key);
    return raw === null ? null : JSON.parse(raw);
  } catch { return null; }
}

function safeSet(storage: StreamStorage, key: string, value: unknown) {
  try { storage.setItem(key, JSON.stringify(value)); } catch { /* storage full or denied */ }
}

function safeRemove(storage: StreamStorage, key: string) {
  try { storage.removeItem(key); } catch { /* storage denied */ }
}

/** `[A-Za-z0-9_-]{8,64}`, which is what the server accepts as a tab id. */
export function tabIdFor(deps: Pick<StreamDeps, "session" | "randomUUID">): string {
  try {
    const stored = deps.session.getItem(TAB_KEY);
    if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored;
  } catch { /* fall through to a new id */ }
  const id = deps.randomUUID().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  try { deps.session.setItem(TAB_KEY, id); } catch { /* the id lives for this load only */ }
  return id;
}

/** Split events into frames of at most 200 events and 64 KB each. An event
 *  that alone does not fit is dropped: the server would refuse the frame. */
export function splitEvents(events: readonly ClientDiagnosticEvent[], priorPage: boolean): string[] {
  const frames: string[] = [];
  const overhead = byteLength(JSON.stringify({ type: "events", events: [], priorPage }));
  let batch: string[] = [];
  let size = overhead;
  const flush = () => {
    if (batch.length === 0) return;
    frames.push(`{"type":"events","events":[${batch.join(",")}],"priorPage":${priorPage}}`);
    batch = [];
    size = overhead;
  };
  for (const event of events) {
    const text = JSON.stringify(event);
    const bytes = byteLength(text) + 1;
    if (overhead + bytes > MAX_FRAME_BYTES) continue;
    if (batch.length >= MAX_EVENTS_PER_FRAME || size + bytes > MAX_FRAME_BYTES) flush();
    batch.push(text);
    size += bytes;
  }
  flush();
  return frames;
}

export function createStream(deps: StreamDeps): Stream {
  const listeners = new Set<() => void>();
  const readListeners = new Set<() => void>();
  let state: StreamState = { status: "off", expiresAt: null, reason: null };
  let enabled = false;
  let socket: StreamSocket | null = null;
  /** Bumped on every socket and on switch-off so late callbacks are ignored. */
  let epoch = 0;
  let attempt = 0;
  let retryTimer: unknown = null;
  let flushTimer: unknown = null;
  let expiryTimer: unknown = null;
  let wantReconnect = false;
  let fresh = false;
  let unsubDiagnostics: (() => void) | null = null;
  let queue: ClientDiagnosticEvent[] = [];
  let recent: ClientDiagnosticEvent[] = [];
  let prior: ClientDiagnosticEvent[] = [];
  let priorSent = false;
  let tabId: string | null = null;
  const unsubs: Array<() => void> = [];

  const setState = (next: Partial<StreamState>) => {
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener();
  };
  const persist = () => safeSet(deps.local, STORAGE_KEY, { enabled: true, expiresAt: state.expiresAt });
  const clearTimer = (handle: unknown) => { if (handle !== null) deps.clearTimeout(handle); };

  const teardownSocket = () => {
    epoch += 1;
    clearTimer(retryTimer); retryTimer = null;
    if (flushTimer !== null) { deps.clearInterval(flushTimer); flushTimer = null; }
    const old = socket;
    socket = null;
    if (old) {
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try { old.close(1000, "done"); } catch { /* already closed */ }
    }
  };

  const turnOff = (reason: StreamStopReason | null) => {
    enabled = false;
    wantReconnect = false;
    teardownSocket();
    clearTimer(expiryTimer); expiryTimer = null;
    unsubDiagnostics?.(); unsubDiagnostics = null;
    queue = []; recent = []; prior = []; priorSent = false;
    safeRemove(deps.local, STORAGE_KEY);
    safeRemove(deps.session, PRIOR_KEY);
    setState({ status: "off", expiresAt: null, reason });
  };

  const setExpiry = (expiresAt: number) => {
    clearTimer(expiryTimer);
    expiryTimer = deps.setTimeout(() => { if (enabled) turnOff("expired"); }, Math.max(0, expiresAt - deps.now()));
    setState({ expiresAt });
    persist();
  };

  const send = (frame: unknown) => {
    if (socket && socket.readyState === SOCKET_OPEN) socket.send(JSON.stringify(frame));
  };
  const sendSnapshot = () => {
    try { send({ type: "snapshot", snapshot: deps.diagnostics.snapshot() }); } catch { /* the next request retries */ }
  };
  const sendEvents = (events: readonly ClientDiagnosticEvent[], priorPage: boolean) => {
    if (!socket || socket.readyState !== SOCKET_OPEN) return;
    for (const frame of splitEvents(events, priorPage)) socket.send(frame);
  };

  const flush = () => {
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    sendEvents(batch, false);
  };

  const subscribeDiagnostics = () => {
    if (unsubDiagnostics) return;
    // The ring's backlog arrives first, then every new event.
    unsubDiagnostics = deps.diagnostics.subscribe((event) => {
      queue.push(event);
      if (queue.length > QUEUE_LIMIT) queue.splice(0, queue.length - QUEUE_LIMIT);
      recent.push(event);
      if (recent.length > PRIOR_LIMIT) recent.splice(0, recent.length - PRIOR_LIMIT);
    });
  };

  const scheduleReconnect = () => {
    if (!enabled) return;
    wantReconnect = true;
    setState({ status: "reconnecting" });
    if (retryTimer !== null) return;
    const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
    attempt += 1;
    const delay = Math.max(250, Math.round(deps.random() * cap));
    retryTimer = deps.setTimeout(() => {
      retryTimer = null;
      reconnectNow();
    }, delay);
  };

  const reconnectNow = () => {
    if (!enabled || !wantReconnect || retryTimer !== null) return;
    if (deps.visibility() === "hidden") return; // resumes on visible
    wantReconnect = false;
    void connect();
  };

  async function connect() {
    const mine = epoch;
    tabId ??= tabIdFor(deps);
    let label: string | undefined;
    try { label = deps.diagnostics.snapshot().platform; } catch { /* no label */ }
    let response: Awaited<ReturnType<StreamDeps["post"]>>;
    try {
      response = await deps.post("/api/device-debug/ticket", { tabId, fresh, ...(label ? { label } : {}) });
    } catch {
      if (mine === epoch && enabled) scheduleReconnect();
      return;
    }
    if (mine !== epoch || !enabled) return;
    if (response.status === 403) { turnOff("forbidden"); return; }
    if (response.status === 409) { turnOff("expired"); return; }
    const ticket = response.json.ticket;
    if (response.status !== 200 || typeof ticket !== "string") { scheduleReconnect(); return; }
    fresh = false;
    if (typeof response.json.expiresAt === "number") setExpiry(response.json.expiresAt);
    let opened: StreamSocket;
    try { opened = deps.openSocket(deps.socketUrl(ticket)); } catch { scheduleReconnect(); return; }
    epoch += 1;
    const generation = epoch;
    socket = opened;
    opened.onopen = () => {
      if (generation !== epoch) return;
      let platform = "browser";
      let build = "";
      try { const snap = deps.diagnostics.snapshot(); platform = snap.platform; build = snap.build; } catch { /* keep defaults */ }
      send({ type: "hello", platform, build, ...(label ? { label } : {}) });
      sendSnapshot();
      if (!priorSent) {
        priorSent = true;
        if (prior.length > 0) sendEvents(prior, true);
        prior = [];
        safeRemove(deps.session, PRIOR_KEY);
      }
      flush();
      flushTimer = deps.setInterval(flush, FLUSH_MS);
    };
    opened.onmessage = (event) => {
      if (generation !== epoch) return;
      let frame: { type?: unknown; expiresAt?: unknown } | null = null;
      try { frame = JSON.parse(String(event.data)); } catch { return; }
      switch (frame?.type) {
        case "welcome":
          attempt = 0;
          if (typeof frame.expiresAt === "number") setExpiry(frame.expiresAt);
          setState({ status: "connected" });
          break;
        case "snapshot/request": sendSnapshot(); break;
        case "read": for (const listener of [...readListeners]) listener(); break;
        case "expired": turnOff("expired"); break;
        case "stopped": turnOff("stopped"); break;
      }
    };
    const dropped = () => {
      if (generation !== epoch) return;
      teardownSocket();
      scheduleReconnect();
    };
    opened.onclose = dropped;
    opened.onerror = dropped;
  }

  const begin = (isFresh: boolean, expiresAt: number) => {
    enabled = true;
    fresh = isFresh;
    attempt = 0;
    wantReconnect = false;
    priorSent = prior.length === 0;
    setState({ status: "connecting", reason: null, expiresAt });
    setExpiry(expiresAt);
    subscribeDiagnostics();
    void connect();
  };

  unsubs.push(deps.onVisibility(() => { if (deps.visibility() === "visible") reconnectNow(); }));
  unsubs.push(deps.onPageHide(() => {
    if (!enabled) return;
    safeSet(deps.session, PRIOR_KEY, recent.slice(-PRIOR_LIMIT));
  }));

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onRead(listener) {
      readListeners.add(listener);
      return () => { readListeners.delete(listener); };
    },
    start() {
      if (enabled) return;
      prior = [];
      safeRemove(deps.session, PRIOR_KEY);
      begin(true, deps.now() + GRANT_MS);
    },
    async stop() {
      if (!enabled) return;
      try { await deps.post("/api/device-debug/stop", {}); } catch { /* the grant still ends by itself */ }
      turnOff("user");
    },
    boot() {
      if (enabled) return;
      const stored = readJson(deps.local, STORAGE_KEY) as { enabled?: unknown; expiresAt?: unknown } | null;
      if (!stored || stored.enabled !== true || typeof stored.expiresAt !== "number" || stored.expiresAt <= deps.now()) {
        safeRemove(deps.local, STORAGE_KEY);
        safeRemove(deps.session, PRIOR_KEY);
        return;
      }
      const saved = readJson(deps.session, PRIOR_KEY);
      prior = Array.isArray(saved) ? (saved as ClientDiagnosticEvent[]).slice(-PRIOR_LIMIT) : [];
      begin(false, stored.expiresAt);
    },
    dispose() {
      // Disposal ends this page's stream only; the stored consent stays for the next load.
      enabled = false;
      wantReconnect = false;
      teardownSocket();
      clearTimer(expiryTimer); expiryTimer = null;
      unsubDiagnostics?.(); unsubDiagnostics = null;
      for (const off of unsubs.splice(0)) off();
      listeners.clear();
      readListeners.clear();
    },
  };
}
