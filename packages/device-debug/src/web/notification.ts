import type { WebNotificationHandle, WebNotificationInput, WebNotificationPatch } from "@polyth/web-sdk";
import type { Stream } from "./stream.ts";

export const NOTIFICATION_ID = "device-debug";
export const BLINK_MS = 2000;
const MINUTE_MS = 60_000;

export interface NotificationCopy {
  title(minutes: number): string;
  read(minutes: number): string;
  stop: string;
  dismiss: string;
}

export interface NotificationDeps {
  notifications?: { show(input: WebNotificationInput): WebNotificationHandle };
  copy: NotificationCopy;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const minutesLeft = (expiresAt: number | null, now: number): number =>
  expiresAt === null ? 0 : Math.max(0, Math.round((expiresAt - now) / MINUTE_MS));

/** The sticky "agents can see this device" notification. It lives while the
 *  stream is on, counts the minutes down, blinks on every agent read, and
 *  closing it (or its Stop action) stops sharing. Without a notifications
 *  host it does nothing: the settings page status is then the only signal. */
export function bindNotification(stream: Stream, deps: NotificationDeps): () => void {
  const api = deps.notifications;
  if (!api) return () => {};
  let handle: WebNotificationHandle | null = null;
  let ticker: unknown = null;
  let blinkTimer: unknown = null;
  let blinking = false;

  const view = (): WebNotificationPatch => {
    const minutes = minutesLeft(stream.getState().expiresAt, deps.now());
    return {
      title: blinking ? deps.copy.read(minutes) : deps.copy.title(minutes),
      data: { "device-debug-read": blinking ? "true" : "false" },
    };
  };
  const close = () => {
    if (ticker !== null) deps.clearInterval(ticker);
    if (blinkTimer !== null) deps.clearTimeout(blinkTimer);
    ticker = blinkTimer = null;
    blinking = false;
    const open = handle;
    handle = null;
    open?.dismiss();
  };
  const open = () => {
    if (handle) return;
    const shown = api.show({
      id: NOTIFICATION_ID,
      kind: "info",
      ...view() as { title: string },
      duration: "sticky",
      dismissible: true,
      dismissLabel: deps.copy.dismiss,
      actions: [{ label: deps.copy.stop, run: () => { void stream.stop(); } }],
      // Only the person's own close stops sharing; our own dismiss does not.
      onDismiss: (reason) => {
        if (handle !== shown) return;
        handle = null;
        if (reason === "user") void stream.stop();
      },
    });
    handle = shown;
    ticker = deps.setInterval(() => handle?.update(view()), MINUTE_MS);
  };
  const sync = () => {
    if (stream.getState().status === "off") close();
    else if (handle) handle.update(view());
    else open();
  };
  const offRead = stream.onRead(() => {
    if (!handle) return;
    blinking = true;
    handle.update(view());
    if (blinkTimer !== null) deps.clearTimeout(blinkTimer);
    blinkTimer = deps.setTimeout(() => {
      blinkTimer = null;
      blinking = false;
      handle?.update(view());
    }, BLINK_MS);
  });
  const offState = stream.subscribe(sync);
  sync();
  return () => { offRead(); offState(); close(); };
}
