// Client push manager: registers the root-scope service worker, mints a
// PushSubscription against the server's VAPID key, and keeps the server's
// subscription list in sync. Push needs a secure context — https or the
// loopback fallback (localhost counts as secure), otherwise it reports
// unsupported and the in-page notifier remains the only channel.
import { api } from "@polyth/session/web-api";
import { tr } from "./i18n/index.ts";
import { presenceClientId } from "./devicePresence.ts";

let registeredPushEndpoint: string | null = null;

/** True only after this browser's current PushSubscription has been confirmed
 * by the authenticated server in this page lifetime. Hidden-page local
 * notifications use this to avoid duplicating the service worker delivery. */
export function webPushDeliveryActive(): boolean {
  return registeredPushEndpoint !== null;
}

function pushSupported(): boolean {
  return typeof navigator !== "undefined"
    && "serviceWorker" in navigator
    && typeof window !== "undefined"
    && "PushManager" in window
    && window.isSecureContext;
}

/** Why push is unavailable, for the settings hint; null when it works. */
export function pushUnsupportedReason(): string | null {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return tr("push.noServiceWorker");
  if (typeof window === "undefined" || !("PushManager" in window)) return tr("push.noWebPush");
  if (!window.isSecureContext) return tr("push.secureContextRequired");
  return null;
}

function b64uToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "="));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Register at app boot so the authenticated SPA is installable even before
 *  push is enabled. Registration itself never asks for notification access. */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (
    typeof navigator === "undefined"
    || !("serviceWorker" in navigator)
    || typeof window === "undefined"
    || !window.isSecureContext
  ) return null;
  return navigator.serviceWorker.register("/sw.js", { scope: "/" });
}

async function pushSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration("/");
  if (!reg) return null;
  return reg.pushManager.getSubscription();
}

async function registerPushSubscription(sub: PushSubscription): Promise<void> {
  // Names this device like its presence reports, so an alert skips this
  // browser while its person works on another device.
  await api.pushSubscribe({ ...sub.toJSON(), clientId: presenceClientId() });
  registeredPushEndpoint = sub.endpoint;
}

/** Re-register an existing browser subscription with the authenticated
 * account/Space. This repairs server-side subscription loss or ownership
 * migrations without prompting or creating a new browser subscription. */
export async function reconcilePushSubscription(): Promise<boolean> {
  if (!pushSupported()) {
    registeredPushEndpoint = null;
    return false;
  }
  const sub = await pushSubscription();
  if (!sub) {
    registeredPushEndpoint = null;
    return false;
  }
  try {
    await registerPushSubscription(sub);
    return true;
  } catch (error) {
    registeredPushEndpoint = null;
    throw error;
  }
}

async function mintPushSubscription(): Promise<PushSubscription> {
  const reg = await registerServiceWorker();
  if (!reg) throw new Error(tr("push.theServiceWorkerCouldNotBeRegistered"));
  const { publicKey } = await api.pushKey();
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: b64uToBytes(publicKey).buffer as ArrayBuffer,
  });
  await registerPushSubscription(sub);
  return sub;
}

export async function enablePush(): Promise<void> {
  const reason = pushUnsupportedReason();
  if (reason) throw new Error(reason);
  if (typeof Notification !== "undefined" && Notification.permission === "default") {
    await Notification.requestPermission();
  }
  if (typeof Notification === "undefined" || Notification.permission !== "granted") {
    throw new Error(tr("push.notificationPermissionWasNotGranted"));
  }
  await mintPushSubscription();
}

interface PushTestResult {
  sent: number;
  /** Subscriptions the push service reported expired (404/410); removed. */
  dropped: number;
  /** Other rejections or network errors; the server log has the reason. */
  failed: number;
  /** This browser's expired subscription was replaced by a fresh one. */
  renewed: boolean;
}

/** One status line for the Settings test row: delivered, then any expired,
 *  failed or renewed subscriptions, so "0 devices" never hides its reason. */
export function describePushTest(r: PushTestResult): string {
  const parts = [r.sent === 1
    ? tr("settings.pages.sentToOneDevice")
    : tr("settings.pages.sentToValueDevices", { count: r.sent })];
  if (r.dropped > 0) parts.push(tr("settings.pages.pushExpiredCount", { count: r.dropped }));
  if (r.failed > 0) parts.push(tr("settings.pages.pushFailedCount", { count: r.failed }));
  if (r.renewed) parts.push(tr("settings.pages.pushSubscriptionRenewed"));
  return parts.join(" · ");
}

/** Settings test send. When the push service reports this browser's own
 *  subscription expired, the browser keeps a subscription that can never be
 *  delivered to again, so it is replaced (no prompt: permission is already
 *  granted) and the test is sent once more to the fresh endpoint. */
