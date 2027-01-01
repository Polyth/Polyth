import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Terminal",
  about: "Which shell new terminals start.",
  documents: [{
    get: "/api/terminals/shell",
    fields: {
      shell: {
        type: "text", title: "Shell", max: 1024, default: "auto",
        example: "/bin/bash",
        about: "auto uses the login shell; otherwise the absolute path of a shell installed on this host; an uninstalled shell falls back to auto",
      },
    },
  }],
};
