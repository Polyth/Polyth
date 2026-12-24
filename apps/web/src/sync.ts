// WS client for the /ws gateway. Session event sequence numbers are canonical:
// keeping only the contiguous cursor makes replay memory proportional to active
// sessions, rather than to the lifetime of the browser tab.
import type { ClientSettingsDto, NotificationKind, NotificationRecord, PackageDescriptorDto, ProjectPresentationSettingsDto, SessionEvent, SessionProjection } from "@polyth/contracts";
import { markLaunch } from "./launchTimeline.ts";
import { recordClientDiagnostic } from "./clientDiagnostics/ring.ts";
import { clearToolProgress, clearToolProgressCall, clearToolProgressSession, noteToolProgress } from "./toolProgress.ts";
import { syncNotificationSounds } from "./notificationSoundSync.ts";

type SyncInbound =
  | { type: "event"; event: SessionEvent }
  | { type: "events"; events: SessionEvent[]; live?: boolean }
  | { type: "projection"; session: SessionProjection }
  | { type: "projections"; sessions: SessionProjection[] }
  | { type: "notification/added"; notification: NotificationRecord }
  /** This person's voice cues, uploads or one-off clips changed. */
  | { type: "notification-sounds/changed" }
  | { type: "plugin/changed"; packageId: string }
  | { type: "package/changed"; package: PackageDescriptorDto }
  | { type: "client-settings/changed"; settings: ClientSettingsDto }
  | { type: "project-presentation/changed"; projectId: string; settings: ProjectPresentationSettingsDto }
  /** One project's git worktree topology changed (here, or underneath us). */
  | { type: "worktrees/changed"; projectId: string }
  /** The reader lost access to this chat (made private, or they were removed). */
  | { type: "session/removed"; sessionId: string }
  /** Answer to this page's `presence`: is its person working on another device? */
  | { type: "presence/state"; activeElsewhere: boolean }
  | { type: "error"; code: string; message: string };

/** Live-only liveness of one running tool call. Never in history; handled
 *  here as ephemeral client state (toolProgress.ts) and not passed to
 *  listeners. `at` is the adapter's clock and is not used for display. */
interface ToolProgressFrame { type: "tool/progress"; sessionId: string; callId: string; at: number }

function isToolProgressFrame(raw: unknown): raw is ToolProgressFrame {
  const m = raw as Record<string, unknown> | null;
  return typeof m === "object" && m !== null && m.type === "tool/progress"
    && typeof m.sessionId === "string" && m.sessionId.length > 0
    && typeof m.callId === "string" && m.callId.length > 0
    && typeof m.at === "number";
}

/** Events that end a call's (or every call's) liveness on this client. */
function settleToolProgress(event: SessionEvent): void {
  const data = event.data as Record<string, unknown> | null | undefined;
  if (event.type === "tool/result" || event.type === "tool/error") {
    if (typeof data?.callId === "string") clearToolProgressCall(event.sessionId, data.callId);
  } else if (event.type === "turn/stopped") clearToolProgressSession(event.sessionId);
}

export type SyncListener = (msg: SyncInbound) => void;
/** `offline` is only a local transport hint, never an authentication verdict. */
export type SyncStatus = "connecting" | "connected" | "reconnecting" | "suspended" | "offline" | "disconnected";

/** Which part of what the client shows the server has confirmed current since
 *  the transport last broke or the subscription last moved. `session` = the
 *  subscribed session's history and row; `sessions` = the navigator list. A
 *  stale part is still shown (never blanked) — this only lets the shell say
 *  "updating" instead of presenting old data as current. */
export interface SyncFreshness {
  session: boolean;
  sessions: boolean;
}

export interface SyncClientDiagnostics {
  status: SyncStatus;
  reconnects: number;
  lastClose: { code: number; reason: string; at: number } | null;
  lastFrameAt: number | null;
}

