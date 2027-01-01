// Keep-warm's settings page for agents: the same route and choices as the page.
import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Keep warm",
  about: "Keeping a chat's prompt cache warm between turns.",
  documents: [{
    get: "/api/keep-warm/settings",
    at: "settings",
    who: "admin",
    fields: {
      autoMinutes: {
        type: "choice",
        title: "Automatic keep-warm",
        options: [0, 30, 60, 120, 240, 480],
        default: 120,
        risks: ["spends"],
      },
    },
  }],
};
