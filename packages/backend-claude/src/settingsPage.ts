// Claude Code's settings page for agents: its own declared harness controls.
import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Claude Code",
  about: "Claude Code's own suggestions, connectors and reminders.",
  words: "claude harness controls prompt suggestions connectors reminders",
  documents: [
    {
      get: "/api/harnesses/claude/controls?scope=harness",
      at: "values",
      fields: {
        promptSuggestions: {
          type: "switch", title: "Prompt suggestions", at: "prompt-suggestions", default: true,
          about: "After each reply Claude Code predicts your next prompt; Tab in an empty composer uses it.",
        },
        claudeAiConnectors: {
          type: "switch", title: "claude.ai connectors", at: "claude-ai-connectors", default: true,
          risks: ["accounts"],
        },
        claudeCodeReminders: {
          type: "switch", title: "Claude Code reminders",
          at: "claude-code-reminders", default: true,
          about: "Claude Code's own notes to the chat, such as that the task list has not been used.",
        },
      },
    },
  ],
};
