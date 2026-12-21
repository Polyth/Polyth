import "./styles.css";
import { createElement } from "react";
import { ApiError, createApiTransport, defineWebPackage } from "@polyth/web-sdk";
import { bindNotification } from "../src/web/notification.ts";
import { createStream, type StreamDeps, type StreamSocket } from "../src/web/stream.ts";
import DeviceDiagnosticsPage from "./DeviceDiagnosticsPage.ts";
import { deviceDebugStrings, fill } from "./strings.ts";

const PAGE_ID = "device-debug";

export default defineWebPackage((host) => () => {
  const copy = deviceDebugStrings(host.ui.locale.get());
  const api = createApiTransport({ readRetry: false });
  const diagnostics = host.diagnostics;

  const stream = diagnostics
    ? createStream({
      diagnostics,
      async post(path, body) {
        try {
          return { status: 200, json: await api.post<Record<string, unknown>>(path, body) };
        } catch (error) {
          if (error instanceof ApiError) return { status: error.status, json: {} };
          throw error;
        }
      },
      // Same origin as the page, like the terminal: it works over Polyth Link and in the native app.
      socketUrl(ticket) {
        const proto = location.protocol === "https:" ? "wss" : "ws";
        return `${proto}://${location.host}/ws/device-debug?ticket=${encodeURIComponent(ticket)}`;
      },
      openSocket: (url) => new WebSocket(url) as unknown as StreamSocket,
      local: localStorage,
      session: sessionStorage,
      now: () => Date.now(),
      random: () => Math.random(),
      randomUUID: () => crypto.randomUUID(),
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as number),
      setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
      clearInterval: (handle) => globalThis.clearInterval(handle as number),
      visibility: () => document.visibilityState === "hidden" ? "hidden" : "visible",
      onVisibility(listener) {
        document.addEventListener("visibilitychange", listener);
        return () => document.removeEventListener("visibilitychange", listener);
      },
      onPageHide(listener) {
        window.addEventListener("pagehide", listener);
        return () => window.removeEventListener("pagehide", listener);
      },
    } satisfies StreamDeps)
    : null;

  const offPage = host.settings.registerPage({
    id: PAGE_ID,
    packageId: "device-debug",
    label: copy.pageLabel,
    group: "System",
    icon: "shield",
    component: () => createElement(DeviceDiagnosticsPage, { host, stream }),
    settingsItems: [
      {
        id: "device-debug.share",
        pageId: PAGE_ID,
        label: copy.switchLabel,
        description: copy.consent,
        keywords: ["diagnostics", "debug", "agent", "device", "console", "errors", "share"],
        focusTarget: "device-debug.share",
      },
    ],
  });

  const offNotification = stream
    ? bindNotification(stream, {
      notifications: host.notifications,
      copy: {
        title: (minutes) => fill(copy.notifTitle, { minutes }),
        read: (minutes) => `${copy.notifRead} · ${fill(copy.notifTitle, { minutes })}`,
        stop: copy.stop,
        dismiss: copy.notifDismiss,
      },
      now: () => Date.now(),
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as number),
      setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
      clearInterval: (handle) => globalThis.clearInterval(handle as number),
    })
    : () => {};
  // Resume sharing after a reload or restart while the stored hour is still valid.
  stream?.boot();

  return () => {
    offNotification();
    stream?.dispose();
    offPage();
  };
});
