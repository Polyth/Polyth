// Command Code's settings page for agents: its own declared project control.
import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Command Code",
  about: "Whether Command Code only plans in this project.",
  words: "commandcode harness control execution mode plan",
  documents: [
    {
      get: "/api/harnesses/commandcode/controls?scope=project&projectId={project}",
      at: "values",
      fields: {
        executionMode: {
          type: "choice", title: "Native execution mode", at: "execution-mode",
          options: { "follow-polyth": "Follow Polyth", plan: "Plan" },
          default: "follow-polyth",
        },
      },
    },
  ],
};
