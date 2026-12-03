import "./styles.css";
import { createElement } from "react";
import { defineWebPackage } from "@polyth/web-sdk";
import { registerCacheKeepWarm } from "@polyth/usage/keep-warm-provider";
import { KeepWarmCard } from "./KeepWarmCard.tsx";
import KeepWarmSettingsPage from "./KeepWarmSettingsPage.tsx";
import { loadKeepWarm, setKeepWarm } from "./keepWarmClient.ts";

export default defineWebPackage((host) => () => {
  const translate = (key: string, values?: Record<string, string | number>) => host.ui.locale.translate(key, values);
  const off = [
    host.settings.registerPage({
      id: "keep-warm",
      packageId: "keep-warm",
      label: translate("keepWarm.label"),
      group: "Workspace",
      icon: "usage",
      order: 46,
      component: () => createElement(KeepWarmSettingsPage, { host }),
      settingsItems: [
        {
          id: "keep-warm.auto",
          pageId: "keep-warm",
          label: translate("keepWarm.autoLabel"),
          description: translate("keepWarm.pageBlurb"),
          keywords: ["keep warm", "cache", "prompt", "keep-alive", "automatic", "ttl"],
          focusTarget: "keep-warm.auto",
        },
      ],
    }),
    host.slots.register({
      slot: "composer.context.details",
      id: "keep-warm.context",
      order: 11,
      render: (context) => createElement(KeepWarmCard, { sessionId: typeof context.sessionId === "string" ? context.sessionId : null }),
    }),
    // The cache-expiry notice (usage) offers keep-warm actions through this provider.
    registerCacheKeepWarm({
      status: async (sessionId) => {
        const view = await loadKeepWarm(sessionId);
        return { active: view.active, ...(view.until !== undefined ? { until: view.until } : {}) };
      },
      start: async (sessionId, minutes) => {
        const view = await setKeepWarm(sessionId, minutes);
        return view.until !== undefined ? { until: view.until } : {};
      },
    }),
  ];
  return () => off.toReversed().forEach((dispose) => dispose());
});
