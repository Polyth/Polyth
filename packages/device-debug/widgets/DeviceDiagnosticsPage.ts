import { Fragment, createElement as h, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { minutesLeft } from "../src/web/notification.ts";
import type { Stream, StreamState } from "../src/web/stream.ts";
import { deviceDebugStrings, fill } from "./strings.ts";

const OFF: StreamState = { status: "off", expiresAt: null, reason: null };
const noop = () => () => {};

// Older hosts lack these optional parts; plain markup keeps the page usable.
const PlainSection = ({ title, children }: { title: ReactNode; children: ReactNode }) =>
  h("section", {}, h("h3", {}, title), children);
const PlainRow = ({ label, hint, children }: { label?: ReactNode; hint?: ReactNode; children: ReactNode }) =>
  h("div", {}, h("div", {}, label), h("p", {}, hint), children);
const PlainNotice = ({ children }: { children: ReactNode }) => h("p", { role: "note" }, children);

/** Settings page: one switch, the consent text, and while on a status line with Stop.
 *  Written with `createElement` so its markup can be tested in plain Node. */
export default function DeviceDiagnosticsPage({ host, stream }: { host: WebPackageHost; stream: Stream | null }) {
  const copy = deviceDebugStrings(host.ui.locale.get());
  const { Button, Switch } = host.ui.components;
  const Notice = host.ui.components.Notice ?? PlainNotice;
  const SettingsRow = host.ui.components.SettingsRow ?? PlainRow;
  const SettingsSection = host.ui.components.SettingsSection ?? PlainSection;
  const state = useSyncExternalStore(stream ? stream.subscribe : noop, stream ? stream.getState : () => OFF, stream ? stream.getState : () => OFF);
  const [now, setNow] = useState(() => Date.now());
  const on = state.status !== "off";
  useEffect(() => {
    if (!on) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [on]);

  const supported = stream !== null;
  const minutes = minutesLeft(state.expiresAt, now);
  const link = state.status === "connected" ? copy.connected : copy.reconnecting;
  const message = !supported
    ? { tone: "info" as const, text: copy.unsupported }
    : state.reason === "forbidden"
      ? { tone: "warning" as const, text: copy.forbidden }
      : null;
  const toggle = (next: boolean) => {
    if (!stream) return;
    if (next) stream.start();
    else void stream.stop();
  };
  const control = Switch
    ? h(Switch, { checked: on, onChange: toggle, label: copy.switchLabel, disabled: !supported })
    : h("input", { type: "checkbox", role: "switch", checked: on, disabled: !supported, "aria-label": copy.switchLabel, onChange: (event) => toggle(event.target.checked) });
  const status = on && h("div", { className: "device-debug-status", role: "status", "aria-live": "polite" },
    h("span", { className: "device-debug-status-text", "data-link": state.status }, fill(copy.statusLine, { minutes, state: link })),
    h(Button, { size: "sm", variant: "ghost", onClick: () => { void stream?.stop(); }, children: copy.stop }));
  const body = h(Fragment, null,
    h(SettingsRow, { label: copy.switchLabel, hint: copy.consent, itemId: "device-debug.share", disabled: !supported, children: control }),
    status,
    message && h(Notice, { tone: message.tone, children: message.text }));
  return h("div", { className: "device-debug-page" }, h(SettingsSection, { title: copy.sectionTitle, children: body }));
}
