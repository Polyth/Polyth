// File editor's settings page for agents: the same routes and limits as the page.
import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "File editor",
  about: "Explain and Fix in the editor; files outside a project that may be opened.",
  words: "editor inline ai explain fix prompt model outside folders extensions external reads security",
  documents: [
    {
      get: "/api/files/inline-ai/settings",
      fields: {
        explainPrompt: {
          type: "text", title: "Explain prompt", max: 8000,
          default: "Explain this code from {{path}} in plain language. Be concise.\n\n{{selection}}",
          example: "Explain this code from {{path}} in plain language. Be concise.\n\n{{selection}}",
          about: "Placeholders: {{selection}}, {{path}}, {{language}}",
        },
        fixPrompt: {
          type: "text", title: "Fix prompt", max: 8000,
          default: "Fix this code from {{path}}. Return only the corrected code. No markdown fences, no explanation.\n\n{{selection}}",
          example: "Fix this code from {{path}}. Return only the corrected code.\n\n{{selection}}",
          about: "Placeholders: {{selection}}, {{path}}, {{language}}",
        },
        modelOverride: {
          type: "text", title: "Model (optional)", max: 400,
          default: "", example: "opencode/anthropic/claude-haiku",
          about: "harness/provider/model or provider/model; empty uses the person's quick model",
        },
      },
    },
    {
      get: "/api/files/external-reads",
      who: "owner",
      fields: {
        folders: {
          type: "list", title: "Folders", max: 32,
          pattern: /^(?:\/|[A-Za-z]:[\\/]|\\\\)[^\0]*$/, example: "/tmp",
          about: "Absolute folders outside projects that chat images and the editor may open read-only",
          risks: ["reads"],
        },
        extensions: {
          type: "list", title: "File types", max: 64,
          pattern: /^[a-z0-9][a-z0-9_+-]{0,15}$/, example: "png",
          about: "Lowercase extensions without the dot",
        },
      },
    },
  ],
};
