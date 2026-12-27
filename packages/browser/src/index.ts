// Controlled browser service: one isolated context per browser session
// shared by the user and the agent, revisioned frames with newest-only
// delivery, URL policy on every hop, redacted observations, honest
// capability reporting when no engine is available.
import { randomUUID } from "node:crypto";
import type {
  BrowserAction,
  BrowserColorScheme,
  BrowserContext,
  BrowserContextCaptureInput,
  BrowserPageSnapshot,
  BrowserObservation,
  BrowserSessionDto,
  BrowserTarget,
  Disposable,
  JsonObject,
  JsonValue,
} from "@polyth/contracts";
import type { BrowserArtifactStore } from "./artifacts.ts";
import { captureBrowserContext } from "./context.ts";
import { captureBrowserSnapshot } from "./snapshot.ts";
import type { BrowserDriver, DriverFrame, DriverPage, DriverPageEvent } from "./driver.ts";
import { checkUrl, originOf, type UrlPolicyOptions } from "./policy.ts";
import { redactObservationText, redactUrl } from "./redact.ts";
import {
  createScreencastPacing,
  markScreencastFrameEmitted,
  noteScreencastActivity,
  shouldEmitScreencastFrame,
} from "./screencastPacing.ts";

export type { BrowserDriver, DriverFrame, DriverPage, DriverPageEvent, DriverObservation, DriverNav, DriverOpenOptions } from "./driver.ts";
export { createFakeDriver, demoWeb, type FakeWeb, type FakePage } from "./fake.ts";
export {
  checkUrl,
  checkTopLevelNavigation,
  checkNetworkEgress,
  isInternalBrowserUrl,
  isLoopbackHost,
  isPrivateAddress,
  isLoopbackAddress,
  originAliases,
  originOf,
  type UrlDecision,
  type UrlPolicyOptions,
  type UrlCheckPurpose,
  type PrivateNetworkPolicy,
  type Resolver,
} from "./policy.ts";
export { redactObservationText, redactUrl, type RedactOptions } from "./redact.ts";
export { createChromiumDriver, findChromiumExecutable, CHROMIUM_CANDIDATE_PATHS } from "./chromium.ts";
export { createNativeDriver } from "./nativeDriver.ts";
export { createBrowserArtifactStore, type BrowserArtifactStore, BROWSER_ARTIFACT_TTL_MS, BROWSER_ARTIFACT_MAX_FILES } from "./artifacts.ts";
export { captureBrowserContext } from "./context.ts";
export { captureBrowserSnapshot } from "./snapshot.ts";
export type {
  ProfileContext,
  ProfileDriver,
  ProfileDriverOpenOptions,
  ProfilePage,
  ProfilePageEvent,
  ProfileNav,
  ScreencastFrame,
  NavigationKind,
  ManualHandoffActionEvent,
  ManualHandoffActionId,
  ManualHandoffControlsOptions,
  ManualHandoffExtraction,
  ManualHandoffScope,
} from "./profileDriver.ts";
export { MANUAL_ONLY_POLICY } from "./profileDriver.ts";
export { createFakeProfileDriver, resetFakeProfileLocks } from "./fakeProfile.ts";
export {
  createProfileChromiumDriver,
  profileChromiumAvailable,
  resetProfileChromiumLocks,
  isTopLevelNavigationRequest,
  classifyTopLevelRequest,
  webSocketUrlAsHttp,
} from "./profileChromium.ts";
export type { TopLevelRequestClass, TopLevelOwnerLookup } from "./profileChromium.ts";
export {
  createProfileRegistry,
  newChatTabId,
  type ProfileRegistry,
  type ProfileFrame,
  type ProfileRegistryEvent,
  type TabRecord,
  type ProfileOpenInput,
} from "./profileRegistry.ts";
export {
  createScreencastPacing,
  noteScreencastActivity,
  setScreencastVisible,
  screencastMinIntervalMs,
  shouldEmitScreencastFrame,
  markScreencastFrameEmitted,
} from "./screencastPacing.ts";

export interface BrowserFrame {
  browserSessionId: string;
  revision: number;
  mime: string;
  data: Uint8Array;
}

export interface BrowserRuntimeEvent {
  browserSessionId: string;
  kind: string;
  message?: string;
  url?: string;
  level?: string;
  actor?: "user" | "agent";
  actionId?: string;
  /** Optional page-pixel target emitted for a short-lived agent focus cue. */
  targetRect?: { x: number; y: number; width: number; height: number };
}

export interface BrowserCapability {
  available: boolean;
  engine: "chromium" | "fake" | null;
  reason?: string;
}

export interface BrowserCreateInput {
  projectId: string;
  sessionId?: string;
  url?: string;
  viewport?: { width: number; height: number; deviceScaleFactor?: number };
  colorScheme?: BrowserColorScheme;
  actor?: "user" | "agent";
  /** The person this browser belongs to: who opened it, or the person an
   * agent turn acts for (Spaces §14.6). Absent = server work. A person's
   * browser may hold their hand-entered sign-ins, so nobody else uses it. */
  ownerUserId?: string;
  /** The owner's persistent browser storage, for engines that keep sign-ins
   * (the native Desktop driver). Absent: storage dies with the page. */
  profileDir?: string;
}

export interface BrowserObserveOptions {
  includeScreenshot?: boolean;
  selector?: string;
  /** Longest page text, within the service's own limit; the accessibility part
   *  is held to it too. */
  maxChars?: number;
  actor?: "user" | "agent";
  /** With `includeScreenshot`: the page from top to bottom, or one element,
   *  instead of the viewport. */
  shot?: { fullPage?: boolean; selector?: string };
}

/** Whose page a script may run on: `project` is a file of the agent's own
 *  project, `local` a development server on this machine. */
export type ScriptablePage = "project" | "local";

export interface PageScriptAnswer {
  session: BrowserSessionDto;
  /** What the script returned; absent when it returned nothing. */
  value?: JsonValue;
  note?: string;
}

export interface ObservationWithShot extends BrowserObservation {
  /** The size the page was laid out at when it was read (CSS px). */
  viewport: { width: number; height: number };
  screenshot?: { data: Uint8Array; mime: string; note?: string };
}

