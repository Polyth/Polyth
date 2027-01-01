import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Context",
  about: "What Polyth adds to the first prompt of a chat.",
  documents: [{
    get: "/api/prompt-context/policy",
    at: "policy",
    who: "admin",
    revision: ["policy/revision", "expectedRevision"],
    fields: {
      profiles: {
        type: "json", title: "Profile",
        example: [{ id: "tools-on-demand", name: "Tools on demand", rules: {} }, { id: "custom", name: "Custom", rules: {} }],
        about: "Each profile has an id (lowercase letters, digits, dashes), a name and rules mapping a source id, owner:<package> or kind:<kind> to on, lazy or off; the full profile is implicit",
      },
      assignments: {
        type: "json", title: "Where it applies",
        example: { space: "full", projects: {}, harnesses: {} },
        about: "Profile ids for the whole Space, per project id and per harness id",
      },
      subagentStart: {
        type: "choice", title: "Shorter start for subagents", default: "on",
        sets: { on: { subagentStart: "short" }, off: { subagentStart: "full" } },
        about: "Without the instructions that are only for a person",
      },
    },
  }],
};
