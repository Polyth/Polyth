import type { SettingsArea } from "./settingsTree.ts";

export const settingsPage: SettingsArea = {
  title: "Installed",
  about: "Packages the person added, on or off. New ones: polyth_packages.",
  words: "plugin extension addon",
  rows: {
    installed: {
      title: "Packages",
      get: "/api/plugins",
      put: "PATCH /api/plugins/{id}",
      who: "admin",
      fields: { enabled: { type: "switch", title: "On", risks: ["runs"] } },
    },
  },
};