export interface WebSocketLike {
  readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface SyncClientOptions {
  webSocket?: (url: string) => WebSocketLike;
  setTimeout?: (callback: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof globalThis.setTimeout>) => void;
  random?: () => number;
  now?: () => number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  stableConnectionMs?: number;
  maxSessionCursors?: number;
  manualAcknowledgement?: boolean;
  /** Ask the gateway for `synced` receipts so freshness tracks real catch-up. */
  syncReceipts?: boolean;
  /** A gateway that never sent a receipt is presumed to predate them; after
   *  this long on an open socket its replay is treated as done. */
  receiptFallbackMs?: number;
  /** Rows the client still shows as working or waiting. A new socket's
   *  snapshot re-reads them: what ended while the link was down is in no
   *  other part of the catch-up. */
  refreshSessionIds?: () => readonly string[];
  /** How long an open socket outlives the page going to the background (0:
   *  closed at once). A tab switch or a quick look at another app then comes
   *  back to the same live connection instead of a new handshake and catch-up. */
  backgroundGraceMs?: number;
  /** Back within the grace, the kept socket must answer a fresh subscribe this
   *  soon or it is replaced: a frozen page's socket can still read as open. */
  resumeProbeMs?: number;
  /** A handshake still not open after this long is dropped and tried again (0:
   *  never). A half-open path after a network handoff can stall it for ~30 s. */
  connectTimeoutMs?: number;
  /** First retry after a connection that had settled (stableConnectionMs).
   *  Unset: the ordinary jittered base delay. Such a drop is usually a network
   *  handoff or a replaced Link path, not a server that is down. */
  settledRetryDelayMs?: number;
}

/**
 * The delays between dials of `/ws`. A page served on this device (`ownDevice`:
 * by a Polyth Link proxy or this computer's own server) dials a loopback port.
 * A refusal there costs no network and means "not listening for the moment":
 * iOS took the listener of a suspended app and the native layer binds the same
 * port again within ~100 ms, or the server is starting. So it asks again almost
 * at once and never waits longer than a second. A proxy whose tunnel is down
 * holds the dial itself, so this does not poll the server through it.
 * Any other page keeps the ordinary ladder.
 */
export function dialRetryDelays(ownDevice: boolean): Pick<SyncClientOptions, "baseDelayMs" | "maxDelayMs"> {
  return ownDevice ? { baseDelayMs: 60, maxDelayMs: 1_000 } : {};
}

/** Legacy test seam only. SyncClient deliberately does not use this: its
 * cursor map is the authoritative replay dedupe. Keep this helper bounded for
 * older consumers until they can be removed without a public test break. */
interface SeqDedupe {
  has(sessionId: string, seq: number): boolean;
  add(sessionId: string, seq: number): void;
  size(): number;
}

export function createSeqDedupe(limit = 1_024): SeqDedupe {
  const entries = new Map<string, undefined>();
  const key = (sessionId: string, seq: number) => `${sessionId}:${seq}`;
  return {
    has: (sessionId, seq) => entries.has(key(sessionId, seq)),
    add: (sessionId, seq) => {
      const value = key(sessionId, seq);
      if (entries.has(value)) return;
      entries.set(value, undefined);
      if (entries.size > limit) entries.delete(entries.keys().next().value!);
    },
    size: () => entries.size,
  };
}

// Every kind the server records, total over the contract so a new kind cannot
// be forgotten: a kind missing here is dropped as malformed (people's
// `mention`/`message` rows once never arrived live at all).
const NOTIFICATION_KIND_SET: Readonly<Record<NotificationKind, true>> = {
  completed: true, failed: true, question: true, permission: true, subagent: true, mention: true, message: true,
  reminder: true,
};
const NOTIFICATION_KINDS = Object.keys(NOTIFICATION_KIND_SET) as NotificationKind[];
const WS_OPEN = 1;

const isEventShape = (e: unknown): boolean => {
  const ev = e as Record<string, unknown> | undefined | null;
  return !!ev && typeof ev === "object" && typeof ev.sessionId === "string" && typeof ev.seq === "number";
};

const isProjectionShape = (s: unknown): boolean => {
  const p = s as Record<string, unknown> | undefined | null;
  return !!p && typeof p === "object" && typeof p.id === "string" && typeof p.status === "string";
};

export function isSyncInbound(raw: unknown): raw is SyncInbound {
  if (typeof raw !== "object" || raw === null) return false;
  const m = raw as Record<string, unknown>;
  if (m.type === "event") return isEventShape(m.event);
  if (m.type === "events") return Array.isArray(m.events) && m.events.every(isEventShape)
    && (m.live === undefined || typeof m.live === "boolean");
  if (m.type === "projection") return isProjectionShape(m.session);
  if (m.type === "projections") return Array.isArray(m.sessions) && m.sessions.every(isProjectionShape);
  if (m.type === "notification/added") {
    const n = m.notification as Record<string, unknown> | undefined;
    return !!n
      && typeof n.id === "string" && n.id.length > 0
      && typeof n.key === "string" && n.key.length > 0
      && NOTIFICATION_KINDS.includes(n.kind as NotificationKind)
      && typeof n.sessionId === "string" && typeof n.projectId === "string"
      // A package's project notice has no chat: an empty session id is valid
      // when the project is named. A frame naming neither is rejected.
      && (n.sessionId.length > 0 || n.projectId.length > 0)
      && typeof n.title === "string" && typeof n.body === "string"
      && typeof n.ts === "number" && Number.isFinite(n.ts)
      && typeof n.read === "boolean";
  }
  if (m.type === "plugin/changed") return typeof m.packageId === "string" && m.packageId.length > 0;
  if (m.type === "package/changed") {
    const pkg = m.package as Record<string, unknown> | undefined;
    return !!pkg && typeof pkg.id === "string" && typeof pkg.enabled === "boolean";
  }
  if (m.type === "client-settings/changed") {
    const s = m.settings as Record<string, unknown> | undefined;
    return !!s && typeof s.revision === "number"
      && typeof s.settings === "object" && s.settings !== null && !Array.isArray(s.settings);
  }
  if (m.type === "project-presentation/changed") {
    const s = m.settings as Record<string, unknown> | undefined;
    return typeof m.projectId === "string" && m.projectId.length > 0
      && !!s && typeof s.revision === "number" && typeof s.updatedAt === "number"
      && typeof s.settings === "object" && s.settings !== null && !Array.isArray(s.settings);
  }
  if (m.type === "worktrees/changed") {
    return typeof m.projectId === "string" && m.projectId.length > 0;
  }
  if (m.type === "session/removed") return typeof m.sessionId === "string" && m.sessionId.length > 0;
  if (m.type === "presence/state") return typeof m.activeElsewhere === "boolean";
  if (m.type === "notification-sounds/changed") return true;
  return m.type === "error" && typeof m.code === "string" && typeof m.message === "string";
}

interface SyncReceipt { type: "synced"; phase: "session" | "sessions"; token: number }

function isSyncReceipt(raw: unknown): raw is SyncReceipt {
  const m = raw as Record<string, unknown> | null;
  return typeof m === "object" && m !== null && m.type === "synced"
    && (m.phase === "session" || m.phase === "sessions") && typeof m.token === "number";
}

export class SyncClient {
  private ws: WebSocketLike | null = null;
  private listeners = new Set<SyncListener>();
  private openListeners = new Set<() => void>();
  private statusListeners = new Set<(status: SyncStatus) => void>();
  private status: SyncStatus = "disconnected";
  private seenSeq = new Map<string, number>();
  private appliedSeq = new Map<string, number>();
  private readonly manualAcknowledgement: boolean;
  private recoveringAt = new Map<string, number>();
  private sub: { sessionId?: string; afterSeq: number; projectId?: string } | null = null;
  private backoff: number;
  private timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private closed = false;
  private url: string | null = null;
  private socketGeneration = 0;
  private reconnectGeneration = 0;
  private subscriptionGeneration = 0;
  private reassertedSubscriptionGeneration = -1;
  private onlineHint = true;
  private foregroundHint = true;
  private openedAt: number | null = null;
  private diagReconnects = 0;
  private diagLastClose: SyncClientDiagnostics["lastClose"] = null;
  private diagLastFrameAt: number | null = null;
  private readonly syncReceipts: boolean;
  private readonly receiptFallbackMs: number;
  /** Sticky once any receipt arrives: from then on only receipts mark fresh. */
  private receiptsSupported = false;
  private receiptFallbackTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private freshness: SyncFreshness = { session: false, sessions: false };
  private freshnessListeners = new Set<(freshness: SyncFreshness) => void>();
  private readonly refreshSessionIds: (() => readonly string[]) | undefined;
  private readonly webSocket: (url: string) => WebSocketLike;
  private readonly schedule: (callback: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  private readonly cancel: (timer: ReturnType<typeof globalThis.setTimeout>) => void;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly baseDelay: number;
  private readonly maxDelay: number;
  private readonly stableConnectionMs: number;
  private readonly maxSessionCursors: number;
  private readonly backgroundGraceMs: number;
  private readonly resumeProbeMs: number;
  private readonly connectTimeoutMs: number;
  private readonly settledRetryDelayMs: number | undefined;
  /** When the page went to the background with its socket kept open. */
  private hiddenAt: number | null = null;
  private graceTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private probeTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private connectTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  constructor(options: SyncClientOptions = {}) {
    this.manualAcknowledgement = options.manualAcknowledgement ?? false;
    this.webSocket = options.webSocket ?? ((url) => new WebSocket(url));
    this.schedule = options.setTimeout ?? ((callback, ms) => globalThis.setTimeout(callback, ms));
    this.cancel = options.clearTimeout ?? ((timer) => globalThis.clearTimeout(timer));
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.baseDelay = options.baseDelayMs ?? 500;
    this.maxDelay = options.maxDelayMs ?? 5_000;
    this.stableConnectionMs = options.stableConnectionMs ?? 5_000;
    this.maxSessionCursors = Math.max(1, options.maxSessionCursors ?? 256);
    this.syncReceipts = options.syncReceipts ?? false;
    this.receiptFallbackMs = options.receiptFallbackMs ?? 8_000;
    this.refreshSessionIds = options.refreshSessionIds;
    this.backgroundGraceMs = Math.max(0, options.backgroundGraceMs ?? 0);
    this.resumeProbeMs = Math.max(1, options.resumeProbeMs ?? 2_000);
    this.connectTimeoutMs = Math.max(0, options.connectTimeoutMs ?? 0);
    this.settledRetryDelayMs = options.settledRetryDelayMs === undefined
      ? undefined
      : Math.max(0, options.settledRetryDelayMs);
    this.backoff = this.baseDelay;
  }

  onEvent(cb: SyncListener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onOpen(cb: () => void): () => void {
    this.openListeners.add(cb);
    return () => this.openListeners.delete(cb);
  }

  onStatus(cb: (status: SyncStatus) => void): () => void {
    this.statusListeners.add(cb);
    cb(this.status);
    return () => this.statusListeners.delete(cb);
  }

  getStatus(): SyncStatus { return this.status; }

  /** Connection facts for the client diagnostics snapshot. */
  diagnostics(): SyncClientDiagnostics {
    return {
      status: this.status,
      reconnects: this.diagReconnects,
      lastClose: this.diagLastClose,
      lastFrameAt: this.diagLastFrameAt,
    };
  }

  onFreshness(cb: (freshness: SyncFreshness) => void): () => void {
    this.freshnessListeners.add(cb);
    cb(this.freshness);
    return () => this.freshnessListeners.delete(cb);
  }

  getFreshness(): SyncFreshness { return this.freshness; }

  /** Called only after the store has applied a contiguous, validated batch. */
  acknowledge(events: readonly SessionEvent[]): void {
    for (const event of events) {
      const applied = this.appliedSeq.get(event.sessionId) ?? 0;
      if (event.seq === applied + 1 && event.seq <= (this.seenSeq.get(event.sessionId) ?? 0)) this.appliedSeq.set(event.sessionId, event.seq);
    }
  }

  /** Hints only gate automatic retries. A successful socket remains evidence
   * of connectivity; these flags never infer an auth state. */
  setRetryHints(hints: { online?: boolean; foreground?: boolean }): void {
    const wasForeground = this.foregroundHint;
    if (hints.online !== undefined) this.onlineHint = hints.online;
    if (hints.foreground !== undefined) this.foregroundHint = hints.foreground;
    if (!this.canRetry()) {
      this.clearTimer();
      if (wasForeground && !this.foregroundHint) {
        if (this.backgroundGraceMs > 0 && this.ws?.readyState === WS_OPEN) this.keepThroughBackground(this.ws);
        else this.suspendSocket();
      }
      if (this.ws === null) this.publishStatus(this.inactiveStatus());
      return;
    }
    if (!wasForeground && this.foregroundHint && this.hiddenAt !== null) {
      if (this.resumeKeptSocket()) return;
      if (this.url !== null) {
        this.startConnect(this.url, true);
        return;
      }
    }
    if (this.ws === null && this.url !== null) this.startConnect(this.url, true);
  }

  /** The page went to the background: keep the open socket for the grace,
   *  still delivering, then let it go as an immediate suspension would. */
  private keepThroughBackground(ws: WebSocketLike): void {
    this.clearGrace();
    this.clearProbe();
    this.hiddenAt = this.now();
    const generation = this.socketGeneration;
    this.graceTimer = this.schedule(() => {
      this.graceTimer = null;
      if (!this.isCurrent(ws, generation) || this.foregroundHint) return;
      this.suspendSocket();
      this.publishStatus(this.inactiveStatus());
    }, this.backgroundGraceMs);
  }

  /** Back in the foreground within the grace: reuse the socket once it proves
   *  it is still carrying traffic. False when it has to be replaced. */
  private resumeKeptSocket(): boolean {
    const hiddenAt = this.hiddenAt;
    this.hiddenAt = null;
    this.clearGrace();
    recordClientDiagnostic("sync", "resume", { hiddenMs: hiddenAt === null ? null : this.now() - hiddenAt });
    const ws = this.ws;
    if (hiddenAt === null || ws === null || ws.readyState !== WS_OPEN) return false;
    // A frozen page may never have run the grace timer: the clock decides.
    if (this.now() - hiddenAt >= this.backgroundGraceMs) return false;
    const generation = this.socketGeneration;
    if (!this.sub) return true;
    // What is on screen is unconfirmed until the same subscription answers
    // again. A live socket replies within a round trip — well before the
    // "Updating…" delay — so a quick return shows nothing at all.
    this.markStale();
    this.armReceiptFallback(ws, generation);
    this.sendSubscribe(ws, generation);
    this.probeTimer = this.schedule(() => {
      this.probeTimer = null;
      if (!this.isCurrent(ws, generation)) return;
      // Nothing came back: the socket only looked open.
      this.startConnect(this.url ?? "", true);
    }, this.resumeProbeMs);
    return true;
  }

  private clearGrace(): void {
    if (this.graceTimer === null) return;
    this.cancel(this.graceTimer);
    this.graceTimer = null;
  }

  private clearProbe(): void {
    if (this.probeTimer === null) return;
    this.cancel(this.probeTimer);
    this.probeTimer = null;
  }

  private clearConnectTimeout(): void {
    if (this.connectTimer === null) return;
    this.cancel(this.connectTimer);
    this.connectTimer = null;
  }

  setSubscription(sessionId: string | undefined, afterSeq = 0, projectId?: string): void {
    const previous = this.sub;
    this.subscriptionGeneration += 1;
    // Only what actually moved goes stale: re-subscribing the same session
    // (a cursor refresh) keeps the screen's confirmation.
    this.setFreshness({
      session: this.freshness.session && previous !== null && previous.sessionId === sessionId,
      sessions: this.freshness.sessions && previous !== null && (previous.projectId ?? undefined) === projectId,
    });
    if (this.ws && this.ws.readyState === WS_OPEN) this.armReceiptFallback(this.ws, this.socketGeneration);
    if (previous?.sessionId && previous.sessionId !== sessionId) clearToolProgressSession(previous.sessionId);
    this.sub = { sessionId, afterSeq, ...(projectId ? { projectId } : {}) };
    if (sessionId) {
      this.recoveringAt.delete(sessionId);
      this.setCursor(sessionId, this.manualAcknowledgement ? afterSeq : Math.max(this.cursor(sessionId) ?? 0, afterSeq));
      this.appliedSeq.set(sessionId, afterSeq);
    }
    this.sendSubscribe();
  }

  connect(url: string): void {
    if (this.closed) return;
    this.url = url;
    if (!this.canRetry()) {
      this.publishStatus(this.inactiveStatus());
      return;
    }
    this.startConnect(url, this.ws !== null || this.status === "reconnecting");
  }

  reconnect(): void {
    if (this.closed || this.url === null || !this.canRetry()) return;
    this.startConnect(this.url, true);
  }

  /** Drop the socket and dial afresh. The server binds a socket to the Space
   *  that was active when it opened, so a Space switch needs a new one: the
   *  old Space's socket must not outlive the switch, even while dialing has
   *  to wait (offline, hidden); the next allowed dial opens the new one. */
  restart(): void {
    if (this.closed || this.url === null) return;
    if (this.canRetry()) {
      this.startConnect(this.url, true);
      return;
    }
    this.clearTimer();
    this.suspendSocket();
    this.publishStatus(this.inactiveStatus());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    this.clearGrace();
    this.clearProbe();
    this.clearConnectTimeout();
    this.hiddenAt = null;
    this.socketGeneration += 1;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try { ws.close(); } catch { /* transport is already gone */ }
    }
    this.publishStatus("disconnected");
    this.clearReceiptFallback();
    this.listeners.clear();
    this.openListeners.clear();
    this.statusListeners.clear();
    this.freshnessListeners.clear();
    this.seenSeq.clear();
    this.appliedSeq.clear();
    this.recoveringAt.clear();
    this.sub = null;
    clearToolProgress();
  }

  private canRetry(): boolean { return !this.closed && this.onlineHint && this.foregroundHint; }

  private inactiveStatus(): SyncStatus {
    if (!this.foregroundHint) return "suspended";
    return this.onlineHint ? "disconnected" : "offline";
  }

  private suspendSocket(): void {
    this.clearGrace();
    this.clearProbe();
    this.clearConnectTimeout();
    const ws = this.ws;
    this.ws = null;
    this.socketGeneration += 1;
    this.openedAt = null;
    this.markStale();
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try { ws.close(); } catch { /* already gone */ }
  }

  /** Map insertion order is the cursor LRU. The active subscription is always
   * retained; a revisited evicted session starts from setSubscription's caller
   * supplied durable cursor rather than guessed local history. */
  private cursor(sessionId: string): number | undefined {
    const value = this.seenSeq.get(sessionId);
    if (value !== undefined) {
      this.seenSeq.delete(sessionId);
      this.seenSeq.set(sessionId, value);
    }
    return value;
  }

  private setCursor(sessionId: string, seq: number): void {
    this.seenSeq.delete(sessionId);
    this.seenSeq.set(sessionId, seq);
    const active = this.sub?.sessionId;
    while (this.seenSeq.size > this.maxSessionCursors) {
      const oldest = this.seenSeq.keys().next().value!;
      if (oldest === active) {
        const cursor = this.seenSeq.get(oldest)!;
        this.seenSeq.delete(oldest);
        this.seenSeq.set(oldest, cursor);
        continue;
      }
      this.seenSeq.delete(oldest);
      this.appliedSeq.delete(oldest);
      this.recoveringAt.delete(oldest);
    }
    for (const session of this.recoveringAt.keys()) {
      if (!this.seenSeq.has(session)) this.recoveringAt.delete(session);
    }
  }

  private clearTimer(): void {
    this.reconnectGeneration += 1;
    if (this.timer !== null) {
      this.cancel(this.timer);
      this.timer = null;
    }
  }

  private startConnect(url: string, retry: boolean): void {
    this.clearTimer();
    this.clearGrace();
    this.clearProbe();
    this.clearConnectTimeout();
    this.hiddenAt = null;
    if (this.manualAcknowledgement) {
      for (const [id, seq] of this.appliedSeq) this.setCursor(id, seq);
    }
    this.reassertedSubscriptionGeneration = -1;
    const previous = this.ws;
    this.ws = null;
    this.openedAt = null;
    const generation = ++this.socketGeneration;
    try { previous?.close(); } catch { /* superseded transport */ }
    // Whatever the client holds is unconfirmed until the new socket replays.
    this.markStale();
    this.publishStatus(retry ? "reconnecting" : "connecting", retry);
    if (retry) this.diagReconnects += 1;
    recordClientDiagnostic("sync", retry ? "reconnect" : "connect", { attempt: this.diagReconnects });
    let ws: WebSocketLike;
    try {
      ws = this.webSocket(url);
    } catch {
      if (generation === this.socketGeneration) this.scheduleReconnect(url, generation);
      return;
    }
    if (this.closed || generation !== this.socketGeneration) {
      try { ws.close(); } catch { /* stale construction */ }
      return;
    }
    this.ws = ws;
    if (this.connectTimeoutMs > 0) {
      this.connectTimer = this.schedule(() => {
        this.connectTimer = null;
        if (!this.isCurrent(ws, generation) || ws.readyState === WS_OPEN) return;
        // Stalled handshake: a fresh attempt beats waiting out the OS timeout.
        recordClientDiagnostic("sync", "connect-timeout", { ms: this.connectTimeoutMs });
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        this.startConnect(url, true);
      }, this.connectTimeoutMs);
    }
    ws.onopen = () => {
      if (!this.isCurrent(ws, generation)) return;
      this.clearConnectTimeout();
      markLaunch("ws-open");
      this.openedAt = this.now();
      recordClientDiagnostic("sync", "open");
      this.publishStatus("connected");
      if (!this.sub) this.setFreshness({ session: true, sessions: true });
      else this.armReceiptFallback(ws, generation);
      this.sendSubscribe(ws, generation);
      for (const cb of [...this.openListeners]) {
        if (!this.isCurrent(ws, generation)) return;
        cb();
      }
    };
    ws.onmessage = (event) => {
      if (!this.isCurrent(ws, generation)) return;
      // Any frame proves a kept socket still carries traffic.
      this.clearProbe();
      this.diagLastFrameAt = this.now();
      this.handle(String(event.data), ws, generation);
    };
    ws.onerror = () => {
      if (!this.isCurrent(ws, generation)) return;
      recordClientDiagnostic("sync", "error");
      try { ws.close(); } catch {
        if (!this.isCurrent(ws, generation)) return;
        this.ws = null;
        this.publishStatus("reconnecting");
        this.scheduleReconnect(url, generation);
      }
    };
    ws.onclose = (event) => {
      if (!this.isCurrent(ws, generation)) return;
      this.ws = null;
      this.diagLastClose = { code: event.code, reason: event.reason ?? "", at: this.now() };
      recordClientDiagnostic("sync", "close", { code: event.code, reason: event.reason ?? "", clean: event.wasClean ?? null });
      this.clearConnectTimeout();
      this.clearProbe();
      this.clearGrace();
      this.markStale();
      // The gateway uses 1009 when a durable record exceeds its canonical
      // frame ceiling. Retrying that same cursor would be a permanent loop;
      // leave recovery explicit rather than claiming an auth conclusion.
      if (event.code === 1009) {
        this.publishStatus("disconnected");
        return;
      }
      if (!this.canRetry()) {
        this.publishStatus(this.inactiveStatus());
        return;
      }
      this.publishStatus("reconnecting");
      this.scheduleReconnect(url, generation);
    };
  }

  private markStale(): void {
    this.clearReceiptFallback();
    this.setFreshness({ session: false, sessions: false });
  }

  private setFreshness(next: SyncFreshness): void {
    if (next.session === this.freshness.session && next.sessions === this.freshness.sessions) return;
    this.freshness = next;
    recordClientDiagnostic("sync", "freshness", { session: next.session, sessions: next.sessions });
    for (const listener of [...this.freshnessListeners]) listener(next);
  }

  private clearReceiptFallback(): void {
    if (this.receiptFallbackTimer === null) return;
    this.cancel(this.receiptFallbackTimer);
    this.receiptFallbackTimer = null;
  }

  /** Without receipts (an older gateway, or receipts not requested) freshness
   *  would never return; settle it after a bounded quiet wait instead. */
  private armReceiptFallback(ws: WebSocketLike, generation: number): void {
    this.clearReceiptFallback();
    if (!this.syncReceipts) {
      this.setFreshness({ session: true, sessions: true });
      return;
    }
    if (this.receiptsSupported) return;
    this.receiptFallbackTimer = this.schedule(() => {
      this.receiptFallbackTimer = null;
      if (!this.isCurrent(ws, generation) || this.receiptsSupported) return;
      this.setFreshness({ session: true, sessions: true });
    }, this.receiptFallbackMs);
  }

  private isCurrent(ws: WebSocketLike, generation: number): boolean {
    return !this.closed && generation === this.socketGeneration && this.ws === ws;
  }

  private publishStatus(status: SyncStatus, repeat = false): void {
    if (status === this.status && !repeat) return;
    if (status !== this.status) recordClientDiagnostic("sync", "status", { from: this.status, to: status });
    this.status = status;
    for (const listener of [...this.statusListeners]) listener(status);
  }

  private scheduleReconnect(url: string, generation: number): void {
    if (!this.canRetry() || generation !== this.socketGeneration || this.ws !== null) return;
    this.clearTimer();
    const settled = this.openedAt !== null && this.now() - this.openedAt >= this.stableConnectionMs;
    if (settled) this.backoff = this.baseDelay;
    this.openedAt = null;
    const reconnectGeneration = ++this.reconnectGeneration;
    const quick = settled && this.settledRetryDelayMs !== undefined;
    const delay = quick
      ? this.settledRetryDelayMs!
      : Math.min(this.maxDelay, Math.max(0, Math.floor(this.backoff * (0.5 + this.random()))));
    // A quick retry leaves the ladder at its first rung for the next attempt.
    if (!quick) this.backoff = Math.min(this.maxDelay, this.backoff * 2);
    this.timer = this.schedule(() => {
      if (reconnectGeneration !== this.reconnectGeneration) return;
      this.timer = null;
      if (this.closed || generation !== this.socketGeneration || !this.canRetry() || this.ws !== null) return;
      this.startConnect(url, true);
    }, delay);
  }

  /** Tells the server whether this page's person is using it
   *  (devicePresence.ts). False while no socket is open: `onOpen` re-reports. */
  sendPresence(report: { clientId: string; active: boolean; idleMs: number; hidden: boolean; signals: NotificationKind[] }): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(JSON.stringify({ type: "presence", clientId: report.clientId, active: report.active, idleMs: report.idleMs, hidden: report.hidden, signals: report.signals }));
      return true;
    } catch {
      return false;
    }
  }