export async function sendTestPush(): Promise<PushTestResult> {
  const sub = await pushSubscription();
  const first = await api.pushTest(sub?.endpoint);
  if (!sub || !first.ownDropped) return { sent: first.sent, dropped: first.dropped, failed: first.failed, renewed: false };
  registeredPushEndpoint = null;
  await sub.unsubscribe().catch(() => false);
  if (typeof Notification === "undefined" || Notification.permission !== "granted") {
    throw new Error(tr("push.notificationPermissionWasNotGranted"));
  }
  const fresh = await mintPushSubscription();
  const second = await api.pushTest(fresh.endpoint);
  return {
    sent: second.sent,
    dropped: first.dropped + second.dropped,
    failed: second.failed,
    renewed: !second.ownDropped,
  };
}

export async function disablePush(): Promise<void> {
  const sub = await pushSubscription();
  if (!sub) {
    registeredPushEndpoint = null;
    return;
  }
  // Server first: if the network call fails the browser subscription stays,
  // and the toggle honestly remains on.
  await api.pushUnsubscribe(sub.endpoint);
  await sub.unsubscribe();
  registeredPushEndpoint = null;
}

/** Deep links from the service worker: an existing tab gets a postMessage
 *  instead of a new window. Installed once at boot. */
export function installPushDeepLinks(
  openSession: (sessionId: string) => Promise<void>,
  notice?: {
    /** A button pressed on a notification while no page was in front. */
    action(notificationId: string, actionId: string): void;
    /** A notification about a project (no chat) was tapped. */
    openTarget(projectId: string, notificationId?: string): void;
  },
): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { type?: string; sessionId?: string; notificationId?: string; actionId?: string; projectId?: string } | null;
    if (d?.type === "polyth:open-session" && d.sessionId) {
      void openSession(d.sessionId).catch(() => {});
    } else if (d?.type === "polyth:notice-action" && notice && d.notificationId && d.actionId) {
      notice.action(d.notificationId, d.actionId);
    } else if (d?.type === "polyth:open-target" && notice && d.projectId) {
      notice.openTarget(d.projectId, d.notificationId);
    }
  });
}

// ---- window presence ------------------------------------------------------------------
// The server skips a push for a subscription whose Polyth window is on screen
// (the page shows the alert itself). Each window reports under its own id; the
// server expires a visible report after ~45 s, so a visible page beats lighter
// than that and a hide report is sent with keepalive as the page goes away.

const PRESENCE_HEARTBEAT_MS = 20_000;
const PRESENCE_MIN_GAP_MS = 2_000;

export interface PushPresenceEnvironment {
  windowId: string;
  now(): number;
  visible(): boolean;
  endpoint(): string | null;
  report(report: { endpoint: string; windowId: string; visible: boolean }): Promise<unknown>;
  listen(onChange: (hiding: boolean) => void): () => void;
  every(ms: number, callback: () => void): () => void;
}

/** Reports this window's visibility for push suppression; returns the uninstaller. */
export function startPushPresence(env: PushPresenceEnvironment): () => void {
  let lastSent: { visible: boolean; at: number } | null = null;
  const send = (visible: boolean, force: boolean) => {
    const endpoint = env.endpoint();
    if (!endpoint) return;
    const at = env.now();
    // Throttle bursts of focus/visibility events; a change always goes out.
    if (!force && lastSent && lastSent.visible === visible && at - lastSent.at < PRESENCE_MIN_GAP_MS) return;
    lastSent = { visible, at };
    void env.report({ endpoint, windowId: env.windowId, visible }).catch(() => {});
  };
  const stopListening = env.listen((hiding) => {
    if (hiding) send(false, true);
    else send(env.visible(), false);
  });
  const stopHeartbeat = env.every(PRESENCE_HEARTBEAT_MS, () => { if (env.visible()) send(true, true); });
  send(env.visible(), false);
  return () => { stopListening(); stopHeartbeat(); };
}

/** Starts reporting for this page using the browser's real events. */
let stopPresence: (() => void) | null = null;
export function installPushPresence(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  if (stopPresence) return stopPresence;
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const windowId = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const stop = startPushPresence({
    windowId,
    now: () => Date.now(),
    visible: () => document.visibilityState !== "hidden",
    endpoint: () => registeredPushEndpoint,
    report: (report) => api.pushPresence(report),
    listen(onChange) {
      const change = () => onChange(document.visibilityState === "hidden");
      const hide = () => onChange(true);
      document.addEventListener("visibilitychange", change);
      window.addEventListener("focus", change);
      window.addEventListener("pagehide", hide);
      return () => {
        document.removeEventListener("visibilitychange", change);
        window.removeEventListener("focus", change);
        window.removeEventListener("pagehide", hide);
      };
    },
    every(ms, callback) {
      const handle = setInterval(callback, ms);
      return () => clearInterval(handle);
    },
  });
  stopPresence = () => { stop(); stopPresence = null; };
  return stopPresence;
}
