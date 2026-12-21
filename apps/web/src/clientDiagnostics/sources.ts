/** Feeds the client diagnostics ring from the page: console warnings and
 *  errors, uncaught errors, page lifecycle, viewport/keyboard, route and
 *  failed HTTP requests. Sync and Send record from their own modules. Every
 *  capture is cheap and local; nothing here sends data anywhere. */
import { getState, subscribeStore } from "../store.ts";
import { getViewportMetrics, subscribeViewport, type ViewportMetrics } from "../mobileViewport.ts";
import { recordClientDiagnostic } from "./ring.ts";
import { redactMessage, redactStack, redactUrl } from "./redact.ts";

const INSTALLED = Symbol.for("polyth.clientDiagnostics.installed");
const VIEWPORT_MIN_INTERVAL_MS = 250;
const VIEWPORT_MIN_HEIGHT_DELTA = 40;

/** The parts of `window` the global captures touch; a fake in tests. */
export interface DiagnosticsGlobal {
  console: { warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void;
  fetch?: typeof fetch;
  document?: { visibilityState?: string; addEventListener?(type: string, listener: () => void): void };
  [INSTALLED]?: true;
}

function text(args: readonly unknown[]): string {
  return args.map((arg) => {
    if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
    if (typeof arg === "string") return arg;
    try { return String(arg); } catch { return "[unprintable]"; }
  }).join(" ");
}

function errorFields(value: unknown): { message: string; stack: string } {
  if (value instanceof Error) return { message: redactMessage(`${value.name}: ${value.message}`), stack: redactStack(value.stack ?? "") };
  return { message: redactMessage(text([value])), stack: "" };
}

function requestTarget(input: unknown, init?: RequestInit): { method: string; url: string } {
  if (typeof input === "string") return { method: init?.method ?? "GET", url: input };
  if (input instanceof URL) return { method: init?.method ?? "GET", url: input.href };
  const request = input as { method?: string; url?: string } | null;
  return { method: init?.method ?? request?.method ?? "GET", url: request?.url ?? "" };
}

/** Console, uncaught errors, lifecycle and failed fetches. Idempotent per
 *  global: a second call (HMR, a duplicate boot path) wraps nothing twice. */
export function installGlobalCaptures(g: DiagnosticsGlobal, now: () => number = () => Date.now()): void {
  if (g[INSTALLED]) return;
  g[INSTALLED] = true;

  for (const level of ["warn", "error"] as const) {
    const original = g.console[level];
    g.console[level] = (...args: unknown[]) => {
      try { recordClientDiagnostic("console", level, { text: redactMessage(text(args)) }); } catch { /* never break logging */ }
      original.apply(g.console, args);
    };
  }

  g.addEventListener("error", (event) => {
    const e = event as ErrorEvent;
    const fields = errorFields(e.error ?? e.message);
    recordClientDiagnostic("error", "window", {
      message: fields.message,
      stack: fields.stack,
      source: redactUrl(e.filename ?? ""),
      line: e.lineno ?? null,
      col: e.colno ?? null,
    });
  });
  g.addEventListener("unhandledrejection", (event) => {
    const fields = errorFields((event as PromiseRejectionEvent).reason);
    recordClientDiagnostic("error", "rejection", fields);
  });

  for (const name of ["pagehide", "pageshow", "online", "offline", "focus", "blur"] as const) {
    g.addEventListener(name, (event) => {
      const persisted = (event as PageTransitionEvent).persisted;
      recordClientDiagnostic("lifecycle", name, typeof persisted === "boolean" ? { persisted } : undefined);
    });
  }
  g.document?.addEventListener?.("visibilitychange", () => {
    recordClientDiagnostic("lifecycle", "visibility", { state: g.document?.visibilityState ?? null });
  });

  const originalFetch = g.fetch;
  if (typeof originalFetch === "function") {
    g.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const started = now();
      try {
        const response = await originalFetch.call(g, input, init);
        if (!response.ok) {
          const target = requestTarget(input, init);
          recordClientDiagnostic("http", "fail", {
            method: target.method.toUpperCase(),
            path: redactUrl(target.url),
            status: response.status,
            ms: now() - started,
          });
        }
        return response;
      } catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) {
          const target = requestTarget(input, init);
          recordClientDiagnostic("http", "fail", {
            method: target.method.toUpperCase(),
            path: redactUrl(target.url),
            status: null,
            ms: now() - started,
            error: error instanceof Error ? redactMessage(error.message) : "network",
          });
        }
        throw error;
      }
    };
  }
}

let appWatchersInstalled = false;

export function keyboardOpen(metrics: ViewportMetrics): boolean {
  return metrics.keyboardInset > 0;
}

/** Route/active-chat changes and viewport/keyboard changes from host state. */
function installAppWatchers(): void {
  if (appWatchersInstalled) return;
  appWatchersInstalled = true;

  let route = { view: getState().activeView, page: getState().activePage?.pageId ?? null, session: getState().activeSessionId };
  subscribeStore(() => {
    const state = getState();
    const next = { view: state.activeView, page: state.activePage?.pageId ?? null, session: state.activeSessionId };
    if (next.view === route.view && next.page === route.page && next.session === route.session) return;
    const name = next.session !== route.session ? "session" : "page";
    route = next;
    recordClientDiagnostic("route", name, { view: next.view, page: next.page, session: next.session });
  });

  let last = getViewportMetrics();
  let lastOpen = keyboardOpen(last);
  let lastAt = 0;
  subscribeViewport(() => {
    const metrics = getViewportMetrics();
    const open = keyboardOpen(metrics);
    const at = Date.now();
    if (open !== lastOpen) {
      lastOpen = open;
      last = metrics;
      lastAt = at;
      recordClientDiagnostic("viewport", "keyboard", { open, inset: Math.round(metrics.keyboardInset), height: Math.round(metrics.height) });
      return;
    }
    if (Math.abs(metrics.height - last.height) < VIEWPORT_MIN_HEIGHT_DELTA || at - lastAt < VIEWPORT_MIN_INTERVAL_MS) return;
    last = metrics;
    lastAt = at;
    recordClientDiagnostic("viewport", "resize", { height: Math.round(metrics.height), offsetTop: Math.round(metrics.offsetTop) });
  });
}

/** Starts every page-level diagnostics source. Call once at boot. */
export function installClientDiagnostics(): void {
  if (typeof window === "undefined") return;
  installGlobalCaptures(window as unknown as DiagnosticsGlobal);
  installAppWatchers();
}