  private sendSubscribe(ws = this.ws, generation = this.socketGeneration): void {
    if (!ws || !this.isCurrent(ws, generation) || ws.readyState !== WS_OPEN || !this.sub) return;
    const { sessionId, projectId } = this.sub;
    const afterSeq = sessionId ? ((this.manualAcknowledgement ? this.appliedSeq.get(sessionId) : this.cursor(sessionId)) ?? this.sub.afterSeq) : this.sub.afterSeq;
    // Sent on every subscribe: a later subscribe can supersede this one before
    // the gateway reaches its snapshot, and the hint must not be lost then.
    let refreshSessionIds: readonly string[] = [];
    try { refreshSessionIds = this.refreshSessionIds?.() ?? []; } catch { /* a hint only */ }
    try {
      ws.send(JSON.stringify({
        type: "subscribe",
        ...(sessionId ? { sessionId } : {}),
        afterSeq,
        ...(projectId ? { projectId } : {}),
        liveEventBatches: true,
        summaryProjections: true,
        ...(this.syncReceipts ? { syncToken: this.subscriptionGeneration } : {}),
        ...(refreshSessionIds.length > 0 ? { refreshSessionIds } : {}),
      }));
    } catch {
      if (this.isCurrent(ws, generation)) {
        try { ws.close(); } catch {
          if (!this.isCurrent(ws, generation)) return;
          this.ws = null;
          this.publishStatus("reconnecting");
          this.scheduleReconnect(this.url ?? "", generation);
        }
      }
    }
  }