export interface BrowserServiceOptions {
  driver: BrowserDriver | null;
  /** Honest reason shown when driver is null ("browser engine unavailable…"). */
  unavailableReason?: string;
  /** Origins Polyth started (dev preview) — allowed loopback targets. */
  allowedOrigins?: () => string[];
  /** Server-owned destinations that must match exactly (no apex/www alias). */
  exactAllowedOrigins?: () => string[];
  resolve?: UrlPolicyOptions["resolve"];
  secrets?: ReadonlyArray<string>;
  maxSessions?: number;
  /** Keep one busy canonical session from consuming every browser slot. */
  maxTabsPerSession?: number;
  maxLifetimeMs?: number;
  maxConsoleEntries?: number;
  maxObservationChars?: number;
  actionTimeoutMs?: number;
  /** Persist model-visible browser lifecycle facts in the canonical session. */
  append?: (sessionId: string, type: string, data: JsonObject) => Promise<unknown>;
  /** Controlled Browser defaults to denying private-network destinations unless listed. */
  privateNetwork?: UrlPolicyOptions["privateNetwork"];
  /** Where a person's browser keeps its sign-ins, for an engine that keeps
   * them (`driver.native`). Undefined: that browser keeps nothing. */
  profileDirFor?: (owner: { projectId: string; ownerUserId: string }) => Promise<string | undefined>;
  /** Production controlled browser may permit public HTTP(S) after gateway authorization. */
  allowPublicOrigins?: boolean;
  /** Whether an agent may run its own script on a page of this origin. A page
   *  that may hold somebody's sign-in is not scriptable; absent: none is. */
  scriptablePage?: (origin: string) => ScriptablePage | undefined;
}

export interface BrowserService {
  capability(): BrowserCapability;
  create(input: BrowserCreateInput): Promise<BrowserSessionDto>;
  get(id: string): BrowserSessionDto | null;
  list(): BrowserSessionDto[];
  /** The person a browser belongs to; undefined for server work or unknown ids. */
  ownerOf(id: string): string | undefined;
  /** Refresh URL/title from the live page inside the session queue. */
  current(id: string): Promise<BrowserSessionDto>;
  navigate(id: string, url: string, actor: "user" | "agent"): Promise<BrowserSessionDto>;
  action(
    id: string,
    action: BrowserAction,
    actor: "user" | "agent",
    preflight?: (session: BrowserSessionDto) => void,
  ): Promise<{ actionId: string; session: BrowserSessionDto; result?: JsonObject }>;
  /** Follow the app's light/dark appearance: media emulation only. A display
   * preference, not a page action: no session event, no controller or pause
   * change. Serialized on the session queue so it never overlaps a mutation. */
  syncAppearanceColorScheme(id: string, colorScheme: BrowserColorScheme): Promise<BrowserSessionDto>;
  /** Add a broker-resolved plaintext to this session's redaction set. The
   * value remains server-side and dies with the browser context. */
  protectSecret(id: string, value: string): void;
  observe(id: string, opts?: BrowserObserveOptions): Promise<ObservationWithShot>;
  /** Run an agent's script on its own page (`scriptablePage`). Not a
   *  `BrowserAction`: no HTTP route or control-MCP action reaches it. */
  evaluate(id: string, script: string): Promise<PageScriptAnswer>;
  captureContext(id: string, input: BrowserContextCaptureInput, artifacts: BrowserArtifactStore): Promise<BrowserContext>;
  /** A frozen screenshot and element list of the tab. Not model-visible: no
   *  session event. */
  captureSnapshot(id: string, input: { id: string }, artifacts: BrowserArtifactStore): Promise<BrowserPageSnapshot>;
  close(id: string): Promise<void>;
  closeAll(): Promise<void>;
  pauseAgent(id: string, paused: boolean): void;
  agentPaused(id: string): boolean;
  approveOrigin(origin: string, browserSessionId?: string): void;
  approvals(browserSessionId?: string): string[];
  console(id: string): Array<{ at: number; level: string; message: string }>;
  latestFrame(id: string, afterRevision?: number): BrowserFrame | null;
  onFrame(cb: (frame: BrowserFrame) => void): Disposable;
  onEvent(cb: (event: BrowserRuntimeEvent) => void): Disposable;
  /** Tell the service whether at least one visible viewer is subscribed. */
  setViewerVisible(id: string, visible: boolean): void;
}

interface SessionState {
  dto: BrowserSessionDto;
  page: DriverPage;
  queue: Promise<unknown>;
  agentPaused: boolean;
  consoleBuf: Array<{ at: number; level: string; message: string }>;
  frame: BrowserFrame | null;
  lifetimeTimer: ReturnType<typeof setTimeout>;
  disposeDriverEvents: () => void;
  disposeDriverFrames: () => void;
  pacing: ReturnType<typeof createScreencastPacing>;
  viewerVisible: boolean;
  screencastActive: boolean;
  screencastStarting: Promise<void> | null;
  pauseGeneration: number;
  pendingOperations: Set<Promise<void>>;
  secrets: Set<string>;
  /** A person typed into this page through Polyth (never known on Desktop). */
  handTyped: boolean;
  ownerUserId?: string;
}

const err = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const MIN_OBSERVATION_CHARS = 200;
const SETTLED_PROMISE = Symbol("browser-operation-settled");
type TimeoutAwarePromise<T> = Promise<T> & { [SETTLED_PROMISE]?: Promise<void> };

const redactJsonValue = (
  value: JsonValue,
  secrets: ReadonlyArray<string>,
  strictSecrets: ReadonlyArray<string> = [],
  maxChars = 2_000,
): JsonValue => {
  if (typeof value === "string") {
    return redactObservationText(value, { secrets, strictSecrets, maxChars });
  }
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, secrets, strictSecrets, maxChars));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactJsonValue(item, secrets, strictSecrets, maxChars)]),
    );
  }
  return value;
};

const redactJsonObject = (
  value: JsonObject,
  secrets: ReadonlyArray<string>,
  strictSecrets: ReadonlyArray<string> = [],
): JsonObject => redactJsonValue(value, secrets, strictSecrets) as JsonObject;

/** Keep durable browser facts useful without putting query strings, form
 * values, or credentials into the canonical session log. */
const durableUrl = (raw: string): string => {
  return redactUrl(raw);
};

const durableMessage = (raw: string): string => redactObservationText(raw, { maxChars: 500 });

const durableTarget = (target: BrowserTarget): string => {
  if ("selector" in target) return `selector ${durableMessage(target.selector)}`;
  if ("text" in target) return `text target${target.exact ? " (exact)" : ""}`;
  if ("role" in target) return `role ${durableMessage(target.role)}${target.name ? " (named)" : ""}`;
  return `point ${Math.round(target.point.x)},${Math.round(target.point.y)} @${target.frameRevision}`;
};

