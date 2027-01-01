// Custom actions' settings page for agents: the same routes and limits as the page.
import type { SettingsArea } from "@polyth/plugins";
import { ACTION_ICON_IDS } from "./actionModel.ts";

const RUN_MODES = { background: "Result card", terminal: "In Terminal", chat: "New chat" } as const;
const CHAT_WHEN = { always: "Always", failure: "If it fails", success: "If it succeeds" } as const;
const COLORS = { accent: "Accent", amber: "Amber", blue: "Blue", green: "Green", neutral: "Gray", purple: "Purple", red: "Red" } as const;
/** Pictures, shown by their ids: they have no names to translate. */
const ICONS = Object.fromEntries(ACTION_ICON_IDS.map((id) => [id, id]));

export const settingsPage: SettingsArea = {
  title: "Custom actions",
  about: "Buttons of the person's own that run a command or send a prompt.",
  words: "shortcut command script button macro shell terminal run agent chat",
  rows: {
    actions: {
      title: "Actions",
      get: "/api/custom-action/actions",
      at: "actions",
      add: "POST /api/custom-action/actions",
      put: "PUT /api/custom-action/actions/{id}",
      remove: "DELETE /api/custom-action/actions/{id}",
      required: ["name", "command"],
      fields: {
        name: { type: "text", title: "Name", max: 60, example: "Run tests" },
        command: {
          type: "text", title: "Command", max: 20000, example: "npm test",
          about: "Runs in the project folder or the open chat's worktree.",
          risks: ["runs"],
        },
        mode: {
          type: "choice", title: "When pressed",
          options: RUN_MODES, default: "background",
        },
        icon: { type: "choice", title: "Icon", options: ICONS, default: "zap" },
        color: { type: "choice", title: "Color", options: COLORS, default: "accent" },
        projectId: {
          type: "text", title: "Available in",
          max: 200, pattern: /^[^\s/\\]*$/, example: "", default: "", about: "A project id, or empty for every project in the Space",
        },
        chatPrompt: {
          type: "text", title: "Instructions", at: "chat/prompt",
          max: 20000, example: "Fix the failing tests.", about: "Sent before the command output; {{output}} places the output there.",
        },
        chatWhen: {
          type: "choice", title: "Start the chat", at: "chat/when",
          options: CHAT_WHEN, default: "always",
        },
        chatHarnessId: {
          type: "text", title: "Harness", at: "chat/harnessId",
          max: 120, pattern: /^(?:[A-Za-z0-9._:-]*|auto)$/, example: "opencode", about: "Harness id, or empty for Polyth Auto",
        },
        chatModel: {
          type: "model", title: "Model", at: "chat/model", default: null,
          example: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
          about: "Provider and model id, or none for the harness default",
        },
        confirm: {
          type: "json", title: "Ask before running", default: null,
          example: { message: "This deploys to production." },
          about: "Object { message } shown before every press (empty message shows the command), or null to run without asking",
        },
      },
    },
  },
};