  private recover(sessionId: string, ws: WebSocketLike, generation: number): void {
    const cursor = (this.manualAcknowledgement ? this.appliedSeq.get(sessionId) : this.cursor(sessionId)) ?? 0;
    this.setCursor(sessionId, cursor);
    if (this.recoveringAt.get(sessionId) === cursor) return;
    this.recoveringAt.set(sessionId, cursor);
    // The gateway subscribes one session at a time. Do not mutate a different
    // active subscription to repair unsolicited/stale traffic.
    if (this.sub?.sessionId === sessionId) this.sendSubscribe(ws, generation);
  }

  private reassertSubscription(ws: WebSocketLike, generation: number): void {
    if (this.reassertedSubscriptionGeneration === this.subscriptionGeneration) return;
    this.reassertedSubscriptionGeneration = this.subscriptionGeneration;
    this.sendSubscribe(ws, generation);
  }

  private acceptsSession(sessionId: string): boolean {
    return this.sub?.sessionId === sessionId;
  }

  private accept(ev: SessionEvent, ws: WebSocketLike, generation: number): boolean {
    const cursor = this.cursor(ev.sessionId) ?? 0;
    if (ev.seq <= cursor) return false;
    if (ev.seq !== cursor + 1) {
      this.recover(ev.sessionId, ws, generation);
      return false;
    }
    this.setCursor(ev.sessionId, ev.seq);
    this.recoveringAt.delete(ev.sessionId);
    return true;
  }

