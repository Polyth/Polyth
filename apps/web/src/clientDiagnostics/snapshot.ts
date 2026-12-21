/** The on-demand client diagnostics snapshot: ids and states only, never
 *  message, draft or attachment content. */
import type { ClientDiagnosticEvent, ClientDiagnosticSnapshot } from "@polyth/web-sdk";
import { isNativeMobile } from "@polyth/mobile/runtime";
import { getState, lastSeq, type PendingSend } from "../store.ts";
import { getViewportMetrics, type ViewportMetrics } from "../mobileViewport.ts";
import { motionIsReduced } from "../motionPresence.ts";
import { osOf, shellOf } from "../clientUserAgent.ts";
import type { SyncClientDiagnostics } from "../sync.ts";
import { clientDiagnosticEvents } from "./ring.ts";
import { redactText, redactUrl } from "./redact.ts";

declare const __POLYTH_WEB_BUILD_ID__: string | undefined;

const RECENT_ERRORS = 5;

export interface ClientSnapshotInput {
  now: number;
  build: string;
  userAgent: string;
  nativeMobile: boolean;
  route: { page: string | null; path: string };
  activeSession: { id: string; status: string; lastSeq: number | null } | null;
  sync: SyncClientDiagnostics | null;
  pendingSends: readonly Pick<PendingSend, "id" | "sessionId" | "delivery">[];
  visibility: string | undefined;
  viewport: ViewportMetrics;
  appearance: { density: string; motion: string; fontSize: string };
  memory: unknown;
  events: readonly ClientDiagnosticEvent[];
}

let readSync: () => SyncClientDiagnostics | null = () => null;

/** The boot code that owns the sync client registers how to read it. */
export function setSyncDiagnosticsSource(read: () => SyncClientDiagnostics | null): void {
  readSync = read;
}

function isError(event: ClientDiagnosticEvent): boolean {
  return event.kind === "error" || (event.kind === "console" && event.name === "error");
}

function platformOf(userAgent: string, nativeMobile: boolean): ClientDiagnosticSnapshot["platform"] {
  if (nativeMobile) return osOf(userAgent) === "ios" ? "ios" : "android";
  const shell = shellOf(userAgent)?.kind;
  return shell === "desktop" || shell === "desktop-workstation" ? "desktop" : "browser";
}

function memoryOf(memory: unknown): ClientDiagnosticSnapshot["memory"] {
  const m = memory as { usedJSHeapSize?: unknown; jsHeapSizeLimit?: unknown } | null | undefined;
  return typeof m?.usedJSHeapSize === "number" && typeof m.jsHeapSizeLimit === "number"
    ? { usedJSHeapSize: m.usedJSHeapSize, jsHeapSizeLimit: m.jsHeapSizeLimit }
    : null;
}

export function assembleClientSnapshot(input: ClientSnapshotInput): ClientDiagnosticSnapshot {
  const errors = input.events.filter(isError);
  return {
    at: input.now,
    build: input.build,
    platform: platformOf(input.userAgent, input.nativeMobile),
    userAgent: redactText(input.userAgent),
    route: { page: input.route.page, path: redactUrl(input.route.path) },
    activeSession: input.activeSession,
    sync: input.sync
      ? { ...input.sync, lastClose: input.sync.lastClose && { ...input.sync.lastClose, reason: redactText(input.sync.lastClose.reason) } }
      : { status: "unknown", reconnects: 0, lastClose: null, lastFrameAt: null },
    sends: input.pendingSends.map((send) => ({
      id: send.id,
      state: `${send.sessionId === null ? "creating-session" : "admitting"}${send.delivery && send.delivery !== "normal" ? `:${send.delivery}` : ""}`,
    })),
    visibility: input.visibility === "hidden" ? "hidden" : "visible",
    viewport: {
      height: Math.round(input.viewport.height),
      keyboardInset: Math.round(input.viewport.keyboardInset),
      keyboardOpen: input.viewport.keyboardInset > 0,
      offsetTop: Math.round(input.viewport.offsetTop),
    },
    appearance: input.appearance,
    memory: memoryOf(input.memory),
    errors: { count: errors.length, recent: errors.slice(-RECENT_ERRORS) },
  };
}

export function buildClientSnapshot(): ClientDiagnosticSnapshot {
  const state = getState();
  const active = state.activeSessionId
    ? state.sessions.find((session) => session.id === state.activeSessionId)
    : undefined;
  const html = typeof document === "undefined" ? undefined : document.documentElement;
  return assembleClientSnapshot({
    now: Date.now(),
    build: typeof __POLYTH_WEB_BUILD_ID__ === "string" ? __POLYTH_WEB_BUILD_ID__ : "dev",
    userAgent: typeof navigator === "undefined" ? "" : navigator.userAgent,
    nativeMobile: isNativeMobile(),
    route: { page: state.activePage?.pageId ?? state.activeView, path: typeof location === "undefined" ? "" : location.pathname },
    activeSession: state.activeSessionId
      ? { id: state.activeSessionId, status: active?.status ?? "unknown", lastSeq: lastSeq(state.activeSessionId) || null }
      : null,
    sync: readSync(),
    pendingSends: state.pendingSends,
    visibility: typeof document === "undefined" ? undefined : document.visibilityState,
    viewport: getViewportMetrics(),
    appearance: {
      density: html?.dataset["density"] ?? "unknown",
      motion: motionIsReduced() ? "reduced" : "full",
      fontSize: html?.dataset["interfaceSize"] ?? "unknown",
    },
    memory: (globalThis.performance as { memory?: unknown } | undefined)?.memory,
    events: clientDiagnosticEvents(),
  });
}
