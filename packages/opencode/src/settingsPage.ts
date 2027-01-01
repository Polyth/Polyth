// OpenCode's warm-workspace settings for agents: the same route and limits as the page.
import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "OpenCode Runtime",
  about: "How long OpenCode keeps idle workspaces ready, and how many.",
  documents: [{
    get: "/api/opencode/runtime-policy",
    at: "settings",
    fields: {
      mode: { type: "choice", title: "Keep workspaces ready", options: { default: "Default", "keep-warm": "Custom", off: "Off" } },
      idleTtlMinutes: { type: "number", title: "Idle time", min: 1, max: 1440 },
      maxWarmWorkspaces: { type: "number", title: "Most ready at once", min: 1, max: 16 },
    },
  }],
};
