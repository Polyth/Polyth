// Custom titles' settings page for agents: the same routes and limits as the page.
import type { SettingsArea } from "@polyth/plugins";
import { CUSTOM_TITLE_FALLBACK_DELAY_MS, CUSTOM_TITLE_PROJECT_RULES_MAX, DEFAULT_CUSTOM_TITLE_SETTINGS } from "./settings.ts";

export const settingsPage: SettingsArea = {
  title: "Custom titles",
  about: "How chats are named: when, by which model, in what style.",
  words: "session name language rules",
  documents: [{
    get: "/api/custom-titles/settings",
    at: "settings",
    fields: {
      mode: {
        type: "choice", title: "When to name chats",
        options: { fallback: `Fallback after ${CUSTOM_TITLE_FALLBACK_DELAY_MS / 1000} seconds`, always: "Always, right away" },
        default: DEFAULT_CUSTOM_TITLE_SETTINGS.mode,
      },
      draftTitles: {
        type: "switch", title: "Name drafts", default: DEFAULT_CUSTOM_TITLE_SETTINGS.draftTitles,
        about: "Also name a chat that has not been sent yet after its draft, once typing pauses",
      },
      generator: {
        type: "json", title: "Title model", default: { kind: "opencode-free" }, example: { kind: "opencode-free" },
        about: "Either {kind:\"opencode-free\"} or {kind:\"custom\", harnessId, providerID, modelID}",
        risks: ["sends", "spends"],
      },
      language: {
        type: "text", title: "Language", max: 64, default: DEFAULT_CUSTOM_TITLE_SETTINGS.language,
        example: "auto", about: "\"auto\" follows each chat's language; otherwise a language name or code",
      },
      style: {
        type: "text", title: "Tone and length", max: 240, default: DEFAULT_CUSTOM_TITLE_SETTINGS.style,
        example: DEFAULT_CUSTOM_TITLE_SETTINGS.style,
      },
      rules: {
        type: "text", title: "Extra rules", max: 2000, default: DEFAULT_CUSTOM_TITLE_SETTINGS.rules,
        example: "Start with a verb; never mention ticket IDs.",
      },
      projectRules: {
        type: "json", title: "Title rules by project", default: {}, example: {},
        about: `Object keyed by project id, each holding {language, style, rules}; at most ${CUSTOM_TITLE_PROJECT_RULES_MAX} projects. Projects listed here use these instead of the shared rules above.`,
      },
    },
  }],
};