const durableActionSummary = (action: BrowserAction): string => {
  switch (action.kind) {
    case "click": return `click ${durableTarget(action.target)}`;
    case "point": return `point ${durableTarget(action.target)}`;
    case "type": return `type ${durableTarget(action.target)}`;
    case "insert-text": return "insert-text";
    case "press": return `press ${durableMessage(action.key)}`;
    case "scroll": return `scroll ${action.x ?? 0},${action.y ?? 0}${action.target ? ` ${durableTarget(action.target)}` : ""}`;
    case "select": return `select ${durableTarget(action.target)}`;
    case "wait": return `wait ${action.condition}`;
    case "back": return "back";
    case "forward": return "forward";
    case "reload": return "reload";
    case "resize": return `resize ${action.viewport.width}x${action.viewport.height}`;
    case "color-scheme": return `color-scheme ${action.colorScheme}`;
    case "inspect": return `inspect ${durableMessage(action.selector)}`;
  }
};

const targetForHighlight = (action: BrowserAction): BrowserTarget | null => {
  if (action.kind === "click" || action.kind === "type") return action.target;
  return null;
};

export function createBrowserService(opts: BrowserServiceOptions): BrowserService {
  const driver = opts.driver;
  const maxSessions = opts.maxSessions ?? 16;
  const maxTabsPerSession = opts.maxTabsPerSession ?? 4;
  const openingByOwner = new Map<string, number>();
  let opening = 0;
  const maxLifetimeMs = opts.maxLifetimeMs ?? 30 * 60_000;
  const maxConsole = opts.maxConsoleEntries ?? 200;
  const actionTimeoutMs = opts.actionTimeoutMs ?? 20_000;
  // Under the action limit, so a script that hangs is stopped and says so.
  const scriptTimeoutMs = Math.min(15_000, Math.floor(actionTimeoutMs * 0.75));
  const sessions = new Map<string, SessionState>();
  // The no-session set is retained as a compatibility path for trusted local
  // callers; remote approval routes should always pass the browser session id.
  const approved = new Set<string>();
  const approvedBySession = new Map<string, Set<string>>();
  const frameCbs = new Set<(f: BrowserFrame) => void>();
  const eventCbs = new Set<(e: BrowserRuntimeEvent) => void>();

  const strictSecretsOf = (s: SessionState): string[] => [...s.secrets];
  const safeSessionText = (s: SessionState, raw: string, maxChars = 2_000): string =>
    redactObservationText(raw, {
      secrets: opts.secrets ?? [],
      strictSecrets: strictSecretsOf(s),
      maxChars,
    });
  const safeRuntimeUrl = (browserSessionId: string, raw: string): string => {
    const redacted = redactUrl(raw);
    const s = sessions.get(browserSessionId);
    return s ? safeSessionText(s, redacted) : redacted;
  };
  const safeFailure = (
    s: SessionState,
    reason: unknown,
    actionKind?: BrowserAction["kind"],
  ): Error => {
    const raw = reason as Error & { code?: string };
    const message = actionKind === "type" || actionKind === "insert-text" || actionKind === "select"
      ? `browser ${actionKind} failed`
      : safeSessionText(s, raw.message ?? String(reason), 500);
    return Object.assign(new Error(message), raw.code ? { code: raw.code } : {});
  };

  const policyOpts = (browserSessionId?: string): UrlPolicyOptions => ({
    allowedOrigins: opts.allowedOrigins?.() ?? [],
    exactAllowedOrigins: opts.exactAllowedOrigins?.() ?? [],
    approvedOrigins: new Set([
      ...approved,
      ...(browserSessionId ? approvedBySession.get(browserSessionId) ?? [] : []),
    ]),
    privateNetwork: opts.privateNetwork ?? "explicit-only",
    purpose: opts.allowPublicOrigins ? "subresource" : "top-level",
    ...(opts.resolve ? { resolve: opts.resolve } : {}),
  });

  const emit = (e: BrowserRuntimeEvent) => { for (const cb of [...eventCbs]) cb(e); };

  const appendFor = async (sessionId: string | undefined, type: string, data: JsonObject): Promise<void> => {
    if (sessionId && opts.append) await opts.append(sessionId, type, data);
  };

  const appendFailure = async (
    sessionId: string | undefined,
    browserSessionId: string,
    actor: "user" | "agent",
    failure: unknown,
    actionKind?: BrowserAction["kind"],
    strictSecrets: ReadonlyArray<string> = [],
    operation?: string,
  ): Promise<void> => {
    const error = failure as Error & { code?: string };
    await appendFor(sessionId, "browser/action-failed", {
      browserSessionId,
      actor,
      ...(operation ? { operation } : {}),
      code: error.code ?? "internal",
      // Locator fill/select failures may echo submitted values verbatim,
      // including short values that credential-pattern redaction cannot know.
      message: actionKind === "type" || actionKind === "insert-text" || actionKind === "select"
        ? `browser ${actionKind} failed`
        : redactObservationText(error.message ?? String(failure), {
          secrets: opts.secrets ?? [],
          strictSecrets,
          maxChars: 500,
        }),
    });
  };

  const stateOf = (id: string): SessionState => {
    const s = sessions.get(id);
    if (!s || s.dto.status === "closed") throw err("not-found", `no browser session ${id}`);
    if (s.dto.status === "failed") throw err("failed", `browser session ${id} failed`);
    return s;
  };

  const captureFrame = async (s: SessionState): Promise<void> => {
    try {
      const shot = await s.page.screenshot();
      publishFrame(s, shot);
    } catch {
      // screenshot failure is non-fatal; revision only moves with a frame
    }
  };

  const publishFrame = (s: SessionState, frame: DriverFrame | { data: Uint8Array; mime: string }): void => {
    s.dto.revision += 1;
    s.frame = { browserSessionId: s.dto.id, revision: s.dto.revision, mime: frame.mime, data: frame.data };
    for (const cb of [...frameCbs]) cb(s.frame);
  };

  const wantsScreencast = (s: SessionState): boolean =>
    s.viewerVisible && frameCbs.size > 0 && Boolean(s.page.startScreencast && s.page.stopScreencast);

  const syncScreencast = (s: SessionState): void => {
    if (wantsScreencast(s)) {
      if (s.screencastActive || s.screencastStarting || !s.page.startScreencast) return;
      const starting = s.page.startScreencast({ quality: 60, maxWidth: 1280, maxHeight: 800 });
      s.screencastStarting = starting;
      void starting.then(() => {
        if (s.screencastStarting !== starting) return;
        s.screencastStarting = null;
        if (wantsScreencast(s)) s.screencastActive = true;
        else if (s.page.stopScreencast) void s.page.stopScreencast().catch(() => {});
      }).catch((error) => {
        if (s.screencastStarting === starting) s.screencastStarting = null;
        emit({ browserSessionId: s.dto.id, kind: "screencast-failed", message: safeSessionText(s, String((error as Error).message ?? error)) });
      });
      return;
    }
    if (!s.screencastActive) return;
    s.screencastActive = false;
    if (s.page.stopScreencast) void s.page.stopScreencast().catch(() => {});
  };

  const syncNav = (s: SessionState): void => {
    const cur = s.page.current();
    s.dto.url = safeSessionText(s, cur.url);
    s.dto.title = safeSessionText(s, cur.title, 500);
  };

  /** The size the page really has. A Desktop page shown in a panel has the
   *  panel's size, whatever was asked for; an engine that cannot tell keeps
   *  the last known one. */
  const syncViewport = async (s: SessionState): Promise<{ width: number; height: number; shown?: boolean } | null> => {
    if (!s.page.layoutViewport) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const size = await Promise.race([
      s.page.layoutViewport().catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 3_000); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
    if (!size || !(size.width > 0) || !(size.height > 0)) return null;
    s.dto.viewport = { ...s.dto.viewport, width: size.width, height: size.height };
    return size;
  };

  /** Serialize user+agent work on one session; a shared queue is what makes
   *  "user and agent operate the same context" safe. Agent work re-checks
   *  pause immediately before execution so Take control is authoritative. */
  const enqueue = <T>(s: SessionState, work: () => Promise<T>, actor?: "user" | "agent", expectedPauseGeneration?: number): Promise<T> => {
    let operationSettled: Promise<void> | undefined;
    const gated = async (): Promise<T> => {
      if (actor === "agent" && (s.agentPaused || expectedPauseGeneration !== s.pauseGeneration)) {
        throw err("agent-paused", "agent control is paused for this browser session");
      }
      const before = new Set(s.pendingOperations);
      const started = work() as TimeoutAwarePromise<T>;
      operationSettled = started[SETTLED_PROMISE]
        ?? Promise.all([...s.pendingOperations].filter((operation) => !before.has(operation))).then(() => undefined);
      return started;
    };
    const run = s.queue.then(gated, gated);
    // A timeout races the caller's promise, but the underlying Playwright
    // operation may still be mutating the page. Keep the session queue held
    // until that operation settles so the next mutation cannot overlap it.
    s.queue = run.then(() => operationSettled, () => operationSettled)
      .then(() => undefined, () => undefined);
    return run;
  };

  const withController = async <T>(
    s: SessionState,
    actor: "user" | "agent",
    fn: () => Promise<T>,
    extra?: { actionId?: string; actionKind?: string },
  ): Promise<T> => {
    if (extra?.actionKind) {
      emit({
        browserSessionId: s.dto.id,
        kind: "action",
        actor,
        actionId: extra.actionId,
        message: extra.actionKind,
      });
    }
    s.dto.controller = actor;
    emit({ browserSessionId: s.dto.id, kind: "controller", actor, actionId: extra?.actionId });
    try {
      return await fn();
    } finally {
      delete s.dto.controller;
      emit({ browserSessionId: s.dto.id, kind: "controller", actionId: extra?.actionId });
    }
  };

  const withTimeout = <T>(s: SessionState, p: Promise<T>, ms: number, what: string): TimeoutAwarePromise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = p.then(() => undefined, () => undefined);
    s.pendingOperations.add(settled);
    void settled.then(() => { s.pendingOperations.delete(settled); });
    const raced = Promise.race([
      p,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(err("timeout", `${what} timed out after ${ms}ms`)), ms);
        timer.unref?.();
      }),
    ]);
    const out = raced.then(
      (value) => { if (timer) clearTimeout(timer); return value; },
      (failure) => { if (timer) clearTimeout(timer); throw failure; },
    ) as TimeoutAwarePromise<T>;
    Object.defineProperty(out, SETTLED_PROMISE, { value: settled });
    return out;
  };

  const doClose = async (id: string): Promise<void> => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    approvedBySession.delete(id);
    clearTimeout(s.lifetimeTimer);
    s.disposeDriverEvents();
    s.disposeDriverFrames();
    s.viewerVisible = false;
    s.screencastActive = false;
    if (s.page.stopScreencast) await s.page.stopScreencast().catch(() => {});
    s.dto.status = "closed";
    s.frame = null; // captured frames die with the session
    try { await s.page.close(); } catch { /* already gone */ }
    emit({ browserSessionId: id, kind: "closed" });
  };

  const service: BrowserService = {
    capability() {
      if (!driver) {
        return { available: false, engine: null, reason: opts.unavailableReason ?? "browser engine unavailable: no Chromium executable configured (set POLYTH_CHROMIUM_PATH)" };
      }
      return { available: true, engine: driver.engine };
    },

    async create(input) {
      if (!driver) throw err("unavailable", service.capability().reason ?? "browser engine unavailable");
      if (sessions.size + opening >= maxSessions) throw err("limit", `too many browser sessions (max ${maxSessions})`);
      const owner = JSON.stringify([input.projectId, input.sessionId ?? null]);
      const ownTabs = [...sessions.values()].filter((s) => s.dto.projectId === input.projectId
        && s.dto.sessionId === input.sessionId).length;
      if (ownTabs + (openingByOwner.get(owner) ?? 0) >= maxTabsPerSession) {
        throw err("limit", `too many tabs for this session (max ${maxTabsPerSession})`);
      }
      // Reserve before the first await: concurrent users/agents share the cap.
      opening += 1;
      openingByOwner.set(owner, (openingByOwner.get(owner) ?? 0) + 1);
      let admitted = false;
      try {
      const id = randomUUID();
      const actor = input.actor ?? "user";
      await appendFor(input.sessionId, "browser/action-requested", {
        browserSessionId: id,
        actor,
        actionSummary: `create browser for project ${durableMessage(input.projectId)}`,
      });
      const viewport = {
        width: Math.min(input.viewport?.width ?? 1280, 3840),
        height: Math.min(input.viewport?.height ?? 800, 2160),
        deviceScaleFactor: input.viewport?.deviceScaleFactor ?? 1,
      };
      const dto: BrowserSessionDto = {
        id,
        projectId: input.projectId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        url: "about:blank",
        title: "",
        status: "starting",
        viewport,
        colorScheme: input.colorScheme ?? "no-preference",
        revision: 0,
        engine: driver.engine,
        agentPaused: false,
        // Agent-created contexts are background-controlled and must not be
        // resized by a responsive Preview observer when they become visible.
        viewportMode: actor === "agent" ? "custom" : "responsive",
      };
      let page: DriverPage;
      try {
        const profileDir = input.profileDir
          ?? (driver.native && input.ownerUserId && opts.profileDirFor
            ? await opts.profileDirFor({ projectId: input.projectId, ownerUserId: input.ownerUserId })
            : undefined);
        page = await driver.open({
        ...viewport,
        colorScheme: dto.colorScheme,
        ...(profileDir ? { profileDir } : {}),
        guardNavigation: async (url) => {
          let decision = await checkUrl(url, policyOpts(id));
          if (!decision.ok && decision.code === "approval-required") {
            // In-page hops to public origins auto-follow (approval recorded);
            // private destinations remain explicit-only even for in-page hops.
            const o = originOf(url);
            if (o) {
              const sessionApproved = approvedBySession.get(id) ?? new Set<string>();
              sessionApproved.add(o);
              approvedBySession.set(id, sessionApproved);
              decision = await checkUrl(url, policyOpts(id));
            }
          }
          if (!decision.ok) {
            emit({ browserSessionId: id, kind: "navigation-blocked", url: safeRuntimeUrl(id, url), message: decision.reason });
            throw err(decision.code, decision.reason);
          }
        },
        guardNetworkEgress: async (url) => {
          const decision = await checkUrl(url, { ...policyOpts(id), purpose: "subresource" });
          if (!decision.ok) {
            emit({ browserSessionId: id, kind: "network-blocked", url: safeRuntimeUrl(id, url), message: decision.reason });
            throw err(decision.code, decision.reason);
          }
        },
        });
      } catch (failure) {
        await appendFailure(input.sessionId, id, actor, failure);
        throw failure;
      }
      const s: SessionState = {
        dto,
        page,
        queue: Promise.resolve(),
        agentPaused: false,
        consoleBuf: [],
        frame: null,
        lifetimeTimer: setTimeout(() => void doClose(id), maxLifetimeMs),
        disposeDriverEvents: () => {},
        disposeDriverFrames: () => {},
        pacing: createScreencastPacing(),
        viewerVisible: false,
        screencastActive: false,
        screencastStarting: null,
        pauseGeneration: 0,
        pendingOperations: new Set(),
        secrets: new Set(),
        handTyped: false,
        ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
      };
      s.lifetimeTimer.unref?.();
      if (page.nativeViewId) dto.nativeViewId = page.nativeViewId;
      // A window showing the live page decides its size, as a browser window
      // does: the session reports what the page really has.
      const disposeNativeShown = page.onNativeShown?.((state) => {
        if (!state.width || !state.height) return;
        const changed = s.dto.viewport.width !== state.width || s.dto.viewport.height !== state.height;
        s.dto.viewport = { ...s.dto.viewport, width: state.width, height: state.height };
        if (state.shown) s.dto.viewportMode = "responsive";
        // A size asked for while it was shown has just applied: a viewer that
        // was told the panel's size maps its clicks by the new one.
        else if (changed) emit({ browserSessionId: id, kind: "viewport" });
      }) ?? (() => {});
      const disposePageEvents = page.onEvent((ev: DriverPageEvent) => {
        // A main-frame navigation commits before goto() resolves. Sync first so
        // a viewer that reads the session on this event sees the new page,
        // not the one it is leaving (user, agent and chat-link navigations).
        if (ev.kind === "navigation") syncNav(s);
        if (ev.kind === "crash") {
          s.dto.status = "failed";
          s.frame = null;
          s.viewerVisible = false;
          syncScreencast(s);
        }
        if (ev.kind === "console") {
          s.consoleBuf.push({ at: Date.now(), level: ev.level ?? "log", message: redactObservationText(ev.message ?? "", { secrets: opts.secrets ?? [], strictSecrets: strictSecretsOf(s), maxChars: 2000 }) });
          if (s.consoleBuf.length > maxConsole) s.consoleBuf.splice(0, s.consoleBuf.length - maxConsole);
        }
        // High-frequency noise stays UI-side; the gateway decides what to fan out.
        emit({
          browserSessionId: id,
          kind: ev.kind,
          ...(ev.message !== undefined
            ? { message: redactObservationText(ev.message, { secrets: opts.secrets ?? [], strictSecrets: strictSecretsOf(s), maxChars: 2_000 }) }
            : {}),
          ...(ev.url !== undefined ? { url: safeRuntimeUrl(id, ev.url) } : {}),
          ...(ev.level !== undefined ? { level: ev.level } : {}),
        });
      });
      s.disposeDriverEvents = () => { disposePageEvents(); disposeNativeShown(); };
      if (page.onFrame) {
        s.disposeDriverFrames = page.onFrame((frame) => {
          if (!s.viewerVisible || !shouldEmitScreencastFrame(s.pacing)) return;
          markScreencastFrameEmitted(s.pacing);
          publishFrame(s, frame);
        });
      }
      sessions.set(id, s);
      admitted = true;
      opening -= 1;
      openingByOwner.set(owner, (openingByOwner.get(owner) ?? 1) - 1);
      dto.status = "ready";
      if (input.url) {
        try {
          await service.navigate(id, input.url, actor);
        } catch (error) {
          const failure = error as Error & { code?: string };
          if (failure.code !== "approval-required") throw error;
          // Session created but the initial URL needs approval — return the
          // session so the client can show its approval dialog.
          await enqueue(s, () => captureFrame(s));
          await appendFor(input.sessionId, "browser/action-completed", {
            browserSessionId: id,
            actor,
            url: durableUrl(s.dto.url),
            title: safeSessionText(s, s.dto.title, 500),
          });
          return { ...s.dto };
        }
      } else {
        await enqueue(s, () => captureFrame(s));
      }
      await appendFor(input.sessionId, "browser/action-completed", {
        browserSessionId: id,
        actor,
        url: durableUrl(s.dto.url),
        title: safeSessionText(s, s.dto.title, 500),
      });
      return { ...s.dto };
      } finally {
        if (!admitted) {
          opening -= 1;
          const remaining = (openingByOwner.get(owner) ?? 1) - 1;
          if (remaining) openingByOwner.set(owner, remaining);
          else openingByOwner.delete(owner);
        } else if (!openingByOwner.get(owner)) openingByOwner.delete(owner);
      }
    },

    get(id) {
      const s = sessions.get(id);
      return s ? { ...s.dto } : null;
    },

    list() {
      return [...sessions.values()].map((s) => ({ ...s.dto }));
    },

    ownerOf(id) {
      return sessions.get(id)?.ownerUserId;
    },

    async current(id) {
      const s = stateOf(id);
      return enqueue(s, async () => {
        syncNav(s);
        return { ...s.dto };
      });
    },

    async navigate(id, url, actor) {
      const s = stateOf(id);
      if (actor === "agent" && s.agentPaused) throw err("agent-paused", "agent control is paused for this browser session");
      const expectedPauseGeneration = actor === "agent" ? s.pauseGeneration : undefined;
      await appendFor(s.dto.sessionId, "browser/action-requested", {
        browserSessionId: id,
        actor,
        actionSummary: `navigate ${durableUrl(url)}`,
      });
      // Fail fast with the policy code; the driver route guard still covers
      // every subsequent hop (redirects, in-page navigations).
      const decision = await checkUrl(url, policyOpts(id));
      if (!decision.ok) {
        emit({ browserSessionId: id, kind: "navigation-blocked", url: safeRuntimeUrl(id, url), message: decision.reason });
        const failure = err(decision.code, decision.reason);
        await appendFailure(s.dto.sessionId, id, actor, failure, undefined, strictSecretsOf(s));
        throw safeFailure(s, failure);
      }
      let result: BrowserSessionDto;
      try {
        result = await enqueue(s, async () => withController(s, actor, async () => {
          noteScreencastActivity(s.pacing);
          await withTimeout(s, s.page.goto(decision.url), actionTimeoutMs, "navigate");
          syncNav(s);
          await captureFrame(s);
          await syncViewport(s);
          return { ...s.dto };
        }, { actionKind: "navigate" }), actor, expectedPauseGeneration);
      } catch (failure) {
        await appendFailure(s.dto.sessionId, id, actor, failure, undefined, strictSecretsOf(s));
        throw safeFailure(s, failure);
      }
      await appendFor(s.dto.sessionId, "browser/action-completed", {
        browserSessionId: id,
        actor,
        url: durableUrl(result.url),
        title: safeSessionText(s, result.title, 500),
      });
      return result;
    },

    async action(id, action, actor, preflight) {
      const s = stateOf(id);
      if (actor === "agent" && s.agentPaused) throw err("agent-paused", "agent control is paused for this browser session");
      const actionId = randomUUID();
      const expectedPauseGeneration = actor === "agent" ? s.pauseGeneration : undefined;
      await appendFor(s.dto.sessionId, "browser/action-requested", {
        browserSessionId: id,
        actor,
        actionId,
        actionSummary: durableActionSummary(action),
      });
      try {
        validateTargets(action, s.dto.revision);
      } catch (failure) {
        await appendFailure(s.dto.sessionId, id, actor, failure, action.kind, strictSecretsOf(s));
        throw safeFailure(s, failure, action.kind);
      }
      if (actor === "user" && (action.kind === "type" || action.kind === "insert-text" || action.kind === "press")) s.handTyped = true;
      let result: { actionId: string; session: BrowserSessionDto; result?: JsonObject };
      try {
        result = await enqueue(s, async () => withController(s, actor, async () => {
          noteScreencastActivity(s.pacing);
          const highlightTarget = actor === "agent" ? targetForHighlight(action) : null;
          if (highlightTarget && s.page.targetRect) {
            const targetRect = await withTimeout(
              s,
              s.page.targetRect(highlightTarget),
              actionTimeoutMs,
              "target geometry",
            );
            if (targetRect) {
              emit({
                browserSessionId: id,
                kind: "action",
                actor,
                actionId,
                message: action.kind,
                targetRect: {
                  x: Math.round(targetRect.x),
                  y: Math.round(targetRect.y),
                  width: Math.max(1, Math.round(targetRect.width)),
                  height: Math.max(1, Math.round(targetRect.height)),
                },
              });
            }
            // Target resolution is awaited work. Re-check the authoritative
            // takeover state before allowing the actual click/type to run.
            if (s.agentPaused || expectedPauseGeneration !== s.pauseGeneration) {
              throw err("agent-paused", "agent control is paused for this browser session");
            }
          }
        // A privileged caller can bind a mutation to live page state. This
        // runs inside the serialized queue immediately before the mutation,
        // preventing an approval/navigation TOCTOU window.
        if (preflight) {
          syncNav(s);
          preflight({ ...s.dto });
        }
        let result: JsonObject | undefined;
        const work = async (): Promise<void> => {
          switch (action.kind) {
            case "click": {
              const hit = await s.page.click(action.target);
              if (hit && Object.keys(hit).length) result = redactJsonObject(hit, opts.secrets ?? [], strictSecretsOf(s));
              return;
            }
            case "point": {
              result = redactJsonObject(await s.page.point(action.target.point), opts.secrets ?? [], strictSecretsOf(s));
              return;
            }
            case "type": return s.page.type(action.target, action.text, action.submit);
            case "insert-text": return s.page.insertText(action.text);
            case "press": {
              const hit = await s.page.press(action.key);
              if (hit && Object.keys(hit).length) result = redactJsonObject(hit, opts.secrets ?? [], strictSecretsOf(s));
              return;
            }
            case "scroll": return s.page.scroll(action.x ?? 0, action.y ?? 0, action.target);
            case "select": return s.page.select(action.target, action.value);
            case "wait": return s.page.wait(action.condition, action.value, Math.min(action.timeoutMs ?? actionTimeoutMs, actionTimeoutMs));
            case "back": { await s.page.back(); return; }
            case "forward": { await s.page.forward(); return; }
            case "reload": { await s.page.reload(); return; }
            case "resize": {
              const viewport = {
                width: Math.max(320, Math.min(action.viewport.width, 3840)),
                height: Math.max(240, Math.min(action.viewport.height, 2160)),
              };
              await s.page.resize(viewport);
              s.dto.viewport = { ...s.dto.viewport, ...viewport };
              const actual = await syncViewport(s);
              if (actual?.shown && (actual.width !== viewport.width || actual.height !== viewport.height)) {
                result = {
                  requestedViewport: viewport,
                  note: `The page is shown in the Browser panel, which decides its size: it is ${actual.width}x${actual.height} now, not ${viewport.width}x${viewport.height}. The requested size applies when the panel no longer shows the page.`,
                };
              }
              if (actor === "agent") {
                // Agent viewport choices remain fixed unless the action
                // explicitly asks for responsive behavior.
                s.dto.viewportMode = action.mode === "responsive" ? "responsive" : "custom";
              } else if (action.mode === "responsive" || action.mode === "preset" || action.mode === "custom") {
                s.dto.viewportMode = action.mode;
              }
              return;
            }
            case "color-scheme": {
              if (action.colorScheme !== "light" && action.colorScheme !== "dark" && action.colorScheme !== "no-preference") {
                throw err("invalid-input", "colorScheme must be light, dark, or no-preference");
              }
              await s.page.emulateColorScheme(action.colorScheme);
              s.dto.colorScheme = action.colorScheme;
              return;
            }
            case "inspect": {
              result = redactJsonObject(await s.page.inspect(action.selector), opts.secrets ?? [], strictSecretsOf(s));
              return;
            }
          }
        };
        await withTimeout(s, work(), actionTimeoutMs, `action ${action.kind}`);
        syncNav(s);
        // Pointing is read-only. Keeping the revision stable means the returned
        // element geometry still describes the frame the user clicked.
        if (action.kind !== "point") await captureFrame(s);
        await syncViewport(s);
        return { actionId, session: { ...s.dto }, ...(result ? { result } : {}) };
        }, { actionId, actionKind: action.kind }), actor, expectedPauseGeneration);
      } catch (failure) {
        await appendFailure(s.dto.sessionId, id, actor, failure, action.kind, strictSecretsOf(s));
        throw safeFailure(s, failure, action.kind);
      }
      await appendFor(s.dto.sessionId, "browser/action-completed", {
        browserSessionId: id,
        actionId,
        actor,
        url: durableUrl(result.session.url),
        title: safeSessionText(s, result.session.title, 500),
      });
      return result;
    },

    async syncAppearanceColorScheme(id, colorScheme) {
      const s = stateOf(id);
      if (colorScheme !== "light" && colorScheme !== "dark" && colorScheme !== "no-preference") {
        throw err("invalid-input", "colorScheme must be light, dark, or no-preference");
      }
      // No actor: the queue's agent pause gate does not apply, and neither
      // controller events nor history are written. The visible screencast
      // repaints the page; no explicit frame capture bumps the revision under
      // an agent's queued point action.
      return await enqueue(s, async () => {
        noteScreencastActivity(s.pacing);
        await withTimeout(s, s.page.emulateColorScheme(colorScheme), actionTimeoutMs, "color-scheme");
        s.dto.colorScheme = colorScheme;
        return { ...s.dto };
      });
    },

    protectSecret(id, value) {
      if (typeof value !== "string" || value.length === 0) {
        throw err("invalid-input", "protected browser secret is required");
      }
      stateOf(id).secrets.add(value);
    },

    async observe(id, o = {}) {
      const s = stateOf(id);
      const actor = o.actor ?? "user";
      const operation = o.includeScreenshot ? "capture" : "observe";
      await appendFor(s.dto.sessionId, "browser/action-requested", {
        browserSessionId: id,
        actor,
        operation,
        actionSummary: `observe${o.selector ? ` ${durableMessage(o.selector)}` : ""}`,
      });
      let out: ObservationWithShot;
      try {
        if (o.includeScreenshot && actor === "agent" && s.secrets.size > 0) {
          throw err(
            "sensitive-content",
            "Agent screenshots are disabled after a Credential Vault fill in this browser session",
          );
        }
        const cap = opts.maxObservationChars ?? 20_000;
        const maxText = o.maxChars === undefined ? cap : Math.max(MIN_OBSERVATION_CHARS, Math.min(Math.floor(o.maxChars), cap));
        out = await enqueue(s, async () => {
        const raw = await withTimeout(s, s.page.observe(o.selector, { maxAccessibilityChars: Math.min(maxText, 4_000) }), actionTimeoutMs, "observe");
        const observed: ObservationWithShot = {
          url: safeSessionText(s, raw.url),
          title: safeSessionText(s, raw.title, 500),
          text: redactObservationText(raw.text, {
            secrets: opts.secrets ?? [],
            strictSecrets: strictSecretsOf(s),
            maxChars: maxText,
            countCut: true,
          }),
          accessibilityDigest: redactObservationText(raw.accessibilityDigest, {
            secrets: opts.secrets ?? [],
            strictSecrets: strictSecretsOf(s),
            maxChars: Math.min(maxText, 4_000),
            countCut: true,
          }),
          viewport: { width: s.dto.viewport.width, height: s.dto.viewport.height },
        };
        if (o.includeScreenshot) {
          observed.screenshot = await s.page.screenshot(o.shot);
        }
        await syncViewport(s);
        observed.viewport = { width: s.dto.viewport.width, height: s.dto.viewport.height };
        return observed;
        });
      } catch (failure) {
        await appendFailure(s.dto.sessionId, id, actor, failure, undefined, strictSecretsOf(s), operation);
        throw safeFailure(s, failure);
      }
      const observationMeta = {
        browserSessionId: id,
        actor,
        url: durableUrl(out.url),
        title: durableMessage(out.title),
        revision: s.dto.revision,
      } satisfies JsonObject;
      await appendFor(s.dto.sessionId, "browser/action-completed", observationMeta);
      await appendFor(s.dto.sessionId, "browser/observation", observationMeta);
      return out;
    },

    async evaluate(id, script) {
      const s = stateOf(id);
      if (s.agentPaused) throw err("agent-paused", "agent control is paused for this browser session");
      const operation = "evaluate";
      const requested = { browserSessionId: id, actor: "agent", operation } satisfies JsonObject;
      await appendFor(s.dto.sessionId, "browser/action-requested", { ...requested, actionSummary: "run a script on its own page" });
      let out: PageScriptAnswer;
      try {
        out = await enqueue(s, async () => withController(s, "agent", async () => {
          if (!s.page.evaluate) throw err("unavailable", "This browser engine cannot run page scripts");
          // The live address, read inside the queue; the engine checks the
          // origin once more in the page before the script starts.
          const origin = originOf(s.page.current().url);
          const kind = origin === null ? undefined : opts.scriptablePage?.(origin);
          if (!origin || !kind) {
            throw err("script-refused", "Scripts run only on your own pages: a project file (browser.open with file) or a development server on this machine. Read other pages with browser.snapshot and use click, type and select.");
          }
          if (s.secrets.size > 0) {
            throw err("sensitive-content", "Scripts are off after a Credential Vault fill in this tab. Use browser.snapshot, or open the page in a new tab.");
          }
          // On Desktop a person types into the live page itself, unseen here,
          // and their tabs share sign-ins: no local page is known to be free of one.
          if (kind === "local" && driver?.native) {
            throw err("script-refused", "On Polyth Desktop scripts run only on project files (browser.open with file): a local page may hold the person's sign-in. Use browser.snapshot, click, type and select here.");
          }
          if (kind === "local" && (s.pauseGeneration > 0 || s.handTyped)) {
            throw err("script-refused", "A person used this tab, so it may hold their sign-in and scripts are off in it. Use browser.snapshot, or open the page in a new tab.");
          }
          noteScreencastActivity(s.pacing);
          const answer = await withTimeout(s, s.page.evaluate(script, { origin, timeoutMs: scriptTimeoutMs }), actionTimeoutMs, "page script");
          syncNav(s);
          await captureFrame(s);
          await syncViewport(s);
          const session = { ...s.dto };
          if (answer === undefined) {
            return { session, note: "The script returned nothing. Write one expression, or end the statements with return." };
          }
          const cap = opts.maxObservationChars ?? 20_000;
          const mask = { secrets: opts.secrets ?? [], strictSecrets: strictSecretsOf(s) };
          return answer.length > cap
            ? { session, value: redactObservationText(answer, { ...mask, maxChars: cap, countCut: true }), note: "The answer is too long and was cut; return less." }
            : { session, value: redactJsonValue(JSON.parse(answer) as JsonValue, mask.secrets, mask.strictSecrets, cap) };
        }, { actionKind: operation }), "agent", s.pauseGeneration);
      } catch (failure) {
        await appendFailure(s.dto.sessionId, id, "agent", failure, undefined, strictSecretsOf(s), operation);
        throw safeFailure(s, failure);
      }
      await appendFor(s.dto.sessionId, "browser/action-completed", {
        ...requested,
        url: durableUrl(out.session.url),
        title: safeSessionText(s, out.session.title, 500),
      });
      return out;
    },

    async captureContext(id, input, artifacts) {
      const s = stateOf(id);
      // Pixel redaction cannot reliably prove that a page did not render the
      // credential. Once a Vault secret was used, keep model-bound context
      // text-only for the lifetime of this isolated browser session.
      const captureInput = s.secrets.size > 0
        ? { ...input, includeScreenshot: false }
        : input;
      return enqueue(s, async () =>
        captureBrowserContext({
          input: captureInput,
          session: s.dto,
          page: s.page,
          artifacts,
          secrets: opts.secrets ?? [],
          strictSecrets: strictSecretsOf(s),
        }));
    },

    async captureSnapshot(id, input, artifacts) {
      const s = stateOf(id);
      return enqueue(s, async () => {
        await syncViewport(s);
        return captureBrowserSnapshot({
          id: input.id,
          session: s.dto,
          page: s.page,
          artifacts,
          secrets: opts.secrets ?? [],
          strictSecrets: strictSecretsOf(s),
          // The same rule as captureContext: after a Vault fill, no pixels.
          allowScreenshot: s.secrets.size === 0,
        });
      });
    },

    close: doClose,

    async closeAll() {
      await Promise.all([...sessions.keys()].map(doClose));
      await driver?.close();
    },

    pauseAgent(id, paused) {
      const s = stateOf(id);
      if (paused && !s.agentPaused) s.pauseGeneration += 1;
      s.agentPaused = paused;
      s.dto.agentPaused = paused;
      emit({ browserSessionId: id, kind: paused ? "agent-paused" : "agent-resumed" });
    },

    agentPaused(id) {
      return stateOf(id).agentPaused;
    },

    approveOrigin(origin, browserSessionId) {
      const o = originOf(origin);
      if (!o) throw err("invalid-input", `not a valid origin: ${origin}`);
      if (browserSessionId) {
        stateOf(browserSessionId);
        const sessionApproved = approvedBySession.get(browserSessionId) ?? new Set<string>();
        sessionApproved.add(o);
        approvedBySession.set(browserSessionId, sessionApproved);
      } else {
        approved.add(o);
      }
    },

    approvals(browserSessionId) {
      return [...new Set([
        ...approved,
        ...(browserSessionId ? approvedBySession.get(browserSessionId) ?? [] : []),
      ])];
    },

    console(id) {
      const s = stateOf(id);
      return s.consoleBuf.map((entry) => ({
        ...entry,
        message: safeSessionText(s, entry.message),
      }));
    },

    latestFrame(id, afterRevision = 0) {
      const s = sessions.get(id);
      if (!s?.frame) return null;
      return s.frame.revision > afterRevision ? s.frame : null;
    },

    onFrame(cb) {
      frameCbs.add(cb);
      for (const s of sessions.values()) syncScreencast(s);
      return { dispose: () => {
        frameCbs.delete(cb);
        if (frameCbs.size === 0) for (const s of sessions.values()) syncScreencast(s);
      } };
    },

    onEvent(cb) {
      eventCbs.add(cb);
      return { dispose: () => { eventCbs.delete(cb); } };
    },

    setViewerVisible(id, visible) {
      const s = sessions.get(id);
      if (!s || s.dto.status === "closed") return;
      if (s.dto.status === "failed") {
        s.viewerVisible = false;
        syncScreencast(s);
        return;
      }
      const wasVisible = s.viewerVisible;
      s.viewerVisible = visible;
      syncScreencast(s);
      // A viewer that becomes visible needs one current frame immediately.
      // The edge check matters because the WS layer periodically reasserts
      // visibility while checking authorization; repeated true calls must not
      // trigger screenshot work or restart the CDP screencast.
      if (visible && !wasVisible) void captureFrame(s);
    },
  };

  return service;
}

/** Point targets carry the frame revision they were computed on; a click on a
 *  frame the user/agent is no longer looking at must never land. */
function validateTargets(action: BrowserAction, currentRevision: number): void {
  const targets: BrowserTarget[] = [];
  if (action.kind === "click" || action.kind === "point" || action.kind === "type" || action.kind === "select") targets.push(action.target);
  if (action.kind === "scroll" && action.target) targets.push(action.target);
  for (const t of targets) {
    if ("point" in t && t.frameRevision < currentRevision) {
      throw err("stale-frame", `target was located on frame ${t.frameRevision}, current is ${currentRevision}`);
    }
  }
}