  private handle(raw: string, ws: WebSocketLike, generation: number): void {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (isSyncReceipt(parsed)) {
      this.receiptsSupported = true;
      this.clearReceiptFallback();
      // A receipt for a superseded subscription confirms nothing on screen.
      if (parsed.token !== this.subscriptionGeneration) return;
      markLaunch(`synced:${parsed.phase}`);
      this.setFreshness(parsed.phase === "sessions"
        ? { session: true, sessions: true }
        : { session: true, sessions: this.freshness.sessions });
      return;
    }
    if (isToolProgressFrame(parsed)) {
      if (this.isCurrent(ws, generation) && this.acceptsSession(parsed.sessionId)) {
        noteToolProgress(parsed.sessionId, parsed.callId);
      }
      return;
    }
    if (!isSyncInbound(parsed) || !this.isCurrent(ws, generation)) return;
    if (parsed.type === "event") {
      if (!this.acceptsSession(parsed.event.sessionId)) {
        this.reassertSubscription(ws, generation);
        return;
      }
      if (!this.accept(parsed.event, ws, generation)) return;
      settleToolProgress(parsed.event);
    } else if (parsed.type === "events") {
      if (parsed.events.some((event) => !this.acceptsSession(event.sessionId))) {
        this.reassertSubscription(ws, generation);
        return;
      }
      const accepted: SessionEvent[] = [];
      for (const event of parsed.events) {
        if (!this.isCurrent(ws, generation)) return;
        // A gap invalidates the remainder of this ordered replay frame. Do
        // not mine a later entry from it: recovery must establish the missing
        // boundary before any subsequent evidence advances the cursor.
        if (event.seq > (this.cursor(event.sessionId) ?? 0) + 1) {
          this.recover(event.sessionId, ws, generation);
          break;
        }
        if (this.accept(event, ws, generation)) {
          accepted.push(event);
          settleToolProgress(event);
        }
      }
      if (accepted.length === 0) return;
      parsed = { type: "events", events: accepted, ...(parsed.live === true ? { live: true } : {}) } satisfies SyncInbound;
    }
    if (!this.isCurrent(ws, generation)) return;
    // The phone installs a new clip before the push that names it arrives.
    if ((parsed as SyncInbound).type === "notification-sounds/changed") void syncNotificationSounds();
    for (const listener of [...this.listeners]) {
      if (!this.isCurrent(ws, generation)) return;
      listener(parsed as SyncInbound);
    }
  }
}
