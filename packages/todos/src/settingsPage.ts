import type { SettingsArea } from "@polyth/plugins";
import { DEFAULT_TODO_RULE, TODO_RULE_MAX_CHARS } from "./rule.ts";

export const settingsPage: SettingsArea = {
  title: "Todos",
  about: "Whether agents must keep a todo list.",
  documents: [{
    get: "/api/todos/rule",
    at: "settings",
    who: "owner",
    fields: {
      enabled: {
        type: "switch", title: "Require todo lists", default: false,
      },
      text: {
        type: "text", title: "Rule text", max: TODO_RULE_MAX_CHARS, example: DEFAULT_TODO_RULE,
        about: "Empty text falls back to the default rule",
      },
    },
  }],
};
