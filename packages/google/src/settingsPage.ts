// Google's settings page for agents: the same routes and limits as the page.
import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Google",
  about: "Whether agents may use this Space's shared Google accounts.",
  words: "google gmail calendar drive service account policy agents",
  documents: [{
    get: "/api/google",
    at: "data/policy",
    put: "PUT /api/google/policy",
    into: "",
    revision: ["data/policy/revision", "expectedRevision"],
    who: "admin",
    fields: {
      agentsMayUseService: {
        type: "switch", title: "Agents may use Space accounts",
        default: false,
        risks: ["accounts"],
      },
    },
  }],
};
