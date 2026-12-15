import { createApiTransport, defineWebPackage, type SettingsNavigationTarget } from "@polyth/web-sdk";
import { createElement } from "react";
import JoinedServers from "./JoinedServers.tsx";
import { createTranslate } from "./i18n.ts";
import "./styles.css";

const api = createApiTransport({
  fetch: (url, init) => fetch(url, { credentials: "include", ...init }),
});

export default defineWebPackage((host) => () => {
  // Settings → Spaces: the other Polyth servers joined, and joining one.
  // It handles the page's `join` target (joining lives on this section).
  const off = host.slots.register({
    slot: "settings.spaces.sections",
    id: "joined-servers.servers",
    order: 10,
    render: ({ settingsTarget }) => createElement(JoinedServers, {
      api,
      t: createTranslate(host),
      ...(settingsTarget ? { settingsTarget: settingsTarget as SettingsNavigationTarget } : {}),
    }),
    meta: { joinsServers: true },
  });
  return off;
});
