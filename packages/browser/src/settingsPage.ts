// Browser's settings page for agents: the same routes and limits as the page.
import { accountSettings, type SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Browser",
  about: "Whether agents use the built-in browser without asking, and whether it comes forward.",
  words: "browser preview automation agent permission auto-approve visibility",
  documents: [
    {
      get: "/api/browser/agent-auto-approve",
      put: "PATCH /api/browser/agent-auto-approve",
      into: "",
      fields: {
        enabled: {
          type: "switch",
          title: "Let agents use Browser without asking",
          default: true,
          risks: ["unasked"],
        },
      },
    },
    accountSettings({
      visibility: {
        type: "choice",
        title: "When an agent uses Browser",
        at: "",
        options: { background: "Stay hidden", "auto-show": "Open it" },
        default: "background",
      },
    }, "preferences/package.browser.visibility"),
  ],
};
